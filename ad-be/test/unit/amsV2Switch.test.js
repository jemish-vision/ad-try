const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const v2Models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const { switchSource, missingCoverage, datesFrom } = require("../../ams-v2/switch.cjs");
const { materializePartition, moveV1RowsAside, restoreV1Rows, toV1Row, placementName } = require("../../ams-v2/materialize.cjs");
const { applyHourlyTraffic } = require("../../ams-worker/realtimeBatch.cjs");
const { createOwnershipCache } = require("../../ams-v2/ownershipCache.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
const IDENTITY = ["configId", "profileId", "reportDate", "campaignId", "adGroupId", "keywordId", "placement", "startTime", "type"];
const CAMPAIGN_KEYS = ["configId", "profileId", "campaignId", "reportDate"];
const CONFIG = new mongoose.Types.ObjectId();
const DATE = "2026-11-30";
const PARTITION = { configId: CONFIG, profileId: 7, reportDate: DATE };

function makeWorld({ timezone = "UTC" } = {}) {
    const models = {
        SourceOwnership: createFakeModel("amsv2sourceownerships", { unique: uniqueOf(v2Models.amsV2SourceOwnership) }),
        Publication: createFakeModel("amsv2publications"),
        ReportRow: createFakeModel("amsv2reportrows"),
        Hourly: createFakeModel("keywordshourlyperformances", { unique: [IDENTITY], aggregate: true }),
        Shadow: createFakeModel("amsv2v1shadowhourlies", { unique: [IDENTITY] }),
        SP: createFakeModel("campaigns", { unique: [CAMPAIGN_KEYS] }),
        SB: createFakeModel("sbcampaigns", { unique: [CAMPAIGN_KEYS] }),
        SD: createFakeModel("sdcampaigns", { unique: [CAMPAIGN_KEYS] }),
        Profile: createFakeModel("profiles"),
    };
    models.Profile.docs.push({ _id: new mongoose.Types.ObjectId(), configId: CONFIG, profileId: 7, timezone, marketplaceStringId: "A1PA6795UKMFR9" });
    const ownership = createOwnershipCache(models.SourceOwnership, { ttlMs: 0 });
    return { models, ownership };
}

function v1Row(startTime, clicks, extra = {}) {
    return {
        _id: new mongoose.Types.ObjectId(), ...PARTITION, campaignId: 111, adGroupId: 22, keywordId: 1, placement: "Top of Search",
        startTime, type: "SP", marketplaceId: "A1PA6795UKMFR9", impressions: clicks * 10, clicks, spends: clicks / 10, source: null,
        streamMessageIds: [`v1-msg-${startTime}`], ...extra,
    };
}

function publish(models, rows, generation = 1) {
    const generationId = new mongoose.Types.ObjectId();
    models.Publication.docs.splice(0, models.Publication.docs.length);
    models.Publication.docs.push({ _id: new mongoose.Types.ObjectId(), ...PARTITION, generationId, generation, fence: generation });
    for (const [startTime, clicks, targetId = "1"] of rows) {
        models.ReportRow.docs.push({
            _id: new mongoose.Types.ObjectId(), generationId, ...PARTITION, grain: "HOURLY", adProduct: "SP", startTime,
            reportHour: Number(startTime.slice(0, 2)),
            dimensions: { campaignId: "111", adGroupId: "22", targetId, placement: "TOP_OF_SEARCH" },
            metrics: { impressions: mongoose.Types.Decimal128.fromString(String(clicks * 10)), clicks: mongoose.Types.Decimal128.fromString(String(clicks)), cost: mongoose.Types.Decimal128.fromString("1.50000000") },
        });
    }
    return generationId;
}

const run = (world, request) => switchSource(
    { ...world, mapping: { report: {} }, sleep: async () => {}, invalidate: async (profile) => { world.invalidated = profile.profileId; } },
    { configId: CONFIG, profileId: 7, adProducts: ["SP"], now: new Date("2026-11-30T23:00:00Z"), ...request },
);
const reportClicks = (models) => models.Hourly.docs.reduce((sum, d) => sum + d.clicks, 0);
const campaignClicks = (models) => models.SP.docs.find((d) => d.campaignId === 111)?.streaming?.clicks;

test("V1 row transfer preserves late traffic and conversions across a crash and rollback", async () => {
    const { models } = makeWorld();
    const original = v1Row("11:00", 6, { streamMessageIds: ["original"], sales: 9, conversionUpdatedAt: new Date("2026-11-30T13:00Z") });
    models.Hourly.docs.push(original);
    models.Shadow.docs.push(v1Row("11:00", 2, { streamMessageIds: ["late"], sales: 4, conversionUpdatedAt: new Date("2026-11-30T12:00Z") }));
    let owner = "V2";
    const ctx = { models, ownership: { ownerOf: async () => owner }, profile: { timezone: "UTC" } };
    const realDelete = models.Hourly.deleteOne.bind(models.Hourly);
    models.Hourly.deleteOne = async () => { throw new Error("crash after merge"); };
    await assert.rejects(moveV1RowsAside(ctx, PARTITION), /crash after merge/);
    assert.equal(models.Shadow.docs[0].clicks, 8);
    assert.equal(models.Hourly.docs[0].v1TransferPending, true);

    const filter = Object.fromEntries(IDENTITY.map((key) => [key, original[key]]));
    const write = (key) => ({ key, filter, set: { marketplaceId: original.marketplaceId }, inc: { clicks: 2 } });
    assert.equal((await applyHourlyTraffic(models.Hourly, [write("while-frozen")])).failedErrors.size, 1);
    assert.equal((await applyHourlyTraffic(models.Shadow, [write("late")])).failedErrors.size, 0);

    models.Hourly.deleteOne = realDelete;
    await moveV1RowsAside(ctx, PARTITION);
    assert.equal(models.Hourly.docs.length, 0);
    assert.equal(models.Shadow.docs[0].clicks, 8);
    assert.equal(models.Shadow.docs[0].sales, 9);

    owner = "V1";
    models.Hourly.docs.push(v1Row("11:00", 3, { streamMessageIds: ["rollback-late"], sales: 12, conversionUpdatedAt: new Date("2026-11-30T14:00Z") }));
    await restoreV1Rows(ctx, PARTITION);
    const restored = models.Hourly.docs[0];
    assert.equal(restored.clicks, 11);
    assert.equal(restored.sales, 12);
    assert.deepEqual(restored.streamMessageIds.sort(), ["late", "original", "rollback-late"]);
    assert.equal(campaignClicks(models), 11);
    assert.equal(models.Shadow.docs.length, 0);
});

test("moving a V1 row retries if a late write changes the destination during the merge", async () => {
    const { models } = makeWorld();
    models.Hourly.docs.push(v1Row("11:00", 6, { streamMessageIds: ["before"] }));
    models.Shadow.docs.push(v1Row("11:00", 2, { streamMessageIds: ["late"] }));
    const update = models.Shadow.updateOne.bind(models.Shadow);
    let wrote = false;
    models.Shadow.updateOne = async (filter, changes) => {
        if (!wrote) {
            wrote = true;
            await update({ _id: filter._id }, { $inc: { clicks: 1, v1WriteRevision: 1 }, $addToSet: { streamMessageIds: "racing" } });
        }
        return update(filter, changes);
    };
    await moveV1RowsAside({ models, profile: { timezone: "UTC" }, ownership: { ownerOf: async () => "V2" } }, PARTITION);
    assert.equal(models.Hourly.docs.length, 0);
    assert.equal(models.Shadow.docs[0].clicks, 9);
    assert.deepEqual(models.Shadow.docs[0].streamMessageIds.sort(), ["before", "late", "racing"]);
});

test("overlapping transfer ledgers preserve both rows for reconciliation", async () => {
    const { models } = makeWorld();
    models.Hourly.docs.push(v1Row("11:00", 6, { streamMessageIds: ["shared", "before"] }));
    models.Shadow.docs.push(v1Row("11:00", 2, { streamMessageIds: ["shared", "late"] }));
    await assert.rejects(moveV1RowsAside({
        models, profile: { timezone: "UTC" }, ownership: { ownerOf: async () => "V2" },
    }, PARTITION), /overlapping traffic message IDs/);
    assert.equal(models.Hourly.docs[0].clicks, 6);
    assert.equal(models.Shadow.docs[0].clicks, 2);
});

test("switching to V2 from an hour: reports read V1 before it and V2 from it, never both", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("10:00", 4), v1Row("11:00", 6), v1Row("12:00", 8));
    publish(models, [["10:00", 40], ["11:00", 7], ["12:00", 9]]);

    const result = await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    assert.deepEqual(result.days, [{ reportDate: DATE, movedAside: 2, written: 2, removed: 0, skipped: 0 }]);

    const byHour = Object.fromEntries(models.Hourly.docs.map((d) => [d.startTime, `${d.source || "V1"}:${d.clicks}`]));
    assert.deepEqual(byHour, { "10:00": "V1:4", "11:00": "AMS_V2:7", "12:00": "AMS_V2:9" });
    assert.deepEqual(models.Shadow.docs.map((d) => d.startTime).sort(), ["11:00", "12:00"]);
    assert.equal(reportClicks(models), 4 + 7 + 9);
    assert.equal(campaignClicks(models), 20, "campaign totals follow the report rows");
    assert.equal(world.invalidated, 7, "the profile's caches were refreshed");

    const v2 = models.Hourly.docs.find((d) => d.startTime === "11:00");
    assert.deepEqual([v2.placement, v2.keywordId, v2.spends, v2.marketplaceId, v2.endTime], ["Top of Search", 1, 1.5, "A1PA6795UKMFR9", "12:00"]);
});

