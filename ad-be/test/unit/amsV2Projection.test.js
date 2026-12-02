const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const { applyFacts } = require("../../ams-v2/factStore.cjs");
const gen = require("../../ams-v2/generations.cjs");
const { createProjection, projectOnce, retryPendingReports } = require("../../ams-v2/projection.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const MAPPING = {
    datasetId: "ads-performance-v1",
    confirmed: true,
    fields: { version: "streamBatch.version", advertiserAccountId: "advertiserAccountId", hourStart: "timeWindowStart", currency: "currencyCode" },
    report: {
        campaignId: "campaignId", adGroupId: "adGroupId", targetId: "targetId", placement: "placement",
        impressions: "impressions", clicks: "clicks", cost: "cost", sales: "sales", purchases: "purchases", units: null,
    },
};

const CONFIG = new mongoose.Types.ObjectId();
const PARTITION = { configId: CONFIG, profileId: 1, reportDate: "2026-11-30" };

function fact({ campaignId = "111", targetId = "1", placement = "TOP", hour = 10, adProduct = "SP", cost = "1.10000000", clicks = "1", version = "1", tombstone = false }) {
    return {
        ...PARTITION,
        datasetId: "ads-performance-v1",
        advertiserAccountId: "amzn1.ads-account.g.x",
        dimensions: { campaignId, adGroupId: "22", targetId, placement, timeWindowStart: `2026-11-30T${String(hour ?? 0).padStart(2, "0")}:00:00.000Z`, currencyCode: "EUR" },
        version,
        metrics: tombstone
            ? { impressions: null, clicks: null, cost: null, sales: null, purchases: null }
            : { impressions: "10", clicks, cost, sales: "9999999999.99999999", purchases: "1" },
        reportHour: hour,
        reportStartTime: hour === null ? null : `${String(hour).padStart(2, "0")}:00`,
        adProduct,
    };
}

const asText = (rows) => rows.map((r) => ({ ...r, metrics: Object.fromEntries(Object.entries(r.metrics).map(([k, v]) => [k, v === null ? null : v.toString()])) }));

test("facts are summed exactly into hourly and daily rows", () => {
    const project = createProjection(MAPPING);
    const stored = [
        fact({ targetId: "1", cost: "0.10000000" }),
        fact({ targetId: "1", placement: "REST", cost: "0.20000000" }),
        fact({ targetId: "2", hour: 11, cost: "9999999999.99999999" }),
    ].map((f) => ({ ...f, tombstone: false }));
    const rows = asText(project(stored));
    const hourly = rows.filter((r) => r.grain === "HOURLY");
    const daily = rows.filter((r) => r.grain === "DAILY");
    assert.equal(hourly.length, 3, "target and placement stay separate");
    assert.equal(daily.length, 1);
    assert.equal(daily[0].metrics.cost, "10000000000.29999999");
    assert.equal(daily[0].metrics.sales, "29999999999.99999997");
    assert.equal(daily[0].metrics.clicks, "3");
    assert.equal(daily[0].currency, "EUR");
    assert.ok(!("units" in daily[0].metrics), "a report metric without a column is left out, not zero");
    const eleven = hourly.find((r) => r.reportHour === 11);
    assert.deepEqual([eleven.startTime, eleven.dimensions.targetId, eleven.dimensions.placement], ["11:00", "2", "TOP"]);
});

test("deleted records, other ad products and other datasets are not in the report rows", () => {
    const project = createProjection(MAPPING);
    const rows = project([
        { ...fact({ targetId: "1" }), tombstone: false },
        { ...fact({ targetId: "2", tombstone: true }), tombstone: true },
        { ...fact({ targetId: "3", adProduct: null }), tombstone: false },
        { ...fact({ targetId: "4" }), tombstone: false, datasetId: "ads-converted-product-v1" },
    ]);
    assert.equal(rows.filter((r) => r.grain === "HOURLY").length, 1);
    assert.equal(rows.find((r) => r.grain === "DAILY").metrics.clicks.toString(), "1");
});

test("daily-only records count in the daily row but create no hourly row", () => {
    const project = createProjection(MAPPING);
    const rows = project([{ ...fact({ hour: 9, clicks: "2" }), tombstone: false }, { ...fact({ hour: null, clicks: "5", targetId: "9" }), tombstone: false }]);
    assert.equal(rows.filter((r) => r.grain === "HOURLY").length, 1);
    assert.equal(rows.find((r) => r.grain === "DAILY").metrics.clicks.toString(), "7");
});

