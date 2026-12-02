const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const subs = require("../../ams-v2/subscriptions.cjs");
const { mapAccount, setAllowed } = require("../../ams-v2/accounts.cjs");
const { createAdsApi, ENDPOINTS } = require("../../ams-v2/adsApi.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const REALM = {
    realm: "EU",
    apiBaseUrl: "https://advertising-api-eu.amazon.com",
    bucketArn: "arn:aws:s3:::advertiseiq-amsv2-eu-123456789012-eu-west-1-data",
    queueArn: "arn:aws:sqs:eu-west-1:123456789012:advertiseiq-amsv2-eu-123456789012-eu-west-1-queue",
};
const ACCOUNT = "amzn1.ads-account.g.abc123";
const CONFIG = new mongoose.Types.ObjectId();

function makeStore({ allowed = true } = {}) {
    const AccountMapping = createFakeModel("amsv2accountmappings", { unique: [["advertiserAccountId", "configId", "profileId"]] });
    const Subscription = createFakeModel("amsv2subscriptions", {
        unique: [{ keys: ["realm", "advertiserAccountId", "datasetId", "destination.bucketArn"], partial: { isCurrent: true } }],
    });
    AccountMapping.docs.push({ _id: new mongoose.Types.ObjectId(), advertiserAccountId: ACCOUNT, realm: "EU", configId: CONFIG, profileId: 1, grantConfigId: CONFIG, status: "ACTIVE", v2Allowed: allowed });
    return { AccountMapping, Subscription };
}

function fakeApi(responses) {
    const calls = [];
    return {
        calls,
        async createSubscriptions(realm, configId, body) { calls.push({ op: "create", configId, body }); return next(); },
        async querySubscriptions(realm, configId) { calls.push({ op: "query", configId }); return next(); },
        async deleteSubscriptions(realm, configId, body) { calls.push({ op: "delete", configId, body }); return next(); },
    };
    function next() {
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return response;
    }
}

test("the create request carries the account in the body and the V2 bucket and queue", () => {
    assert.deepEqual(subs.createRequestBody({ advertiserAccountId: ACCOUNT, realm: REALM }), {
        accessRequestedAccounts: [{ advertiserAccountId: ACCOUNT }],
        streamSubscriptions: [{
            destination: { s3Destination: { bucketArn: REALM.bucketArn, notification: { queueArn: REALM.queueArn } } },
            configuration: { dataset: { datasetId: "ads-performance-v1" } },
        }],
    });
});

test("Amazon's answers are read item by item: created, failed or unknown", () => {
    const created = subs.readCreateResponse({ status: 207, data: { success: [{ index: 0, streamSubscription: { streamSubscriptionId: "sub-1", status: "ACTIVE" } }], error: [] } });
    assert.deepEqual(created, { outcome: "CREATED", remoteSubscriptionId: "sub-1", remoteStatus: "ACTIVE" });
    assert.equal(subs.readCreateResponse({ status: 207, data: { success: [], error: [{ index: 0, errors: [{ code: "ACCESS_DENIED" }] }] } }).outcome, "FAILED");
    assert.equal(subs.readCreateResponse({ status: 400, data: { message: "bad request" } }).outcome, "FAILED");
    assert.equal(subs.readCreateResponse({ status: 503, data: {} }).outcome, "UNKNOWN");
    assert.equal(subs.readCreateResponse({ status: 200, data: {} }).outcome, "UNKNOWN");
});

test("a subscription is created once, with the mapping's own authorization", async () => {
    const store = makeStore();
    const api = fakeApi([{ status: 207, data: { success: [{ streamSubscriptionId: "sub-1", status: "ACTIVE" }] } }]);
    const first = await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT });
    assert.equal(first.status, "CREATED");
    assert.equal(first.subscription.localState, "ACTIVE");
    assert.equal(first.subscription.remoteSubscriptionId, "sub-1");
    assert.equal(String(api.calls[0].configId), String(CONFIG));

    const second = await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT });
    assert.equal(second.status, "EXISTS");
    assert.equal(api.calls.length, 1, "Amazon is not called again");
});

test("an account that is not mapped and allowed cannot be subscribed", async () => {
    await assert.rejects(subs.createSubscription(makeStore({ allowed: false }), fakeApi([]), { realm: REALM, advertiserAccountId: ACCOUNT }), /V2-allowed mapping/);
});