test("running the switch again changes nothing", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("10:00", 4), v1Row("11:00", 6));
    publish(models, [["10:00", 40], ["11:00", 7]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    const snapshot = JSON.stringify([models.Hourly.docs.map((d) => [d.startTime, d.source, d.clicks]), models.Shadow.docs.map((d) => [d.startTime, d.clicks])]);
    // Same ownership again: the revision moves on, the data stays the same.
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    assert.equal(JSON.stringify([models.Hourly.docs.map((d) => [d.startTime, d.source, d.clicks]), models.Shadow.docs.map((d) => [d.startTime, d.clicks])]), snapshot);
});

test("rolling back puts V1's rows back, with V1's applied-message ids, and removes V2's", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("10:00", 4), v1Row("11:00", 6));
    publish(models, [["10:00", 40], ["11:00", 7]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });

    const result = await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V1" });
    assert.deepEqual(result.days, [{ reportDate: DATE, removedV2: 1, restoredV1: 1 }]);
    assert.ok(models.Hourly.docs.every((d) => !d.source));
    assert.equal(models.Shadow.docs.length, 0);
    assert.equal(reportClicks(models), 10);
    assert.equal(campaignClicks(models), 10);
    assert.deepEqual(models.Hourly.docs.find((d) => d.startTime === "11:00").streamMessageIds, ["v1-msg-11:00"]);
});

