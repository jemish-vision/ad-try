const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { applyFacts } = require("../../ams-v2/factStore.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const gen = require("../../ams-v2/generations.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));

function makeModels() {
    return {
        Fact: createFakeModel("amsv2facts", { unique: uniqueOf(models.amsV2Fact) }),
        FactConflict: createFakeModel("amsv2factconflicts", { unique: uniqueOf(models.amsV2FactConflict) }),
        Generation: createFakeModel("amsv2generations", { unique: uniqueOf(models.amsV2Generation) }),
        ReportRow: createFakeModel("amsv2reportrows"),
        Publication: createFakeModel("amsv2publications", { unique: uniqueOf(models.amsV2Publication) }),
    };
}

// A clock that moves forward one second per call, so every step has a distinct time.
function makeClock(start = Date.parse("2026-12-01T00:00:00Z")) {
    let tick = 0;
    const clock = () => new Date(start + (tick += 1) * 1000);
    clock.jump = (ms) => { tick += Math.ceil(ms / 1000); };
    return clock;
}

const PARTITION = { configId: new mongoose.Types.ObjectId(), profileId: 10, reportDate: "2026-11-30" };

function fact(version, hour, clicks, targetId = "222") {
    return {
        ...PARTITION,
        datasetId: "ads-performance-v1",
        advertiserAccountId: "amzn1.ads-account.g.test",
        dimensions: { campaignId: "111", targetId, hour: String(hour) },
        version,
        metrics: { clicks: String(clicks), cost: "1.00" },
        reportHour: hour,
        adProduct: "SP",
    };
}

// Test projection: one HOURLY row per fact and one DAILY row per campaign.
function project(facts) {
    const hourly = facts.map((f) => ({
        grain: "HOURLY", reportHour: f.reportHour, adProduct: f.adProduct,
        dimensions: { campaignId: f.dimensions.campaignId, targetId: f.dimensions.targetId },
        metrics: { clicks: Number(f.metrics.clicks.toString()) },
    }));
    const daily = new Map();
    for (const row of hourly) daily.set(row.dimensions.campaignId, (daily.get(row.dimensions.campaignId) || 0) + row.metrics.clicks);
    return [
        ...hourly,
        ...[...daily].map(([campaignId, clicks]) => ({ grain: "DAILY", adProduct: "SP", dimensions: { campaignId }, metrics: { clicks } })),
    ];
}

async function storeFacts(m, records, clock) {
    await applyFacts(m, records, { now: clock() });
    await gen.markPartitionsChanged(m.Publication, records, clock());
}

async function dailyClicks(m) {
    const { rows, generation } = await gen.readPublishedRows(m, PARTITION, { grain: "DAILY" });
    return { generation, clicks: rows.reduce((sum, row) => sum + row.metrics.clicks, 0) };
}

const pointer = (m) => m.Publication.docs[0];

test("changed facts are rebuilt into a complete generation and published", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4), fact("1", 10, 6)], clock);
    assert.deepEqual(await gen.findDirtyPartitions(m.Publication), [PARTITION]);

    const result = await gen.rebuildPartition(m, PARTITION, { owner: "builder-1", project, clock });
    assert.deepEqual(result, { status: "PUBLISHED", generation: 1, rows: 3 });
    assert.deepEqual(await dailyClicks(m), { generation: 1, clicks: 10 });
    assert.equal(pointer(m).dirty, false);
    assert.deepEqual(await gen.findDirtyPartitions(m.Publication), []);
    assert.equal(m.Generation.docs[0].state, "PUBLISHED");
    assert.deepEqual(m.Generation.docs[0].rowCounts, { hourly: 2, daily: 1 });
});