test("a timed-out create is recorded as unknown and blocks a blind retry until reconciled", async () => {
    const store = makeStore();
    const api = fakeApi([
        new Error("socket hang up"),
        { status: 200, data: { streamSubscriptions: [{ streamSubscriptionId: "sub-9", status: "ACTIVE", advertiserAccountId: ACCOUNT, configuration: { dataset: { datasetId: "ads-performance-v1" } } }] } },
    ]);
    const result = await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT });
    assert.equal(result.status, "UNKNOWN");
    assert.equal(result.subscription.localState, "CREATE_UNKNOWN");
    await assert.rejects(subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT }), /reconcile first/);

    const report = await subs.reconcile(store, api, { realm: REALM });
    assert.equal(report[0].found, true);
    assert.equal(store.Subscription.docs[0].localState, "ACTIVE");
    assert.equal(store.Subscription.docs[0].remoteSubscriptionId, "sub-9");
});

test("a refused create is kept as history and a new attempt is possible", async () => {
    const store = makeStore();
    const api = fakeApi([
        { status: 207, data: { error: [{ index: 0, errors: [{ code: "INVALID_DESTINATION" }] }] } },
        { status: 207, data: { success: [{ streamSubscriptionId: "sub-2" }] } },
    ]);
    assert.equal((await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT })).status, "FAILED");
    assert.equal(store.Subscription.docs[0].isCurrent, false);
    assert.match(store.Subscription.docs[0].lastError, /INVALID_DESTINATION/);
    assert.equal((await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT })).status, "CREATED");
    assert.equal(store.Subscription.docs.length, 2);
});

test("reconcile marks subscriptions Amazon archived, and only reports ones it does not list", async () => {
    const store = makeStore();
    store.Subscription.docs.push(
        { _id: new mongoose.Types.ObjectId(), realm: "EU", advertiserAccountId: ACCOUNT, datasetId: "ads-performance-v1", destination: { bucketArn: REALM.bucketArn }, remoteSubscriptionId: "sub-1", localState: "ACTIVE", isCurrent: true, grantConfigId: CONFIG },
        { _id: new mongoose.Types.ObjectId(), realm: "EU", advertiserAccountId: "amzn1.ads-account.g.other", datasetId: "ads-performance-v1", destination: { bucketArn: REALM.bucketArn }, remoteSubscriptionId: "sub-7", localState: "ACTIVE", isCurrent: true, grantConfigId: CONFIG },
    );
    const api = fakeApi([{ status: 200, data: { items: [{ streamSubscriptionId: "sub-1", status: "ARCHIVED" }] } }]);
    const report = await subs.reconcile(store, api, { realm: REALM });
    assert.deepEqual(report.map((r) => r.found), [true, false]);
    assert.equal(store.Subscription.docs[0].localState, "ARCHIVED");
    assert.equal(store.Subscription.docs[1].localState, "ACTIVE", "not listed is reported, not changed");
});

test("archiving asks Amazon to delete by remote id and marks the record", async () => {
    const store = makeStore();
    const id = new mongoose.Types.ObjectId();
    store.Subscription.docs.push({ _id: id, realm: "EU", advertiserAccountId: ACCOUNT, datasetId: "ads-performance-v1", destination: { bucketArn: REALM.bucketArn }, remoteSubscriptionId: "sub-1", localState: "ACTIVE", isCurrent: true, grantConfigId: CONFIG });
    const api = fakeApi([{ status: 207, data: { success: [{ streamSubscriptionId: "sub-1" }] } }]);
    assert.equal((await subs.archiveSubscription(store, api, { realm: REALM, id })).status, "ARCHIVED");
    assert.deepEqual(api.calls[0].body, { streamSubscriptionIds: ["sub-1"] });
    assert.equal(store.Subscription.docs[0].isCurrent, false);
});

test("the API client builds URLs from the realm's host", async () => {
    const sent = [];
    const api = createAdsApi({ send: async (request) => { sent.push(request); return { status: 200, data: {} }; } });
    await api.createSubscriptions(REALM, CONFIG, { a: 1 });
    assert.equal(sent[0].url, `${REALM.apiBaseUrl}${ENDPOINTS.createSubscriptions}`);
    assert.equal(sent[0].configId, CONFIG);
});

// ---------------------------------------------------------------- account mapping

function mappingStore() {
    return {
        AccountMapping: createFakeModel("amsv2accountmappings", { unique: [["advertiserAccountId", "configId", "profileId"]] }),
        Profile: Object.assign(createFakeModel("profiles"), {}),
        Config: createFakeModel("configs"),
    };
}