test("a newer V2 generation updates owned hours and removes records Amazon deleted", async () => {
    const world = makeWorld();
    const { models, ownership } = world;
    models.Hourly.docs.push(v1Row("10:00", 4));
    publish(models, [["11:00", 7, "1"], ["11:00", 3, "2"]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    assert.equal(reportClicks(models), 4 + 7 + 3);

    publish(models, [["11:00", 8, "1"]], 2); // target 2 was deleted, target 1 restated
    const profile = models.Profile.docs[0];
    const result = await materializePartition({ models, ownership, profile, mapping: {} }, PARTITION);
    assert.deepEqual({ written: result.written, removed: result.removed }, { written: 1, removed: 1 });
    assert.equal(reportClicks(models), 4 + 8);
    assert.equal(campaignClicks(models), 12);
    assert.equal(models.Hourly.docs.find((d) => d.startTime === "10:00").source, null, "V1's hour is untouched");
});

test("ownership follows the profile's local time, including half-hour timezones", async () => {
    const world = makeWorld({ timezone: "Asia/Kolkata" });
    const { models } = world;
    models.Hourly.docs.push(v1Row("15:30", 4), v1Row("14:30", 2));
    publish(models, [["15:30", 9], ["14:30", 1]]);
    await run(world, { boundary: new Date("2026-11-30T10:00:00Z"), source: "V2" }); // 10:00 UTC = 15:30 IST
    const byHour = Object.fromEntries(models.Hourly.docs.map((d) => [d.startTime, d.source || "V1"]));
    assert.deepEqual(byHour, { "14:30": "V1", "15:30": "AMS_V2" });
});

test("V2 rows convert to V1's format; ids are stored as V1 stores them and non-numeric ids are refused", () => {
    assert.equal(placementName("REST_OF_SEARCH"), "Rest of Search");
    assert.equal(placementName("DETAIL_PAGE"), "Product Pages");
    assert.equal(placementName(null), "");
    assert.equal(placementName("NEW_PLACEMENT"), "NEW_PLACEMENT");
    assert.equal(placementName("X", { report: { placementValues: { X: "Top of Search" } } }), "Top of Search");
    const row = { startTime: "23:00", adProduct: "SB", dimensions: { campaignId: "9", adGroupId: null, targetId: "5", placement: null }, metrics: {} };
    const { filter, set } = toV1Row(row, { partition: PARTITION, profile: { marketplaceStringId: "M" }, mapping: {}, generationId: null });
    assert.deepEqual([filter.campaignId, filter.adGroupId, filter.keywordId, filter.type, set.endTime, set.clicks], [9, null, 5, "SB", "00:00", 0]);
    const halfHour = toV1Row({ ...row, startTime: "23:30" }, { partition: PARTITION, profile: {}, mapping: {} });
    assert.equal(halfHour.set.endTime, "00:30");
    assert.equal(halfHour.set.isHourlyAggregated, true);
    const big = toV1Row({ ...row, dimensions: { ...row.dimensions, campaignId: "99999999999999999999" } }, { partition: PARTITION, profile: {}, mapping: {} });
    assert.equal(big.filter.campaignId, Number("99999999999999999999"), "same number V1's writer stores");
    assert.throws(() => toV1Row({ ...row, dimensions: { ...row.dimensions, campaignId: "abc" } }, { partition: PARTITION, profile: {}, mapping: {} }), /cannot be stored/);
    assert.throws(() => toV1Row({ ...row, dimensions: { ...row.dimensions, targetId: "1.5" } }, { partition: PARTITION, profile: {}, mapping: {} }), /cannot be stored/);
});

test("days without a published V2 generation are reported before switching", async () => {
    const world = makeWorld();
    publish(world.models, [["10:00", 1]]);
    assert.deepEqual(datesFrom(new Date("2026-11-29T22:00:00Z"), "UTC", new Date("2026-12-01T05:00:00Z")), ["2026-11-29", "2026-11-30", "2026-12-01"]);
    assert.deepEqual(await missingCoverage(world.models, PARTITION, ["2026-11-29", DATE, "2026-12-01"]), ["2026-11-29", "2026-12-01"]);
});

test("a fresh profile cannot switch performance when it has no published V2 hours", async () => {
    const world = makeWorld();
    await assert.rejects(run(world, { boundary: new Date(`${DATE}T11:00:00Z`), source: "V2" }), /No published V2 hourly rows/);
    assert.equal(world.models.SourceOwnership.docs.length, 0);
});

test("a profile with no V1 rows reverts ownership if its only V2 rows disappear during the wait", async () => {
    const world = makeWorld();
    publish(world.models, [["11:00", 8]]);
    await assert.rejects(switchSource({
        ...world, mapping: { report: {} },
        sleep: async () => { publish(world.models, [], 2); },
    }, {
        configId: CONFIG, profileId: 7, adProducts: ["SP"], source: "V2",
        boundary: new Date(`${DATE}T11:00:00Z`), now: new Date(`${DATE}T23:00:00Z`),
    }), /No published V2 hourly rows.*switch was undone/);
    assert.equal(await world.ownership.ownerOf({ configId: CONFIG, profileId: 7, adProduct: "SP", at: new Date(`${DATE}T12:00:00Z`) }), "V1");
});

test("only the caches built from AMS hourly or budget data are cleared for the switched profile", async () => {
    const { invalidateProfileCaches } = require("../../ams-v2/caches.cjs");
    const deleted = [];
    const patterns = await invalidateProfileCaches({ configId: CONFIG, profileId: 7 }, { deletePattern: async (p) => deleted.push(p) });
    assert.deepEqual(deleted, patterns);
    assert.ok(deleted.includes(`time_analytics:7:${CONFIG}:*`));
    assert.ok(deleted.every((p) => p.includes("7")), "every pattern is scoped to the profile");
});

test("a management switch records ownership only and moves no report rows", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7]]);
    const result = await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2", contract: "management" });
    assert.deepEqual(result.days, []);
    assert.equal(models.Hourly.docs[0].source, null);
    assert.equal(models.SourceOwnership.docs[0].metricContract, "management");
    assert.equal(await world.ownership.ownerOf({ configId: CONFIG, profileId: 7, adProduct: "SP", at: new Date("2026-11-30T12:00:00Z") }), "V1", "performance is still V1");
    assert.equal(await world.ownership.ownerOf({ configId: CONFIG, profileId: 7, adProduct: "SP", at: new Date("2026-11-30T12:00:00Z"), contract: "management" }), "V2");
});

