const { test } = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const { createService } = require("../../ams-v2/service.cjs");
const { upsertTasks } = require("../../ams-v2/inbox.cjs");
const { readPublishedRows } = require("../../ams-v2/generations.cjs");
const { compareDay } = require("../../ams-v2/compare.cjs");
const { proposeMapping } = require("../../ams-v2/mapping.cjs");
const { openParquet, memoryFile } = require("../../ams-v2/parquetSource.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
const CONFIG = new mongoose.Types.ObjectId();
const ACCOUNT = "amzn1.ads-account.g.e2e";
const BUCKET = "advertiseiq-amsv2-eu-123456789012-eu-west-1-data";
const KEY = "streamDatasetId=ads-performance-v1/2026/11/30/10/part-0.parquet";
const REALM = {
    realm: "EU",
    region: "eu-west-1",
    bucketName: BUCKET,
    bucketArn: `arn:aws:s3:::${BUCKET}`,
    queueUrl: "https://sqs.eu-west-1.amazonaws.com/123456789012/q",
    queueArn: "arn:aws:sqs:eu-west-1:123456789012:q",
};
const CONFIG_SETTINGS = { enabled: true, mode: "shadow", realms: [REALM], concurrency: 1, visibilitySeconds: 300 };

async function deliveredFile(rows) {
    const { parquetWriteBuffer } = await import("hyparquet-writer");
    const schema = [
        { name: "root", num_children: 9 },
        { name: "streamBatch", repetition_type: "OPTIONAL", num_children: 1 },
        { name: "version", type: "INT64", repetition_type: "OPTIONAL" },
        { name: "advertiserAccountId", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" },
        { name: "adProduct", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" },
        { name: "timeWindowStart", type: "INT64", converted_type: "TIMESTAMP_MILLIS", repetition_type: "OPTIONAL" },
        { name: "campaignId", type: "INT64", repetition_type: "OPTIONAL" },
        { name: "targetId", type: "INT64", repetition_type: "OPTIONAL" },
        { name: "impressions", type: "INT64", repetition_type: "OPTIONAL" },
        { name: "clicks", type: "INT64", repetition_type: "OPTIONAL" },
        { name: "cost", type: "INT64", converted_type: "DECIMAL", scale: 8, precision: 18, repetition_type: "OPTIONAL" },
    ];
    const names = ["streamBatch", "advertiserAccountId", "adProduct", "timeWindowStart", "campaignId", "targetId", "impressions", "clicks", "cost"];
    const columnData = names.map((name) => ({ name, data: rows.map((r) => (name === "streamBatch" ? { version: r.version } : r[name])) }));
    return Buffer.from(parquetWriteBuffer({ schema, columnData }));
}

/** S3 stand-in serving HeadObject and ranged GetObject from in-memory files. */
function fakeS3(files) {
    return {
        async send(command) {
            const { Key, Range } = command.input;
            const body = files.get(Key);
            if (!body) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
            if (command.constructor.name === "HeadObjectCommand") return { ContentLength: body.length, ETag: "\"etag-1\"" };
            const [, start, end] = /bytes=(\d+)-(\d+)/.exec(Range);
            const slice = body.subarray(Number(start), Number(end) + 1);
            return { Body: { transformToByteArray: async () => new Uint8Array(slice) } };
        },
    };
}

function fakeSqs(batches) {
    const deleted = [];
    return {
        deleted,
        async send(command) {
            const name = command.constructor.name;
            if (name === "ReceiveMessageCommand") return { Messages: batches.shift() || [] };
            if (name === "DeleteMessageBatchCommand") { command.input.Entries.forEach((e) => deleted.push(e.ReceiptHandle)); return { Failed: [] }; }
            return {};
        },
    };
}

function store() {
    const s = {
        Fact: createFakeModel("amsv2facts", { unique: uniqueOf(models.amsV2Fact) }),
        FactConflict: createFakeModel("amsv2factconflicts", { unique: uniqueOf(models.amsV2FactConflict) }),
        Publication: createFakeModel("amsv2publications", { unique: uniqueOf(models.amsV2Publication) }),
        FileTask: createFakeModel("amsv2filetasks", { unique: uniqueOf(models.amsV2FileTask) }),
        Notification: createFakeModel("amsv2notifications", { unique: uniqueOf(models.amsV2Notification) }),
        Generation: createFakeModel("amsv2generations", { unique: uniqueOf(models.amsV2Generation) }),
        ReportRow: createFakeModel("amsv2reportrows"),
        AccountMapping: createFakeModel("amsv2accountmappings"),
        Observation: createFakeModel("amsv2managementobservations"),
        Profile: createFakeModel("profiles"),
    };
    s.AccountMapping.docs.push({ _id: new mongoose.Types.ObjectId(), advertiserAccountId: ACCOUNT, realm: "EU", configId: CONFIG, profileId: 7, status: "ACTIVE", v2Allowed: true, marketplaceId: null });
    s.Profile.docs.push({ _id: new mongoose.Types.ObjectId(), configId: CONFIG, profileId: 7, timezone: "Europe/Berlin" });
    return s;
}

test("end to end: SQS notification -> S3 file -> facts -> published report rows that match V1", async () => {
    const rows = [
        { version: 5n, advertiserAccountId: ACCOUNT, adProduct: "SPONSORED_PRODUCTS", timeWindowStart: new Date("2026-11-30T10:00:00Z"), campaignId: 111n, targetId: 1n, impressions: 100n, clicks: 7n, cost: 123456789n },
        { version: 5n, advertiserAccountId: ACCOUNT, adProduct: "SPONSORED_PRODUCTS", timeWindowStart: new Date("2026-11-30T10:00:00Z"), campaignId: 111n, targetId: 2n, impressions: 50n, clicks: 3n, cost: 100000000n },
        { version: 5n, advertiserAccountId: "amzn1.ads-account.g.someone-else", adProduct: "SPONSORED_PRODUCTS", timeWindowStart: new Date("2026-11-30T10:00:00Z"), campaignId: 999n, targetId: 9n, impressions: 1n, clicks: 1n, cost: 1n },
    ];
    const body = await deliveredFile(rows);
    const opened = await openParquet(memoryFile(body.buffer.slice(body.byteOffset, body.byteOffset + body.length)));
    const mapping = { ...proposeMapping("ads-performance-v1", opened.columns), confirmed: true };
    const s = store();
    const message = { MessageId: "n1", ReceiptHandle: "rh1", Body: JSON.stringify({ Records: [{ s3: { bucket: { name: BUCKET }, object: { key: KEY, size: body.length, eTag: "etag-1" } } }] }) };
    const sqs = fakeSqs([[message], [message]]);
    const s3 = fakeS3(new Map([[KEY, body]]));
    const service = createService({
        config: CONFIG_SETTINGS,
        models: s,
        sqsFor: () => sqs,
        s3For: () => s3,
        owner: "test-worker",
        mappingFor: () => mapping,
    });

    const first = await service.runOnce();
    assert.deepEqual({ captured: first.captured, files: first.files, published: first.published }, { captured: 1, files: 1, published: 1 });
    assert.deepEqual(sqs.deleted, ["rh1"]);
    assert.equal(s.Fact.docs.length, 2, "only the allowed account's rows are stored");

    const partition = { configId: CONFIG, profileId: 7, reportDate: "2026-11-30" };
    const hourly = (await readPublishedRows(s, partition, { grain: "HOURLY" })).rows;
    assert.deepEqual(hourly.map((r) => r.startTime), ["11:00", "11:00"], "10:00 UTC is 11:00 in Berlin");
    const daily = (await readPublishedRows(s, partition, { grain: "DAILY" })).rows;
    assert.equal(daily[0].metrics.cost.toString(), "2.23456789");
    assert.equal(daily[0].metrics.clicks.toString(), "10");

    // V1 recorded the same traffic: the shadow comparison is clean.
    const v1 = [
        { type: "SP", campaignId: 111, startTime: "11:00", impressions: 100, clicks: 7, spends: 1.23456789 },
        { type: "SP", campaignId: 111, startTime: "11:00", impressions: 50, clicks: 3, spends: 1 },
    ];
    const compared = compareDay(v1, hourly);
    assert.equal(compared.summary.ok, true, JSON.stringify(compared.lines));

    // The same notification delivered again changes nothing and publishes nothing new.
    const second = await service.runOnce();
    assert.deepEqual({ captured: second.captured, files: second.files, published: second.published }, { captured: 1, files: 0, published: 0 });
    assert.equal(s.FileTask.docs.length, 1);
    assert.equal(s.Fact.docs.length, 2);
});

test("the running projector wakes during a backlog and releases its abort listener", async () => {
    const body = await deliveredFile([{ version: 5n, advertiserAccountId: ACCOUNT, adProduct: "SPONSORED_PRODUCTS",
        timeWindowStart: new Date("2026-11-30T10:00:00Z"), campaignId: 111n, targetId: 1n, impressions: 100n, clicks: 7n, cost: 123456789n }]);
    const open = () => memoryFile(body.buffer.slice(body.byteOffset, body.byteOffset + body.length));
    const mapping = { ...proposeMapping("ads-performance-v1", (await openParquet(open())).columns), confirmed: true };
    const s = store();
    await upsertTasks(s, REALM, [KEY, KEY.replace("part-0", "part-1")].map(key => ({ key, bucket: BUCKET })));
    const controller = new AbortController();
    const firstFile = Promise.withResolvers();
    const secondFile = Promise.withResolvers();
    const published = Promise.withResolvers();
    let opened = 0;
    const service = createService({
        config: CONFIG_SETTINGS, models: s, owner: "backlog-test", mappingFor: () => mapping,
        openFile: async () => {
            opened += 1;
            await (opened === 1 ? firstFile.promise : secondFile.promise);
            return open();
        },
        log(level, message) {
            if (message.startsWith("published ")) published.resolve(getEventListeners(controller.signal, "abort").length);
        },
    });
    const running = service.start(controller.signal, { capture: false, management: false });
    let timeout;
    try {
        await new Promise(resolve => setImmediate(resolve));
        firstFile.resolve();
        const listeners = await Promise.race([
            published.promise,
            new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Projector did not wake during backlog")), 1500); }),
        ]);
        assert.equal(opened, 2);
        assert.equal(listeners, 1, "only the sweeper wait has an abort listener while publishing");
    } finally {
        clearTimeout(timeout);
        controller.abort();
        firstFile.resolve();
        secondFile.resolve();
        await running;
    }
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("the shadow comparison reports differences and missing hours", () => {
    const v2 = [{ grain: "HOURLY", adProduct: "SP", startTime: "10:00", dimensions: { campaignId: "1" }, metrics: { impressions: "10", clicks: "2", cost: "1.00" } }];
    const v1 = [
        { type: "SP", campaignId: 1, startTime: "10:00", impressions: 10, clicks: 3, spends: 1 },
        { type: "SB", campaignId: 5, startTime: "10:00", impressions: 4, clicks: 0, spends: 0 },
    ];
    const result = compareDay(v1, v2);
    assert.equal(result.summary.ok, false);
    assert.deepEqual({ mismatch: result.summary.trafficMismatch, onlyV1: result.summary.onlyV1 }, { mismatch: 1, onlyV1: 1 });
    assert.equal(result.lines.find((l) => l.campaignId === "1").differences.clicks, -1);
    // Cost within the tolerance is a match.
    assert.equal(compareDay([{ type: "SP", campaignId: 1, startTime: "10:00", impressions: 10, clicks: 2, spends: 1.004 }], v2).summary.ok, true);
});
