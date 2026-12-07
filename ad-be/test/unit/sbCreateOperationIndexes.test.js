/**
 * Sponsored Brands operation record indexes: the required set, the read-only check, operator provisioning, the
 * store's fallback when the app user cannot create indexes, and the operator script's argument handling.
 * No MongoDB: collections are in-memory doubles with the driver's listIndexes/createIndex surface.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ix = require("../../api-server/helpers/sbCreateOperation.indexes");
const { createOperationStore, operationKey } = require("../../api-server/helpers/sbCreateOperation.store");

const ID = { v: 2, key: { _id: 1 }, name: "_id_" };
const OPKEY = { v: 2, key: { opKey: 1 }, name: "opKey_1", unique: true, background: true };
const TTL = { v: 2, key: { createdAt: 1 }, name: "createdAt_1", expireAfterSeconds: 7776000, background: true };

/** A collection double. exists: false makes listIndexes fail as MongoDB does for a missing collection. */
function fakeCollection({ indexes = [ID], exists = true, createFails = null } = {}) {
    const state = { indexes: [...indexes], exists, created: [], listCalls: 0 };
    return {
        state,
        listIndexes() {
            state.listCalls++;
            return {
                toArray: async () => {
                    if (!state.exists) throw Object.assign(new Error("ns does not exist"), { code: 26, codeName: "NamespaceNotFound" });
                    return state.indexes.map((x) => ({ ...x }));
                },
            };
        },
        async createIndex(key, options) {
            const failure = createFails?.(key);
            if (failure) throw failure;
            state.exists = true;
            const name = Object.keys(key).map((k) => `${k}_${key[k]}`).join("_");
            state.created.push({ key, options });
            state.indexes.push({ v: 2, key, name, ...options });
            return name;
        },
    };
}

test("the required indexes are exactly the ones the model declares (unique opKey, 90-day TTL on createdAt)", () => {
    const model = require("../../api-server/models/sbCreateOperation.model");
    assert.equal(model.collection.collectionName, ix.COLLECTION);
    const declared = model.schema.indexes().map(([key, options]) => ({ key, unique: options.unique === true, ttl: options.expireAfterSeconds }));
    const required = ix.REQUIRED_INDEXES.map((r) => ({ key: { ...r.key }, unique: r.options.unique === true, ttl: r.options.expireAfterSeconds }));
    assert.deepEqual(declared, required);
    assert.equal(ix.TTL_SECONDS, 90 * 24 * 60 * 60);
});

test("check: both present passes; missing collection, missing, non-unique, partial, wrong TTL and no TTL are each reported", () => {
    assert.deepEqual(ix.checkIndexes([ID, OPKEY, TTL, { key: { status: 1 }, name: "status_1" }]),
        { ok: true, present: ["opKey unique", "createdAt TTL"], missing: [], conflicting: [] });
    assert.deepEqual(ix.checkIndexes([]).missing, ["opKey unique", "createdAt TTL"]);
    assert.deepEqual(ix.checkIndexes([ID, TTL]).missing, ["opKey unique"]);
    for (const [label, listed, reason] of [
        ["non-unique opKey", [{ ...OPKEY, unique: false }, TTL], "not unique"],
        ["partial unique opKey", [{ ...OPKEY, partialFilterExpression: { status: "running" } }, TTL], "partial or sparse"],
        ["sparse unique opKey", [{ ...OPKEY, sparse: true }, TTL], "partial or sparse"],
        ["TTL of 30 days", [OPKEY, { ...TTL, expireAfterSeconds: 2592000 }], "expireAfterSeconds is 2592000, needs 7776000"],
        ["createdAt without TTL", [OPKEY, { key: { createdAt: 1 }, name: "createdAt_1" }], "expireAfterSeconds is not set, needs 7776000"],
    ]) {
        const r = ix.checkIndexes(listed);
        assert.equal(r.ok, false, label);
        assert.deepEqual(r.conflicting.map((c) => c.reason), [reason], label);
    }
    // A compound index that starts with opKey does not count as the opKey index.
    assert.deepEqual(ix.checkIndexes([{ key: { opKey: 1, status: 1 }, name: "c", unique: true }, TTL]).missing, ["opKey unique"]);
});

test("verify is read-only and treats a missing collection as having no indexes; other list errors are raised", async () => {
    const missing = fakeCollection({ exists: false });
    assert.deepEqual((await ix.verifyIndexes(missing)).missing, ["opKey unique", "createdAt TTL"]);
    assert.equal(missing.state.created.length, 0);
    const denied = fakeCollection();
    denied.listIndexes = () => ({ toArray: async () => { throw Object.assign(new Error("not authorized on db"), { code: 13 }); } });
    await assert.rejects(ix.verifyIndexes(denied), /not authorized/);
});

test("provision: check mode creates nothing; apply creates only what is missing, with the exact options", async () => {
    const coll = fakeCollection({ exists: false });
    const checked = await ix.provisionIndexes(coll);
    assert.deepEqual([checked.ok, checked.applied, coll.state.created.length], [false, false, 0]);

    const applied = await ix.provisionIndexes(coll, { apply: true });
    assert.deepEqual([applied.ok, applied.created, applied.errors], [true, ["opKey unique", "createdAt TTL"], []]);
    assert.deepEqual(coll.state.created, [
        { key: { opKey: 1 }, options: { unique: true } },
        { key: { createdAt: 1 }, options: { expireAfterSeconds: 7776000 } },
    ]);

    const partial = fakeCollection({ indexes: [ID, OPKEY] });
    const r = await ix.provisionIndexes(partial, { apply: true });
    assert.deepEqual([r.ok, r.created, partial.state.created.length], [true, ["createdAt TTL"], 1]);

    const again = await ix.provisionIndexes(partial, { apply: true });
    assert.deepEqual([again.ok, again.applied, partial.state.created.length], [true, false, 1], "already provisioned: nothing created");
});