test("after a switch the shadow comparison still uses V1's own rows, not the V2 rows in reports", async () => {
    const { loadV1Baseline } = require("../../ams-v2/compare.cjs");
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("10:00", 4), v1Row("11:00", 6), v1Row("12:00", 8));
    publish(models, [["10:00", 40], ["11:00", 7], ["12:00", 9]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });

    const baseline = await loadV1Baseline(models, PARTITION);
    assert.deepEqual(baseline.map((r) => `${r.startTime}:${r.clicks}`).sort(), ["10:00:4", "11:00:6", "12:00:8"]);
});

test("an empty or partial published day does not count as covered for the hours V1 has", async () => {
    const world = makeWorld();
    const { models } = world;
    const now = new Date("2026-11-30T23:00:00Z");
    const check = (adProducts, boundary = new Date("2026-11-30T09:00:00Z")) => missingCoverage(models, PARTITION, [DATE], { adProducts, boundary, timezone: "UTC", now });
    models.Hourly.docs.push(v1Row("08:00", 1), v1Row("10:00", 4), v1Row("11:00", 6), v1Row("10:00", 2, { type: "SB" }), v1Row("22:00", 3));

    publish(models, []); // a generation with zero rows
    assert.deepEqual(await check(["SP", "SB"]), {
        missing: [`${DATE} SB 10:00`, `${DATE} SP 10:00`, `${DATE} SP 11:00`],
        recent: [`${DATE} SP 22:00`],
    }, "08:00 is before the boundary; 22:00 is within the last 3 hours");

    publish(models, [["10:00", 4], ["11:00", 6]]); // SP only
    assert.deepEqual((await check(["SP", "SB"])).missing, [`${DATE} SB 10:00`], "SB has V1 rows but no V2 rows");
    assert.deepEqual((await check(["SP"])).missing, [], "switching SP alone is covered");

    models.Hourly.docs.splice(0, models.Hourly.docs.length);
    assert.deepEqual(await check(["SP", "SB"]), { missing: [], recent: [] }, "nothing to lose when V1 has no rows");
});

