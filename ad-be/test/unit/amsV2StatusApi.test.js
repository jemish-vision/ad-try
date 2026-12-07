const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

const controller = require("../../api-server/controllers/amsV2Status.controller");
const permission = require("../../api-server/models/profileBasedPermission.model");
const models = require("../../ams-v2/models.cjs");

const originalExists = permission.exists;
after(() => { permission.exists = originalExists; });

function response() {
    return { code: null, body: null, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}
const CONFIG = new mongoose.Types.ObjectId().toString();

test("the status endpoint refuses bad input and users without access to the profile", async () => {
    let res = response();
    await controller.getAmsV2Status({ body: { configId: "x", profileId: 7 } }, res);
    assert.equal(res.code, 203);

    permission.exists = async () => null;
    res = response();
    await controller.getAmsV2Status({ body: { configId: CONFIG, profileId: 7 }, user: { _id: "u1" }, role: { roleName: "USER" } }, res);
    assert.equal(res.code, 203);
    assert.match(res.body.message, /permission/);
});

test("demo users get sample data without touching real records", async () => {
    const res = response();
    await controller.getAmsV2Status({ body: { configId: CONFIG, profileId: 99999901 }, isMockTestingUser: true }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.data.mode, "shadow");
    assert.equal(res.body.data.canConnect, false);
    assert.deepEqual(res.body.data.sources.map((s) => s.adProduct), ["SP", "SB", "SD"]);
});

test("Connect V2 requires Settings update access and rejects demo and unauthorized profiles", async () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/routes/config.route.js"), "utf8");
    assert.match(source, /router\.post\("\/amsV2Connect", verifyToken, validateRoutePermission\(SYSTEM_PAGES\.SETTINGS, PAGE_ACTIONS\.UPDATE\)/);

    const body = { configId: CONFIG, profileId: 7 };
    for (const request of [{ isMockTestingUser: true }, { user: { isMockUser: true } }]) {
        const demo = response();
        await controller.connectAmsV2({ body, ...request }, demo);
        assert.equal(demo.code, 203);
        assert.match(demo.body.message, /demo/);
    }

    permission.exists = async () => null;
    const unauthorized = response();
    await controller.connectAmsV2({ body, user: { _id: "u1" }, role: { roleName: "USER" } }, unauthorized);
    assert.equal(unauthorized.code, 203);
    assert.match(unauthorized.body.message, /permission/);
});

test("the FE action requires the configured FE destination and the profile's own approved grant", async (t) => {
    const env = {
        ...process.env,
        AMS_V2_ENABLED: "true",
        AMS_V2_MODE: "live",
        AMS_V2_AUTO_ACTIVATE_ENABLED: "true",
        AMS_V2_REALMS: "FE",
        FE_ROOT_LINK: "https://advertising-api-fe.amazon.com",
        FE_SQS_QUEUE_URL: "",
        FE_SQS_ARN: "",
        AMS_V2_FE_REGION: "us-west-2",
        AMS_V2_FE_BUCKET_ARN: "arn:aws:s3:::amsv2-fe-test",
        AMS_V2_FE_QUEUE_ARN: "arn:aws:sqs:us-west-2:123456789012:amsv2-fe-test",
        AMS_V2_FE_QUEUE_URL: "https://sqs.us-west-2.amazonaws.com/123456789012/amsv2-fe-test",
        AMS_V2_FE_DLQ_URL: "https://sqs.us-west-2.amazonaws.com/123456789012/amsv2-fe-test-dlq",
        AMS_V2_AWS_ACCESS_KEY_ID: "",
        AMS_V2_AWS_SECRET_ACCESS_KEY: "",
    };
    const originalEnv = process.env;
    process.env = env;
    t.after(() => { process.env = originalEnv; });

    const account = { advertiserAccountId: "amzn1.ads-account.g.test", realm: "FE", status: "ACTIVE", v2Allowed: true, grantConfigId: CONFIG };
    const query = (value) => ({ sort() { return this; }, select() { return this; }, async lean() { return value; } });
    let current = [];
    let destinationFilter;
    let mappings = [account];
    let activation = null;
    t.mock.method(models.amsV2AccountMapping, "find", () => query(mappings));
    t.mock.method(models.amsV2Subscription, "find", (filter) => { destinationFilter = filter; return query(current); });
    t.mock.method(models.amsV2Fact, "findOne", () => query(null));
    t.mock.method(models.amsV2Publication, "findOne", () => query(null));
    t.mock.method(models.amsV2SourceOwnership, "find", () => query([]));
    t.mock.method(models.amsV2Activation, "findOne", () => query(activation));

    const scope = { configId: CONFIG, profileId: 7, profile: { amazonUrl: env.FE_ROOT_LINK, countryCode: "JP", marketplaceStringId: "MARKET-JP" } };
    const connected = await controller._buildStatus(scope);
    assert.equal(connected.canConnect, true);
    assert.equal(connected.autoActivationEnabled, true);
    assert.equal(destinationFilter["destination.bucketArn"], env.AMS_V2_FE_BUCKET_ARN);
    assert.ok(connected.sources.every((source) => source.performance === "V1"));
    assert.equal((await controller._buildStatus({ ...scope, profile: { amazonUrl: "https://advertising-api.amazon.com" } })).canConnect, false);

    current = [{ advertiserAccountId: account.advertiserAccountId, datasetId: "ads-performance-v1", localState: "CREATE_PENDING" }];
    assert.equal((await controller._buildStatus(scope)).canConnect, false);
    current[0].localState = "ACTIVE";
    current[0].remoteSubscriptionId = "sub-active";
    assert.equal((await controller._buildStatus(scope)).canConnect, true);
    activation = { state: "ROLLING_BACK", requestedAt: new Date(), updatedAt: new Date() };
    const recovering = await controller._buildStatus(scope);
    assert.equal(recovering.canConnect, false);
    assert.equal(recovering.activation.state, "ACTIVATING");
    activation = null;
    current = [];
    account.grantConfigId = new mongoose.Types.ObjectId();
    assert.equal((await controller._buildStatus(scope)).canConnect, false);
    account.status = "REVOKED";
    assert.match((await controller._buildStatus(scope)).connectUnavailableReason, /administrator review/);

    mappings = [];
    assert.equal((await controller._buildStatus(scope)).canConnect, true, "an unmapped profile can connect directly");
    assert.equal((await controller._buildStatus({ ...scope, profile: { amazonUrl: env.FE_ROOT_LINK } })).canConnect, false);
});

test("the route is read-only, behind login and the Settings view permission", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/routes/config.route.js"), "utf8");
    assert.match(source, /router\.post\("\/amsV2Status", verifyToken, validateRoutePermission\(SYSTEM_PAGES\.SETTINGS, PAGE_ACTIONS\.VIEW_ONLY\)/);
});
