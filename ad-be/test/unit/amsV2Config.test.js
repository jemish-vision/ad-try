const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadAmsV2Config, awsClientOptions, describeAmsV2Config, AmsV2ConfigError } = require("../../ams-v2/config.cjs");

const ACCOUNT = "123456789012";

function realmEnv(realm, region) {
    const name = `advertiseiq-amsv2-${realm.toLowerCase()}-${ACCOUNT}-${region}`;
    return {
        [`AMS_V2_${realm}_REGION`]: region,
        [`AMS_V2_${realm}_BUCKET_ARN`]: `arn:aws:s3:::${name}-data`,
        [`AMS_V2_${realm}_QUEUE_URL`]: `https://sqs.${region}.amazonaws.com/${ACCOUNT}/${name}-queue`,
        [`AMS_V2_${realm}_QUEUE_ARN`]: `arn:aws:sqs:${region}:${ACCOUNT}:${name}-queue`,
        [`AMS_V2_${realm}_DLQ_URL`]: `https://sqs.${region}.amazonaws.com/${ACCOUNT}/${name}-dlq`,
    };
}

function fullEnv(overrides = {}) {
    return {
        AMS_V2_ENABLED: "true",
        AMS_V2_MODE: "shadow",
        AMS_V2_REALMS: "NA,EU,FE",
        AMS_V2_CONCURRENCY: "1",
        AMS_V2_VISIBILITY_SECONDS: "300",
        AMS_V2_AUTOMATION_ENABLED: "false",
        AMS_V2_CUSTOMER_ALERTS_ENABLED: "false",
        ROOT_LINK: "https://advertising-api.amazon.com",
        EU_ROOT_LINK: "https://advertising-api-eu.amazon.com",
        FE_ROOT_LINK: "https://advertising-api-fe.amazon.com",
        ...realmEnv("NA", "us-east-1"),
        ...realmEnv("EU", "eu-west-1"),
        ...realmEnv("FE", "us-west-2"),
        AMS_V2_AWS_ACCESS_KEY_ID: "AKIATESTKEY000000000",
        AMS_V2_AWS_SECRET_ACCESS_KEY: "test-secret-value",
        ...overrides,
    };
}

function problemsFor(env, options = {}) {
    try {
        loadAmsV2Config({ env, ...options });
    } catch (error) {
        assert.ok(error instanceof AmsV2ConfigError, error.message);
        return error.problems.join("\n");
    }
    assert.fail("expected the configuration to be rejected");
}

test("a complete three-realm setup loads with derived names and ARNs", () => {
    const config = loadAmsV2Config({ env: fullEnv() });
    assert.equal(config.enabled, true);
    assert.equal(config.mode, "shadow");
    assert.deepEqual(config.realms.map((realm) => [realm.realm, realm.region]), [
        ["NA", "us-east-1"], ["EU", "eu-west-1"], ["FE", "us-west-2"],
    ]);
    const eu = config.realms[1];
    assert.equal(eu.bucketName, `advertiseiq-amsv2-eu-${ACCOUNT}-eu-west-1-data`);
    assert.equal(eu.dlqArn, `arn:aws:sqs:eu-west-1:${ACCOUNT}:advertiseiq-amsv2-eu-${ACCOUNT}-eu-west-1-dlq`);
    assert.equal(eu.apiBaseUrl, "https://advertising-api-eu.amazon.com");
    assert.equal(eu.accountId, ACCOUNT);
});

test("the secret key never appears in JSON, the log summary or error text", () => {
    const config = loadAmsV2Config({ env: fullEnv() });
    assert.doesNotMatch(JSON.stringify(config), /test-secret-value|AKIATESTKEY/);
    assert.doesNotMatch(describeAmsV2Config(config), /test-secret-value/);
    assert.deepEqual(awsClientOptions(config, config.realms[0]).credentials, {
        accessKeyId: "AKIATESTKEY000000000",
        secretAccessKey: "test-secret-value",
    });
    const problems = problemsFor(fullEnv({ AMS_V2_EU_REGION: "us-east-1" }));
    assert.doesNotMatch(problems, /test-secret-value/);
});

test("without V2 keys the SDK's default credentials (e.g. an EC2 role) are used", () => {
    const config = loadAmsV2Config({ env: fullEnv({ AMS_V2_AWS_ACCESS_KEY_ID: "", AMS_V2_AWS_SECRET_ACCESS_KEY: "" }) });
    assert.deepEqual(awsClientOptions(config, config.realms[0]), { region: "us-east-1" });
    assert.match(problemsFor(fullEnv({ AMS_V2_AWS_SECRET_ACCESS_KEY: "" })), /both AMS_V2_AWS_ACCESS_KEY_ID and AMS_V2_AWS_SECRET_ACCESS_KEY/);
});