test("live mode: an unreadable switch record keeps the report update pending instead of dropping it", async () => {
    const { createService } = require("../../ams-v2/service.cjs");
    const world = makeWorld();
    const { models } = world;
    models.Generation = createFakeModel("amsv2generations");
    models.AccountMapping = createFakeModel("amsv2accountmappings");
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 6]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    publish(models, [["11:00", 7], ["12:00", 9]], 2);
    models.Publication.docs[0].reportsPending = true;

    let ownershipDown = true;
    const realFind = models.SourceOwnership.find.bind(models.SourceOwnership);
    models.SourceOwnership.find = (...args) => {
        if (ownershipDown) return { lean: async () => { throw new Error("ownership store unavailable"); } };
        return realFind(...args);
    };
    let clockNow = new Date("2026-11-30T23:00:00Z");
    const service = createService({
        config: { enabled: true, mode: "live", realms: [], concurrency: 1 },
        models,
        owner: "w",
        clock: () => clockNow,
        mappingFor: () => ({ datasetId: "ads-performance-v1", confirmed: true, report: { campaignId: "campaignId" } }),
    });

    const failed = await service.runOnce({ capture: false, files: false, project: true });
    assert.equal(failed.reportsRetried, 0);
    assert.equal(models.Publication.docs[0].reportsPending, true, "not cleared while ownership is unknown");
    assert.match(models.Publication.docs[0].reportsError, /Cannot read AMS source ownership/);
    assert.equal(models.Hourly.docs.some((d) => d.startTime === "12:00"), false);

    ownershipDown = false;
    assert.equal((await service.runOnce({ capture: false, files: false, project: true })).reportsRetried, 0, "waits before retrying");
    clockNow = new Date(clockNow.getTime() + 11 * 60_000);
    const retried = await service.runOnce({ capture: false, files: false, project: true });
    assert.equal(retried.reportsRetried, 1);
    assert.equal(models.Publication.docs[0].reportsPending, false);
    assert.equal(models.Publication.docs[0].reportsError, null);
    assert.equal(models.Hourly.docs.find((d) => d.startTime === "12:00")?.source, "AMS_V2", "the owed V2 rows are written");
});

