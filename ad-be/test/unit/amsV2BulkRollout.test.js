const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { runBulkRollout } = require("../../ams-v2/bulkRollout.cjs");
const { planRetirement, archivePerformanceSubscriptions } = require("../../ams-v2/retireV1.cjs");
const { createOwnershipCache } = require("../../ams-v2/ownershipCache.cjs");
const { activateNext } = require("../../ams-v2/activation.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const CONFIG = new mongoose.Types.ObjectId();
const NOW = new Date("2026-12-01T13:00:00Z");
const FROM = new Date("2026-12-01T10:00:00Z");
const DATE = "2026-12-01";
const REALM = { realm: "EU", apiBaseUrl: "https://advertising-api-eu.amazon.com", bucketArn: "bucket-a", queueArn: "queue-a" };
const allFeeds = ["sp-traffic", "sp-conversion", "sb-traffic", "budget-usage", "ads-campaign-management-campaigns",
    "ads-campaign-management-adgroups", "ads-campaign-management-targets"];
const IDENTITY = ["configId", "profileId", "reportDate", "campaignId", "adGroupId", "keywordId", "placement", "startTime", "type"];

function world() {
    const models = Object.fromEntries(["AccountMapping", "Subscription", "Activation", "V1Subscription", "SourceOwnership", "Publication", "ReportRow",
        "Shadow", "Hourly", "SP", "SB", "SD", "Profile"].map(name => [name, createFakeModel(name,
        name === "Hourly" ? { unique: [IDENTITY], aggregate: true } : name === "Shadow" ? { unique: [IDENTITY] }
            : name === "Activation" ? { unique: [["configId", "profileId"]] } : {})]));
    const calls = [];
    const locks = [];
    const ctx = {
        models, config: { realms: [REALM] }, mapping: { report: {} }, sleep: async () => {},
        ownership: createOwnershipCache(models.SourceOwnership, { ttlMs: 0 }),
        withProfileLease: async (scope, task) => { locks.push(scope.profileId); return task(async () => {}); },
        archive: args => archivePerformanceSubscriptions({
            V1Subscription: models.V1Subscription,
            getAccessToken: async () => ({ adsClientId: "client", adsAccessToken: "token" }),
            archiveAmsSubscription: async ({ subscriptionId }) => { calls.push(subscriptionId); return { success: true }; },
            checkBeforeArchive: args.checkBeforeArchive,
        }, args),
    };
    function add(profileId, { subscription = {}, withMap = true, withRows = true, gap = false, withSubscription = true } = {}) {
        const scope = { configId: CONFIG, profileId };
        const profile = { ...scope, isActive: true, name: `Profile ${profileId}`, amazonUrl: REALM.apiBaseUrl, timezone: "UTC",
            countryCode: "DE", marketplaceStringId: "MARKET-DE" };
        models.Profile.docs.push(profile);
        const advertiserAccountId = `amzn1.ads-account.g.scope-${profileId}`;
        if (withMap) models.AccountMapping.docs.push({ ...scope, advertiserAccountId, realm: "EU", grantConfigId: CONFIG, status: "ACTIVE", v2Allowed: true });
        if (withSubscription) models.Subscription.docs.push({ _id: new mongoose.Types.ObjectId(), advertiserAccountId, realm: "EU", datasetId: "ads-performance-v1", localState: "ACTIVE",
            remoteStatus: "ACTIVE", isCurrent: true, remoteSubscriptionId: `remote-${profileId}`,
            destination: { bucketArn: REALM.bucketArn, queueArn: REALM.queueArn }, ...subscription });
        const generationId = new mongoose.Types.ObjectId();
        if (withRows) {
            models.Publication.docs.push({ ...scope, reportDate: DATE, generationId, generation: 1 });
            models.ReportRow.docs.push({ ...scope, reportDate: DATE, generationId, grain: "HOURLY", adProduct: "SP", startTime: "10:00",
                dimensions: { campaignId: "111", adGroupId: "22", targetId: "1", placement: "TOP_OF_SEARCH" }, metrics: { clicks: 8 } });
        }
        if (gap) models.Hourly.docs.push({ _id: new mongoose.Types.ObjectId(), ...scope, reportDate: DATE, startTime: "12:00", type: "SP",
            campaignId: 111, adGroupId: 22, keywordId: 1, placement: "Top of Search", source: null, clicks: 5 });
        for (const dataset of allFeeds) models.V1Subscription.docs.push({ _id: new mongoose.Types.ObjectId(), ...scope,
            dataset, status: "ACTIVE", subscriptionId: `${profileId}-${dataset}` });
        return profile;
    }
    function run(profiles, options) {
        return runBulkRollout(ctx, { profiles, boundary: FROM, clock: () => NOW, ...options });
    }
    return { ctx, models, calls, locks, add, run };
}

test("bulk connection preview has no side effects and scopes candidates to active V1 performance", async () => {
    const { ctx, models, calls, locks, add, run } = world();
    ctx.adsApi = () => { throw new Error("Preview must not contact Amazon"); };
    const profiles = [add(1, { withMap: false, withSubscription: false }), add(2, { withRows: false }), add(3), add(4), add(5, {
        subscription: { localState: "CREATE_UNKNOWN", remoteStatus: null, remoteSubscriptionId: null },
    })];
    await models.V1Subscription.deleteMany({ profileId: 4, dataset: { $ne: "budget-usage" } });
    const preview = await run(profiles, { connectMissing: true });
    assert.deepEqual(preview.map(row => row.status), ["needs-connection", "waiting-for-data", "ready", "skipped", "blocked"]);
    assert.deepEqual([models.Activation.docs, models.SourceOwnership.docs, calls, locks], [[], [], [], []]);
    await assert.rejects(run(profiles, { apply: true, connectMissing: true }), /AUTO_ACTIVATE_ENABLED=true/);
});

test("bulk connect discovers, creates or adopts once, then waits safely for a V2 report", async () => {
    const { ctx, models, add, run } = world();
    ctx.config = { ...ctx.config, enabled: true, mode: "live", autoActivateEnabled: true };
    const profiles = [add(1, { withSubscription: false, withMap: false, withRows: false }),
        add(2, { withSubscription: false }), add(3, { withSubscription: false, withRows: false })];
    const created = [];
    let queries = 0;
    const accountOf = body => body.accessRequestedAccounts[0].advertiserAccountId;
    const responseFor = suffix => ({
        streamSubscriptionId: `remote-${suffix}`, status: "ACTIVE", configuration: { dataset: { datasetId: "ads-performance-v1" } },
        destination: { s3Destination: { bucketArn: REALM.bucketArn, notification: { queueArn: REALM.queueArn } } },
    });
    ctx.adsApi = () => ({
        async queryAdvertiserAccounts() {
            return { status: 200, data: { advertiserAccounts: [{ advertiserAccountId: "amzn1.ads-account.g.scope-1",
                isGlobalAccount: true, status: { statusCode: "APPROVED" }, alternateIds: [{ profileId: "1", countryCode: "DE" }] }] } };
        },
        async querySubscriptions(realm, configId, body) {
            queries++;
            return { status: 200, data: { streamSubscriptions: accountOf(body).endsWith("-2") ? [responseFor(2)] : [] } };
        },
        async createSubscriptions(realm, configId, body) {
            const account = accountOf(body);
            created.push(account);
            if (account.endsWith("-3")) throw new Error("Connection reset during Amazon create");
            return { status: 207, data: { success: [responseFor(1)] } };
        },
    });
    const first = await run(profiles, { apply: true, connectMissing: true });
    assert.deepEqual(first.map(row => [row.status, row.connection]), [
        ["activation-queued", "CREATED"], ["switched", "ADOPTED"], ["blocked", "CREATE_UNKNOWN"],
    ]);
    assert.equal(models.SourceOwnership.docs.some(row => row.profileId === 1), false);
    assert.ok(models.V1Subscription.docs.every(row => row.status === "ACTIVE"));
    const again = await run(profiles, { apply: true, connectMissing: true });
    assert.deepEqual(again.map(row => row.status), ["activation-queued", "already-v2", "blocked"]);
    assert.deepEqual(created, ["amzn1.ads-account.g.scope-1", "amzn1.ads-account.g.scope-3"]);
    assert.equal(queries, 3);
    assert.equal(models.Activation.docs.length, 1);
    const pending = models.Activation.docs[0];
    assert.equal(pending.state, "WAITING_FOR_DATA");
    const generationId = new mongoose.Types.ObjectId();
    const scope = { configId: CONFIG, profileId: 1, reportDate: DATE };
    models.Publication.docs.push({ ...scope, generationId, generation: 1 });
    models.ReportRow.docs.push({ ...scope, generationId, grain: "HOURLY", adProduct: "SP", startTime: "13:00",
        dimensions: { campaignId: "111", adGroupId: "22", targetId: "1" }, metrics: { clicks: 8 } });
    const switched = await activateNext({ ...ctx, clock: () => new Date("2026-12-01T14:10:00Z"),
        mappingFor: () => ({ confirmed: true, report: {} }) });
    assert.equal(switched, "ACTIVE");
    assert.ok(models.Hourly.docs.some(row => row.profileId === 1 && row.source === "AMS_V2"));
    assert.ok(models.SourceOwnership.docs.every(row => row.metricContract === "performance"));
    assert.ok(models.V1Subscription.docs.every(row => row.status === "ACTIVE"));
});

test("bulk dry run reports missing profiles and recent V1 hours, and previews retirement without writes", async () => {
    const { models, calls, locks, add, run } = world();
    const profiles = [add(1), add(2, { gap: true }), add(3, { withMap: false }), add(4, { subscription: {
        destination: { bucketArn: REALM.bucketArn, queueArn: "another-queue" },
    } }), add(5, { withRows: false })];
    const result = await run(profiles, { retireNow: true });
    assert.deepEqual(result.map(row => row.status), ["ready", "blocked", "blocked", "blocked", "blocked"]);
    assert.match(result[1].reason, /12:00/);
    assert.match(result[2].reason, /account mapping/);
    assert.match(result[3].reason, /configured destination/);
    assert.match(result[4].reason, /No usable V2/);
    assert.deepEqual(result[0].retirement.verifyAfterSwitch, allFeeds.slice(0, 3));
    assert.deepEqual(result[0].retirement.keep.map(row => row.dataset), allFeeds.slice(3));
    assert.deepEqual(locks, []);
    assert.deepEqual(calls, []);
    assert.deepEqual(models.SourceOwnership.docs, []);
});

test("bulk apply switches ready profiles, handles blocked profiles, and preserves V1 unless retirement is explicit", async () => {
    const { models, calls, locks, add, run } = world();
    const profiles = [add(1), add(2, { gap: true }), add(3)];
    const result = await run(profiles, { apply: true });
    assert.deepEqual(result.map(row => row.status), ["switched", "blocked", "switched"]);
    assert.deepEqual(locks, [1, 3]);
    assert.deepEqual(models.Hourly.docs.filter(row => row.source === "AMS_V2").map(row => row.profileId), [1, 3]);
    assert.equal(models.SourceOwnership.docs.filter(row => row.metricContract === "performance").length, 6);
    assert.ok(models.V1Subscription.docs.every(row => row.status === "ACTIVE"));
    assert.deepEqual(calls, []);
    const repeat = await run(profiles, { apply: true });
    assert.deepEqual(repeat.map(row => row.status), ["already-v2", "blocked", "already-v2"]);
    assert.ok(models.SourceOwnership.docs.every(row => row.revision === 1));
});

test("same-day retirement requires materialization per product and preserves all four V1 management feeds", async () => {
    const { models, calls, add, run } = world();
    const profile = add(1);
    const [result] = await run([profile], { apply: true, retireNow: true });
    assert.equal(result.status, "switched");
    assert.deepEqual(calls, ["1-sp-traffic", "1-sp-conversion"]);
    assert.deepEqual(result.retirement.keep.map(row => row.dataset), allFeeds.slice(2));
    assert.ok(models.V1Subscription.docs.slice(2).every(row => row.status === "ACTIVE"));
    assert.ok(models.SourceOwnership.docs.every(row => row.metricContract === "performance"));
    const [repeat] = await run([profile], { apply: true, retireNow: true });
    assert.equal(repeat.status, "already-v2");
    assert.deepEqual(calls, ["1-sp-traffic", "1-sp-conversion"]);
});

test("same-day retirement preserves a product after new V1 data is written without V2 coverage", async () => {
    const { models, calls, add, run } = world();
    const profile = add(1);
    await run([profile], { apply: true });
    models.Shadow.docs.push({ configId: CONFIG, profileId: profile.profileId, reportDate: DATE, type: "SP", startTime: "12:00" });
    const [result] = await run([profile], { apply: true, retireNow: true });
    assert.deepEqual(calls, []);
    assert.ok(result.status === "failed" || result.retirement.keep.some(row => row.dataset === "sp-traffic"));
    assert.ok(models.V1Subscription.docs.every(row => row.status === "ACTIVE"));
});

test("an earlier preview boundary preserves hours before an existing V2 switch", async () => {
    const { models, add, run } = world();
    const profile = add(1);
    await run([profile], { apply: true });
    models.Hourly.docs.push({ configId: CONFIG, profileId: profile.profileId, reportDate: DATE, type: "SP", startTime: "09:00" });
    const [preview] = await run([profile], { boundary: new Date("2026-12-01T09:00:00Z") });
    assert.equal(preview.status, "already-v2");
    assert.equal(models.Hourly.docs.find(row => row.startTime === "09:00").source, undefined);
});

test("the regular V1 retirement route still enforces its rollback window", () => {
    const doc = { adProduct: "SP", metricContract: "performance", updatedAt: FROM,
        intervals: [{ from: FROM, to: null, source: "V2" }] };
    const subscription = { dataset: "sp-traffic", subscriptionId: "retire-sp" };
    const result = planRetirement([doc], [subscription], NOW);
    assert.equal(result.archivable.length, 0);
    assert.match(result.blocked[0].reason, /14 days/);
});
