"use strict";

/**
 * AMS V2 settings: reads and checks the AMS_V2_* environment variables.
 *
 * Nothing here talks to AWS. A V2 service calls loadAmsV2Config() at startup and refuses
 * to start when any listed realm is incomplete or points at the wrong region, so a broken
 * setup fails loudly instead of quietly skipping a realm. V1 settings are only read to
 * make sure a V2 queue is never one of the V1 queues.
 */

// Realm rules from Amazon's StreamV2_S3_CF_Template.yaml (Rules section).
const REALMS = {
    NA: { regions: ["us-east-1"], apiHostEnv: "ROOT_LINK", apiHost: "advertising-api.amazon.com", v1Prefix: "NA" },
    EU: { regions: ["eu-west-1", "eu-west-2", "eu-south-2"], apiHostEnv: "EU_ROOT_LINK", apiHost: "advertising-api-eu.amazon.com", v1Prefix: "EU" },
    FE: { regions: ["us-west-2", "ap-southeast-1"], apiHostEnv: "FE_ROOT_LINK", apiHost: "advertising-api-fe.amazon.com", v1Prefix: "FE" },
};
const MODES = ["shadow", "live"];
const BUCKET_ARN = /^arn:aws:s3:::([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])$/;
const QUEUE_ARN = /^arn:aws:sqs:([a-z0-9-]+):(\d{12}):([A-Za-z0-9_-]{1,80})$/;
const QUEUE_URL = /^https:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com\/(\d{12})\/([A-Za-z0-9_-]{1,80})$/;

class AmsV2ConfigError extends Error {
    constructor(problems) {
        super(`AMS V2 configuration is invalid:\n- ${problems.join("\n- ")}`);
        this.name = "AmsV2ConfigError";
        this.problems = problems;
    }
}

function text(env, name) {
    const value = env[name];
    return typeof value === "string" ? value.trim() : "";
}

function flag(env, name, fallback, problems) {
    const value = text(env, name).toLowerCase();
    if (!value) return fallback;
    if (value === "true") return true;
    if (value === "false") return false;
    problems.push(`${name} must be true or false (got "${env[name]}")`);
    return fallback;
}

function integer(env, name, fallback, min, max, problems) {
    const value = text(env, name);
    if (!value) return fallback;
    const number = Number(value);
    if (!Number.isInteger(number) || number < min || number > max) {
        problems.push(`${name} must be a whole number from ${min} to ${max} (got "${value}")`);
        return fallback;
    }
    return number;
}

function parseQueueUrl(url) {
    const match = QUEUE_URL.exec(url);
    return match ? { region: match[1], accountId: match[2], name: match[3] } : null;
}

function parseQueueArn(arn) {
    const match = QUEUE_ARN.exec(arn);
    return match ? { region: match[1], accountId: match[2], name: match[3] } : null;
}

function hostOf(value) {
    try {
        return new URL(value).hostname.toLowerCase();
    } catch {
        return null;
    }
}

