const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const own = require("../../ams-v2/sourceOwnership.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
const makeStore = () => createFakeModel("amsv2sourceownerships", { unique: uniqueOf(models.amsV2SourceOwnership) });

const SCOPE = { configId: new mongoose.Types.ObjectId(), profileId: 10, adProduct: "SP" };
const T = (iso) => new Date(iso);
const pieces = (list) => list.map((p) => `${p.from.toISOString().slice(0, 13)}→${p.to.toISOString().slice(0, 13)} ${p.source}`);

test("without any ownership record every hour is read from V1", async () => {
    const store = makeStore();
    const doc = await own.loadOwnership(store, SCOPE);
    assert.equal(doc, null);
    assert.equal(own.sourceAt(doc, T("2026-12-01T10:30:00Z")), "V1");
    assert.deepEqual(pieces(own.segments(doc, T("2026-12-01T00:00:00Z"), T("2026-12-02T00:00:00Z"))), [
        "2026-12-01T00→2026-12-02T00 V1",
    ]);
});

test("switching to V2 at an hour boundary splits reads cleanly, with no overlap", async () => {
    const store = makeStore();
    const result = await own.setSourceFrom(store, SCOPE, {
        boundary: T("2026-12-01T05:00:00Z"), source: "V2", expectedRevision: 0,
    });
    assert.equal(result.revision, 1);
    const doc = await own.loadOwnership(store, SCOPE);
    assert.equal(own.sourceAt(doc, T("2026-12-01T04:59:59Z")), "V1");
    assert.equal(own.sourceAt(doc, T("2026-12-01T05:00:00Z")), "V2");
    assert.deepEqual(pieces(own.segments(doc, T("2026-12-01T00:00:00Z"), T("2026-12-02T00:00:00Z"))), [
        "2026-12-01T00→2026-12-01T05 V1",
        "2026-12-01T05→2026-12-02T00 V2",
    ]);
});

test("rolling back to V1 later keeps the V2 window that was already owned", async () => {
    const store = makeStore();
    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T05:00:00Z"), source: "V2", expectedRevision: 0 });
    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-03T00:00:00Z"), source: "V1", expectedRevision: 1, note: "rollback test" });
    const doc = await own.loadOwnership(store, SCOPE);
    assert.equal(doc.revision, 2);
    assert.deepEqual(pieces(own.segments(doc, T("2026-12-01T00:00:00Z"), T("2026-12-04T00:00:00Z"))), [
        "2026-12-01T00→2026-12-01T05 V1",
        "2026-12-01T05→2026-12-03T00 V2",
        "2026-12-03T00→2026-12-04T00 V1",
    ]);
});

test("moving the boundary earlier replaces everything after it", async () => {
    const store = makeStore();
    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-02T00:00:00Z"), source: "V2", expectedRevision: 0 });
    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T12:00:00Z"), source: "V1", expectedRevision: 1 });
    const doc = await own.loadOwnership(store, SCOPE);
    assert.equal(own.sourceAt(doc, T("2026-12-05T00:00:00Z")), "V1");
    assert.deepEqual(own.normalizeIntervals(doc.intervals).map((i) => i.source), ["V1"]);
});

test("a change based on an outdated view is refused, never silently merged", async () => {
    const store = makeStore();
    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T05:00:00Z"), source: "V2", expectedRevision: 0 });
    await assert.rejects(
        own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-02T05:00:00Z"), source: "V1", expectedRevision: 0 }),
        own.RevisionConflictError,
    );
    // Two operators creating the first record at once: exactly one wins.
    const fresh = makeStore();
    const results = await Promise.allSettled([
        own.setSourceFrom(fresh, SCOPE, { boundary: T("2026-12-01T05:00:00Z"), source: "V2", expectedRevision: 0 }),
        own.setSourceFrom(fresh, SCOPE, { boundary: T("2026-12-01T06:00:00Z"), source: "V2", expectedRevision: 0 }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(fresh.docs.length, 1);
});

test("each profile and ad product has its own ownership", async () => {
    const store = makeStore();
    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T05:00:00Z"), source: "V2", expectedRevision: 0 });
    assert.equal(await own.loadOwnership(store, { ...SCOPE, adProduct: "SB" }), null);
    assert.equal(await own.loadOwnership(store, { ...SCOPE, profileId: 11 }), null);
});

test("boundaries must be whole hours and sources must be V1 or V2", async () => {
    const store = makeStore();
    await assert.rejects(
        own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T05:30:00Z"), source: "V2", expectedRevision: 0 }),
        /whole UTC hour/,
    );
    await assert.rejects(
        own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T05:00:00Z"), source: "V3", expectedRevision: 0 }),
        /V1 or V2/,
    );
    assert.throws(() => own.normalizeIntervals([
        { from: T("2026-12-01T00:00:00Z"), to: T("2026-12-01T06:00:00Z"), source: "V1" },
        { from: T("2026-12-01T05:00:00Z"), to: null, source: "V2" },
    ]), /overlap/);
    assert.equal(store.docs.length, 0);
});

// ---------------------------------------------------------------- cached lookups for the write paths
const { createOwnershipCache } = require("../../ams-v2/ownershipCache.cjs");

test("the ownership cache answers V1 without any switch, follows switches after its refresh, and never guesses", async () => {
    const store = makeStore();
    let now = 0;
    const cache = createOwnershipCache(store, { ttlMs: 60_000, clock: () => now });
    const ask = (at) => cache.ownerOf({ ...SCOPE, at: T(at) });
    assert.equal(await ask("2026-12-01T10:00:00Z"), "V1");
    assert.equal(await cache.anyV2(), false);

    await own.setSourceFrom(store, SCOPE, { boundary: T("2026-12-01T05:00:00Z"), source: "V2", expectedRevision: 0 });
    assert.equal(await ask("2026-12-01T10:00:00Z"), "V1", "still the cached answer within a minute");
    now += 61_000;
    assert.equal(await ask("2026-12-01T10:00:00Z"), "V2");
    assert.equal(await ask("2026-12-01T04:00:00Z"), "V1");
    assert.equal(await cache.anyV2(), true);
    assert.equal(await cache.ownerOf({ ...SCOPE, adProduct: "SB", at: T("2026-12-01T10:00:00Z") }), "V1");

    // A failed refresh keeps the last known answer...
    let down = false;
    const flaky = { find: (...a) => (down ? { lean: async () => { throw new Error("db down"); } } : store.find(...a)) };
    const known = createOwnershipCache(flaky, { ttlMs: 60_000, clock: () => now });
    assert.equal(await known.ownerOf({ ...SCOPE, at: T("2026-12-01T10:00:00Z") }), "V2");
    down = true;
    now += 61_000;
    assert.equal(await known.ownerOf({ ...SCOPE, at: T("2026-12-01T10:00:00Z") }), "V2");
    // ...but with nothing loaded yet it refuses to answer.
    await assert.rejects(createOwnershipCache(flaky).ownerOf({ ...SCOPE, at: T("2026-12-01T10:00:00Z") }), /Cannot read AMS source ownership/);
});
