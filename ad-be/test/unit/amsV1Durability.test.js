const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const moment = require("moment-timezone");

const realtimeBatch = require("../../ams-worker/realtimeBatch.cjs");
const { persistBatch } = realtimeBatch;

function createInMemoryProcessedModel(seedDocs = []) {
  const docs = new Map(seedDocs.map((d) => [d.idempotencyId, { ...d }]));
  const clone = (d) => (d ? { ...d } : null);

  function matches(doc, filter = {}) {
    if (!doc) return false;
    for (const [key, cond] of Object.entries(filter)) {
      if (key === "$or") {
        if (!cond.some((sub) => matches(doc, sub))) return false;
        continue;
      }
      if (key === "$and") {
        if (!cond.every((sub) => matches(doc, sub))) return false;
        continue;
      }
      if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
        if ("$in" in cond) {
          if (!cond.$in.includes(doc[key])) return false;
        }
        if ("$lte" in cond) {
          const v = doc[key] instanceof Date ? doc[key].getTime() : Number(doc[key]);
          const t = cond.$lte instanceof Date ? cond.$lte.getTime() : Number(cond.$lte);
          if (!(v <= t)) return false;
        }
        if ("$exists" in cond) {
          const exists = doc[key] !== undefined;
          if (exists !== cond.$exists) return false;
        }
        continue;
      }
      if (cond === null) {
        if (doc[key] !== null && doc[key] !== undefined) return false;
      } else if (doc[key] !== cond) {
        return false;
      }
    }
    return true;
  }

  function applyUpdate(doc, update) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$unset) {
      for (const k of Object.keys(update.$unset)) delete doc[k];
    }
  }

  return {
    docs,
    find(filter = {}) {
      const list = [...docs.values()].filter((d) => matches(d, filter)).map(clone);
      return { lean: async () => list };
    },
    findOne(filter = {}) {
      const found = [...docs.values()].find((d) => matches(d, filter));
      return { lean: async () => clone(found) };
    },
    async updateOne(filter, update, options = {}) {
      const existing = [...docs.values()].find((d) => matches(d, filter));
      if (existing) {
        applyUpdate(existing, update);
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
      }
      if (options.upsert) {
        if (filter.idempotencyId && docs.has(filter.idempotencyId)) {
          const err = new Error("E11000 duplicate key");
          err.code = 11000;
          throw err;
        }
        const created = { ...(update.$setOnInsert || {}), ...(update.$set || {}) };
        if (!created.idempotencyId && filter.idempotencyId) created.idempotencyId = filter.idempotencyId;
        docs.set(created.idempotencyId, created);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    },
    async updateMany(filter, update) {
      let matched = 0;
      for (const doc of docs.values()) {
        if (matches(doc, filter)) {
          matched++;
          applyUpdate(doc, update);
        }
      }
      return { matchedCount: matched, modifiedCount: matched };
    },
    findOneAndUpdate(filter, update) {
      const existing = [...docs.values()].find((d) => matches(d, filter));
      if (!existing) return { lean: async () => null };
      applyUpdate(existing, update);
      return { lean: async () => clone(existing) };
    },
  };
}

function makeTrafficItem(id, receipt, campaignId = 101) {
  return {
    kind: "traffic",
    body: { idempotency_id: id, campaign_id: campaignId },
    messageId: `msg-${id}`,
    receiptHandle: receipt,
    instructions: {
      campaignKind: "SP",
      campaignOp: { updateOne: { filter: { campaignId }, update: { $inc: { "streaming.clicks": 1 } }, upsert: true } },
      hourlyOp: { updateOne: { filter: { campaignId }, update: { $inc: { clicks: 1 } }, upsert: true } },
    },
  };
}