test("a listed realm with a missing value stops startup and names the variable", () => {
    const problems = problemsFor(fullEnv({ AMS_V2_FE_DLQ_URL: "", AMS_V2_NA_QUEUE_ARN: "" }));
    assert.match(problems, /AMS_V2_FE_DLQ_URL is required/);
    assert.match(problems, /AMS_V2_NA_QUEUE_ARN is required/);
});

test("region mismatches are caught: realm rule, and queue or DLQ in another region", () => {
    assert.match(problemsFor(fullEnv({ AMS_V2_NA_REGION: "us-west-2" })), /AMS_V2_NA_REGION must be one of us-east-1/);
    const eu = realmEnv("EU", "eu-west-1");
    assert.match(
        problemsFor(fullEnv({ AMS_V2_EU_QUEUE_URL: eu.AMS_V2_EU_QUEUE_URL.replace("sqs.eu-west-1", "sqs.eu-west-2") })),
        /AMS_V2_EU_QUEUE_URL is in eu-west-2 but AMS_V2_EU_REGION is eu-west-1/,
    );
});

test("swapped or mixed-up queue values are caught", () => {
    const fe = realmEnv("FE", "us-west-2");
    assert.match(problemsFor(fullEnv({ AMS_V2_FE_DLQ_URL: fe.AMS_V2_FE_QUEUE_URL })), /must be the dead-letter queue/);
    assert.match(
        problemsFor(fullEnv({ AMS_V2_FE_QUEUE_ARN: fe.AMS_V2_FE_QUEUE_ARN.replace("-queue", "-other") })),
        /name different queues/,
    );
    assert.match(problemsFor(fullEnv({ AMS_V2_EU_BUCKET_ARN: "advertiseiq-bucket" })), /not an S3 bucket ARN/);
});

test("a V2 queue that is actually the V1 queue is rejected", () => {
    const eu = realmEnv("EU", "eu-west-1");
    assert.match(problemsFor(fullEnv({ EU_SQS_QUEUE_URL: eu.AMS_V2_EU_QUEUE_URL })), /points at the V1 EU queue/);
});

test("the realm's Ads API host must exist and match the realm", () => {
    assert.match(problemsFor(fullEnv({ FE_ROOT_LINK: "" })), /FE_ROOT_LINK \(the FE Ads API host\) is required/);
    assert.match(problemsFor(fullEnv({ EU_ROOT_LINK: "https://advertising-api.amazon.com" })), /must point to advertising-api-eu\.amazon\.com/);
});

test("shadow mode cannot have automation or customer alerts switched on", () => {
    assert.match(problemsFor(fullEnv({ AMS_V2_AUTOMATION_ENABLED: "true" })), /must be false while AMS_V2_MODE=shadow/);
    assert.match(problemsFor(fullEnv({ AMS_V2_CUSTOMER_ALERTS_ENABLED: "true" })), /must be false while AMS_V2_MODE=shadow/);
    const live = loadAmsV2Config({ env: fullEnv({ AMS_V2_MODE: "live", AMS_V2_AUTOMATION_ENABLED: "true" }) });
    assert.equal(live.automationEnabled, true);
});

test("typos in switches and numbers are rejected instead of guessed", () => {
    const problems = problemsFor(fullEnv({
        AMS_V2_ENABLED: "yes",
        AMS_V2_MODE: "Live-ish",
        AMS_V2_REALMS: "NA,EU,APAC",
        AMS_V2_CONCURRENCY: "0",
        AMS_V2_VISIBILITY_SECONDS: "5",
    }));
    assert.match(problems, /AMS_V2_ENABLED must be true or false/);
    assert.match(problems, /AMS_V2_MODE must be one of shadow, live/);
    assert.match(problems, /unknown realm "APAC"/);
    assert.match(problems, /AMS_V2_CONCURRENCY must be a whole number from 1 to 32/);
    assert.match(problems, /AMS_V2_VISIBILITY_SECONDS must be a whole number from 30 to 43200/);
    assert.match(problemsFor(fullEnv({ AMS_V2_REALMS: "EU,EU" })), /more than once/);
});

test("while disabled, incomplete realms do not block the V1 services; the preflight still checks them", () => {
    const env = fullEnv({ AMS_V2_ENABLED: "false", AMS_V2_NA_BUCKET_ARN: "" });
    const config = loadAmsV2Config({ env });
    assert.equal(config.enabled, false);
    assert.equal(config.realms.length, 0);
    assert.match(problemsFor(env, { requireComplete: true }), /AMS_V2_NA_BUCKET_ARN is required/);
    // Nothing configured at all is fine while disabled.
    assert.equal(loadAmsV2Config({ env: {} }).enabled, false);
});
