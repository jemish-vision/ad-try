const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const { campaignState, pollProfile, pollAllowedProfiles, waitForRedisReady } = require("../../ams-v2/management.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
const CONFIG = new mongoose.Types.ObjectId();
const PROFILE = { configId: CONFIG, profileId: 10, amazonUrl: "https://advertising-api-eu.amazon.com" };

test("the first management poll waits for Redis readiness and surfaces connection failure", async () => {
    const client = new EventEmitter();
    const ready = waitForRedisReady(client);
    assert.equal(client.listenerCount("ready"), 1);
    client.isReady = true;
    client.emit("ready");
    await ready;
    await waitForRedisReady(client);
    assert.equal(client.listenerCount("ready"), 0);

    const failed = new EventEmitter();
    const waiting = waitForRedisReady(failed);
    failed.emit("error", new Error("unreachable"));
    await assert.rejects(waiting, /Redis was not ready/);
});

function makeStore() {
    return {
        Observation: createFakeModel("amsv2managementobservations", { unique: uniqueOf(models.amsV2ManagementObservation) }),
        AccountMapping: createFakeModel("amsv2accountmappings"),
        Profile: createFakeModel("profiles"),
    };
}

function fetchers(state) {
    return {
        SP: async () => state.sp,
        SB: async () => { if (state.sbError) throw state.sbError; return state.sb || []; },
        SD: async () => state.sd || [],
    };
}

test("SP, SB and SD campaign shapes are read the same way", () => {
    assert.deepEqual(campaignState("SP", { campaignId: 1, state: "enabled", budget: { budget: 25.5, budgetType: "daily" }, name: "A" }),
        { state: "ENABLED", deliveryStatus: null, budget: "25.5", budgetType: "DAILY", name: "A", adProduct: "SP" });
    assert.deepEqual(campaignState("SD", { campaignId: 2, state: "paused", budget: 10, budgetType: "daily", servingStatus: "CAMPAIGN_PAUSED" }),
        { state: "PAUSED", deliveryStatus: "CAMPAIGN_PAUSED", budget: "10", budgetType: "DAILY", name: null, adProduct: "SD" });
});

test("an observation is saved only when a campaign's state or budget changes", async () => {
    const store = makeStore();
    const state = { sp: [{ campaignId: 1, state: "ENABLED", budget: { budget: 20, budgetType: "DAILY" } }, { campaignId: 2, state: "PAUSED", budget: { budget: 5 } }] };
    const t0 = new Date("2026-12-01T00:00:00Z");
    assert.equal((await pollProfile(store, fetchers(state), PROFILE, { now: t0 })).changed, 2);
    assert.equal((await pollProfile(store, fetchers(state), PROFILE, { now: new Date("2026-12-01T01:00:00Z") })).changed, 0);

    state.sp[0] = { ...state.sp[0], budget: { budget: 30, budgetType: "DAILY" } };
    const result = await pollProfile(store, fetchers(state), PROFILE, { now: new Date("2026-12-01T02:00:00Z") });
    assert.equal(result.changed, 1);
    const history = store.Observation.docs.filter((d) => d.entityId === "1").map((d) => d.state.budget);
    assert.deepEqual(history, ["20", "30"]);
    assert.ok(store.Observation.docs.every((d) => d.provenance === "API_POLL" && d.expireAt > t0));
});

test("one ad product failing does not stop the others and is reported", async () => {
    const store = makeStore();
    const state = { sp: [{ campaignId: 1, state: "ENABLED" }], sbError: Object.assign(new Error("throttled"), { response: { status: 429 } }), sd: [{ campaignId: 3, state: "ENABLED" }] };
    const result = await pollProfile(store, fetchers(state), PROFILE);
    assert.deepEqual(result.failedProducts, ["SB"]);
    assert.match(result.errors[0], /HTTP 429/);
    assert.equal(store.Observation.docs.length, 2);
});

test("budget polling keeps Amazon's source time, exact usage, and campaign status on partial failures", async () => {
    const store = makeStore();
    const fetch = fetchers({ sp: [{ campaignId: 1, state: "ENABLED" }, { campaignId: 2, state: "PAUSED" }] });
    let at = new Date("2026-12-01T00:00:00Z");
    let percentage = 100.06;
    fetch.budgetUsage = async (profile, product, ids) => {
        assert.deepEqual([profile, product, ids], [PROFILE, "SP", ["1"]]);
        return { observations: [{ campaignId: "1", percentage, budget: 150, at }], rejected: 0 };
    };
    const poll = async hour => pollProfile(store, fetch, PROFILE, { now: new Date(`2026-12-01T0${hour}:00:00Z`) });
    assert.equal((await poll(1)).changed, 3);
    assert.equal((await poll(2)).changed, 0, "a repeat of the same provider sample is a no-op");
    at = new Date("2026-12-01T02:30:00Z");
    assert.equal((await poll(3)).changed, 1, "a new sample preserves the updated provider time");
    at = new Date("2026-12-01T02:00:00Z");
    percentage = 99.28;
    assert.equal((await poll(4)).changed, 0, "an older percentage cannot replace a newer sample");
    const budgets = store.Observation.docs.filter(row => row.entityType === "BUDGET");
    assert.equal(budgets.length, 2);
    assert.equal(budgets[1].state.budgetUsagePercentage, 100.06);
    assert.equal(budgets[1].sourceUpdatedAt.toISOString(), "2026-12-01T02:30:00.000Z");
    fetch.budgetUsage = async () => ({ observations: [], rejected: 1 });
    assert.deepEqual((await poll(5)).errors, ["SP budget usage missing for 1 campaigns"]);
    assert.equal(store.Observation.docs.filter(row => row.entityType === "CAMPAIGN").length, 2);
});

test("only allowed profiles are polled, and each mapping records when or why polling failed", async () => {
    const store = makeStore();
    const other = new mongoose.Types.ObjectId();
    store.AccountMapping.docs.push(
        { _id: new mongoose.Types.ObjectId(), advertiserAccountId: "a", configId: CONFIG, profileId: 10, status: "ACTIVE", v2Allowed: true },
        { _id: new mongoose.Types.ObjectId(), advertiserAccountId: "b", configId: other, profileId: 20, status: "ACTIVE", v2Allowed: false },
    );
    store.Profile.docs.push({ _id: new mongoose.Types.ObjectId(), ...PROFILE }, { _id: new mongoose.Types.ObjectId(), configId: other, profileId: 20 });
    const now = new Date("2026-12-01T03:00:00Z");
    const summary = await pollAllowedProfiles(store, fetchers({ sp: [{ campaignId: 1, state: "ENABLED" }] }), { now });
    assert.deepEqual(summary, { profiles: 1, changed: 1, failed: 0 });
    assert.equal(store.AccountMapping.docs[0].lastManagementPollAt.toISOString(), now.toISOString());
    assert.equal(store.AccountMapping.docs[1].lastManagementPollAt, undefined);

    const failing = await pollAllowedProfiles(store, fetchers({ sp: [], sbError: new Error("token expired") }), { now });
    assert.equal(failing.failed, 1);
    assert.match(store.AccountMapping.docs[0].lastManagementPollError, /token expired/);
    assert.equal(store.AccountMapping.docs[0].lastManagementPollAt.toISOString(), now.toISOString(), "the last good poll time is kept");
});