test("persistBatch: partial failure (campaign succeeds, hourly fails) retries only hourly without double-incrementing campaign", async () => {
  const processed = createInMemoryProcessedModel();
  let campaignWrites = 0;
  let hourlyWrites = 0;
  let failHourly = true;

  const models = {
    processed,
    sp: { bulkWrite: async (ops) => { campaignWrites += ops.length; } },
    sb: { bulkWrite: async () => {} },
    sd: { bulkWrite: async () => {} },
    hourly: {
      bulkWrite: async (ops) => {
        if (failHourly) {
          failHourly = false;
          throw new Error("transient hourly failure");
        }
        hourlyWrites += ops.length;
      },
    },
    staged: { bulkWrite: async () => {} },
  };

  const batch = [makeTrafficItem("t-1", "r-1")];
  await assert.rejects(persistBatch(batch, "q-eu", models), /transient hourly failure/);
  assert.equal(campaignWrites, 1);
  assert.equal(hourlyWrites, 0);
  assert.equal(processed.docs.get("t-1").state, "IN_PROGRESS");
  assert.equal(processed.docs.get("t-1").campaignApplied, true);
  assert.equal(processed.docs.get("t-1").hourlyApplied, false);

  // Retry after hourly recovers: campaign must NOT be incremented a second time
  const receipts = await persistBatch(batch, "q-eu", models);
  assert.deepEqual(receipts, ["r-1"]);
  assert.equal(campaignWrites, 1);
  assert.equal(hourlyWrites, 1);
  assert.equal(processed.docs.get("t-1").state, "COMPLETED");

  // Duplicate SQS redelivery after completion performs zero writes
  const dupReceipts = await persistBatch(batch, "q-eu", models);
  assert.deepEqual(dupReceipts, ["r-1"]);
  assert.equal(campaignWrites, 1);
  assert.equal(hourlyWrites, 1);
});

test("persistBatch: staged write failure does not mark completed; retry stages cleanly", async () => {
  const processed = createInMemoryProcessedModel();
  const stagedRows = [];
  let failStage = true;

  const models = {
    processed,
    sp: { bulkWrite: async () => {} },
    sb: { bulkWrite: async () => {} },
    sd: { bulkWrite: async () => {} },
    hourly: { bulkWrite: async () => {} },
    staged: {
      bulkWrite: async (ops) => {
        if (failStage) {
          failStage = false;
          throw new Error("staging write failed");
        }
        stagedRows.push(...ops.map((op) => op.updateOne.update.$setOnInsert));
      },
    },
  };

  const batch = [{
    kind: "staged",
    body: { dataset_id: "sp-conversion" },
    messageId: "m-conv-1",
    receiptHandle: "r-conv-1",
    message: JSON.stringify({ Body: "{}" }),
  }];

  await assert.rejects(persistBatch(batch, "q-eu", models), /staging write failed/);
  assert.equal(stagedRows.length, 0);
  assert.equal(processed.docs.get("staged:q-eu:m-conv-1").state, "IN_PROGRESS");

  const receipts = await persistBatch(batch, "q-eu", models);
  assert.deepEqual(receipts, ["r-conv-1"]);
  assert.equal(stagedRows.length, 1);
  assert.equal(processed.docs.get("staged:q-eu:m-conv-1").state, "COMPLETED");
});

test("persistBatch: concurrent workers racing on identical idempotency_id apply metrics exactly once", async () => {
  const processed = createInMemoryProcessedModel();
  let arrivals = 0;
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });

  const origFindOneAndUpdate = processed.findOneAndUpdate.bind(processed);
  processed.findOneAndUpdate = (filter, update) => {
    const inner = origFindOneAndUpdate(filter, update);
    return {
      lean: async () => {
        arrivals++;
        if (arrivals === 2) releaseBarrier();
        await barrier;
        return inner.lean();
      },
    };
  };

  let campaignWrites = 0;
  let hourlyWrites = 0;
  const models = {
    processed,
    sp: { bulkWrite: async (ops) => { campaignWrites += ops.length; } },
    sb: { bulkWrite: async () => {} },
    sd: { bulkWrite: async () => {} },
    hourly: { bulkWrite: async (ops) => { hourlyWrites += ops.length; } },
    staged: { bulkWrite: async () => {} },
  };

  const batch = [makeTrafficItem("race-1", "r-race-1")];
  const [rA, rB] = await Promise.all([
    persistBatch(batch, "q-eu", models),
    persistBatch(batch, "q-eu", models),
  ]);

  assert.equal(campaignWrites, 1);
  assert.equal(hourlyWrites, 1);
  assert.equal(processed.docs.get("race-1").state, "COMPLETED");
  assert.ok(rA.includes("r-race-1") || rB.includes("r-race-1"));
});

