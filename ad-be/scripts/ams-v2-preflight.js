/**
 * AMS V2 read-only preflight.
 *
 * Checks, for every realm in AMS_V2_REALMS, with the credentials the V2 reader will use:
 *   - the settings are complete and consistent (same checks as V2 startup);
 *   - the notification queue is reachable, uses the configured visibility timeout,
 *     sends failures to the configured dead-letter queue and is KMS-encrypted;
 *   - the dead-letter queue is reachable (and reports any messages waiting in it);
 *   - the data bucket can be listed.
 * Optional:
 *   --read-sample      read the first bytes of a delivered file the same way the worker does
 *   --check-v1-denied  confirm the V2 keys cannot reach the V1 queues
 *
 * It never receives, deletes or writes messages or files, so the live reader is unaffected.
 *
 * Usage:
 *   node scripts/ams-v2-preflight.js [--read-sample] [--check-v1-denied]
 */

require("dotenv").config();
const { SQSClient, GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");
const { S3Client, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const { loadAmsV2Config, awsClientOptions, describeAmsV2Config, REALMS } = require("../ams-v2/config.cjs");
const { s3File } = require("../ams-v2/parquetSource.cjs");

const readSample = process.argv.includes("--read-sample");
const checkV1Denied = process.argv.includes("--check-v1-denied");
let failures = 0;
let warnings = 0;

const pass = (message) => console.log(`PASS  ${message}`);
const warn = (message) => { warnings += 1; console.log(`WARN  ${message}`); };
const fail = (message) => { failures += 1; console.log(`FAIL  ${message}`); };
const reason = (error) => `${error?.name || "Error"}: ${error?.message || error}`;
const isAccessDenied = (error) => /AccessDenied|AuthorizationError|not authorized|InvalidClientTokenId|UnrecognizedClient/i
    .test(`${error?.name} ${error?.Code} ${error?.message}`);

async function checkQueues(config, realm, sqs) {
    const label = `[${realm.realm}]`;
    try {
        const { Attributes: attrs = {} } = await sqs.send(new GetQueueAttributesCommand({
            QueueUrl: realm.queueUrl,
            AttributeNames: ["All"],
        }));
        pass(`${label} notification queue reachable (${attrs.ApproximateNumberOfMessages ?? "?"} waiting, ${attrs.ApproximateNumberOfMessagesNotVisible ?? "?"} in flight)`);

        if (Number(attrs.VisibilityTimeout) === config.visibilitySeconds) {
            pass(`${label} visibility timeout ${attrs.VisibilityTimeout}s matches AMS_V2_VISIBILITY_SECONDS`);
        } else {
            fail(`${label} queue visibility timeout is ${attrs.VisibilityTimeout}s but AMS_V2_VISIBILITY_SECONDS=${config.visibilitySeconds}`);
        }

        let redrive = null;
        try { redrive = attrs.RedrivePolicy ? JSON.parse(attrs.RedrivePolicy) : null; } catch { redrive = null; }
        if (redrive?.deadLetterTargetArn === realm.dlqArn) {
            pass(`${label} failed messages go to the configured dead-letter queue after ${redrive.maxReceiveCount} receives`);
        } else {
            fail(`${label} queue's dead-letter target is ${redrive?.deadLetterTargetArn || "not set"}, expected ${realm.dlqArn}`);
        }

        if (attrs.KmsMasterKeyId) pass(`${label} queue is KMS-encrypted`);
        else fail(`${label} queue has no KMS key; was it created from the V2 template?`);
    } catch (error) {
        fail(`${label} cannot read notification queue attributes: ${reason(error)}`);
    }

    try {
        const { Attributes: attrs = {} } = await sqs.send(new GetQueueAttributesCommand({
            QueueUrl: realm.dlqUrl,
            AttributeNames: ["ApproximateNumberOfMessages"],
        }));
        const waiting = Number(attrs.ApproximateNumberOfMessages) || 0;
        if (waiting > 0) warn(`${label} dead-letter queue holds ${waiting} message(s); investigate before going further`);
        else pass(`${label} dead-letter queue reachable and empty`);
    } catch (error) {
        fail(`${label} cannot read dead-letter queue attributes: ${reason(error)}`);
    }
}

async function checkBucket(realm, s3) {
    const label = `[${realm.realm}]`;
    let firstKey = null;
    try {
        const listed = await s3.send(new ListObjectsV2Command({ Bucket: realm.bucketName, MaxKeys: 1 }));
        firstKey = listed.Contents?.[0]?.Key || null;
        pass(`${label} data bucket ${realm.bucketName} can be listed (${firstKey ? "has files" : "empty so far"})`);
    } catch (error) {
        fail(`${label} cannot list data bucket ${realm.bucketName}: ${reason(error)}`);
        return;
    }

    if (!readSample) return;
    if (!firstKey) {
        warn(`${label} --read-sample skipped: no file delivered yet`);
        return;
    }
    try {
        const file = await s3File({ s3, bucket: realm.bucketName, key: firstKey });
        const bytes = Buffer.from(await file.slice(0, Math.min(4, file.byteLength)));
        const magic = bytes.toString("latin1");
        if (magic === "PAR1") pass(`${label} read and decrypted a delivered file (Parquet header found)`);
        else warn(`${label} read and decrypted a delivered file, but it does not start with a Parquet header ("${magic}")`);
    } catch (error) {
        fail(`${label} cannot read a delivered file with the worker's S3 reader: ${reason(error)}`);
    }
}

async function checkV1Isolation(config) {
    if (!config.credentials) {
        warn("--check-v1-denied skipped: no AMS_V2_AWS_* keys set, the server's own AWS identity is in use");
        return;
    }
    for (const [realm, rule] of Object.entries(REALMS)) {
        const url = (process.env[`${rule.v1Prefix}_SQS_QUEUE_URL`] || "").trim();
        const region = (process.env[`${rule.v1Prefix}_REGION_NAME`] || "").trim();
        if (!url || !region) continue;
        const sqs = new SQSClient({ region, credentials: { ...config.credentials } });
        try {
            await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["QueueArn"] }));
            fail(`[${realm}] the V2 keys can read the V1 queue; limit the V2 IAM user to the V2 resources`);
        } catch (error) {
            if (isAccessDenied(error)) pass(`[${realm}] the V2 keys are denied access to the V1 queue, as intended`);
            else warn(`[${realm}] V1 queue check inconclusive: ${reason(error)}`);
        } finally {
            sqs.destroy();
        }
    }
}

async function main() {
    let config;
    try {
        config = loadAmsV2Config({ requireComplete: true });
    } catch (error) {
        console.log(`FAIL  ${error.message}`);
        process.exitCode = 1;
        return;
    }
    pass(describeAmsV2Config(config));

    for (const realm of config.realms) {
        const sqs = new SQSClient(awsClientOptions(config, realm));
        const s3 = new S3Client(awsClientOptions(config, realm));
        try {
            await checkQueues(config, realm, sqs);
            await checkBucket(realm, s3);
        } finally {
            sqs.destroy();
            s3.destroy();
        }
    }
    if (checkV1Denied) await checkV1Isolation(config);

    console.log(`\n${failures ? "FAILED" : "OK"}: ${failures} failure(s), ${warnings} warning(s)`);
    process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
    console.log(`FAIL  unexpected error: ${reason(error)}`);
    process.exitCode = 1;
});