test("provision never touches a conflicting index: it reports it and creates nothing, not even the other missing index", async () => {
    const coll = fakeCollection({ indexes: [ID, { ...OPKEY, unique: false }] });
    const r = await ix.provisionIndexes(coll, { apply: true });
    assert.deepEqual([r.ok, r.applied, coll.state.created.length], [false, false, 0]);
    assert.deepEqual(r.conflicting.map((c) => [c.label, c.name, c.reason]), [["opKey unique", "opKey_1", "not unique"]]);
    assert.deepEqual(r.missing, ["createdAt TTL"]);
});

test("provision reports a failed create (duplicate opKey records) instead of passing", async () => {
    const coll = fakeCollection({ createFails: (key) => (key.opKey ? Object.assign(new Error("E11000 duplicate key error"), { code: 11000 }) : null) });
    const r = await ix.provisionIndexes(coll, { apply: true });
    assert.equal(r.ok, false);
    assert.deepEqual([r.errors.map((e) => e.label), r.created, r.missing], [["opKey unique"], ["createdAt TTL"], ["opKey unique"]]);
});

// ---- the store: create, or verify when the app user may not create indexes ---------------------------------------

function storeModel({ createIndexes, collection }) {
    const docs = [];
    return {
        docs,
        createIndexes,
        collection,
        findOne: async () => null,
        findOneAndUpdate: async () => null, // nothing to take over: acquire inserts
        create: async (doc) => { docs.push(doc); return doc; },
    };
}
const denied = () => { throw Object.assign(new Error("not authorized on app to execute command { createIndexes: ... }"), { code: 13 }); };
const key = operationKey({ configId: "c1", profileId: "p1", campaignName: "Acme SB 1" });

test("store: when index creation is not allowed but the operator provisioned both indexes, the claim proceeds", async () => {
    const collection = fakeCollection({ indexes: [ID, OPKEY, TTL] });
    const model = storeModel({ createIndexes: async () => denied(), collection });
    const got = await createOperationStore(model).acquire(key, { configId: "c1" });
    assert.deepEqual([got.claimed, model.docs.length, collection.state.created.length], [true, 1, 0]);
});

test("store: when index creation is not allowed and an index is missing or wrong, nothing is claimed (store error)", async () => {
    for (const [label, indexes] of [["no opKey index", [ID, TTL]], ["non-unique opKey", [ID, { ...OPKEY, unique: false }, TTL]], ["no TTL", [ID, OPKEY]]]) {
        const model = storeModel({ createIndexes: async () => denied(), collection: fakeCollection({ indexes }) });
        await assert.rejects(createOperationStore(model).acquire(key), (e) => /not authorized/.test(e.message) && e.indexReport?.ok === false, label);
        assert.equal(model.docs.length, 0, label);
    }
    // Without a collection to read back, the create error stands (the round 5 behaviour).
    const bare = storeModel({ createIndexes: async () => denied() });
    await assert.rejects(createOperationStore(bare).acquire(key), /not authorized/);
    assert.equal(bare.docs.length, 0);
});

test("store: when index creation succeeds the indexes are not read back, and it runs once per process", async () => {
    let creates = 0;
    const collection = fakeCollection({ indexes: [ID] });
    const model = storeModel({ createIndexes: async () => { creates++; }, collection });
    const store = createOperationStore(model);
    await store.acquire(key);
    await store.acquire(operationKey({ configId: "c1", profileId: "p1", campaignName: "Acme SB 2" }));
    assert.deepEqual([creates, collection.state.listCalls], [1, 0]);
});

// ---- the operator script: arguments and configuration, without a database --------------------------------------

const SCRIPT = path.join(__dirname, "../../scripts/sb-create-operations-indexes.js");
function runScript(args, env = {}) {
    const clean = { ...process.env, ...env };
    if (!("SB_OPERATIONS_MONGO_URI" in env)) delete clean.SB_OPERATIONS_MONGO_URI;
    return spawnSync(process.execPath, [SCRIPT, ...args], { env: clean, encoding: "utf8", cwd: path.join(__dirname, "../..") });
}

test("script: no URI, an unknown argument or a malformed URI exit 2 without printing the URI", () => {
    const none = runScript([]);
    assert.equal(none.status, 2);
    assert.match(none.stderr, /SB_OPERATIONS_MONGO_URI/);
    const unknown = runScript(["--drop"], { SB_OPERATIONS_MONGO_URI: "mongodb://127.0.0.1:1/x" });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /Unknown argument: --drop/);
    const secret = "not-a-uri-s3cret";
    const bad = runScript([], { SB_OPERATIONS_MONGO_URI: secret });
    assert.equal(bad.status, 2);
    assert.ok(!bad.stdout.includes(secret) && !bad.stderr.includes(secret), "the URI is never printed");
});
