const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const keys = require("../../ams-v2/keys.cjs");
const models = require("../../ams-v2/models.cjs");
const fs = require("node:fs");
const path = require("node:path");
const { declaredIndexes, compareIndexes } = require("../../ams-v2/indexPlan.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

// ---------------------------------------------------------------- fact identity

test("a fact's identity covers every dimension and ignores column order", () => {
    const base = { datasetId: "ads-performance-v1", advertiserAccountId: "amzn1.ads-account.g.abc" };
    const a = keys.factKey({ ...base, dimensions: { campaignId: "1", targetId: "7", placement: "TOP" } });
    const b = keys.factKey({ ...base, dimensions: { placement: "TOP", targetId: "7", campaignId: "1" } });
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{64}$/);

    // Same campaign and hour but a different target or placement is a different record.
    assert.notEqual(a, keys.factKey({ ...base, dimensions: { campaignId: "1", targetId: "8", placement: "TOP" } }));
    assert.notEqual(a, keys.factKey({ ...base, dimensions: { campaignId: "1", targetId: "7", placement: "REST" } }));
    // An explicit null dimension is part of the identity, not the same as a missing column.
    assert.notEqual(a, keys.factKey({ ...base, dimensions: { campaignId: "1", targetId: "7", placement: null } }));
    // Tenant and dataset are part of the identity.
    assert.notEqual(a, keys.factKey({ ...base, advertiserAccountId: "amzn1.ads-account.g.other", dimensions: { campaignId: "1", targetId: "7", placement: "TOP" } }));
    assert.notEqual(a, keys.factKey({ ...base, datasetId: "ads-performance-v2", dimensions: { campaignId: "1", targetId: "7", placement: "TOP" } }));
});

test("identity values must be exact: large ids as strings or bigints, never rounded numbers", () => {
    const base = { datasetId: "d", advertiserAccountId: "a" };
    assert.equal(
        keys.factKey({ ...base, dimensions: { campaignId: 123n } }),
        keys.factKey({ ...base, dimensions: { campaignId: "123" } }),
    );
    assert.throws(() => keys.factKey({ ...base, dimensions: { campaignId: 2 ** 60 } }), /safe integer/);
    assert.throws(() => keys.factKey({ ...base, dimensions: { campaignId: 1.5 } }), /safe integer/);
    assert.throws(() => keys.factKey({ ...base, dimensions: [] }), /must be an object/);
});

// ---------------------------------------------------------------- versions

test("64-bit versions keep full precision and compare in numeric order", () => {
    assert.equal(keys.versionKey("18446744073709551615"), "18446744073709551615");
    assert.equal(keys.versionKey(7), "00000000000000000007");
    assert.equal(keys.versionKey(9007199254740993n), "00009007199254740993");
    // Numeric order, not text order: 9 < 10, and values beyond 2^53 still differ by one.
    assert.ok(keys.versionKey("9") < keys.versionKey("10"));
    assert.equal(keys.compareVersions("9007199254740993", "9007199254740992"), 1);
    assert.equal(keys.compareVersions("42", 42n), 0);
});

test("inexact or out-of-range versions are rejected", () => {
    assert.throws(() => keys.versionKey(2 ** 60), /above 2\^53/);
    assert.throws(() => keys.versionKey("18446744073709551616"), /out of range/);
    assert.throws(() => keys.versionKey("-1"), /Invalid stream version/);
    assert.throws(() => keys.versionKey("1.5"), /Invalid stream version/);
    assert.throws(() => keys.versionKey(""), /Invalid stream version/);
});

// ---------------------------------------------------------------- money and metrics

test("money is stored exactly from text; floats are refused", () => {
    const cost = keys.exactDecimal("12345678.12345678");
    assert.ok(cost instanceof mongoose.Types.Decimal128);
    assert.equal(cost.toString(), "12345678.12345678");
    assert.equal(keys.exactDecimal(5).toString(), "5");
    assert.equal(keys.exactDecimal(null), null);
    assert.throws(() => keys.exactDecimal(0.1), /decimal string/);
    assert.throws(() => keys.exactDecimal("1e5"), /not a decimal number/);
});

test("all-null metrics mean the record was deleted", () => {
    const metrics = keys.exactMetrics({ clicks: null, cost: null });
    assert.equal(keys.isTombstone(metrics), true);
    assert.equal(keys.isTombstone(keys.exactMetrics({ clicks: "0", cost: null })), false);
    assert.equal(keys.isTombstone({}), false);
});

test("content hashes tell same-version payloads apart", () => {
    const first = keys.exactMetrics({ clicks: "5", cost: "1.20" });
    const same = keys.exactMetrics({ cost: "1.20", clicks: "5" });
    const other = keys.exactMetrics({ clicks: "6", cost: "1.20" });
    assert.equal(keys.contentHash(first), keys.contentHash(same));
    assert.notEqual(keys.contentHash(first), keys.contentHash(other));
});

// ---------------------------------------------------------------- models and indexes

test("every V2 collection is separate from V1 and every index has a name", () => {
    for (const model of Object.values(models)) {
        assert.match(model.collection.collectionName, /^amsv2/, model.modelName);
        for (const index of declaredIndexes(model)) assert.ok(index.name, `${model.modelName} has an unnamed index`);
    }
});

