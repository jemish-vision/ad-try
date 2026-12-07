const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

const guard = require("../../api-server/services/amsV2Guard.service");
const { pollProfile, createAppSinks } = require("../../ams-v2/management.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const CONFIG = new mongoose.Types.ObjectId();
const PROFILE = { configId: CONFIG, profileId: 7, timezone: "Europe/Berlin", amazonUrl: "https://advertising-api-eu.amazon.com" };
const onV2 = (answer, { management = answer } = {}) => ({
    profileHasV2: async () => answer,
    ownerOf: async ({ contract }) => ((contract === "management" ? management : answer) ? "V2" : "V1"),
});

afterEach(() => {
    guard._setForTests();
    delete process.env.AMS_V2_AUTOMATION_ENABLED;
    delete process.env.AMS_V2_CUSTOMER_ALERTS_ENABLED;
});

// ---------------------------------------------------------------- automation and alert guards

test("profiles never switched to V2 keep automation and alerts exactly as before", async () => {
    guard._setForTests({ ownership: onV2(false), connected: true });
    assert.equal(await guard.automationBlockedByV2(PROFILE), false);
    assert.equal(await guard.alertsBlockedByV2(PROFILE), false);
});

test("profiles switched to V2 get automation and alerts only when their switches are on", async () => {
    guard._setForTests({ ownership: onV2(true), connected: true });
    assert.equal(await guard.automationBlockedByV2(PROFILE), true);
    assert.equal(await guard.alertsBlockedByV2(PROFILE), true);
    process.env.AMS_V2_AUTOMATION_ENABLED = "true";
    process.env.AMS_V2_CUSTOMER_ALERTS_ENABLED = "TRUE";
    assert.equal(await guard.automationBlockedByV2(PROFILE), false);
    assert.equal(await guard.alertsBlockedByV2(PROFILE), false);
});

test("when the switch records cannot be read, profiles behave as before (V1) instead of blocking everything", async () => {
    guard._setForTests({ ownership: { profileHasV2: async () => { throw new Error("db down"); } }, connected: true });
    assert.equal(await guard.automationBlockedByV2(PROFILE), false);
    guard._setForTests({ ownership: onV2(true), connected: false });
    assert.equal(await guard.automationBlockedByV2(PROFILE), false, "no database connection: nothing can be switched");
});

test("all four rule families and both AMS alert paths check the V2 guard first", () => {
    const read = (file) => fs.readFileSync(path.resolve(__dirname, "../../api-server", file), "utf8");
    for (const [file, fn] of [
        ["controllers/budgetRules.controller.js", "executeBudgetRulesForProfile"],
        ["controllers/targeting.controller.js", "executeTargetingRulesForProfile"],
        ["controllers/placement.controller.js", "executePlacementRulesForProfile"],
        ["controllers/daypartingstretegy.controller.js", "executeDaypartingRulesForProfile"],
    ]) {
        const source = read(file);
        const start = source.indexOf(`exports.${fn} =`);
        assert.ok(start >= 0, fn);
        assert.match(source.slice(start, start + 400), /automationBlockedByV2\(profile\)[\s\S]*AMS_V2_AUTOMATION_DISABLED/, fn);
    }
    const campaign = read("controllers/campaign.controller.js");
    const monitor = campaign.slice(campaign.indexOf("exports.budgetMonitor ="), campaign.indexOf("exports.budgetMonitor =") + 1200);
    assert.match(monitor, /alertsBlockedByV2\(profile\)/);
});

test("blackout evaluation checks the alert guard before anything else, and accepts an active V2 subscription as a stream", () => {
    // Source check: loading the detector would open the app's Redis connection in this unit test.
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/services/adBlackoutDetector.service.js"), "utf8");
    const evaluate = source.slice(source.indexOf("async function evaluateProfileBlackouts("), source.indexOf("async function evaluateProfileBlackouts(") + 1600);
    assert.match(evaluate, /alertsBlockedByV2[\s\S]*AMS_V2_ALERTS_DISABLED[\s\S]*checkProfileStreamHealth/);
    const health = source.slice(source.indexOf("async function checkProfileStreamHealth("), source.indexOf("async function checkProfileStreamHealth(") + 900);
    assert.match(health, /hasActiveV2Subscription\(configId, profileId\)[\s\S]*NO_ACTIVE_AMS_SUBSCRIPTION/);
});

test("V1's budget-usage handler leaves budget state to V2 but keeps the usage figures once budget tracking is switched", async () => {
    guard._setForTests({ ownership: onV2(false, { management: true }), connected: true });
    assert.equal(await guard.managementOwnedByV2({ configId: CONFIG, profileId: 7, adProduct: "SP", at: new Date() }), true);

    const vm = require("node:vm");
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js"), "utf8");
    const fn = source.slice(source.indexOf("async function updateCampaignBudgetUsage("), source.indexOf("async function updateKeywordsHourlyData("));
    const history = require("../../api-server/services/campaignStatusHistory.service");
    const run = async (ownedByV2) => {
        const updates = [];
        const observed = [];
        const schema = { updateMany: async (q, u) => updates.push({ q, u }) };
        const context = {
            Number, Date, String, moment: require("moment-timezone"),
            normalizeCampaignAdType: history.normalizeCampaignAdType, eventDate: history.eventDate,
            observeCampaignStatus: async (p) => observed.push(p),
            campaignsSchema: schema, sbCampaignsSchema: schema, sdCampaignsSchema: schema,
            require: (name) => (name === "../services/amsV2Guard.service" ? { managementOwnedByV2: async () => ownedByV2 } : require(name)),
        };
        vm.runInNewContext(`${fn};globalThis.run=updateCampaignBudgetUsage;`, context);
        await context.run({ budget: 50, budget_usage_percentage: 80, budget_scope_id: "111", advertising_product_type: "sp", usage_updated_timestamp: "2026-12-01T10:00:00Z" },
            { configId: CONFIG, profileId: 7, timezone: "UTC" });
        return { updates, observed };
    };

    const v2 = await run(true);
    assert.equal(v2.observed.length, 0, "V2 owns the in/out-of-budget history");
    assert.equal(v2.updates.length, 1);
    assert.deepEqual(Object.keys(v2.updates[0].u.$set).sort(), ["budgetTracking.estimatedSpend", "budgetTracking.lastUsagePercentage", "budgetTracking.usageUpdatedAt"]);
    assert.equal(v2.updates[0].u.$set["budgetTracking.lastUsagePercentage"], 80);
    assert.equal(v2.updates[0].q.$and.length, 2, "never over a newer V2 update nor a newer V1 usage message");

    const v1 = await run(false);
    assert.equal(v1.observed.length, 1);
    assert.equal(v1.updates[0].u.$set["budgetTracking.isOutOfBudget"], false);
    assert.equal(v1.updates[0].q.$and.length, 2, "rolling back retains both timestamp checks");
});

// ---------------------------------------------------------------- V2 polling feeds the app's records

function world() {
    const SP = createFakeModel("campaigns");
    SP.docs.push({ _id: new mongoose.Types.ObjectId(), configId: CONFIG, profileId: 7, campaignId: 111, reportDate: "2026-12-01", budgetTracking: { lastUsagePercentage: 40 } });
    const observed = [];
    const store = { Observation: createFakeModel("amsv2managementobservations") };
    return { SP, observed, store };
}

const fetchers = (servingStatus, usage) => ({
    SP: async () => [{ campaignId: 111, state: "ENABLED", budget: { budget: 20, budgetType: "DAILY" }, extendedData: { servingStatus } }],
    SB: async () => [],
    SD: async () => [],
    ...(usage && { budgetUsage: async () => ({ observations: [{ campaignId: "111", budget: 20, ...usage }], rejected: 0 }) }),
});

test("once budget tracking is on V2, polls feed status history and the day's budget tracking", async () => {
    const { SP, observed, store } = world();
    const sinks = createAppSinks({ ownership: onV2(false, { management: true }), campaignModels: { SP }, observe: async (row) => observed.push(row) });
    const t1 = new Date("2026-12-01T10:00:00Z");
    const result = await pollProfile(store, fetchers("CAMPAIGN_OUT_OF_BUDGET", { percentage: 100.06, at: t1 }), PROFILE, { now: t1, sinks });
    assert.equal(result.applied, 1);
    assert.deepEqual(observed.map((o) => `${o.dimension}=${o.value}`), ["STATE=ENABLED", "DELIVERY=CAMPAIGN_OUT_OF_BUDGET", "IN_BUDGET=OUT_OF_BUDGET"]);
    assert.ok(observed.every((o) => o.adType === "SP" && o.campaignId === "111" && o.timestamp === t1));
    assert.deepEqual(SP.docs[0].budgetTracking, { lastUsagePercentage: 100.06, estimatedSpend: 20.01, usageUpdatedAt: t1, isOutOfBudget: true, lastUpdated: t1 });

    const t2 = new Date("2026-12-01T12:00:00Z");
    await pollProfile(store, fetchers("CAMPAIGN_STATUS_ENABLED", { percentage: 99.28, at: t2 }), PROFILE, { now: t2, sinks });
    assert.deepEqual(SP.docs[0].budgetTracking, { lastUsagePercentage: 99.28, estimatedSpend: 19.86, usageUpdatedAt: t2, isOutOfBudget: false, lastUpdated: t2 });

    // An older poll result arriving late does not overwrite a newer one.
    await pollProfile(store, fetchers("CAMPAIGN_OUT_OF_BUDGET", { percentage: 100.06, at: t1 }), PROFILE, { now: t1, sinks });
    assert.equal(SP.docs[0].budgetTracking.isOutOfBudget, false);
    assert.equal(SP.docs[0].budgetTracking.lastUsagePercentage, 99.28);
});

test("while budget tracking is still V1, polls only record their own observations", async () => {
    const { SP, observed, store } = world();
    const sinks = createAppSinks({ ownership: onV2(false), campaignModels: { SP }, observe: async (row) => observed.push(row) });
    const now = new Date("2026-12-01T10:00:00Z");
    const result = await pollProfile(store, fetchers("CAMPAIGN_OUT_OF_BUDGET", { percentage: 100.06, at: now }), PROFILE, { now, sinks });
    assert.equal(result.applied, 0);
    assert.equal(observed.length, 0);
    assert.deepEqual(SP.docs[0].budgetTracking, { lastUsagePercentage: 40 });
    assert.equal(store.Observation.docs.length, 2);
});

test("every V1 hourly writer is wired to route hours owned by V2 to V1's side collection", () => {
    // A V1 writer without this wiring would keep writing V2-owned hours into the report collection.
    const worker = fs.readFileSync(path.resolve(__dirname, "../../ams-worker/index.js"), "utf8");
    const models = worker.slice(worker.indexOf("const models = {"), worker.indexOf("};", worker.indexOf("const models = {")));
    assert.match(models, /hourlyShadow:\s*amsV2Models\.amsV2V1ShadowHourly/);
    assert.match(models, /ownership:\s*ownershipCacheModule\.createOwnershipCache\(amsV2Models\.amsV2SourceOwnership\)/);

    const batch = fs.readFileSync(path.resolve(__dirname, "../../ams-worker/realtimeBatch.cjs"), "utf8");
    assert.match(batch, /owner === "V2" \? models\.hourlyShadow : models\.hourly/);

    const controller = fs.readFileSync(path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js"), "utf8");
    for (const fn of ["async function updateKeywordsHourlyData(", "async function updateConversionData("]) {
        const start = controller.indexOf(fn);
        const body = controller.slice(start, controller.indexOf("\nasync function ", start + fn.length));
        assert.match(body, /hourlyModelFor\(/, fn);
    }
});
