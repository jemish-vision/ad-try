const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const helper = require("../../api-server/helper/vendorStagedImport.helper");
const { migrateVendorSalesIndex } = require("../../scripts/migrate-vendor-sales-index");

const root = path.resolve(__dirname, "../..");

function loadModule(relativePath, overrides = {}) {
  const file = path.join(root, relativePath);
  const localRequire = createRequire(file);
  const module = { exports: {} };
  const context = {
    module,
    exports: module.exports,
    process,
    require: (dependency) =>
      Object.hasOwn(overrides, dependency)
        ? overrides[dependency]
        : localRequire(dependency),
  };
  const source = fs.readFileSync(file, "utf8");
  require("node:vm").runInNewContext(source, context, { filename: file });
  return module.exports;
}

function queryResult(rows) {
  return {
    select() {
      return this;
    },
    lean() {
      return Promise.resolve(rows);
    },
  };
}

const matchesFilter = (document, filter) =>
  Object.entries(filter).every(([field, value]) => {
    if (field === "$or") {
      return value.some((condition) => matchesFilter(document, condition));
    }
    return document[field] === value;
  });

test("Vendor Sales upserts are scoped to the current account and carry a source fence", () => {
  const operation = helper.buildVendorSalesUpsertOp(
    {
      configId: "config-a",
      profileId: 123,
      vendorId: "vendor-a",
      asin: "B0TEST0001",
      reportDate: "2026-11-02",
      orderedRevenue: 10,
      orderedUnits: 2,
      shippedRevenue: 8,
      shippedUnits: 1,
      shippedCogs: 6,
      customerReturns: 0,
      currencyCode: "INR",
    },
    100,
    "run-1"
  );
  assert.deepEqual(operation.updateOne.filter, {
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    asin: "B0TEST0001",
    reportDate: "2026-11-02",
  });
  assert.equal(operation.updateOne.upsert, true);
  assert.equal(
    operation.updateOne.update[0].$set.vendorImportRunId.$cond[1].$literal,
    "run-1"
  );
  assert.deepEqual(
    operation.updateOne.update[0].$set.orderedRevenue.$cond[2],
    "$orderedRevenue"
  );
});

test("Vendor purchase orders build account-scoped writes for both collections", () => {
  const operations = helper.buildVendorPurchaseOrderOps(
    {
      configId: "config-a",
      profileId: 123,
      vendorId: "vendor-a",
      purchaseOrderNumber: "PO-1001",
      details: { orderCreatedTime: "2026-11-02T10:00:00.000Z", totalAmount: 25 },
      order: { purchaseDate: "2026-11-02T10:00:00.000Z", itemPrice: 25 },
    },
    100,
    "run-1"
  );
  assert.deepEqual(operations.details.updateOne.filter, {
    configId: "config-a",
    profileId: 123,
    accountType: "VENDOR",
    vendorId: "vendor-a",
    orderId: "PO-1001",
  });
  assert.deepEqual(operations.order.updateOne.filter, {
    configId: "config-a",
    profileId: 123,
    accountType: "VENDOR",
    vendorId: "vendor-a",
    amazonOrderId: "PO-1001",
  });
  assert.equal(
    operations.details.updateOne.update[0].$set.orderCreatedTime.$cond[1].$literal.toISOString(),
    "2026-11-02T10:00:00.000Z"
  );
});