test("persistBatch: partial bulkWrite error acknowledges only succeeded items and leaves failed item in SQS", async () => {
  const processed = createInMemoryProcessedModel();
  let failSecond = true;
  const spApplied = [];
  const hourlyApplied = [];

  const models = {
    processed,
    sp: {
      bulkWrite: async (ops) => {
        if (failSecond && ops.length === 2) {
          failSecond = false;
          spApplied.push(ops[0].updateOne.filter.campaignId);
          const err = new Error("partial bulk error");
          err.writeErrors = [{ index: 1, code: 50, errmsg: "TransientTimeout" }];
          throw err;
        }
        ops.forEach((op) => spApplied.push(op.updateOne.filter.campaignId));
      },
    },
    sb: { bulkWrite: async () => {} },
    sd: { bulkWrite: async () => {} },
    hourly: {
      bulkWrite: async (ops) => {
        ops.forEach((op) => hourlyApplied.push(op.updateOne.filter.campaignId));
      },
    },
    staged: { bulkWrite: async () => {} },
  };

  const item1 = makeTrafficItem("ok-1", "r-ok-1", 111);
  const item2 = makeTrafficItem("bad-2", "r-bad-2", 222);

  const partialErrors = [];
  const receipts1 = await persistBatch([item1, item2], "q-eu", models, null, {
    onPartialFailure: (errs) => partialErrors.push(...errs),
  });

  // item1 finished both campaign + hourly and is acked; item2 failed campaign write and is NOT acked
  assert.deepEqual(receipts1, ["r-ok-1"]);
  assert.equal(partialErrors.length, 1);
  assert.equal(processed.docs.get("ok-1").state, "COMPLETED");
  assert.equal(processed.docs.get("bad-2").state, "IN_PROGRESS");
  assert.equal(processed.docs.get("bad-2").campaignApplied, false);
  // item2 hourly still succeeded and was recorded, so retry only applies item2 campaign!
  assert.equal(processed.docs.get("bad-2").hourlyApplied, true);

  const receipts2 = await persistBatch([item2], "q-eu", models);
  assert.deepEqual(receipts2, ["r-bad-2"]);
  assert.deepEqual(spApplied, [111, 222]);
  assert.deepEqual(hourlyApplied, [111, 222]);
  assert.equal(processed.docs.get("bad-2").state, "COMPLETED");
});

test("persistBatch: non-duplicate processed error is never swallowed; legacy markers remain completed", async () => {
  const legacy = createInMemoryProcessedModel([{ idempotencyId: "legacy-1", createdAt: new Date() }]);
  let writes = 0;
  const legacyModels = {
    processed: legacy,
    sp: { bulkWrite: async () => { writes++; } },
    sb: { bulkWrite: async () => {} },
    sd: { bulkWrite: async () => {} },
    hourly: { bulkWrite: async () => { writes++; } },
    staged: { bulkWrite: async () => {} },
  };
  const legacyReceipts = await persistBatch([makeTrafficItem("legacy-1", "r-leg")], "q-eu", legacyModels);
  assert.deepEqual(legacyReceipts, ["r-leg"]);
  assert.equal(writes, 0);

  const brokenProcessed = {
    find: () => ({ lean: async () => [] }),
    updateOne: async () => { throw new Error("disk full"); },
  };
  await assert.rejects(
    persistBatch([makeTrafficItem("err-1", "r-err")], "q-eu", { ...legacyModels, processed: brokenProcessed }),
    /disk full/,
  );
});