test("coverage keeps half-hour local start times: the first switched hour in India is checked", async () => {
    const world = makeWorld({ timezone: "Asia/Kolkata" });
    const { models } = world;
    const now = new Date("2026-11-30T15:00:00Z");
    // 05:00 UTC is 10:30 in India; 04:00 UTC (10:00 would be wrong) is 09:30.
    models.Hourly.docs.push(v1Row("09:30", 2), v1Row("10:30", 4));
    publish(models, [["09:30", 2]]);
    const result = await missingCoverage(models, PARTITION, [DATE], { adProducts: ["SP"], boundary: new Date("2026-11-30T05:00:00Z"), timezone: "Asia/Kolkata", now });
    assert.deepEqual(result, { missing: [`${DATE} SP 10:30`], recent: [] });

    publish(models, [["09:30", 2], ["10:30", 4]]);
    assert.deepEqual((await missingCoverage(models, PARTITION, [DATE], { adProducts: ["SP"], boundary: new Date("2026-11-30T05:00:00Z"), timezone: "Asia/Kolkata", now })).missing, []);
});

test("an id above 2^53 lands on the same report row V1 stored, so the switch leaves no gap", async () => {
    const world = makeWorld();
    const { models } = world;
    const bigTarget = "12345678901234567891"; // V1 stored Number(bigTarget), with lost precision
    models.Hourly.docs.push(v1Row("11:00", 6, { keywordId: Number(bigTarget) }));
    publish(models, [["11:00", 7, bigTarget]]);
    const result = await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    assert.deepEqual(result.days, [{ reportDate: DATE, movedAside: 1, written: 1, removed: 0, skipped: 0 }]);
    assert.equal(models.Hourly.docs.length, 1);
    assert.deepEqual([models.Hourly.docs[0].keywordId, models.Hourly.docs[0].clicks, models.Hourly.docs[0].source], [Number(bigTarget), 7, "AMS_V2"]);
});