// ---------------------------------------------------------------- projector over the stores

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
function makeStore() {
    return {
        Fact: createFakeModel("amsv2facts", { unique: uniqueOf(models.amsV2Fact) }),
        FactConflict: createFakeModel("amsv2factconflicts", { unique: uniqueOf(models.amsV2FactConflict) }),
        Generation: createFakeModel("amsv2generations", { unique: uniqueOf(models.amsV2Generation) }),
        ReportRow: createFakeModel("amsv2reportrows"),
        Publication: createFakeModel("amsv2publications", { unique: uniqueOf(models.amsV2Publication) }),
    };
}

async function ingest(store, facts) {
    await applyFacts(store, facts);
    await gen.markPartitionsChanged(store.Publication, facts);
}

test("the projector publishes changed days and keeps them current as corrections arrive", async () => {
    const store = makeStore();
    await ingest(store, [fact({ targetId: "1", clicks: "4" }), fact({ targetId: "2", clicks: "6" })]);
    assert.deepEqual(await projectOnce(store, { owner: "p", mappingFor: () => MAPPING }), { rebuilt: 1, busy: 0, superseded: 0, failed: 0 });
    let daily = (await gen.readPublishedRows(store, PARTITION, { grain: "DAILY" })).rows;
    assert.equal(daily[0].metrics.clicks.toString(), "10");

    // Amazon restates target 2 with a newer version; and a duplicate of target 1 arrives.
    await ingest(store, [fact({ targetId: "2", clicks: "1", version: "2" }), fact({ targetId: "1", clicks: "4" })]);
    await projectOnce(store, { owner: "p", mappingFor: () => MAPPING });
    const published = await gen.readPublishedRows(store, PARTITION, { grain: "DAILY" });
    daily = published.rows;
    assert.equal(published.generation, 2);
    assert.equal(daily[0].metrics.clicks.toString(), "5");
    assert.equal((await projectOnce(store, { owner: "p", mappingFor: () => MAPPING })).rebuilt, 0, "nothing left to rebuild");
});

test("without a confirmed mapping the projector waits and the days stay marked", async () => {
    const store = makeStore();
    await ingest(store, [fact({})]);
    const result = await projectOnce(store, { owner: "p", mappingFor: () => ({ ...MAPPING, confirmed: false }) });
    assert.match(result.skipped, /no confirmed mapping/);
    assert.equal(store.Publication.docs[0].dirty, true);
});

test("a failed report update after publishing is retried on the next pass, even with no new facts", async () => {
    const store = makeStore();
    await ingest(store, [fact({ clicks: "4" })]);
    const updated = [];
    let failNext = true;
    const afterPublish = async (partition) => {
        if (failNext) { failNext = false; throw new Error("report collection unavailable"); }
        updated.push(partition.reportDate);
    };

    const first = await projectOnce(store, { owner: "p", mappingFor: () => MAPPING, afterPublish });
    assert.equal(first.failed, 1, "the report update failure is reported");
    const pointer = store.Publication.docs[0];
    assert.equal(pointer.dirty, false, "the day itself was published");
    assert.equal(pointer.reportsPending, true, "the report update is still owed");
    assert.equal((await projectOnce(store, { owner: "p", mappingFor: () => MAPPING, afterPublish })).rebuilt, 0, "no rebuild is needed");

    assert.match(pointer.reportsError, /report collection unavailable/, "the failure is recorded");
    assert.deepEqual(await retryPendingReports(store, { afterPublish, mappingFor: () => MAPPING }), { updated: 0, failed: 0 }, "not retried before its retry time");
    const later = () => new Date(Date.now() + 11 * 60_000);
    assert.deepEqual(await retryPendingReports(store, { afterPublish, mappingFor: () => MAPPING, clock: later }), { updated: 1, failed: 0 });
    assert.deepEqual(updated, [PARTITION.reportDate]);
    assert.equal(store.Publication.docs[0].reportsPending, false);
    assert.equal(store.Publication.docs[0].reportsError, null);
    assert.deepEqual(await retryPendingReports(store, { afterPublish, mappingFor: () => MAPPING, clock: later }), { updated: 0, failed: 0 }, "nothing left");
});

test("a pending mark is kept when a newer generation is published during the report update", async () => {
    const store = makeStore();
    await ingest(store, [fact({ clicks: "4" })]);
    await projectOnce(store, { owner: "p", mappingFor: () => MAPPING });
    store.Publication.docs[0].reportsPending = true;
    const afterPublish = async () => {
        // Another worker publishes generation 2 while this update runs.
        await ingest(store, [fact({ clicks: "5", version: "2" })]);
        await projectOnce(store, { owner: "q", mappingFor: () => MAPPING });
    };
    await retryPendingReports(store, { afterPublish, mappingFor: () => MAPPING });
    assert.equal(store.Publication.docs[0].generation, 2);
    assert.equal(store.Publication.docs[0].reportsPending, true, "generation 2 still needs its report update");
});