test("processAMSQueue: quarantines unsupported datasets and unmatched profiles after 3 retries without silent deletion", async () => {
  const controllerPath = path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js");
  const source = fs.readFileSync(controllerPath, "utf8");
  const from = source.indexOf("async function processAMSQueue(");
  const to = source.indexOf("const incrementCampaignTotals =");
  assert.ok(from >= 0 && to > from);

  const rows = [
    { _id: "msg-unsupported", status: "PENDING", retryCount: 0, body: { marketplace_id: "m1", advertiser_id: "a1", dataset_id: "unknown-feed" } },
    { _id: "msg-unmatched", status: "PENDING", retryCount: 0, body: { marketplace_id: "missing-m", advertiser_id: "missing-a", dataset_id: "sp-conversion" } },
  ];

  const matches = (row, filter = {}) => {
    for (const [k, v] of Object.entries(filter)) {
      if (k === "$and") { if (!v.every((s) => matches(row, s))) return false; continue; }
      if (k === "$or") { if (!v.some((s) => matches(row, s))) return false; continue; }
      if (v && typeof v === "object" && !(v instanceof Date)) {
        if ("$nin" in v && v.$nin.includes(row[k])) return false;
        if ("$lt" in v && !((row[k] ?? 0) < v.$lt)) return false;
        if ("$lte" in v && !(new Date(row[k]).getTime() <= new Date(v.$lte).getTime())) return false;
        if ("$exists" in v && ((row[k] !== undefined) !== v.$exists)) return false;
        continue;
      }
      if (v === null) { if (row[k] !== null && row[k] !== undefined) return false; }
      else if (row[k] !== v) return false;
    }
    return true;
  };

  const SQSMessageSchema = {
    findOneAndUpdate(filter, update) {
      const hit = rows.find((r) => matches(r, filter));
      if (!hit) return { lean: async () => null };
      if (update.$set) Object.assign(hit, update.$set);
      return { lean: async () => ({ ...hit }) };
    },
    async updateOne(filter, update) {
      const hit = rows.find((r) => r._id === filter._id);
      if (!hit) return { matchedCount: 0 };
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) hit[k] = (hit[k] || 0) + delta;
      }
      if (update.$set) Object.assign(hit, update.$set);
      return { matchedCount: 1 };
    },
    async deleteMany({ _id: { $in } }) {
      for (const id of $in) {
        const idx = rows.findIndex((r) => r._id === id);
        if (idx >= 0) rows.splice(idx, 1);
      }
    },
  };

  const context = {
    SQSMessageSchema,
    profileSchema: { find: () => ({ lean: async () => [{ configId: "cfg1", profileId: 123, marketplaceStringId: "m1", advertiserId: "a1" }] }) },
    retryWithBackoff: (fn) => fn(),
    amsLimit: (fn) => fn(),
    ams_write_logs() {},
    sendEmailHelper: async () => {},
    buildSqsConfirmationEmail: (d) => d,
    process: { env: { RECEIVER_EMAIL: "test@example.invalid" }, pid: 1 },
    Date, Math, Promise, Error, Number, JSON,
  };
  vm.runInNewContext(source.slice(from, to) + "\nglobalThis.processAMSQueue = processAMSQueue;", context);

  // Attempt 1: unsupported is quarantined immediately; unmatched fails (retryCount=1)
  await context.processAMSQueue();
  assert.equal(rows.length, 2, "neither message should be silently deleted");
  assert.equal(rows[0].status, "QUARANTINED");
  assert.match(rows[0].quarantineReason, /Unsupported dataset_id/);
  assert.equal(rows[1].status, "PENDING");
  assert.equal(rows[1].retryCount, 1);

  // Fast-forward nextRetryAt twice to exhaust 3 retries -> QUARANTINED
  rows[1].nextRetryAt = new Date(0);
  await context.processAMSQueue();
  assert.equal(rows[1].retryCount, 2);
  assert.equal(rows[1].status, "PENDING");

  rows[1].nextRetryAt = new Date(0);
  await context.processAMSQueue();
  assert.equal(rows[1].retryCount, 3);
  assert.equal(rows[1].status, "QUARANTINED");
  assert.match(rows[1].quarantineReason, /No active matching profile/);
});

