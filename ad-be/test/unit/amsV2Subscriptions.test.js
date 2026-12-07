const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const subs = require("../../ams-v2/subscriptions.cjs");
const { connectProfile } = require("../../ams-v2/connect.cjs");
const { mapAccount, setAllowed, resolveConnectMapping } = require("../../ams-v2/accounts.cjs");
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
        async querySubscriptions(realm, configId, body) { calls.push({ op: "query", configId, body }); return next(); },
        async deleteSubscriptions(realm, configId, body) { calls.push({ op: "delete", configId, body }); return next(); },
    };
    function next() {
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return response;
    }
}

const connectOptions = { realm: REALM, mapping: { advertiserAccountId: ACCOUNT }, configId: CONFIG, profileId: 1 };
const emptyQuery = { status: 200, data: { streamSubscriptions: [] } };

const profile = { profileId: 1, countryCode: "UK", marketplaceStringId: "MARKET-UK" };
const globalAccount = {
    advertiserAccountId: ACCOUNT, isGlobalAccount: true, status: { statusCode: "APPROVED" },
    alternateIds: [{ profileId: "1", region: "EU", countryCode: "GB" }],
};
const accountPage = (advertiserAccounts, nextToken) => ({ status: 200, data: { advertiserAccounts, nextToken } });
const discoverOptions = { realm: REALM, configId: CONFIG, profile, mappings: [] };

test("one click verifies an exact match across pages, stores its marketplace, and subscribes once", async () => {
    const store = makeStore();
    store.AccountMapping.docs.length = 0;
    const responses = [
        accountPage([{ ...globalAccount, alternateIds: [{ dspAdvertiserId: "1" }] }], "page-2"),
        accountPage([globalAccount]),
    ];
    const api = fakeApi([emptyQuery, { status: 207, data: { success: [{ streamSubscriptionId: "sub-new", status: "ACTIVE" }] } }]);
    const requests = [];
    api.queryAdvertiserAccounts = async (realm, configId, body) => {
        requests.push([realm.realm, configId, body]);
        return responses.shift();
    };
    const { status, mapping } = await resolveConnectMapping(store.AccountMapping, api, discoverOptions);
    assert.equal(status, "VERIFIED");
    assert.deepEqual(requests, [["EU", CONFIG, {}], ["EU", CONFIG, { nextToken: "page-2" }]]);
    assert.equal(mapping.marketplaceId, profile.marketplaceStringId);
    assert.equal(mapping.v2Allowed, true);
    const result = await connectProfile(store, api, { ...connectOptions, mapping });
    assert.equal(result.subscription.remoteSubscriptionId, "sub-new");
    assert.equal((await resolveConnectMapping(store.AccountMapping, api, { ...discoverOptions, mappings: [mapping] })).status, "VERIFIED");
    assert.equal((await connectProfile(store, api, { ...connectOptions, mapping })).status, "EXISTS");
    assert.equal(requests.length, 2);
    assert.equal(store.Subscription.docs.length, 1);
});

test("discovery leaves no mapping for ambiguous, mismatching, or inaccessible Amazon accounts", async () => {
    for (const [response, expected] of [
        [accountPage([globalAccount, { ...globalAccount, advertiserAccountId: "amzn1.ads-account.g.other" }]), "AMBIGUOUS_ACCOUNT"],
        [accountPage([{ ...globalAccount, alternateIds: [{ profileId: "1", region: "NA", countryCode: "US" }] }]), "NO_MATCH"],
        [accountPage([{ ...globalAccount, status: { statusCode: "ARCHIVED" } }]), "NO_MATCH"],
        [accountPage([{ ...globalAccount, isGlobalAccount: false }]), "NO_MATCH"],
        [{ status: 403 }, "ADS_ACCESS_REQUIRED"],
    ]) {
        const store = makeStore();
        store.AccountMapping.docs.length = 0;
        const api = { queryAdvertiserAccounts: async () => response };
        assert.equal((await resolveConnectMapping(store.AccountMapping, api, discoverOptions)).status, expected);
        assert.equal(store.AccountMapping.docs.length, 0);
    }
});

test("one click preserves an administrator block found before or during discovery", async () => {
    const { AccountMapping } = makeStore({ allowed: false });
    const blocked = AccountMapping.docs[0];
    const api = { queryAdvertiserAccounts: async () => assert.fail("a known block should stop before discovery") };
    assert.equal((await resolveConnectMapping(AccountMapping, api, { ...discoverOptions, mappings: [blocked] })).status, "MAPPING_REVIEW");
    AccountMapping.docs.length = 0;
    api.queryAdvertiserAccounts = async () => {
        AccountMapping.docs.push({ ...blocked, status: "REVOKED" });
        return accountPage([globalAccount]);
    };
    assert.equal((await resolveConnectMapping(AccountMapping, api, discoverOptions)).status, "MAPPING_REVIEW");
    assert.equal(AccountMapping.docs.length, 1);
    assert.equal(AccountMapping.docs[0].status, "REVOKED");
    assert.equal(AccountMapping.docs[0].v2Allowed, false);
});

test("Connect V2 uses the scoped account and a repeat click does not call Amazon", async () => {
    const store = makeStore();
    const api = fakeApi([emptyQuery, { status: 207, data: { success: [{ streamSubscriptionId: "sub-new", status: "ACTIVE" }] } }]);
    const result = await connectProfile(store, api, connectOptions);
    assert.equal(result.status, "CREATED");
    assert.deepEqual(api.calls[0], { op: "query", configId: CONFIG, body: { accessRequestedAccounts: [{ advertiserAccountId: ACCOUNT }] } });
    assert.equal((await connectProfile(store, api, connectOptions)).status, "EXISTS");
    assert.deepEqual(api.calls.map((call) => call.op), ["query", "create"]);
});