test("Vendor PO writer requires acknowledged writes from both collections", async () => {
  const writes = [];
  let orderWrites = 0;
  const verifier = loadModule("api-server/helper/vendorStagedImport.helper.js", {
    "./vendorDataValidation.helper": require("../../api-server/helper/vendorDataValidation.helper"),
    "../models/orderDetails.model": {
      bulkWrite: async (operations) => {
        writes.push(operations);
        return { matchedCount: operations.length, upsertedCount: 0 };
      },
    },
    "../models/order.model": {
      bulkWrite: async (operations) => {
        orderWrites++;
        writes.push(operations);
        return { matchedCount: operations.length, upsertedCount: 0 };
      },
    },
  });
  const row = {
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    purchaseOrderNumber: "PO-1001",
    details: { totalAmount: 25, totalQuantity: 2 },
    order: { itemPrice: 25 },
  };

  await verifier.writeVendorBatch("vendorPurchaseOrders", [row], {
    sourceVersion: 100,
    importRunId: "run-1",
  });
  assert.equal(writes.length, 2);
  assert.equal(orderWrites, 1);
  assert.equal(writes[0][0].updateOne.filter.vendorId, "vendor-a");
  assert.equal(writes[1][0].updateOne.filter.vendorId, "vendor-a");

  const failedVerifier = loadModule("api-server/helper/vendorStagedImport.helper.js", {
    "./vendorDataValidation.helper": require("../../api-server/helper/vendorDataValidation.helper"),
    "../models/orderDetails.model": {
      bulkWrite: async () => ({ matchedCount: 0, upsertedCount: 0 }),
    },
    "../models/order.model": {
      bulkWrite: async () => assert.fail("order collection must not write after a details failure"),
    },
  });
  await assert.rejects(
    failedVerifier.writeVendorBatch("vendorPurchaseOrders", [row], {
      sourceVersion: 100,
      importRunId: "run-1",
    }),
    /Vendor PO details.*expected 1 applied operation/
  );
});

test("Vendor staging publishes only complete manifests with report links and identity keys", async () => {
  const savedManifests = new Map();
  const batches = [];
  const addedKeys = [];
  const reportUpdates = [];
  const service = loadModule("api-server/services/vendorImportStaging.service.js", {
    "./redis.service": {
      redisClient: {
        sAdd: async (key, values) => addedKeys.push({ key, values }),
        expire: async () => 1,
      },
    },
    "./reportStaging.service": {
      MANIFEST_KEY_PREFIX: "import_manifest:",
      RUN_STATUS: {
        STAGING: "STAGING",
        READY: "READY",
        COMPLETED: "COMPLETED",
        VALIDATION_FAILED: "VALIDATION_FAILED",
      },
      saveRunManifest: async (runId, values) => {
        savedManifests.set(runId, {
          ...savedManifests.get(runId),
          ...values,
        });
      },
      stageBatchInRedis: async (...args) => batches.push(args),
    },
    "../helper/vendorStagedImport.helper": helper,
    "../models/report.model": {
      updateOne: async (filter, update) => {
        reportUpdates.push({ filter, update });
        return { matchedCount: 1 };
      },
    },
  });
  const stagedRows = [
    {
      configId: "config-a", profileId: 123, vendorId: "vendor-a",
      asin: "B0TEST0001", reportDate: "2026-11-02",
    },
    {
      configId: "config-a", profileId: 123, vendorId: "vendor-a",
      asin: "B0TEST0002", reportDate: "2026-11-02",
    },
  ];

  const result = await service.stageVendorImport({
    entity: "vendorSales",
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    rows: stagedRows,
    reportRecords: [{ id: "report-1", verifiedRows: 2 }],
    expectedVendorMetrics: { orderedUnits: 4 },
  });

  const manifest = savedManifests.get(result.importRunId);
  assert.equal(result.status, "READY");
  assert.equal(manifest.status, "READY");
  assert.equal(manifest.expectedRows, 2);
  assert.equal(manifest.expectedUniqueKeys, 2);
  assert.equal(manifest.expectedBatches, 1);
  assert.equal(
    JSON.stringify(manifest.vendorReportRecords),
    JSON.stringify([{ id: "report-1", verifiedRows: 2 }])
  );
  assert.equal(addedKeys[0].values.length, 2);
  assert.equal(batches.length, 1);
  assert.equal(batches[0][1], "vendorSales");
  assert.equal(reportUpdates[0].filter._id, "report-1");
  assert.equal(reportUpdates[0].filter.status, "IN_PROGRESS");
  assert.equal(reportUpdates[0].update.$set.status, "STAGED");
  assert.equal(reportUpdates[0].update.$set.importRunId, result.importRunId);
});