test("updateConversionData: preserves distinct orders vs units, guards out-of-order snapshots, and recomputes campaign totals safely", async () => {
  const controllerPath = path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js");
  const source = fs.readFileSync(controllerPath, "utf8");
  const convTotalsSrc = source.slice(
    source.indexOf("const updateCampaignConversionTotals ="),
    source.indexOf("async function updateCampaignBudgetUsage("),
  );
  const convFnSrc = source.slice(
    source.indexOf("async function updateConversionData("),
    source.indexOf("async function updateCampaignManagementData("),
  );

  const processed = createInMemoryProcessedModel();
  let hourlyRow = null;
  let campaignStreaming = null;
  let failCampaignTotals = false;

  const keywordsHourlyPerformanceSchema = {
    findOne() {
      return {
        select: () => ({ lean: async () => (hourlyRow ? { ...hourlyRow } : null) }),
      };
    },
    findOneAndUpdate(filter, update) {
      hourlyRow = { ...filter, ...(hourlyRow || {}), ...(update.$set || {}) };
      return { lean: async () => ({ ...hourlyRow }) };
    },
    async aggregate() {
      if (!hourlyRow) return [];
      return [{
        _id: hourlyRow.campaignId,
        totalSales: hourlyRow.sales || 0,
        totalUnits: hourlyRow.units || 0,
        totalOrders: hourlyRow.orders || 0,
      }];
    },
  };

  const campaignsSchema = {
    findOneAndUpdate(filter, update) {
      if (failCampaignTotals) throw new Error("campaign totals write failed");
      campaignStreaming = { ...filter, ...(update.$set || {}) };
      return { lean: async () => campaignStreaming };
    },
  };

  const context = {
    moment,
    Date,
    Number,
    String,
    Boolean,
    Math,
    Error,
    process: { pid: 1 },
    keywordsHourlyPerformanceSchema,
    campaignsSchema,
    sbCampaignsSchema: campaignsSchema,
    sdCampaignsSchema: campaignsSchema,
    processedSQSMessageSchema: processed,
    ...realtimeBatch,
  };
  vm.runInNewContext(convTotalsSrc + "\n" + convFnSrc + "\nglobalThis.updateConversionData = updateConversionData;", context);

  const profile = { configId: "cfg1", profileId: 10, timezone: "UTC" };

  // 1. Fail during campaign totals write: marker must NOT complete; retry succeeds cleanly
  failCampaignTotals = true;
  await assert.rejects(
    context.updateConversionData({
      dataset_id: "sp-conversion",
      idempotency_id: "conv-1",
      marketplace_id: "ATVPDKIKX0DER",
      time_window_start: "2026-11-30T10:00:00Z",
      last_updated_date_time: "2026-11-30T11:00:00Z",
      campaign_id: 500,
      ad_group_id: 600,
      keyword_id: 700,
      placement: "Top of Search",
      attributed_sales_7d: 120.5,
      attributed_units_ordered_7d: 5,
      attributed_conversions_7d: 2,
    }, profile),
    /campaign totals write failed/,
  );
  assert.equal(processed.docs.get("conv-1").state, "IN_PROGRESS");
  assert.equal(processed.docs.get("conv-1").conversionApplied, true);

  failCampaignTotals = false;
  await context.updateConversionData({
    dataset_id: "sp-conversion",
    idempotency_id: "conv-1",
    marketplace_id: "ATVPDKIKX0DER",
    time_window_start: "2026-11-30T10:00:00Z",
    last_updated_date_time: "2026-11-30T11:00:00Z",
    campaign_id: 500,
    ad_group_id: 600,
    keyword_id: 700,
    placement: "Top of Search",
    attributed_sales_7d: 120.5,
    attributed_units_ordered_7d: 5,
    attributed_conversions_7d: 2,
  }, profile);

  assert.equal(processed.docs.get("conv-1").state, "COMPLETED");
  assert.equal(hourlyRow.sales, 120.5);
  assert.equal(hourlyRow.units, 5);
  assert.equal(hourlyRow.orders, 2); // Distinct from units (5)!
  assert.equal(campaignStreaming["streaming.sales"], 120.5);
  assert.equal(campaignStreaming["streaming.units"], 5);
  assert.equal(campaignStreaming["streaming.orders"], 2);

  // 2. Out-of-order older conversion snapshot must NOT regress newer snapshot
  await context.updateConversionData({
    dataset_id: "sp-conversion",
    idempotency_id: "conv-stale",
    marketplace_id: "ATVPDKIKX0DER",
    time_window_start: "2026-11-30T10:00:00Z",
    last_updated_date_time: "2026-11-30T10:30:00Z",
    campaign_id: 500,
    ad_group_id: 600,
    keyword_id: 700,
    placement: "Top of Search",
    attributed_sales_7d: 25,
    attributed_units_ordered_7d: 1,
    attributed_conversions_7d: 1,
  }, profile);

  assert.equal(hourlyRow.sales, 120.5);
  assert.equal(hourlyRow.units, 5);
  assert.equal(hourlyRow.orders, 2);
  assert.equal(campaignStreaming["streaming.sales"], 120.5);
});