test("V2 rows that land on one V1 report row are added together, not overwritten", async () => {
    const world = makeWorld();
    const { models } = world;
    // Two different 20-digit target ids that are the same number once stored like V1 stores them.
    const a = "12345678901234567891";
    const b = "12345678901234567892";
    assert.equal(Number(a), Number(b));
    publish(models, [["11:00", 7, a], ["11:00", 3, b]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    assert.equal(models.Hourly.docs.length, 1);
    assert.equal(models.Hourly.docs[0].clicks, 10);
    assert.equal(models.Hourly.docs[0].impressions, 100);
});

test("a published V2 row that cannot be written in V1's format stops the switch before anything moves", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7, "not-a-number"]]);
    await assert.rejects(
        () => run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" }),
        /cannot be written in V1's report format[\s\S]*Nothing was switched/,
    );
    assert.equal(models.SourceOwnership.docs.length, 0, "no ownership recorded");
    assert.equal(models.Hourly.docs[0].source, null, "V1's row is still in reports");
    assert.equal(models.Shadow.docs.length, 0);

    const forced = await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2", force: true });
    assert.equal(forced.days[0].skipped, 1, "with --force the operator accepts the gap, and the result shows it");
});

test("a generation published during the switch wait is checked before anything moves; the switch is undone", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("11:00", 6), v1Row("12:00", 8));
    publish(models, [["11:00", 7], ["12:00", 9]]);
    const before = { intervals: [] };
    const result = switchSource(
        {
            ...world, mapping: { report: {} }, invalidate: async () => {},
            // During the wait: a V1 writer routes late traffic to the side collection, and a newer
            // generation with an unusable row is published.
            sleep: async () => {
                if (models.Publication.docs[0].generation === 1) {
                    models.Shadow.docs.push(v1Row("12:00", 1, { keywordId: 2 }));
                    publish(models, [["11:00", 7], ["12:00", 9, "not-a-number"]], 2);
                }
            },
        },
        { configId: CONFIG, profileId: 7, adProducts: ["SP"], boundary: new Date("2026-11-30T11:00:00Z"), source: "V2", now: new Date("2026-11-30T23:00:00Z") },
    );
    await assert.rejects(result, /cannot be written in V1's report format[\s\S]*switch was undone/);
    assert.deepEqual(models.SourceOwnership.docs[0].intervals, before.intervals, "earlier ownership is back");
    assert.equal(await world.ownership.ownerOf({ configId: CONFIG, profileId: 7, adProduct: "SP", at: new Date("2026-11-30T12:00:00Z") }), "V1");
    assert.deepEqual(models.Hourly.docs.map((d) => `${d.startTime}:${d.keywordId}:${d.clicks}:${d.source || "V1"}`).sort(),
        ["11:00:1:6:V1", "12:00:1:8:V1", "12:00:2:1:V1"], "V1 rows untouched, and the late V1 row came back from the side collection");
    assert.equal(models.Shadow.docs.length, 0);
});

test("an empty generation published during the wait cannot replace covered V1 hours", async () => {
    const world = makeWorld();
    const { models } = world;
    const boundary = new Date("2026-11-30T11:00:00Z");
    const now = new Date("2026-11-30T23:00:00Z");
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7]]);
    assert.deepEqual(await missingCoverage(models, PARTITION, [DATE], {
        adProducts: ["SP"], boundary, timezone: "UTC", now,
    }), { missing: [], recent: [] });

    await assert.rejects(switchSource({
        ...world,
        sleep: async () => {
            if (models.Publication.docs[0].generation !== 1) return;
            models.Shadow.docs.push(v1Row("12:00", 2, { keywordId: 2 }));
            publish(models, [], 2);
        },
    }, { configId: CONFIG, profileId: 7, adProducts: ["SP"], boundary, source: "V2", now }),
    /V2 coverage is missing for 2 hour\(s\)[\s\S]*switch was undone/);
    assert.deepEqual(models.SourceOwnership.docs[0].intervals, []);
    assert.deepEqual(models.Hourly.docs.map((row) => [row.startTime, row.clicks, row.source]), [
        ["11:00", 6, null],
        ["12:00", 2, null],
    ]);
    assert.equal(models.Shadow.docs.length, 0);
});