test("mapping refuses ids that are not Global Accounts and profiles that do not exist", async () => {
    const store = mappingStore();
    store.Config.docs.push({ _id: CONFIG });
    store.Profile.docs.push({ _id: new mongoose.Types.ObjectId(), configId: CONFIG, profileId: 1, countryCode: "DE" });
    await assert.rejects(mapAccount(store, { advertiserAccountId: "ENTITY123", realm: "EU", configId: CONFIG, profileId: 1 }), /not a Global Account/);
    await assert.rejects(mapAccount(store, { advertiserAccountId: ACCOUNT, realm: "EU", configId: CONFIG, profileId: 2 }), /No profile 2/);

    const mapped = await mapAccount(store, { advertiserAccountId: ACCOUNT, realm: "EU", configId: CONFIG, profileId: "1" });
    assert.equal(mapped.v2Allowed, false, "mapping alone does not allow V2");
    assert.equal(mapped.countryCode, "DE");
    await mapAccount(store, { advertiserAccountId: ACCOUNT, realm: "EU", configId: CONFIG, profileId: 1, allow: true });
    assert.equal(store.AccountMapping.docs.length, 1);
    assert.equal(store.AccountMapping.docs[0].v2Allowed, true);
    await mapAccount(store, { advertiserAccountId: ACCOUNT, realm: "EU", configId: CONFIG, profileId: 1, marketplaceId: "A1PA6795UKMFR9" });
    assert.equal(store.AccountMapping.docs[0].v2Allowed, true, "re-mapping keeps the switch");
    assert.equal(await setAllowed(store, { advertiserAccountId: ACCOUNT }, false), 1);
    assert.equal(store.AccountMapping.docs[0].v2Allowed, false);
});

test("an existing Amazon subscription can be recorded in another database without calling Amazon", async () => {
    const store = makeStore();
    const adopted = await subs.adoptSubscription(store, { realm: REALM, advertiserAccountId: ACCOUNT, remoteSubscriptionId: "sub-local" });
    assert.equal(adopted.status, "ADOPTED");
    assert.equal(store.Subscription.docs[0].localState, "ACTIVE");
    assert.equal((await subs.adoptSubscription(store, { realm: REALM, advertiserAccountId: ACCOUNT, remoteSubscriptionId: "sub-local" })).status, "EXISTS");
    await assert.rejects(subs.adoptSubscription(store, { realm: REALM, advertiserAccountId: ACCOUNT, remoteSubscriptionId: "sub-other" }), /already exists/);
    const api = fakeApi([]);
    assert.equal((await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT })).status, "EXISTS");
    assert.equal(api.calls.length, 0);
});

test("archiving is recorded only when Amazon's item result confirms it", async () => {
    const id = new mongoose.Types.ObjectId();
    const setup = () => {
        const store = makeStore();
        store.Subscription.docs.push({ _id: id, realm: "EU", advertiserAccountId: ACCOUNT, datasetId: "ads-performance-v1", destination: { bucketArn: REALM.bucketArn }, remoteSubscriptionId: "sub-1", localState: "ACTIVE", isCurrent: true, grantConfigId: CONFIG });
        return store;
    };
    const forbidden = setup();
    const r1 = await subs.archiveSubscription(forbidden, fakeApi([{ status: 207, data: { success: [], error: [{ index: 0, errors: [{ code: "FORBIDDEN" }] }] } }]), { realm: REALM, id });
    assert.equal(r1.status, "FAILED");
    assert.deepEqual([forbidden.Subscription.docs[0].localState, forbidden.Subscription.docs[0].isCurrent], ["ACTIVE", true]);
    assert.match(forbidden.Subscription.docs[0].lastError, /FORBIDDEN/);

    const silent = setup();
    assert.equal((await subs.archiveSubscription(silent, fakeApi([{ status: 207, data: { success: [] } }]), { realm: REALM, id })).status, "UNKNOWN");
    assert.equal(silent.Subscription.docs[0].localState, "ACTIVE");

    const timeout = setup();
    assert.equal((await subs.archiveSubscription(timeout, fakeApi([new Error("socket hang up")]), { realm: REALM, id })).status, "UNKNOWN");
    assert.equal(timeout.Subscription.docs[0].localState, "ACTIVE");

    const ok = setup();
    assert.equal((await subs.archiveSubscription(ok, fakeApi([{ status: 200, data: {} }]), { realm: REALM, id })).status, "ARCHIVED");
    assert.equal(ok.Subscription.docs[0].isCurrent, false);
});

test("a created id that comes back with error items is kept, with the errors recorded", () => {
    const result = subs.readCreateResponse({ status: 207, data: { success: [{ streamSubscriptionId: "sub-3" }], error: [{ index: 1, errors: [{ code: "THROTTLED" }] }] } });
    assert.equal(result.outcome, "CREATED");
    assert.equal(result.remoteSubscriptionId, "sub-3");
    assert.match(result.error, /THROTTLED/);
});