test("a newer generation replaces the old one; the old rows expire, readers never mix them", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });
    await storeFacts(m, [fact("2", 9, 7)], clock);
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });

    assert.deepEqual(await dailyClicks(m), { generation: 2, clicks: 7 });
    const [first, second] = m.Generation.docs;
    assert.equal(first.state, "SUPERSEDED");
    assert.ok(first.expireAt instanceof Date);
    assert.equal(second.state, "PUBLISHED");
    assert.ok(m.ReportRow.docs.filter((r) => String(r.generationId) === String(first._id)).every((r) => r.expireAt instanceof Date));
    assert.ok(m.ReportRow.docs.filter((r) => String(r.generationId) === String(second._id)).every((r) => r.expireAt === null));
});

test("a builder that dies while writing rows leaves the previous generation readable", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });

    await storeFacts(m, [fact("2", 9, 9), fact("1", 10, 1)], clock);
    m.ReportRow.injectFault({ method: "insertMany", after: true, error: new Error("process killed") });
    await assert.rejects(gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock, chunkSize: 1 }), /process killed/);

    assert.deepEqual(await dailyClicks(m), { generation: 1, clicks: 4 }, "readers still see the last complete generation");
    assert.equal(m.Generation.docs[1].state, "ABANDONED");
    assert.equal(pointer(m).dirty, true, "the day still needs a rebuild");

    const retry = await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });
    assert.equal(retry.status, "PUBLISHED");
    assert.deepEqual(await dailyClicks(m), { generation: 3, clicks: 10 });
});

test("a crash between completing and publishing is finished by publishing again", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    m.Publication.injectFault({
        method: "updateOne",
        when: (filter) => filter.fence !== undefined,
        error: new Error("process killed"),
    });
    await assert.rejects(gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock }), /process killed/);
    const built = m.Generation.docs[0];
    assert.equal(built.state, "COMPLETE");
    assert.equal(pointer(m).generationId, null, "nothing was published");

    assert.equal((await gen.publishGeneration(m, built._id, { now: clock() })).status, "PUBLISHED");
    assert.equal((await gen.publishGeneration(m, built._id, { now: clock() })).alreadyPublished, true);
    assert.deepEqual(await dailyClicks(m), { generation: 1, clicks: 4 });
});

test("an older generation can never replace a newer published one", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    m.Publication.injectFault({ method: "updateOne", when: (filter) => filter.fence !== undefined, error: new Error("slow publisher") });
    await assert.rejects(gen.rebuildPartition(m, PARTITION, { owner: "slow", project, clock }), /slow publisher/);
    const older = m.Generation.docs[0];

    await storeFacts(m, [fact("2", 9, 8)], clock);
    await gen.rebuildPartition(m, PARTITION, { owner: "fast", project, clock });
    assert.deepEqual(await dailyClicks(m), { generation: 2, clicks: 8 });

    assert.equal((await gen.publishGeneration(m, older._id, { now: clock() })).status, "SUPERSEDED");
    assert.deepEqual(await dailyClicks(m), { generation: 2, clicks: 8 });
});

test("two builders at once: one builds, the other steps aside", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    const results = await Promise.all([
        gen.rebuildPartition(m, PARTITION, { owner: "a", project, clock }),
        gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["BUSY", "PUBLISHED"]);
    assert.equal(m.Generation.docs.length, 1);
    assert.deepEqual(await dailyClicks(m), { generation: 1, clicks: 4 });
});

test("a builder whose lease was taken away stops without publishing", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4), fact("1", 10, 2)], clock);
    const slowProject = async (facts) => {
        clock.jump(10 * 60_000); // the builder stalls past its lease...
        await gen.abandonStaleBuilds(m, clock()); // ...and the sweeper retires it
        return project(facts);
    };
    await assert.rejects(
        gen.rebuildPartition(m, PARTITION, { owner: "stalled", project: slowProject, clock, leaseMs: 60_000 }),
        gen.LeaseLostError,
    );
    assert.equal(m.Generation.docs[0].state, "ABANDONED");
    assert.equal((await gen.readPublishedRows(m, PARTITION)).generation, null);
});