test("the switch writes the generation it checked; a newer one is left to the worker", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7]]);
    let published = false;
    // A newer generation is published after the plan, while the day is being written.
    const realFind = models.Hourly.find.bind(models.Hourly);
    models.Hourly.find = (...args) => {
        if (!published && args[0]?.source === "AMS_V2") { published = true; publish(models, [["11:00", 70]], 2); }
        return realFind(...args);
    };
    const result = await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    assert.equal(result.days[0].newerGenerationPending, true);
    assert.equal(models.Hourly.docs[0].clicks, 7, "rows of the checked generation");
    assert.equal(models.Publication.docs[0].reportsPending, true, "the worker writes generation 2 next");
});

test("a strict cutover restores V1 if a recent V1 hour arrives during the writer wait", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7]]);
    let waited = false;
    await assert.rejects(switchSource({
        ...world,
        sleep: async () => {
            if (waited) return;
            waited = true;
            models.Shadow.docs.push(v1Row("12:00", 8));
        },
    }, {
        configId: CONFIG, profileId: 7, adProducts: ["SP"], source: "V2", requireCompleteCoverage: true,
        boundary: new Date("2026-11-30T11:00:00Z"), now: new Date("2026-11-30T13:00:00Z"),
    }), /V2 coverage is missing for 1 hour\(s\)[\s\S]*switch was undone/);
    assert.deepEqual(models.Hourly.docs.map(row => [row.startTime, row.clicks]), [["11:00", 6], ["12:00", 8]]);
    assert.equal(models.Shadow.docs.length, 0);
    assert.deepEqual(models.SourceOwnership.docs[0].intervals, []);
});

test("a switch that loses its operation lease during the wait leaves report rows for recovery", async () => {
    const world = makeWorld();
    const { models } = world;
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7]]);
    let expired = false;
    await assert.rejects(switchSource({
        ...world,
        sleep: async () => { expired = true; },
        assertActivationLease: async () => {
            if (expired) throw new Error("Profile lease expired");
        },
    }, {
        configId: CONFIG, profileId: 7, adProducts: ["SP"], source: "V2",
        boundary: new Date("2026-11-30T11:00:00Z"), now: new Date("2026-11-30T13:00:00Z"),
    }), /Profile lease expired/);
    assert.deepEqual(models.Hourly.docs.map(row => [row.startTime, row.clicks]), [["11:00", 6]]);
    assert.equal(models.Shadow.docs.length, 0);
});

test("live worker: a generation with an unusable row writes nothing and stays pending with the error", async () => {
    const { createService } = require("../../ams-v2/service.cjs");
    const world = makeWorld();
    const { models } = world;
    models.Generation = createFakeModel("amsv2generations");
    models.AccountMapping = createFakeModel("amsv2accountmappings");
    models.Hourly.docs.push(v1Row("11:00", 6));
    publish(models, [["11:00", 7]]);
    await run(world, { boundary: new Date("2026-11-30T11:00:00Z"), source: "V2" });
    publish(models, [["11:00", 8], ["12:00", 9, "not-a-number"]], 2);
    models.Publication.docs[0].reportsPending = true;

    const service = createService({
        config: { enabled: true, mode: "live", realms: [], concurrency: 1 },
        models, owner: "w", clock: () => new Date("2026-11-30T23:00:00Z"),
        mappingFor: () => ({ datasetId: "ads-performance-v1", confirmed: true, report: { campaignId: "campaignId" } }),
    });
    const pass = await service.runOnce({ capture: false, files: false, project: true });
    assert.equal(pass.reportsRetried, 0);
    const pointer = models.Publication.docs[0];
    assert.equal(pointer.reportsPending, true);
    assert.match(pointer.reportsError, /cannot be written in V1's report format/);
    assert.ok(pointer.reportsRetryAt > new Date("2026-11-30T23:00:00Z"));
    assert.deepEqual(models.Hourly.docs.map((d) => `${d.startTime}:${d.clicks}`), ["11:00:7"], "reports keep their last complete state");
});
