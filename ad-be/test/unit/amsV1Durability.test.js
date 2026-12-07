const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { createHash } = require("node:crypto");
const mongoose = require("mongoose");
const moment = require("moment-timezone");

const realtimeBatch = require("../../ams-worker/realtimeBatch.cjs");
const { createOwnershipCache } = require("../../ams-v2/ownershipCache.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

const { persistBatch, trafficInstructions, recomputeCampaignTotals } = realtimeBatch;

// These tests check final figures, not call counts: each scenario must leave the hourly
// row and the campaign-day totals exactly as if every message had been applied once.

const PROFILE = { configId: new mongoose.Types.ObjectId(), profileId: 10, timezone: "UTC" };
const HOURLY_KEYS = [
  "configId", "profileId", "reportDate", "campaignId", "adGroupId",
  "keywordId", "placement", "startTime", "type",
];
const CAMPAIGN_KEYS = ["configId", "profileId", "campaignId", "reportDate"];
const QUEUE = "q-eu";
const LATER = () => new Date(Date.now() + 10 * 60_000); // after any lease has expired

function makeModels() {
  return {
    processed: createFakeModel("processedSQSMessage", { unique: [["idempotencyId"]] }),
    hourly: createFakeModel("keywordsHourlyPerformance", { unique: [HOURLY_KEYS], aggregate: true }),
    sp: createFakeModel("campaign", { unique: [CAMPAIGN_KEYS] }),
    sb: createFakeModel("sbcampaigns", { unique: [CAMPAIGN_KEYS] }),
    sd: createFakeModel("sdcampaigns", { unique: [CAMPAIGN_KEYS] }),
    staged: createFakeModel("sqsMessages"),
  };
}

function trafficBody(id, overrides = {}) {
  return {
    dataset_id: "sp-traffic",
    idempotency_id: id,
    marketplace_id: "ATVPDKIKX0DER",
    advertiser_id: "ADV1",
    time_window_start: "2026-11-30T10:00:00Z",
    campaign_id: 500,
    ad_group_id: 600,
    keyword_id: 700,
    placement: "Top of Search",
    impressions: 100,
    clicks: 10,
    cost: 4.5,
    ...overrides,
  };
}

function trafficItem(id, overrides = {}) {
  const body = trafficBody(id, overrides);
  return {
    kind: "traffic",
    body,
    messageId: `m-${id}`,
    receiptHandle: `r-${id}`,
    instructions: trafficInstructions(body, PROFILE),
  };
}

const hourlyFor = (models, keywordId = 700) => models.hourly.docs.filter((doc) => doc.keywordId === keywordId);
const streaming = (model, campaignId = 500) => model.docs.find((doc) => doc.campaignId === campaignId)?.streaming;

function assertTraffic(models, { impressions, clicks, spend }) {
  const rows = hourlyFor(models);
  assert.equal(rows.length, 1, "exactly one hourly row");
  assert.equal(rows[0].impressions, impressions);
  assert.equal(rows[0].clicks, clicks);
  assert.equal(rows[0].spends, spend);
  const totals = streaming(models.sp);
  assert.equal(totals.impressions, impressions);
  assert.equal(totals.clicks, clicks);
  assert.equal(totals.spend, spend);
}

// Pull top-level functions out of the controller so they run against fake models.
const controllerSource = fs.readFileSync(
  path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js"),
  "utf8",
);
function extract(name) {
  const starts = [`async function ${name}(`, `function ${name}(`];
  const start = starts.map((s) => controllerSource.indexOf(`\n${s}`)).find((i) => i >= 0);
  assert.ok(start !== undefined && start >= 0, `controller function ${name} not found`);
  const next = controllerSource.slice(start + 1).search(/\n(async function |function |const |let |exports\.)/);
  return controllerSource.slice(start + 1, next < 0 ? undefined : start + 1 + next);
}
function loadController(names, context) {
  const code = names.map(extract).join("\n") + `\nglobalThis.__fns = { ${names.join(", ")} };`;
  vm.runInNewContext(code, context);
  return context.__fns;
}
function controllerContext(models, extra = {}) {
  return {
    moment, mongoose, createHash,
    Date, Number, String, Boolean, Math, Error, JSON, Object, Array, Promise,
    setInterval, clearInterval,
    process: { pid: 1, env: {} },
    keywordsHourlyPerformanceSchema: models.hourly,
    amsV2SwitchState: () => ({
      ownership: models.ownership || createOwnershipCache(createFakeModel("sourceOwnership")),
      shadow: models.shadow,
    }),
    campaignsSchema: models.sp,
    sbCampaignsSchema: models.sb,
    sdCampaignsSchema: models.sd,
    processedSQSMessageSchema: models.processed,
    ams_write_logs() {},
    ...realtimeBatch,
    ...extra,
  };
}

// ---------------------------------------------------------------- real-time worker

test("a message delivered again after it completed changes nothing", async () => {
  const models = makeModels();
  const batch = [trafficItem("t-1")];
  assert.deepEqual(await persistBatch(batch, QUEUE, models), ["r-t-1"]);
  assert.deepEqual(await persistBatch(batch, QUEUE, models), ["r-t-1"]);
  assertTraffic(models, { impressions: 100, clicks: 10, spend: 4.5 });
});

test("a crash after the hourly write but before its progress is saved does not double count", async () => {
  const models = makeModels();
  const batch = [trafficItem("t-crash")];
  models.processed.injectFault({
    method: "updateMany",
    when: (_filter, update) => update.$set?.hourlyApplied,
    error: new Error("worker killed"),
  });
  await assert.rejects(persistBatch(batch, QUEUE, models), /worker killed/);
  assert.equal(hourlyFor(models)[0].clicks, 10, "the hourly write itself landed");

  // Another worker picks the message up once the first worker's lease has expired.
  assert.deepEqual(await persistBatch(batch, QUEUE, models, null, { now: LATER() }), ["r-t-crash"]);
  assertTraffic(models, { impressions: 100, clicks: 10, spend: 4.5 });
});

test("a write that landed but whose acknowledgement was lost is not applied twice", async () => {
  const models = makeModels();
  const batch = [trafficItem("t-ack")];
  models.hourly.injectFault({
    method: "bulkWrite",
    after: true,
    when: (ops) => Boolean(ops[0]?.updateOne?.update?.$inc),
    error: new Error("connection reset"),
  });
  await assert.rejects(persistBatch(batch, QUEUE, models), /connection reset/);
  assert.deepEqual(await persistBatch(batch, QUEUE, models), ["r-t-ack"]);
  assertTraffic(models, { impressions: 100, clicks: 10, spend: 4.5 });
});

test("a campaign-totals failure is retried without touching the hourly row again", async () => {
  const models = makeModels();
  const batch = [trafficItem("t-camp")];
  models.sp.injectFault({
    method: "bulkWrite",
    when: (ops) => Boolean(ops[0]?.updateOne?.update?.$set),
    error: new Error("campaign write failed"),
  });
  await assert.rejects(persistBatch(batch, QUEUE, models), /campaign write failed/);
  assert.deepEqual(await persistBatch(batch, QUEUE, models), ["r-t-camp"]);
  assertTraffic(models, { impressions: 100, clicks: 10, spend: 4.5 });
});

test("two workers racing on the same message apply it once", async () => {
  const models = makeModels();
  const batch = [trafficItem("t-race")];
  const [a, b] = await Promise.all([
    persistBatch(batch, QUEUE, models, null, { leaseOwner: "worker-a" }),
    persistBatch(batch, QUEUE, models, null, { leaseOwner: "worker-b" }),
  ]);
  assert.ok(a.includes("r-t-race") || b.includes("r-t-race"));
  assert.deepEqual(await persistBatch(batch, QUEUE, models), ["r-t-race"]);
  assertTraffic(models, { impressions: 100, clicks: 10, spend: 4.5 });
});

test("different messages for the same hour all count, and campaign totals cover every keyword", async () => {
  const models = makeModels();
  await persistBatch([
    trafficItem("t-a", { clicks: 10, impressions: 100, cost: 4 }),
    trafficItem("t-b", { clicks: 5, impressions: 50, cost: 2 }),
    trafficItem("t-c", { keyword_id: 701, clicks: 1, impressions: 20, cost: 0.5 }),
  ], QUEUE, models);
  const row = hourlyFor(models)[0];
  assert.equal(row.clicks, 15);
  assert.equal(row.impressions, 150);
  assert.deepEqual(streaming(models.sp), {
    ...streaming(models.sp),
    impressions: 170,
    clicks: 16,
    spend: 6.5,
  });
});

test("one failed row in a batch is retried alone; the rest are acknowledged", async () => {
  const models = makeModels();
  const ok = trafficItem("t-ok", { keyword_id: 700 });
  const bad = trafficItem("t-bad", { keyword_id: 701, clicks: 3, impressions: 30, cost: 1 });
  models.hourly.injectFault({
    method: "bulkOp",
    opIndex: 1,
    when: (op) => Boolean(op.updateOne?.update?.$inc),
    error: new Error("TransientTimeout"),
  });
  const failures = [];
  const first = await persistBatch([ok, bad], QUEUE, models, null, {
    onPartialFailure: (errors) => failures.push(...errors),
  });
  assert.deepEqual(first, ["r-t-ok"]);
  assert.equal(failures.length, 1);
  assert.deepEqual(await persistBatch([bad], QUEUE, models), ["r-t-bad"]);
  assert.equal(hourlyFor(models, 701)[0].clicks, 3);
  assert.equal(streaming(models.sp).clicks, 13);
});

test("campaign totals are written without touching report metrics, and SB goes to the SB model", async () => {
  const models = makeModels();
  models.sp.docs.push({
    _id: new mongoose.Types.ObjectId(),
    configId: PROFILE.configId, profileId: 10, campaignId: 500, reportDate: "2026-11-30",
    spend: 100, sales: 400, acos: 25, roas: 4, ctr: 1.2,
  });
  // The campaign models' findOneAndUpdate hook recalculates acos/roas/... from the update.
  models.sp.findOneAndUpdate = () => { throw new Error("metrics hook path used"); };
  models.sb.findOneAndUpdate = () => { throw new Error("metrics hook path used"); };

  await persistBatch([
    trafficItem("t-sp"),
    trafficItem("t-sb", { dataset_id: "sb-traffic", campaign_id: 900, clicks: 7 }),
  ], QUEUE, models);

  const spDoc = models.sp.docs.find((doc) => doc.campaignId === 500);
  assert.equal(spDoc.acos, 25);
  assert.equal(spDoc.roas, 4);
  assert.equal(spDoc.spend, 100);
  assert.equal(spDoc.streaming.clicks, 10);
  assert.equal(streaming(models.sb, 900).clicks, 7);
  assert.equal(models.sp.docs.some((doc) => doc.campaignId === 900), false);
});

test("a slower recalculation never overwrites newer campaign totals", async () => {
  const models = makeModels();
  await persistBatch([trafficItem("t-new")], QUEUE, models);
  const doc = models.sp.docs[0];
  doc.streaming.computedAt = new Date(Date.now() + 60_000); // a newer result is already stored
  doc.streaming.clicks = 999;
  const { failed } = await recomputeCampaignTotals(models.hourly, { SP: models.sp }, [
    { configId: PROFILE.configId, profileId: 10, campaignId: 500, reportDate: "2026-11-30", type: "SP" },
  ]);
  assert.equal(failed.size, 0);
  assert.equal(doc.streaming.clicks, 999);
});

test("a crashed message is not counted twice after more than 100 later messages for its hour", async () => {
  const models = makeModels();
  const original = trafficItem("t-rollover", { clicks: 1, impressions: 1, cost: 1 });
  models.processed.injectFault({
    method: "updateMany",
    when: (_filter, update) => update.$set?.hourlyApplied,
    error: new Error("crash before hourly progress"),
  });
  await assert.rejects(persistBatch([original], QUEUE, models), /crash before hourly progress/);

  await persistBatch(Array.from({ length: 101 }, (_, i) => (
    trafficItem(`t-intervening-${i}`, { clicks: 1, impressions: 1, cost: 1 })
  )), QUEUE, models);
  assert.equal(hourlyFor(models)[0].clicks, 102);

  const receipts = await Promise.all([
    persistBatch([original], QUEUE, models, null, { now: LATER(), leaseOwner: "retry-a" }),
    persistBatch([original], QUEUE, models, null, { now: LATER(), leaseOwner: "retry-b" }),
  ]);
  assert.ok(receipts.some((result) => result.includes(original.receiptHandle)));
  assertTraffic(models, { impressions: 102, clicks: 102, spend: 102 });
  assert.equal(models.processed.docs.find((doc) => doc.idempotencyId === "t-rollover").state, "COMPLETED");
  assert.equal(hourlyFor(models)[0].streamMessageIds.filter((id) => id === "t-rollover").length, 1);
});

test("hourly application evidence survives later traffic and completed-marker expiry", async () => {
  const models = makeModels();
  const messageCount = 205;
  const batch = Array.from({ length: messageCount }, (_, i) => (
    trafficItem(`t-many-${i}`, { clicks: 1, impressions: 1, cost: 1 })
  ));
  await persistBatch(batch, QUEUE, models);
  const row = hourlyFor(models)[0];
  assert.equal(row.clicks, messageCount);
  assert.equal(row.streamMessageIds.length, messageCount);

  // Simulate expiry of the separate completed marker; row-level evidence must
  // still prevent a replay of the earliest message from changing its totals.
  await models.processed.deleteOne({ idempotencyId: "t-many-0" });
  assert.deepEqual(await persistBatch([batch[0]], QUEUE, models), [batch[0].receiptHandle]);
  assertTraffic(models, { impressions: messageCount, clicks: messageCount, spend: messageCount });
  assert.equal(row.streamMessageIds.length, messageCount);
});

test("legacy markers count as completed; other marker errors are not swallowed", async () => {
  const models = makeModels();
  models.processed.docs.push({ _id: new mongoose.Types.ObjectId(), idempotencyId: "legacy-1", createdAt: new Date() });
  assert.deepEqual(await persistBatch([trafficItem("legacy-1")], QUEUE, models), ["r-legacy-1"]);
  assert.equal(models.hourly.docs.length, 0);

  const broken = {
    find: () => ({ lean: async () => [] }),
    updateOne: async () => { throw new Error("disk full"); },
  };
  await assert.rejects(persistBatch([trafficItem("err-1")], QUEUE, { ...models, processed: broken }), /disk full/);
});

test("staging failure leaves the message unacknowledged; the retry stages it once with its SQS time", async () => {
  const models = makeModels();
  const sentAt = new Date("2026-11-30T11:00:00Z");
  const batch = [{
    kind: "staged",
    body: { dataset_id: "sp-conversion" },
    messageId: "m-conv-1",
    receiptHandle: "r-conv-1",
    message: JSON.stringify({ Body: "{}" }),
    sentAt,
  }];
  models.staged.injectFault({ method: "bulkWrite", error: new Error("staging write failed") });
  await assert.rejects(persistBatch(batch, QUEUE, models), /staging write failed/);
  assert.equal(models.staged.docs.length, 0);

  assert.deepEqual(await persistBatch(batch, QUEUE, models), ["r-conv-1"]);
  assert.deepEqual(await persistBatch(batch, QUEUE, models, null, { now: LATER() }), ["r-conv-1"]);
  assert.equal(models.staged.docs.length, 1);
  assert.equal(models.staged.docs[0].sentAt.getTime(), sentAt.getTime());
});

// ---------------------------------------------------------------- staged queue (controller)

test("the staged queue dispatches all supported V1 feeds and acknowledges only completed work", async () => {
  const routes = {
    updateCampaignBudgetUsage: ["budget-usage"],
    updateKeywordsHourlyData: ["sp-traffic", "sb-traffic", "sd-traffic"],
    updateConversionData: ["sp-conversion", "sb-conversion", "sd-conversion"],
    updateCampaignManagementData: ["campaigns", "ads-campaign-management-campaigns"],
    updateAdgroupManagementData: ["adgroups", "ads-campaign-management-adgroups"],
    updateTargetManagementData: ["targets", "ads-campaign-management-targets"],
  };
  const profile = { configId: "cfg1", profileId: 123, marketplaceStringId: "m1", advertiserId: "a1" };
  const messages = createFakeModel("sqsMessages");
  const failedFeed = "ads-campaign-management-targets";
  const routed = new Map();
  const missing = new Map();
  const handlers = Object.fromEntries(Object.entries(routes).map(([name, datasets]) => {
    for (const dataset of datasets) {
      missing.set(dataset, name);
      messages.docs.push({
        _id: dataset, status: "PENDING", retryCount: 0, createdAt: new Date(1),
        body: { dataset_id: dataset, marketplace_id: "m1", advertiser_id: "a1" },
      });
    }
    return [name, async (body, actualProfile) => {
      assert.strictEqual(actualProfile, profile);
      routed.set(body.dataset_id, name);
      if (body.dataset_id === failedFeed && !routed.has("retried")) throw Error("Target history write unavailable");
    }];
  }));
  const { processAMSQueue } = loadController(["processAMSQueue"], controllerContext(makeModels(), {
    ...handlers, SQSMessageSchema: messages,
    profileSchema: { find: () => ({ lean: async () => [profile] }) },
    retryWithBackoff: fn => fn(), amsLimit: fn => fn(),
  }));
  await processAMSQueue();
  assert.deepEqual(routed, missing);
  assert.equal(messages.docs.length, 1);
  assert.equal(messages.docs[0]._id, failedFeed);
  assert.equal(messages.docs[0].retryCount, 1);
  messages.docs[0].nextRetryAt = new Date(0);
  routed.set("retried", true);
  await processAMSQueue();
  assert.equal(messages.docs.length, 0);
});

test("processAMSQueue quarantines unsupported datasets and, after 3 tries, unmatched profiles", async () => {
  const rows = [
    { _id: "msg-unsupported", status: "PENDING", retryCount: 0, createdAt: new Date(1), body: { marketplace_id: "m1", advertiser_id: "a1", dataset_id: "unknown-feed" } },
    { _id: "msg-unmatched", status: "PENDING", retryCount: 0, createdAt: new Date(2), body: { marketplace_id: "missing-m", advertiser_id: "missing-a", dataset_id: "sp-conversion" } },
  ];
  const SQSMessageSchema = createFakeModel("sqsMessages");
  SQSMessageSchema.docs.push(...rows);
  const { processAMSQueue } = loadController(["processAMSQueue"], controllerContext(makeModels(), {
    SQSMessageSchema,
    profileSchema: { find: () => ({ lean: async () => [{ configId: "cfg1", profileId: 123, marketplaceStringId: "m1", advertiserId: "a1" }] }) },
    retryWithBackoff: (fn) => fn(),
    amsLimit: (fn) => fn(),
    sendEmailHelper: async () => {},
    buildSqsConfirmationEmail: (d) => d,
  }));

  await processAMSQueue();
  assert.equal(SQSMessageSchema.docs.length, 2, "nothing is silently deleted");
  assert.equal(rows[0].status, "QUARANTINED");
  assert.match(rows[0].quarantineReason, /Unsupported dataset_id/);
  assert.equal(rows[1].status, "PENDING");
  assert.equal(rows[1].retryCount, 1);

  for (const expected of [2, 3]) {
    rows[1].nextRetryAt = new Date(0);
    await processAMSQueue();
    assert.equal(rows[1].retryCount, expected);
  }
  assert.equal(rows[1].status, "QUARANTINED");
  assert.match(rows[1].quarantineReason, /No active matching profile/);
});

const CONVERSION_FUNCTIONS = [
  "refreshCampaignStreamingTotals", "stagedMessageKey", "markStagedStep", "validDate", "hourlyModelFor", "updateConversionData",
];

function conversion(id, sales, units, conversions) {
  return {
    dataset_id: "sp-conversion",
    idempotency_id: id,
    marketplace_id: "ATVPDKIKX0DER",
    time_window_start: "2026-11-30T10:00:00Z",
    campaign_id: 500,
    ad_group_id: 600,
    keyword_id: 700,
    placement: "Top of Search",
    attributed_sales_7d: sales,
    attributed_units_ordered_7d: units,
    attributed_conversions_7d: conversions,
  };
}

test("conversion snapshots without a timestamp are ordered by SQS sent time", async () => {
  const models = makeModels();
  const { updateConversionData } = loadController(CONVERSION_FUNCTIONS, controllerContext(models));

  await updateConversionData(conversion("c-new", 120.5, 5, 2), PROFILE, { sentAt: new Date("2026-11-30T11:00:00Z") });
  // An older snapshot that arrives late must not replace the newer one.
  await updateConversionData(conversion("c-old", 25, 1, 1), PROFILE, { sentAt: new Date("2026-11-30T10:30:00Z") });

  const row = hourlyFor(models)[0];
  assert.equal(row.sales, 120.5);
  assert.equal(row.units, 5);
  assert.equal(row.orders, 2, "orders come from conversions, not units");
  assert.equal(streaming(models.sp).sales, 120.5);
  assert.equal(streaming(models.sp).units, 5);
  assert.equal(streaming(models.sp).orders, 2);
});

test("conversion retries after a failed step finish cleanly and keep the newest snapshot", async () => {
  const models = makeModels();
  const { updateConversionData } = loadController(CONVERSION_FUNCTIONS, controllerContext(models));
  const message = conversion("c-retry", 130, 6, 3);
  const meta = { sentAt: new Date("2026-11-30T12:00:00Z") };

  models.processed.injectFault({
    method: "updateOne",
    when: (_filter, update) => update.$set?.conversionApplied,
    error: new Error("worker killed"),
  });
  await assert.rejects(updateConversionData(message, PROFILE, meta), /worker killed/);

  models.sp.injectFault({
    method: "bulkWrite",
    when: (ops) => Boolean(ops[0]?.updateOne?.update?.$set),
    error: new Error("campaign write failed"),
  });
  await assert.rejects(updateConversionData(message, PROFILE, meta), /campaign write failed/);

  await updateConversionData(message, PROFILE, meta);
  assert.equal(models.processed.docs.find((doc) => doc.idempotencyId === "c-retry").state, "COMPLETED");
  assert.equal(hourlyFor(models)[0].sales, 130);
  assert.equal(streaming(models.sp).sales, 130);
});

test("staged traffic retried after a crash is counted once", async () => {
  const models = makeModels();
  const { updateKeywordsHourlyData } = loadController([
    "refreshCampaignStreamingTotals", "stagedMessageKey", "markStagedStep", "hourlyModelFor", "updateKeywordsHourlyData",
  ], controllerContext(models));

  models.processed.injectFault({
    method: "updateOne",
    when: (_filter, update) => update.$set?.hourlyApplied,
    error: new Error("worker killed"),
  });
  await assert.rejects(updateKeywordsHourlyData(trafficBody("k-1"), PROFILE), /worker killed/);
  await updateKeywordsHourlyData(trafficBody("k-1"), PROFILE);
  await updateKeywordsHourlyData(trafficBody("k-1"), PROFILE);
  assertTraffic(models, { impressions: 100, clicks: 10, spend: 4.5 });
});

test("a retried campaign management event does not store a second raw event row", async () => {
  const models = makeModels();
  const rawEvents = createFakeModel("bidData", { unique: [["_id"]] });
  class BidData {
    constructor(doc) { this.doc = doc; }
    async save() { await rawEvents.create(this.doc); }
    static findOne(filter) { return rawEvents.findOne(filter); }
  }
  const statusCalls = [];
  const { updateCampaignManagementData } = loadController(
    ["saveBidDataOnce", "updateCampaignManagementData"],
    controllerContext(models, {
      bidDataSchema: BidData,
      normalizeCampaignAdType: () => "SP",
      observeCampaignStatus: async (row) => { statusCalls.push(row); },
      eventDate: (v) => new Date(v),
      campaignChangeHistorySchema: { findOne: () => ({ lean: async () => null }) },
    }),
  );
  const event = {
    campaign_id: "55",
    dataset_id: "ads-campaign-management-campaigns",
    state: "ENABLED",
    last_updated_date_time: "2026-11-30T10:00:00Z",
    idempotency_id: "mgmt-1",
  };
  const profile = { configId: PROFILE.configId, profileId: 10 };

  models.processed.injectFault({
    method: "updateOne",
    when: (_filter, update) => update.$set?.state === "COMPLETED",
    error: new Error("worker killed"),
  });
  await assert.rejects(updateCampaignManagementData(event, profile), /worker killed/);
  await updateCampaignManagementData(event, profile);
  await updateCampaignManagementData(event, profile);

  assert.equal(rawEvents.docs.length, 1);
  assert.equal(models.processed.docs.find((doc) => doc.idempotencyId === "mgmt-1").state, "COMPLETED");
});

// ---------------------------------------------------------------- AMS V2 switch: V1 writes for V2-owned hours

const ownedByV2From = (boundary) => ({
  ownerOf: async ({ at }) => (at.getTime() >= Date.parse(boundary) ? "V2" : "V1"),
});

test("after a switch, V1 writes the hours V2 owns to its side collection and earlier hours as before", async () => {
  const models = makeModels();
  models.hourlyShadow = createFakeModel("amsv2v1shadowhourlies", { unique: [HOURLY_KEYS] });
  models.ownership = ownedByV2From("2026-11-30T11:00:00Z");
  const receipts = await persistBatch([
    trafficItem("before", { time_window_start: "2026-11-30T10:00:00Z" }),
    trafficItem("after", { time_window_start: "2026-11-30T11:00:00Z", keyword_id: 701 }),
  ], QUEUE, models);
  assert.equal(receipts.length, 2, "both messages are acknowledged after persisting");
  assert.deepEqual(models.hourly.docs.map((d) => d.startTime), ["10:00"], "reports only get V1's hour before the switch");
  assert.deepEqual(models.hourlyShadow.docs.map((d) => d.startTime), ["11:00"]);
  assert.equal(models.hourlyShadow.docs[0].clicks, 10);
  assert.equal(models.sp.docs[0].streaming.clicks, 10, "shadow clicks never enter live campaign totals");
});

test("if V2 owns an hour but no side collection is set, the message is retried instead of written to reports", async () => {
  const models = makeModels();
  models.ownership = ownedByV2From("2026-11-30T00:00:00Z");
  await assert.rejects(persistBatch([trafficItem("t-x")], QUEUE, models), /side collection/);
  assert.equal(models.hourly.docs.length, 0);
});

test("if ownership cannot be read, the message is retried instead of guessed", async () => {
  const models = makeModels();
  models.hourlyShadow = createFakeModel("amsv2v1shadowhourlies");
  models.ownership = { ownerOf: async () => { throw new Error("Cannot read AMS source ownership"); } };
  await assert.rejects(persistBatch([trafficItem("t-y")], QUEUE, models), /Cannot read AMS source ownership/);
  assert.equal(models.hourly.docs.length + models.hourlyShadow.docs.length, 0);
});

test("staged traffic and conversion use the ownership of each hour around cutover", async () => {
  const models = makeModels();
  const ownershipStore = createFakeModel("sourceOwnership");
  await ownershipStore.create({
    configId: PROFILE.configId,
    profileId: PROFILE.profileId,
    adProduct: "SP",
    metricContract: "performance",
    intervals: [{ from: new Date("2026-11-30T11:00:00Z"), to: null, source: "V2" }],
  });
  models.ownership = createOwnershipCache(ownershipStore);
  models.shadow = createFakeModel("amsv2v1shadowhourlies", { unique: [HOURLY_KEYS] });
  const { updateKeywordsHourlyData } = loadController([
    "refreshCampaignStreamingTotals", "stagedMessageKey", "markStagedStep", "hourlyModelFor", "updateKeywordsHourlyData",
  ], controllerContext(models));
  await updateKeywordsHourlyData(trafficBody("k-v1"), PROFILE);
  const boundary = "2026-11-30T16:30:00+05:30";
  await updateKeywordsHourlyData(trafficBody("k-v2", { time_window_start: boundary }), PROFILE);
  assert.deepEqual(models.hourly.docs.map(({ startTime, clicks }) => [startTime, clicks]), [["10:00", 10]]);
  assert.deepEqual(models.shadow.docs.map(({ startTime, clicks }) => [startTime, clicks]), [["11:00", 10]]);

  const { updateConversionData } = loadController(CONVERSION_FUNCTIONS, controllerContext(models));
  await updateConversionData({ ...conversion("c-v2", 10, 1, 1), time_window_start: boundary }, PROFILE,
    { sentAt: new Date("2026-11-30T12:00:00Z") });
  assert.equal(models.hourly.docs.length, 1);
  assert.equal(models.shadow.docs.length, 1, "the conversion lands on the same hourly row");
  assert.equal(models.shadow.docs[0].sales, 10);
});