test("Vendor staging rejects duplicate identities instead of silently losing rows", async () => {
  const service = loadModule("api-server/services/vendorImportStaging.service.js", {
    "./redis.service": { redisClient: {} },
    "./reportStaging.service": {
      MANIFEST_KEY_PREFIX: "import_manifest:",
      RUN_STATUS: { STAGING: "STAGING" },
      saveRunManifest: async () => assert.fail("duplicate rows must be rejected before persistence"),
      stageBatchInRedis: async () => assert.fail("duplicate rows must not be queued"),
    },
    "../helper/vendorStagedImport.helper": helper,
  });
  await assert.rejects(
    service.stageVendorImport({
      entity: "vendorSales",
      configId: "config-a",
      profileId: 123,
      vendorId: "vendor-a",
      rows: [
        {
          configId: "config-a", profileId: 123, vendorId: "vendor-a",
          asin: "B0TEST0001", reportDate: "2026-11-02",
        },
        {
          configId: "config-a", profileId: 123, vendorId: "vendor-a",
          asin: "B0TEST0001", reportDate: "2026-11-02",
        },
      ],
    }),
    /duplicate row identities/
  );
});

test("Vendor PO staging records a recoverable report only after the full batch is staged", async () => {
  const savedManifests = new Map();
  const reports = [];
  let batchCount = 0;
  const service = loadModule("api-server/services/vendorImportStaging.service.js", {
    "./redis.service": {
      redisClient: {
        sAdd: async () => 1,
        expire: async () => 1,
      },
    },
    "./reportStaging.service": {
      MANIFEST_KEY_PREFIX: "import_manifest:",
      RUN_STATUS: {
        STAGING: "STAGING",
        READY: "READY",
        COMPLETED: "COMPLETED",
        VALIDATION_FAILED: "VALIDATION_FAILED",
      },
      saveRunManifest: async (runId, values) => {
        savedManifests.set(runId, {
          ...savedManifests.get(runId),
          ...values,
        });
      },
      stageBatchInRedis: async () => { batchCount++; },
    },
    "../helper/vendorStagedImport.helper": helper,
    "../models/report.model": {
      create: async (report) => {
        reports.push(report);
        return { _id: "po-report-1" };
      },
      updateOne: async () => ({ matchedCount: 1 }),
    },
  });
  const result = await service.stageVendorImport({
    entity: "vendorPurchaseOrders",
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    startDate: "2026-11-02",
    endDate: "2026-11-03",
    rows: [{
      configId: "config-a",
      profileId: 123,
      vendorId: "vendor-a",
      purchaseOrderNumber: "PO-1001",
      details: { totalAmount: 25, totalQuantity: 2 },
      order: { itemPrice: 25 },
    }],
    expectedVendorMetrics: { totalAmount: 25, totalQuantity: 2 },
  });

  assert.equal(batchCount, 1);
  assert.equal(result.status, "READY");
  assert.equal(savedManifests.get(result.importRunId).reportId, `vendor-po-${result.importRunId}`);
  assert.equal(reports[0].status, "STAGED");
  assert.equal(reports[0].reportTypeId, "VENDOR_PO_SYNC");
  assert.equal(reports[0].importRunId, result.importRunId);
});