test("the identities that keep V2 safe to repeat are unique indexes", () => {
    const uniqueKeys = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key).join(","));
    assert.deepEqual(uniqueKeys(models.amsV2Fact), ["configId,profileId,factKey"]);
    assert.deepEqual(uniqueKeys(models.amsV2FactConflict), ["configId,profileId,factKey,version,incomingContentHash"]);
    assert.deepEqual(uniqueKeys(models.amsV2FileTask), ["taskKey"]);
    assert.deepEqual(uniqueKeys(models.amsV2Notification), ["queueArn,sqsMessageId"]);
    assert.deepEqual(uniqueKeys(models.amsV2Publication), ["configId,profileId,reportDate"]);
    assert.deepEqual(uniqueKeys(models.amsV2SourceOwnership), ["configId,profileId,adProduct,metricContract"]);
    assert.deepEqual(uniqueKeys(models.amsV2ManagementObservation), ["configId,profileId,observationKey"]);
    assert.deepEqual(uniqueKeys(models.amsV2Generation), ["configId,profileId,reportDate,generation"]);
    // One current subscription per account + dataset + destination; archived ones are kept.
    const current = declaredIndexes(models.amsV2Subscription).find((i) => i.name === "amsv2_subscription_current");
    assert.deepEqual(current.options.partialFilterExpression, { isCurrent: true });
});

test("retention uses expireAt TTL indexes on the stores that age out", () => {
    for (const name of ["amsV2Notification", "amsV2FileTask", "amsV2Fact", "amsV2FactConflict", "amsV2Generation", "amsV2ReportRow", "amsV2ManagementObservation"]) {
        const ttl = declaredIndexes(models[name]).find((i) => i.options.expireAfterSeconds !== undefined);
        assert.ok(ttl, `${name} has no TTL index`);
        assert.deepEqual(ttl.key, { expireAt: 1 });
        assert.equal(ttl.options.expireAfterSeconds, 0);
    }
    // Ownership and publication pointers must never expire.
    for (const name of ["amsV2SourceOwnership", "amsV2Publication", "amsV2AccountMapping", "amsV2Subscription"]) {
        assert.equal(declaredIndexes(models[name]).some((i) => i.options.expireAfterSeconds !== undefined), false, name);
    }
});

test("the migration reports missing and differently-defined indexes without guessing", () => {
    const declared = declaredIndexes(models.amsV2FileTask);
    const live = [
        { name: "_id_", key: { _id: 1 } },
        { name: "amsv2_task_identity", key: { taskKey: 1 }, unique: true },
        { name: "amsv2_task_ttl", key: { expireAt: 1 }, expireAfterSeconds: 3600 },
    ];
    const byName = Object.fromEntries(compareIndexes(declared, live).map((row) => [row.name, row]));
    assert.equal(byName.amsv2_task_identity.status, "OK");
    assert.equal(byName.amsv2_task_claim.status, "MISSING");
    assert.equal(byName.amsv2_task_ttl.status, "DIFFERENT");
    assert.match(byName.amsv2_task_ttl.problems.join(), /expireAfterSeconds 3600/);
    // A unique index that exists without `unique` is not accepted as OK.
    const notUnique = compareIndexes(declared, [{ name: "amsv2_task_identity", key: { taskKey: 1 } }]);
    assert.equal(notUnique.find((row) => row.name === "amsv2_task_identity").status, "DIFFERENT");
});

test("two configurations connected to the same advertiser each keep their own copy of a record", async () => {
    // A stand-in collection enforcing exactly the unique indexes the fact model declares.
    const unique = declaredIndexes(models.amsV2Fact).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
    const facts = createFakeModel("amsv2facts", { unique });
    const factKey = keys.factKey({
        datasetId: "ads-performance-v1",
        advertiserAccountId: "amzn1.ads-account.g.shared",
        dimensions: { campaignId: "1", targetId: "7" },
    });
    const configA = new mongoose.Types.ObjectId();
    const configB = new mongoose.Types.ObjectId();

    await facts.create({ configId: configA, profileId: 10, factKey, versionKey: keys.versionKey("5") });
    await facts.create({ configId: configB, profileId: 20, factKey, versionKey: keys.versionKey("5") });
    assert.equal(facts.docs.length, 2);

    // The same configuration and profile still cannot hold the record twice.
    await assert.rejects(
        facts.create({ configId: configA, profileId: 10, factKey, versionKey: keys.versionKey("6") }),
        (error) => error.code === 11000,
    );
});

test("the migration dry run switches off automatic collection creation before loading models", () => {
    // Mongoose creates every model's collection when the connection opens unless autoCreate
    // is false; a dry run must not change the database.
    const source = fs.readFileSync(path.resolve(__dirname, "../../scripts/ams-v2-migrate.js"), "utf8");
    const off = source.indexOf('mongoose.set("autoCreate", false)');
    const load = source.indexOf('require("../ams-v2/models.cjs")');
    assert.ok(off > 0 && load > off, "autoCreate must be switched off before the models are required");
    assert.match(source, /mongoose\.connect\(uri, \{[^}]*autoCreate: false/);
    // Collections are only created on the --apply path, through createIndex.
    const applyCheck = source.indexOf("if (!apply)");
    const create = source.indexOf("createIndex(");
    assert.ok(applyCheck > 0 && create > applyCheck);
});