function loadRealm(env, realm, problems) {
    const rule = REALMS[realm];
    const prefix = `AMS_V2_${realm}_`;
    const values = {
        region: text(env, `${prefix}REGION`),
        bucketArn: text(env, `${prefix}BUCKET_ARN`),
        queueUrl: text(env, `${prefix}QUEUE_URL`),
        queueArn: text(env, `${prefix}QUEUE_ARN`),
        dlqUrl: text(env, `${prefix}DLQ_URL`),
    };
    const before = problems.length;
    for (const [key, variable] of [
        ["region", "REGION"], ["bucketArn", "BUCKET_ARN"], ["queueUrl", "QUEUE_URL"],
        ["queueArn", "QUEUE_ARN"], ["dlqUrl", "DLQ_URL"],
    ]) {
        if (!values[key]) problems.push(`${prefix}${variable} is required because ${realm} is listed in AMS_V2_REALMS`);
    }
    if (problems.length > before) return null;

    if (!rule.regions.includes(values.region)) {
        problems.push(`${prefix}REGION must be one of ${rule.regions.join(", ")} for realm ${realm} (got "${values.region}")`);
    }
    const bucket = BUCKET_ARN.exec(values.bucketArn);
    if (!bucket) problems.push(`${prefix}BUCKET_ARN is not an S3 bucket ARN (arn:aws:s3:::<bucket>)`);

    const queueArn = parseQueueArn(values.queueArn);
    const queueUrl = parseQueueUrl(values.queueUrl);
    const dlqUrl = parseQueueUrl(values.dlqUrl);
    if (!queueArn) problems.push(`${prefix}QUEUE_ARN is not an SQS queue ARN`);
    if (!queueUrl) problems.push(`${prefix}QUEUE_URL is not an SQS queue URL (https://sqs.<region>.amazonaws.com/<account>/<queue>)`);
    if (!dlqUrl) problems.push(`${prefix}DLQ_URL is not an SQS queue URL`);

    for (const [label, parsed] of [["QUEUE_ARN", queueArn], ["QUEUE_URL", queueUrl], ["DLQ_URL", dlqUrl]]) {
        if (parsed && parsed.region !== values.region) {
            problems.push(`${prefix}${label} is in ${parsed.region} but ${prefix}REGION is ${values.region}`);
        }
    }
    if (queueArn && queueUrl && (queueArn.name !== queueUrl.name || queueArn.accountId !== queueUrl.accountId)) {
        problems.push(`${prefix}QUEUE_URL and ${prefix}QUEUE_ARN name different queues`);
    }
    if (queueUrl && dlqUrl && queueUrl.name === dlqUrl.name) {
        problems.push(`${prefix}DLQ_URL must be the dead-letter queue, not the notification queue`);
    }
    if (queueUrl && dlqUrl && queueUrl.accountId !== dlqUrl.accountId) {
        problems.push(`${prefix}DLQ_URL is in a different AWS account than ${prefix}QUEUE_URL`);
    }

    // Subscriptions reuse the V1 Ads API host settings for the realm.
    const apiHostValue = text(env, rule.apiHostEnv);
    const apiHost = hostOf(apiHostValue);
    if (!apiHostValue) {
        problems.push(`${rule.apiHostEnv} (the ${realm} Ads API host) is required for V2 realm ${realm}`);
    } else if (apiHost !== rule.apiHost) {
        problems.push(`${rule.apiHostEnv} must point to ${rule.apiHost} for realm ${realm} (got "${apiHostValue}")`);
    }

    // A V2 queue must never be a V1 queue: the V1 worker cannot read V2 notifications.
    const v1Url = text(env, `${rule.v1Prefix}_SQS_QUEUE_URL`);
    const v1Arn = text(env, `${rule.v1Prefix}_SQS_ARN`);
    if ((v1Url && v1Url === values.queueUrl) || (v1Arn && v1Arn === values.queueArn)) {
        problems.push(`${prefix}QUEUE_* points at the V1 ${realm} queue; use the V2 stack's StreamDestinationQueue`);
    }

    if (problems.length > before) return null;
    return Object.freeze({
        realm,
        region: values.region,
        apiBaseUrl: `https://${rule.apiHost}`,
        bucketArn: values.bucketArn,
        bucketName: bucket[1],
        queueUrl: values.queueUrl,
        queueArn: values.queueArn,
        dlqUrl: values.dlqUrl,
        dlqArn: `arn:aws:sqs:${dlqUrl.region}:${dlqUrl.accountId}:${dlqUrl.name}`,
        accountId: queueUrl.accountId,
    });
}

/**
 * Read the AMS V2 settings.
 * @param {object} [options]
 * @param {object} [options.env] environment to read (defaults to process.env)
 * @param {boolean} [options.requireComplete] check realms even when AMS_V2_ENABLED=false (preflight)
 * @returns frozen settings; throws AmsV2ConfigError listing every problem found.
 */
