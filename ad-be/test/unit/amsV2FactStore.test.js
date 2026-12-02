const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { applyFacts } = require("../../ams-v2/factStore.cjs");
const { declaredIndexes, assertIndexesReady } = require("../../ams-v2/indexPlan.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

// Stand-in collections that enforce exactly the unique indexes the real models declare.
function uniqueOf(model) {
    return declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
}
function makeStore() {
    return {
        Fact: createFakeModel("amsv2facts", { unique: uniqueOf(models.amsV2Fact) }),
        FactConflict: createFakeModel("amsv2factconflicts", { unique: uniqueOf(models.amsV2FactConflict) }),
    };
}

const CONFIG = new mongoose.Types.ObjectId();
const OTHER_CONFIG = new mongoose.Types.ObjectId();

function record(version, metrics = { clicks: "5", cost: "1.25" }, overrides = {}) {
    return {
        configId: CONFIG,
        profileId: 10,
        datasetId: "ads-performance-v1",
        advertiserAccountId: "amzn1.ads-account.g.test",
        dimensions: { campaignId: "111", targetId: "222", placement: "TOP_OF_SEARCH" },
        version,
        metrics,
        reportDate: "2026-11-30",
        reportHour: 10,
        adProduct: "SP",
        ...overrides,
    };
}

const only = (store) => {
    assert.equal(store.Fact.docs.length, 1, "exactly one stored fact");
    return store.Fact.docs[0];
};

test("insert, newer replaces, older is ignored, identical repeat changes nothing", async () => {
    const store = makeStore();
    assert.equal((await applyFacts(store, [record("100")])).applied, 1);
    assert.equal((await applyFacts(store, [record("200", { clicks: "7", cost: "2.50" })])).applied, 1);

    const older = await applyFacts(store, [record("150", { clicks: "1", cost: "0.10" })]);
    assert.deepEqual({ applied: older.applied, stale: older.stale }, { applied: 0, stale: 1 });

    const repeat = await applyFacts(store, [record("200", { clicks: "7", cost: "2.50" })]);
    assert.deepEqual({ applied: repeat.applied, duplicates: repeat.duplicates }, { applied: 0, duplicates: 1 });

    const fact = only(store);
    assert.equal(fact.version, "200");
    assert.equal(fact.metrics.clicks.toString(), "7");
    assert.equal(fact.metrics.cost.toString(), "2.50");
});

test("the same version with different content is recorded as a conflict and nothing changes", async () => {
    const store = makeStore();
    await applyFacts(store, [record("300", { clicks: "4", cost: "1.00" })]);
    const result = await applyFacts(store, [record("300", { clicks: "9", cost: "1.00" })], { sourceTaskKey: "bucket/f.parquet#v1" });
    assert.equal(result.conflicts, 1);
    assert.equal(only(store).metrics.clicks.toString(), "4");
    assert.equal(store.FactConflict.docs.length, 1);
    assert.equal(store.FactConflict.docs[0].sourceTaskKey, "bucket/f.parquet#v1");
    // Seeing the same conflict again does not add a second entry.
    await applyFacts(store, [record("300", { clicks: "9", cost: "1.00" })]);
    assert.equal(store.FactConflict.docs.length, 1);
});

test("any order of delivery converges to the newest version", async () => {
    const deliveries = [
        ["3", "30"], ["1", "10"], ["2", "20"], ["3", "30"], ["1", "10"], ["2", "20"],
    ];
    const orders = [[0, 1, 2], [2, 1, 0], [1, 0, 2, 3, 4, 5], [5, 4, 3, 2, 1, 0], [1, 4, 2, 5, 0, 3]];
    for (const order of orders) {
        const store = makeStore();
        for (const index of order) {
            const [version, clicks] = deliveries[index];
            await applyFacts(store, [record(version, { clicks, cost: "1" })]);
        }
        const fact = only(store);
        assert.equal(fact.version, "3", `order ${order}`);
        assert.equal(fact.metrics.clicks.toString(), "30", `order ${order}`);
    }
});

test("workers racing on the same record end with the newest version", async () => {
    const store = makeStore();
    const versions = ["5", "9", "2", "9", "7", "1"];
    await Promise.all(versions.map((version) => applyFacts(store, [record(version, { clicks: version, cost: "1" })])));
    const fact = only(store);
    assert.equal(fact.version, "9");
    assert.equal(fact.metrics.clicks.toString(), "9");
});

test("versions above 2^53 are compared exactly", async () => {
    const store = makeStore();
    await applyFacts(store, [record("9007199254740993", { clicks: "2", cost: "1" })]);
    const result = await applyFacts(store, [record("9007199254740992", { clicks: "1", cost: "1" })]);
    assert.equal(result.stale, 1);
    assert.equal(only(store).version, "9007199254740993");
    assert.equal(only(store).versionKey, "00009007199254740993");
});

test("a deletion is kept as a tombstone: older data cannot come back, newer data can", async () => {
    const store = makeStore();
    await applyFacts(store, [record("10")]);
    await applyFacts(store, [record("20", { clicks: null, cost: null })]);
    assert.equal(only(store).tombstone, true);

    assert.equal((await applyFacts(store, [record("15")])).stale, 1);
    assert.equal(only(store).tombstone, true);

    await applyFacts(store, [record("30", { clicks: "3", cost: "0.30" })]);
    assert.equal(only(store).tombstone, false);
    assert.equal(only(store).metrics.clicks.toString(), "3");
});

test("two configurations connected to the same advertiser keep separate copies", async () => {
    const store = makeStore();
    await applyFacts(store, [record("100", { clicks: "5", cost: "1" })]);
    await applyFacts(store, [record("50", { clicks: "1", cost: "1" }, { configId: OTHER_CONFIG, profileId: 20 })]);
    assert.equal(store.Fact.docs.length, 2);
    const other = store.Fact.docs.find((doc) => String(doc.configId) === String(OTHER_CONFIG));
    assert.equal(other.version, "50", "an older version for another customer is not 'stale'");
    assert.equal(store.Fact.docs[0].factKey, other.factKey, "same Amazon record identity");
});

test("money and large counts are stored exactly", async () => {
    const store = makeStore();
    await applyFacts(store, [record("1", { cost: "12345678.12345678", impressions: "9007199254740993" })]);
    const fact = only(store);
    assert.ok(fact.metrics.cost instanceof mongoose.Types.Decimal128);
    assert.equal(fact.metrics.cost.toString(), "12345678.12345678");
    assert.equal(fact.metrics.impressions.toString(), "9007199254740993");
    await assert.rejects(applyFacts(store, [record("2", { cost: 0.1 })]), /decimal string/);
});

test("a failed write is reported for retry; the rest is applied and a retry converges", async () => {
    const store = makeStore();
    const batch = [
        record("1", { clicks: "1", cost: "1" }, { dimensions: { campaignId: "1" } }),
        record("1", { clicks: "2", cost: "1" }, { dimensions: { campaignId: "2" } }),
    ];
    store.Fact.injectFault({ method: "bulkOp", opIndex: 1, error: Object.assign(new Error("WriteConflict"), { code: 112 }) });
    const first = await applyFacts(store, batch);
    assert.equal(first.applied, 1);
    assert.equal(first.failed.length, 1);
    assert.equal(store.Fact.docs.length, 1);

    const retry = await applyFacts(store, batch);
    assert.deepEqual({ applied: retry.applied, duplicates: retry.duplicates, failed: retry.failed.length }, { applied: 1, duplicates: 1, failed: 0 });
    assert.equal(store.Fact.docs.length, 2);
});

test("a connection failure is not mistaken for success", async () => {
    const store = makeStore();
    store.Fact.injectFault({ method: "bulkWrite", error: new Error("connection reset") });
    await assert.rejects(applyFacts(store, [record("1")]), /connection reset/);
    assert.equal(store.Fact.docs.length, 0);
    await applyFacts(store, [record("1")]);
    assert.equal(store.Fact.docs.length, 1);
});

test("records with a missing identity part or a bad date are refused before writing", async () => {
    const store = makeStore();
    await assert.rejects(applyFacts(store, [record("1", undefined, { advertiserAccountId: "" })]), /missing advertiserAccountId/);
    await assert.rejects(applyFacts(store, [record("1", undefined, { reportDate: "30/11/2026" })]), /Invalid reportDate/);
    await assert.rejects(applyFacts(store, [record("1", undefined, { reportHour: 24 })]), /Invalid reportHour/);
    assert.equal(store.Fact.docs.length, 0);
});

test("V2 services refuse to start when an index is missing or defined differently", async () => {
    const stub = (name, live) => ({
        schema: models.amsV2Fact.schema,
        collection: { collectionName: name, listIndexes: () => ({ toArray: async () => live }) },
    });
    const declared = declaredIndexes(models.amsV2Fact);
    const complete = declared.map((i) => ({ name: i.name, key: i.key, ...i.options }));
    await assertIndexesReady({ fact: stub("amsv2facts", complete) });

    await assert.rejects(
        assertIndexesReady({ fact: stub("amsv2facts", complete.filter((i) => i.name !== "amsv2_fact_identity")) }),
        /ams-v2-migrate\.js --apply[\s\S]*amsv2facts\.amsv2_fact_identity is MISSING/,
    );
    const oldIdentity = complete.map((i) => (i.name === "amsv2_fact_identity" ? { ...i, key: { factKey: 1 } } : i));
    await assert.rejects(assertIndexesReady({ fact: stub("amsv2facts", oldIdentity) }), /amsv2_fact_identity is DIFFERENT/);
});