test("updateKeywordsHourlyData: partial failure retries only missing campaign increment without double-counting hourly", async () => {
  const controllerPath = path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js");
  const source = fs.readFileSync(controllerPath, "utf8");
  const incSrc = source.slice(
    source.indexOf("const incrementCampaignTotals ="),
    source.indexOf("const updateCampaignHourlyData ="),
  );
  const kwFnSrc = source.slice(
    source.indexOf("async function updateKeywordsHourlyData("),
    source.indexOf("async function updateConversionData("),
  );

  const processed = createInMemoryProcessedModel();
  let hourlyIncs = 0;
  let campaignIncs = 0;
  let failCampaign = true;

  const context = {
    moment,
    Date,
    Number,
    String,
    Boolean,
    Object,
    isNaN,
    Error,
    process: { pid: 1 },
    keywordsHourlyPerformanceSchema: {
      findOneAndUpdate() {
        hourlyIncs++;
        return { lean: async () => ({}) };
      },
    },
    campaignsSchema: {
      findOneAndUpdate() {
        if (failCampaign) {
          failCampaign = false;
          throw new Error("campaign inc failed");
        }
        campaignIncs++;
        return { lean: async () => ({}) };
      },
    },
    sbCampaignsSchema: {},
    sdCampaignsSchema: {},
    processedSQSMessageSchema: processed,
    ...realtimeBatch,
  };
  vm.runInNewContext(incSrc + "\n" + kwFnSrc + "\nglobalThis.updateKeywordsHourlyData = updateKeywordsHourlyData;", context);

  const profile = { configId: "cfg1", profileId: 10, timezone: "UTC" };
  const payload = {
    dataset_id: "sp-traffic",
    idempotency_id: "kw-1",
    marketplace_id: "ATVPDKIKX0DER",
    time_window_start: "2026-11-30T10:00:00Z",
    campaign_id: 500,
    ad_group_id: 600,
    keyword_id: 700,
    impressions: 100,
    clicks: 10,
    cost: 4.5,
  };

  await assert.rejects(context.updateKeywordsHourlyData(payload, profile), /campaign inc failed/);
  assert.equal(hourlyIncs, 1);
  assert.equal(campaignIncs, 0);
  assert.equal(processed.docs.get("kw-1").state, "IN_PROGRESS");
  assert.equal(processed.docs.get("kw-1").hourlyApplied, true);

  await context.updateKeywordsHourlyData(payload, profile);
  assert.equal(hourlyIncs, 1, "hourly must NOT be incremented again on retry");
  assert.equal(campaignIncs, 1);
  assert.equal(processed.docs.get("kw-1").state, "COMPLETED");
});

test("updateCampaignManagementData: saves dedupe marker only after bidData write and preserves Marker compatibility", async () => {
  const controllerPath = path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js");
  const source = fs.readFileSync(controllerPath, "utf8");
  const fnSrc = source.slice(
    source.indexOf("async function updateCampaignManagementData("),
    source.indexOf("async function updateAdgroupManagementData("),
  );

  // 1. Simple Marker compatibility + marker saved AFTER bidData write
  const callOrder = [];
  let failBidData = true;
  class Marker {
    constructor(doc) { this.doc = doc; }
    async save() { callOrder.push("marker:" + this.doc.idempotencyId); }
  }
  class BidData {
    constructor(doc) { this.doc = doc; }
    async save() {
      if (failBidData) {
        failBidData = false;
        throw new Error("bidData failure");
      }
      callOrder.push("bidData");
    }
    static findOne() { return { sort() { return this; }, lean: async () => null }; }
  }

  const context = {
    Number, Date, String, Array, Boolean, JSON, Error, Math, process: { pid: 1 },
    normalizeCampaignAdType: () => "SP",
    observeCampaignStatus: async () => { callOrder.push("status"); },
    eventDate: (v) => new Date(v),
    bidDataSchema: BidData,
    processedSQSMessageSchema: Marker,
    campaignChangeHistorySchema: { findOne: () => ({ lean: async () => null }) },
    ams_write_logs() {},
  };
  vm.runInNewContext(fnSrc + "\nglobalThis.run = updateCampaignManagementData;", context);

  const event = {
    campaign_id: "55",
    dataset_id: "ads-campaign-management-campaigns",
    state: "ENABLED",
    last_updated_date_time: "2026-11-30T10:00:00Z",
    idempotency_id: "mgmt-1",
  };
  await assert.rejects(context.run(event, { configId: "cfg1", profileId: 10 }), /bidData failure/);
  assert.deepEqual(callOrder, ["status"], "marker must NOT be saved when bidData fails");

  await context.run(event, { configId: "cfg1", profileId: 10 });
  assert.deepEqual(callOrder, ["status", "status", "bidData", "marker:mgmt-1"]);
});