test("Connect V2 adopts an active remote match from a later query page", async () => {
    const remote = { streamSubscriptionId: "sub-existing", status: "ACTIVE", ...subs.createRequestBody({
        advertiserAccountId: ACCOUNT, realm: REALM,
    }).streamSubscriptions[0] };
    const api = fakeApi([
        { status: 200, data: { streamSubscriptions: [remote].map((item) => ({ ...item, advertiserAccountId: "other-account" })), nextToken: "page-2" } },
        { status: 200, data: { streamSubscriptions: [remote] } },
    ]);
    const result = await connectProfile(makeStore(), api, connectOptions);
    assert.equal(result.status, "ADOPTED");
    assert.equal(result.subscription.remoteSubscriptionId, "sub-existing");
    assert.equal(result.subscription.remoteStatus, "ACTIVE");
    assert.equal(api.calls[1].body.nextToken, "page-2");
    assert.deepEqual(api.calls.map((call) => call.op), ["query", "query"]);
});

test("Connect V2 does not create after an incomplete query or with another profile's mapping", async () => {
    const failedQuery = fakeApi([{ status: 401, data: {} }]);
    await assert.rejects(connectProfile(makeStore(), failedQuery, connectOptions), /HTTP 401/);
    assert.equal(failedQuery.calls.length, 1);

    const wrongProfile = fakeApi([emptyQuery]);
    await assert.rejects(connectProfile(makeStore(), wrongProfile, { ...connectOptions, profileId: 2 }), /no ACTIVE, V2-allowed mapping/);
    assert.equal(wrongProfile.calls.length, 1);
});

test("Connect V2 does not retry an ambiguous create", async () => {
    const store = makeStore();
    const api = fakeApi([emptyQuery, new Error("timeout")]);
    assert.equal((await connectProfile(store, api, connectOptions)).status, "UNKNOWN");
    const second = await connectProfile(store, api, connectOptions);
    assert.equal(second.subscription.localState, "CREATE_UNKNOWN");
    assert.deepEqual(api.calls.map((call) => call.op), ["query", "create"]);
});

test("simultaneous Connect V2 requests only create one subscription", async () => {
    const store = makeStore();
    const api = fakeApi([
        emptyQuery, emptyQuery,
        { status: 207, data: { success: [{ streamSubscriptionId: "sub-new", status: "ACTIVE" }] } },
    ]);
    const results = await Promise.all([
        connectProfile(store, api, connectOptions), connectProfile(store, api, connectOptions),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["CREATED", "EXISTS"]);
    assert.equal(store.Subscription.docs.length, 1);
    assert.equal(api.calls.filter((call) => call.op === "create").length, 1);
});

test("Connect V2 asks for review instead of replacing a suspended remote subscription", async () => {
    const remote = {
        streamSubscriptionId: "sub-suspended", status: "SUSPENDED",
        ...subs.createRequestBody({ advertiserAccountId: ACCOUNT, realm: REALM }).streamSubscriptions[0],
    };
    const store = makeStore();
    const api = fakeApi([{ status: 200, data: { streamSubscriptions: [remote] } }]);
    assert.equal((await connectProfile(store, api, connectOptions)).status, "NEEDS_REVIEW");
    assert.deepEqual(api.calls.map((call) => call.op), ["query"]);
    assert.equal(store.Subscription.docs.length, 0);
});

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
        { status: 200, data: { nextToken: "second-page", streamSubscriptions: [{ streamSubscriptionId: "wrong-queue", status: "ACTIVE",
            configuration: { dataset: { datasetId: "ads-performance-v1" } },
            destination: { s3Destination: { bucketArn: REALM.bucketArn, notification: { queueArn: "other-queue" } } },
        }] } },
        { status: 200, data: { streamSubscriptions: [{ streamSubscriptionId: "sub-9", status: "ACTIVE",
            configuration: { dataset: { datasetId: "ads-performance-v1" } },
            destination: { s3Destination: { bucketArn: REALM.bucketArn, notification: { queueArn: REALM.queueArn } } },
        }] } },
    ]);
    const result = await subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT });
    assert.equal(result.status, "UNKNOWN");
    assert.equal(result.subscription.localState, "CREATE_UNKNOWN");
    await assert.rejects(subs.createSubscription(store, api, { realm: REALM, advertiserAccountId: ACCOUNT }), /reconcile first/);

    const report = await subs.reconcile(store, api, { realm: REALM });
    assert.equal(report[0].found, true);
    assert.deepEqual(api.calls.slice(1).map(call => call.body), [
        { accessRequestedAccounts: [{ advertiserAccountId: ACCOUNT }] },
        { accessRequestedAccounts: [{ advertiserAccountId: ACCOUNT }], nextToken: "second-page" },
    ]);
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
    const api = fakeApi([
        { status: 200, data: { items: [{ streamSubscriptionId: "sub-1", status: "ARCHIVED" }] } },
        emptyQuery,
    ]);
    const report = await subs.reconcile(store, api, { realm: REALM });
    assert.deepEqual(report.map((r) => r.found), [true, false]);
    assert.deepEqual(api.calls.map(call => call.body.accessRequestedAccounts), [
        [{ advertiserAccountId: ACCOUNT }], [{ advertiserAccountId: "amzn1.ads-account.g.other" }],
    ]);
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
