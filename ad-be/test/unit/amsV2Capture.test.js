const { test } = require("node:test");
const assert = require("node:assert/strict");

const models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const { parseNotification } = require("../../ams-v2/notifications.cjs");
const inbox = require("../../ams-v2/inbox.cjs");
const { captureOnce } = require("../../ams-v2/capture.cjs");
const { scanBucket } = require("../../ams-v2/scan.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
const makeModels = () => ({
    Notification: createFakeModel("amsv2notifications", { unique: uniqueOf(models.amsV2Notification) }),
    FileTask: createFakeModel("amsv2filetasks", { unique: uniqueOf(models.amsV2FileTask) }),
});

const BUCKET = "advertiseiq-amsv2-eu-123456789012-eu-west-1-data";
const REALM = {
    realm: "EU",
    bucketName: BUCKET,
    queueUrl: "https://sqs.eu-west-1.amazonaws.com/123456789012/advertiseiq-amsv2-eu-queue",
    queueArn: "arn:aws:sqs:eu-west-1:123456789012:advertiseiq-amsv2-eu-queue",
};
const KEY = "streamDatasetId=ads-performance-v1/2026/11/30/10/part-0001.parquet";

// ---------------------------------------------------------------- notification parsing

test("S3 event records are understood, including URL-encoded keys", () => {
    const body = JSON.stringify({ Records: [{ s3: { bucket: { name: BUCKET }, object: { key: "streamDatasetId=ads-performance-v1/a+b%3D1.parquet", size: 10, eTag: "abc" } } }] });
    const parsed = parseNotification(body, REALM);
    assert.deepEqual(parsed.objects, [{ bucket: BUCKET, key: "streamDatasetId=ads-performance-v1/a b=1.parquet", size: 10, etag: "abc", versionId: null }]);
    assert.equal(parsed.datasetId, "ads-performance-v1");
});

test("s3:// links, bucket+key objects and SNS-wrapped messages are understood", () => {
    assert.equal(parseNotification(JSON.stringify({ files: [`s3://${BUCKET}/${KEY}`] }), REALM).objects[0].key, KEY);
    const nested = { datasetId: "ads-performance-v1", location: { bucket: BUCKET, objects: [{ key: KEY, size: 5 }, { objectKey: `${KEY}2` }] } };
    const parsed = parseNotification(JSON.stringify(nested), REALM);
    assert.deepEqual(parsed.objects.map((o) => o.key), [KEY, `${KEY}2`]);
    assert.equal(parsed.datasetId, "ads-performance-v1");
    const sns = JSON.stringify({ Type: "Notification", Message: JSON.stringify({ bucketName: BUCKET, key: KEY }) });
    assert.equal(parseNotification(sns, REALM).objects[0].key, KEY);
});

test("files in another bucket are refused; unusable messages report why", () => {
    const other = parseNotification(JSON.stringify({ bucket: "someone-else", key: KEY }), REALM);
    assert.deepEqual(other.objects, []);
    assert.match(other.problems[0], /expected advertiseiq-amsv2-eu/);
    assert.match(parseNotification("not json", REALM).problems[0], /not JSON/);
    assert.match(parseNotification(JSON.stringify({ hello: "world" }), REALM).problems[0], /no S3 file reference/);
});

test("the same file named twice in one message becomes one task", () => {
    const body = JSON.stringify({ files: [`s3://${BUCKET}/${KEY}`, { bucket: BUCKET, key: KEY, eTag: "\"e1\"" }] });
    const parsed = parseNotification(body, REALM);
    assert.equal(parsed.objects.length, 1);
    assert.equal(parsed.objects[0].etag, "e1");
});

// ---------------------------------------------------------------- inbox

test("notifications and file tasks are saved once, however often they arrive", async () => {
    const m = makeModels();
    for (let i = 0; i < 3; i += 1) {
        await inbox.recordNotification(m, { realm: REALM, queueArn: REALM.queueArn, sqsMessageId: "m1", rawBody: "{}" });
        await inbox.upsertTasks(m, REALM, [{ bucket: BUCKET, key: KEY, etag: "e1" }], { notificationId: `m${i}` });
    }
    assert.equal(m.Notification.docs.length, 1);
    assert.equal(m.FileTask.docs.length, 1);
    assert.deepEqual(m.FileTask.docs[0].notificationIds, ["m0", "m1", "m2"]);
});

test("a finished file delivered again with new content is processed again", async () => {
    const m = makeModels();
    await inbox.upsertTasks(m, REALM, [{ bucket: BUCKET, key: KEY, etag: "e1" }]);
    m.FileTask.docs[0].state = "DONE";
    assert.equal((await inbox.upsertTasks(m, REALM, [{ bucket: BUCKET, key: KEY, etag: "e1" }])).reset, 0);
    assert.equal(m.FileTask.docs[0].state, "DONE");
    assert.equal((await inbox.upsertTasks(m, REALM, [{ bucket: BUCKET, key: KEY, etag: "e2" }])).reset, 1);
    assert.equal(m.FileTask.docs[0].state, "PENDING");
    assert.equal(m.FileTask.docs[0].etag, "e2");
});

test("a claimed task is invisible to others until its lease expires; a dead worker's task is reclaimed", async () => {
    const m = makeModels();
    await inbox.upsertTasks(m, REALM, [{ bucket: BUCKET, key: KEY }]);
    const now = new Date("2026-12-01T00:00:00Z");
    const first = await inbox.claimTask(m, { owner: "a", now, leaseMs: 60_000 });
    assert.equal(first.state, "PROCESSING");
    assert.equal(await inbox.claimTask(m, { owner: "b", now, leaseMs: 60_000 }), null);

    const later = new Date(now.getTime() + 61_000);
    const reclaimed = await inbox.claimTask(m, { owner: "b", now: later, leaseMs: 60_000 });
    assert.equal(reclaimed.leaseOwner, "b");
    assert.equal(reclaimed.attempts, 2);
    // The first worker can no longer finish or renew it.
    assert.equal(await inbox.completeTask(m, first, "a", { now: later }), false);
    assert.equal(await inbox.renewTask(m, first, "a", later, 60_000), false);
    assert.equal(await inbox.completeTask(m, reclaimed, "b", { rowsRead: 3, rowsApplied: 3, now: later }), true);
    assert.equal(m.FileTask.docs[0].state, "DONE");
    assert.ok(m.FileTask.docs[0].expireAt > later);
});

test("failures retry with backoff, then quarantine; permanent problems quarantine at once", async () => {
    const m = makeModels();
    await inbox.upsertTasks(m, REALM, [{ bucket: BUCKET, key: KEY }, { bucket: BUCKET, key: `${KEY}2` }]);
    let now = new Date("2026-12-01T00:00:00Z");
    for (let attempt = 1; attempt <= inbox.MAX_ATTEMPTS; attempt += 1) {
        const task = await inbox.claimTask(m, { owner: "w", now, leaseMs: 60_000, realms: ["EU"] });
        assert.equal(task.key, KEY);
        const outcome = await inbox.failTask(m, task, "w", new Error("S3 timeout"), { now });
        assert.equal(outcome, attempt < inbox.MAX_ATTEMPTS ? "RETRY" : "QUARANTINED");
        if (attempt < inbox.MAX_ATTEMPTS) {
            assert.equal(await inbox.claimTask(m, { owner: "w", now, leaseMs: 60_000, realms: ["NA"] }), null, "other realm");
            now = new Date(m.FileTask.docs[0].nextAttemptAt.getTime());
        }
    }
    assert.equal(m.FileTask.docs[0].state, "QUARANTINED");
    assert.match(m.FileTask.docs[0].lastError, /S3 timeout/);

    const second = await inbox.claimTask(m, { owner: "w", now, leaseMs: 60_000 });
    assert.equal(await inbox.failTask(m, second, "w", new Error("columns changed"), { now, permanent: true }), "QUARANTINED");
    assert.equal(await inbox.requeueTasks(m, {}), 2);
    assert.ok(m.FileTask.docs.every((doc) => doc.state === "PENDING" && doc.attempts === 0));
});

// ---------------------------------------------------------------- SQS capture

function fakeSqs(batches, { failDeletes = 0 } = {}) {
    const deleted = [];
    return {
        deleted,
        async send(command) {
            const name = command.constructor.name;
            if (name === "ReceiveMessageCommand") return { Messages: batches.shift() || [] };
            if (name === "DeleteMessageBatchCommand") {
                const entries = command.input.Entries;
                const failed = entries.slice(0, failDeletes).map((e) => ({ Id: e.Id }));
                entries.slice(failDeletes).forEach((e) => deleted.push(e.ReceiptHandle));
                return { Failed: failed };
            }
            return {};
        },
    };
}

const message = (id, body) => ({ MessageId: id, ReceiptHandle: `rh-${id}`, Body: JSON.stringify(body), Attributes: { SentTimestamp: "1764583200000" } });
const CONFIG = { visibilitySeconds: 300 };

test("capture saves first and deletes from SQS only what it could account for", async () => {
    const m = makeModels();
    const sqs = fakeSqs([[
        message("good", { bucket: BUCKET, key: KEY }),
        message("bad", { unexpected: true }),
    ]]);
    const counts = await captureOnce({ sqs, models: m, realm: REALM, config: CONFIG });
    assert.deepEqual({ accounted: counts.accounted, rejected: counts.rejected, files: counts.files }, { accounted: 1, rejected: 1, files: 1 });
    assert.deepEqual(sqs.deleted, ["rh-good"], "the unusable message stays in SQS and will reach the dead-letter queue");
    const states = Object.fromEntries(m.Notification.docs.map((d) => [d.sqsMessageId, d.state]));
    assert.deepEqual(states, { good: "ACCOUNTED", bad: "REJECTED" });
    assert.equal(m.Notification.docs.find((d) => d.sqsMessageId === "bad").rawBody, JSON.stringify({ unexpected: true }));
    assert.equal(m.Notification.docs[0].sentAt.toISOString(), "2025-12-01T10:00:00.000Z");
});

test("a crash before the SQS delete only causes a harmless redelivery", async () => {
    const m = makeModels();
    m.Notification.injectFault({ method: "updateOne", when: (f, u) => u.$set?.state === "ACCOUNTED", error: new Error("process killed") });
    const sqs = fakeSqs([[message("m1", { bucket: BUCKET, key: KEY })], [message("m1", { bucket: BUCKET, key: KEY })]]);
    await assert.rejects(captureOnce({ sqs, models: m, realm: REALM, config: CONFIG }), /process killed/);
    assert.deepEqual(sqs.deleted, []);
    await captureOnce({ sqs, models: m, realm: REALM, config: CONFIG });
    assert.deepEqual(sqs.deleted, ["rh-m1"]);
    assert.equal(m.Notification.docs.length, 1);
    assert.equal(m.FileTask.docs.length, 1);
});

test("failed SQS deletes are counted, not hidden", async () => {
    const m = makeModels();
    const sqs = fakeSqs([[message("m1", { bucket: BUCKET, key: KEY })]], { failDeletes: 1 });
    const counts = await captureOnce({ sqs, models: m, realm: REALM, config: CONFIG });
    assert.equal(counts.deleteFailures, 1);
});

// ---------------------------------------------------------------- bucket scan

function fakeS3(pages) {
    let call = 0;
    return {
        async send(command) {
            assert.equal(command.constructor.name, "ListObjectsV2Command");
            const page = pages[call];
            call += 1;
            return { Contents: page, IsTruncated: call < pages.length, NextContinuationToken: call < pages.length ? `t${call}` : undefined };
        },
    };
}

test("the bucket scan pages through, keeps only Parquet files, and writes nothing in a dry run", async () => {
    const pages = [
        [{ Key: KEY, ETag: "\"e1\"", Size: 10 }, { Key: "streamDatasetId=ads-performance-v1/_manifest.json", Size: 1 }],
        [{ Key: `${KEY}.2.parquet`, ETag: "\"e2\"", Size: 20 }],
    ];
    const m = makeModels();
    const dry = await scanBucket({ s3: fakeS3(pages), models: m, realm: REALM });
    assert.deepEqual(dry, { listed: 3, matched: 2, created: 0, reset: 0 });
    assert.equal(m.FileTask.docs.length, 0);

    const applied = await scanBucket({ s3: fakeS3(pages), models: m, realm: REALM, dryRun: false });
    assert.equal(applied.created, 2);
    assert.equal(m.FileTask.docs[0].datasetId, "ads-performance-v1");
    assert.equal(m.FileTask.docs[0].etag, "e1");
    const again = await scanBucket({ s3: fakeS3(pages), models: m, realm: REALM, dryRun: false });
    assert.equal(again.created, 0);
    assert.equal(m.FileTask.docs.length, 2);
});