function loadAmsV2Config({ env = process.env, requireComplete = false } = {}) {
    const problems = [];
    const enabled = flag(env, "AMS_V2_ENABLED", false, problems);

    const mode = text(env, "AMS_V2_MODE").toLowerCase() || "shadow";
    if (!MODES.includes(mode)) problems.push(`AMS_V2_MODE must be one of ${MODES.join(", ")} (got "${env.AMS_V2_MODE}")`);

    const realmNames = text(env, "AMS_V2_REALMS").toUpperCase().split(",").map((name) => name.trim()).filter(Boolean);
    for (const name of realmNames) {
        if (!REALMS[name]) problems.push(`AMS_V2_REALMS contains unknown realm "${name}" (use NA, EU, FE)`);
    }
    if (new Set(realmNames).size !== realmNames.length) problems.push("AMS_V2_REALMS lists a realm more than once");

    const strict = enabled || requireComplete;
    if (strict && realmNames.length === 0) problems.push("AMS_V2_REALMS must list at least one realm (NA, EU, FE)");

    const concurrency = integer(env, "AMS_V2_CONCURRENCY", 1, 1, 32, problems);
    const visibilitySeconds = integer(env, "AMS_V2_VISIBILITY_SECONDS", 300, 30, 43200, problems);
    const automationEnabled = flag(env, "AMS_V2_AUTOMATION_ENABLED", false, problems);
    const customerAlertsEnabled = flag(env, "AMS_V2_CUSTOMER_ALERTS_ENABLED", false, problems);
    const autoActivateEnabled = flag(env, "AMS_V2_AUTO_ACTIVATE_ENABLED", false, problems);
    if (mode === "shadow" && (automationEnabled || customerAlertsEnabled)) {
        problems.push("AMS_V2_AUTOMATION_ENABLED and AMS_V2_CUSTOMER_ALERTS_ENABLED must be false while AMS_V2_MODE=shadow");
    }
    if (autoActivateEnabled && (!enabled || mode !== "live")) {
        problems.push("AMS_V2_AUTO_ACTIVATE_ENABLED requires AMS_V2_ENABLED=true and AMS_V2_MODE=live");
    }

    const accessKeyId = text(env, "AMS_V2_AWS_ACCESS_KEY_ID");
    const secretAccessKey = text(env, "AMS_V2_AWS_SECRET_ACCESS_KEY");
    if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
        problems.push("Set both AMS_V2_AWS_ACCESS_KEY_ID and AMS_V2_AWS_SECRET_ACCESS_KEY, or neither (to use the server's AWS role)");
    }

    const realms = [];
    if (strict) {
        for (const name of realmNames.filter((realm) => REALMS[realm])) {
            const realm = loadRealm(env, name, problems);
            if (realm) realms.push(realm);
        }
        const queues = realms.map((realm) => realm.queueArn);
        if (new Set(queues).size !== queues.length) problems.push("Two realms use the same V2 queue");
    }

    if (problems.length) throw new AmsV2ConfigError(problems);

    const credentials = accessKeyId ? { accessKeyId, secretAccessKey } : null;
    const config = {
        enabled,
        mode,
        realms: Object.freeze(realms),
        concurrency,
        visibilitySeconds,
        automationEnabled,
        customerAlertsEnabled,
        autoActivateEnabled,
    };
    // Keep the secret out of JSON.stringify, logs and error messages.
    Object.defineProperty(config, "credentials", { value: credentials, enumerable: false });
    return Object.freeze(config);
}

/** Options for an AWS SDK v3 client in one realm. Without keys the SDK's default chain (e.g. an EC2 role) is used. */
function awsClientOptions(config, realm) {
    return config.credentials
        ? { region: realm.region, credentials: { ...config.credentials } }
        : { region: realm.region };
}

/** Safe one-line summary for startup logs: no keys, no secrets. */
function describeAmsV2Config(config) {
    const realms = config.realms.map((realm) => `${realm.realm}=${realm.region}`).join(", ") || "none";
    const keys = config.credentials ? `keys ${config.credentials.accessKeyId.slice(0, 4)}…` : "default AWS credentials";
    return `AMS V2 ${config.enabled ? "enabled" : "disabled"}, mode=${config.mode}, realms: ${realms}, `
        + `concurrency=${config.concurrency}, visibility=${config.visibilitySeconds}s, `
        + `automation=${config.automationEnabled ? "on" : "off"}, customer alerts=${config.customerAlertsEnabled ? "on" : "off"}, `
        + `automatic activation=${config.autoActivateEnabled ? "on" : "off"}, ${keys}`;
}

module.exports = {
    REALMS,
    AmsV2ConfigError,
    loadAmsV2Config,
    awsClientOptions,
    describeAmsV2Config,
    parseQueueUrl,
};