test("Vendor Sales read-back checks exact keys within the requested account", async () => {
  const row = {
    asin: "B0TEST0001",
    reportDate: "2026-11-02",
  };
  const key = helper.vendorRowKey("vendorSales", row);
  const salesRows = [
    {
      configId: "config-a",
      profileId: 123,
      vendorId: "vendor-a",
      ...row,
      orderedRevenue: 10,
      orderedUnits: 2,
      shippedRevenue: 8,
      shippedUnits: 1,
      shippedCogs: 6,
      customerReturns: 0,
      vendorImportRunId: "run-a",
      vendorImportSourceVersion: 100,
    },
    {
      configId: "config-b",
      profileId: 123,
      vendorId: "vendor-a",
      ...row,
      vendorImportRunId: "other-run",
      vendorImportSourceVersion: 100,
    },
  ];
  const salesModel = {
    find(filter) {
      return queryResult(
        salesRows.filter((document) => matchesFilter(document, filter))
      );
    },
  };
  const verifier = loadModule("api-server/helper/vendorStagedImport.helper.js", {
    "./vendorDataValidation.helper": require("../../api-server/helper/vendorDataValidation.helper"),
    "../services/redis.service": { redisClient: { sMembers: async () => [key] } },
    "../models/vendorSales.model": salesModel,
  });
  const result = await verifier.verifyVendorImportRun({
    importRunId: "run-a",
    entity: "vendorSales",
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    sourceVersion: 100,
    expectedUniqueKeys: 1,
    expectedVendorMetrics: {
      orderedRevenue: 10,
      orderedUnits: 2,
      shippedRevenue: 8,
      shippedUnits: 1,
      shippedCogs: 6,
      customerReturns: 0,
    },
  });
  assert.equal(result.actualCount, 1);
  assert.equal(result.totalAccounted, 1);
});

test("Vendor PO read-back refuses to complete unless both collections contain each exact PO", async () => {
  const key = helper.vendorRowKey("vendorPurchaseOrders", {
    purchaseOrderNumber: "PO-1001",
  });
  const doc = {
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    accountType: "VENDOR",
    totalAmount: 25,
    totalQuantity: 2,
    vendorImportRunId: "run-a",
    vendorImportSourceVersion: 100,
  };
  const modelFor = (idField, idValue) => ({
    find(filter) {
      return queryResult(
        filter.$or.some((condition) => condition[idField] === idValue) &&
          matchesFilter(doc, Object.fromEntries(
            Object.entries(filter).filter(([field]) => field !== "$or")
          ))
          ? [{ ...doc, [idField]: idValue }]
          : []
      );
    },
  });
  const redis = { redisClient: { sMembers: async () => [key] } };
  const loadVerifier = (hasOrder) =>
    loadModule("api-server/helper/vendorStagedImport.helper.js", {
      "./vendorDataValidation.helper": require("../../api-server/helper/vendorDataValidation.helper"),
      "../services/redis.service": redis,
      "../models/orderDetails.model": modelFor("orderId", "PO-1001"),
      "../models/order.model": hasOrder
        ? modelFor("amazonOrderId", "PO-1001")
        : modelFor("amazonOrderId", "PO-OTHER"),
    });
  const manifest = {
    importRunId: "run-a",
    entity: "vendorPurchaseOrders",
    configId: "config-a",
    profileId: 123,
    vendorId: "vendor-a",
    sourceVersion: 100,
    expectedUniqueKeys: 1,
    expectedVendorMetrics: { totalAmount: 25, totalQuantity: 2 },
  };

  const verified = await loadVerifier(true).verifyVendorImportRun(manifest);
  assert.equal(verified.totalAccounted, 1);
  await assert.rejects(
    loadVerifier(false).verifyVendorImportRun(manifest),
    /missing from one or both collections/
  );
});

test("Vendor Sales index migration creates the account index before dropping the legacy index", async () => {
  const operations = [];
  let indexes = [
    { name: "_id_", key: { _id: 1 }, unique: true },
    {
      name: "profileId_1_vendorId_1_asin_1_reportDate_1",
      key: { profileId: 1, vendorId: 1, asin: 1, reportDate: 1 },
      unique: true,
    },
  ];
  const collection = {
    listIndexes: () => ({ toArray: async () => indexes }),
    createIndex: async (key, options) => {
      operations.push("create");
      indexes.push({ name: options.name, key, unique: true });
    },
    dropIndex: async (name) => {
      operations.push(`drop:${name}`);
    },
  };

  const result = await migrateVendorSalesIndex(collection);
  assert.deepEqual(operations, [
    "create",
    "drop:profileId_1_vendorId_1_asin_1_reportDate_1",
  ]);
  assert.equal(result.created, true);
  assert.equal(result.removedLegacy, true);
});