test("facts that change while a build runs trigger another rebuild", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    const racingProject = async (facts) => {
        await storeFacts(m, [fact("2", 9, 5)], clock); // a file lands mid-build
        return project(facts);
    };
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project: racingProject, clock });
    assert.equal(pointer(m).dirty, true, "the published generation may miss the late facts");

    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });
    assert.equal(pointer(m).dirty, false);
    assert.deepEqual(await dailyClicks(m), { generation: 2, clicks: 5 });
});

test("bad rows from the projection abort the build; nothing is published", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    const broken = () => [{ grain: "HOURLY", adProduct: "SP", dimensions: {}, metrics: {} }];
    await assert.rejects(gen.rebuildPartition(m, PARTITION, { owner: "b", project: broken, clock }), /needs reportHour/);
    assert.equal(m.Generation.docs[0].state, "ABANDONED");
    assert.equal((await gen.readPublishedRows(m, PARTITION)).generation, null);
});

test("marking the same day from two writers at once keeps one pointer", async () => {
    const m = makeModels();
    await Promise.all([
        gen.markPartitionsChanged(m.Publication, [PARTITION], new Date("2026-12-01T00:00:01Z")),
        gen.markPartitionsChanged(m.Publication, [PARTITION, PARTITION], new Date("2026-12-01T00:00:02Z")),
    ]);
    assert.equal(m.Publication.docs.length, 1);
    assert.equal(pointer(m).dirty, true);
    assert.equal(pointer(m).factsChangedAt.toISOString(), "2026-12-01T00:00:02.000Z");
});

test("deleted records drop out of the next generation", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4), fact("1", 10, 6, "333")], clock);
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });
    assert.equal((await dailyClicks(m)).clicks, 10);

    const deletion = fact("2", 10, 0, "333");
    deletion.metrics = { clicks: null, cost: null };
    await storeFacts(m, [deletion], clock);
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock });
    assert.equal((await dailyClicks(m)).clicks, 4);
});

test("if finishing a publication fails, the rows readers now use never get an expiry", async () => {
    const m = makeModels();
    const clock = makeClock();
    await storeFacts(m, [fact("1", 9, 4)], clock);
    m.Generation.injectFault({
        method: "updateOne",
        when: (filter, update) => update.$set?.state === "PUBLISHED",
        error: new Error("process killed"),
    });
    await assert.rejects(gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock }), /process killed/);

    const current = pointer(m).generationId;
    assert.ok(current, "the pointer was switched before the failure");
    assert.equal(m.Generation.docs[0].state, "COMPLETE", "not abandoned: it is what readers use");
    assert.ok(m.ReportRow.docs.every((r) => r.expireAt === null), "current rows keep no expiry");
    assert.deepEqual(await dailyClicks(m), { generation: 1, clicks: 4 });

    // Publishing again finishes the job, and repairs rows that an older run had marked to expire.
    m.ReportRow.docs.forEach((r) => { r.expireAt = new Date(); });
    assert.equal((await gen.publishGeneration(m, current, { now: clock() })).alreadyPublished, true);
    assert.equal(m.Generation.docs[0].state, "PUBLISHED");
    assert.ok(m.ReportRow.docs.every((r) => r.expireAt === null));
});

test("a change recorded in the same millisecond as the build start still triggers a rebuild", async () => {
    const m = makeModels();
    const frozen = () => new Date("2026-12-01T00:00:00Z"); // every step sees the same time
    await storeFacts(m, [fact("1", 9, 4)], frozen);
    const racingProject = async (facts) => {
        await storeFacts(m, [fact("2", 9, 5)], frozen); // lands after the facts were read
        return project(facts);
    };
    await gen.rebuildPartition(m, PARTITION, { owner: "b", project: racingProject, clock: frozen });
    assert.equal(pointer(m).dirty, true, "the published generation misses the late change");
    assert.equal(pointer(m).changeRevision, 2);

    await gen.rebuildPartition(m, PARTITION, { owner: "b", project, clock: frozen, leaseMs: 60_000 });
    assert.equal(pointer(m).dirty, false);
    assert.equal((await dailyClicks(m)).clicks, 5);
});
