const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const moment = require("moment-timezone");
const validation = require("../../api-server/helper/vendorDataValidation.helper");

const root = path.resolve(__dirname, "../..");

function loadService(name, overrides) {
  const file = path.join(root, `api-server/services/${name}.service.js`);
  const localRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(file, "utf8"),
    {
      module,
      exports: module.exports,
      Buffer,
      URLSearchParams,
      setTimeout: (callback) => {
        callback();
        return 0;
      },
      clearTimeout() {},
      setInterval,
      clearInterval,
      require: (dependency) =>
        Object.hasOwn(overrides, dependency)
          ? overrides[dependency]
          : localRequire(dependency),
    },
    { filename: file }
  );
  return module.exports;
}

const query = (value) => ({
  sort() {
    return this;
  },
  select() {
    return this;
  },
  lean() {
    return Promise.resolve(value);
  },
  then(resolve, reject) {
    return Promise.resolve(value).then(resolve, reject);
  },
});

const validPurchaseOrder = (overrides = {}) => ({
  purchaseOrderNumber: "PO-1001",
  purchaseOrderState: "NEW",
  orderDetails: {
    purchaseOrderDate: "2026-11-02T10:00:00Z",
    purchaseOrderChangedDate: "2026-11-03T10:00:00Z",
    items: [
      {
        itemSequenceNumber: 1,
        amazonProductIdentifier: "B0TEST0001",
        vendorProductIdentifier: "SKU-1",
        netCost: { amount: "12.50", currencyCode: "INR" },
        listPrice: { amount: "15.00", currencyCode: "INR" },
        orderedQuantity: { amount: "2", unitOfMeasure: "Each" },
      },
    ],
  },
  ...overrides,
});

function vendorOrderFixture({
  pages = [],
  requestError = null,
  orderDetailsResult = null,
  orderResult = null,
} = {}) {
  const requests = [];
  const orderDetailWrites = [];
  const orderWrites = [];
  const stagedImports = [];
  let processCalls = 0;
  const logs = [];
  let pageIndex = 0;
  const profile = {
    configId: "config-1",
    profileId: 123,
    marketplaceStringId: "IN",
    countryCode: "IN",
    timezone: "Asia/Kolkata",
  };
  const orderDetailsModel = {
    findOne: () => query(null),
    bulkWrite: async (operations) => {
      orderDetailWrites.push(operations);
      return orderDetailsResult || { matchedCount: operations.length, upsertedCount: 0 };
    },
  };
  const orderModel = {
    bulkWrite: async (operations) => {
      orderWrites.push(operations);
      return orderResult || { matchedCount: operations.length, upsertedCount: 0 };
    },
  };
  const overrides = {
    axios: { 
      get: async (url) => {
        requests.push(url);
        if (requestError) throw requestError;
        const page = pages[pageIndex++];
        return { data: { payload: page || { orders: [] } } };
      },
    },
    "moment-timezone": moment,
    "../helper/retryHelper": { retryWithBackoff: (operation) => operation() },
    "../helper/common": {
      getVendorAccessToken: async () => ({
        vendorAccessToken: "test-token",
        vendorId: "vendor-1",
      }),
    },
    "../helper/vendorDataValidation.helper": validation,
    "../models/marketPlaceConfig.model": {
      findOne: () => query({ endPoint: "https://vendor.invalid", marketPlaceId: "IN", name: "Amazon.in" }),
    },
    "../models/vendorConfig.model": {
      findOne: () => query({ vendorId: "vendor-1", allowedBrands: [] }),
      countDocuments: async () => 1,
    },
    "../models/orderDetails.model": orderDetailsModel,
    "../models/order.model": orderModel,
    "./vendorImportStaging.service": {
      stageVendorImport: async (input) => {
        stagedImports.push(input);
        const detailOps = input.rows.map((row) => ({
          updateOne: {
            filter: {
              configId: row.configId,
              profileId: row.profileId,
              accountType: "VENDOR",
              vendorId: row.vendorId,
              orderId: row.purchaseOrderNumber,
            },
            update: { $set: row.details },
            upsert: true,
          },
        }));
        const orderOps = input.rows.map((row) => ({
          updateOne: {
            filter: {
              configId: row.configId,
              profileId: row.profileId,
              accountType: "VENDOR",
              vendorId: row.vendorId,
              amazonOrderId: row.purchaseOrderNumber,
            },
            update: { $set: row.order },
            upsert: true,
          },
        }));
        if (detailOps.length) {
          validation.verifyVendorBulkWriteResult(
            await orderDetailsModel.bulkWrite(detailOps),
            detailOps.length,
            "Vendor PO details"
          );
          validation.verifyVendorBulkWriteResult(
            await orderModel.bulkWrite(orderOps),
            orderOps.length,
            "Vendor PO orders"
          );
        }
        return { importRunId: detailOps.length ? "po-run" : null, status: "READY" };
      },
    },
    "./reportBatchWriter.service": {
      processStagedReportBatches: async () => { processCalls++; },
    },
    "./reportStaging.service": {
      getRunManifest: async () => ({ status: "COMPLETED" }),
      RUN_STATUS: { COMPLETED: "COMPLETED" },
    },
    "../models/productListing.model": {
      find: () => query([]),
      distinct: async () => [],
    },
    "../../winston/orders/logger": { write_logs: (entry) => logs.push(entry) },
  };
  const service = loadService("vendorOrder", overrides);
  const sync = (options = {}) =>
    service.syncVendorOrdersForProfile({
      profile,
      fromDate: "2026-11-02",
      toDate: "2026-11-02",
      ...options,
    });
  return { sync, requests, orderDetailWrites, orderWrites, stagedImports, processCalls: () => processCalls, logs };
}

test("Vendor Orders sync validates before writing and persists normalized totals", async () => {
  const fixture = vendorOrderFixture({
    pages: [{ orders: [validPurchaseOrder()] }],
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, true);
  assert.equal(result.count, 1);
  assert.equal(fixture.orderDetailWrites.length, 1);
  assert.equal(fixture.orderWrites.length, 1);
  assert.equal(fixture.stagedImports.length, 1);
  assert.equal(fixture.stagedImports[0].entity, "vendorPurchaseOrders");
  assert.equal(fixture.stagedImports[0].configId, "config-1");
  assert.equal(fixture.stagedImports[0].profileId, 123);
  assert.equal(fixture.stagedImports[0].vendorId, "vendor-1");
  assert.equal(fixture.stagedImports[0].rows[0].purchaseOrderNumber, "PO-1001");
  assert.equal(fixture.processCalls(), 2);
  const details = fixture.orderDetailWrites[0][0].updateOne.update.$set;
  assert.equal(details.totalQuantity, 2);
  assert.equal(details.totalAmount, 25);
  assert.equal(details.orderItems[0].netCost.amount, "12.5");
  assert.equal(details.accountType, "VENDOR");
});

test("Vendor Orders invalid data or failed requests never produce a success-shaped partial import", async () => {
  const invalidOrder = validPurchaseOrder();
  invalidOrder.orderDetails.items[0].netCost.amount = "invalid";
  const invalidFixture = vendorOrderFixture({ pages: [{ orders: [invalidOrder] }] });
  const invalidResult = await invalidFixture.sync();
  assert.equal(invalidResult.isSuccess, false);
  assert.match(invalidResult.message, /netCost\.amount/);
  assert.equal(invalidFixture.orderDetailWrites.length, 0);
  assert.equal(invalidFixture.orderWrites.length, 0);

  const failedFixture = vendorOrderFixture({
    pages: [],
    requestError: new Error("temporary Vendor API failure"),
  });
  const failedResult = await failedFixture.sync();
  assert.equal(failedResult.isSuccess, false);
  assert.match(failedResult.message, /temporary Vendor API failure/);
  assert.equal(failedFixture.orderDetailWrites.length, 0);
  assert.equal(failedFixture.orderWrites.length, 0);
});

test("Vendor Orders sync rejects truncated pagination and invalid date ranges", async () => {
  const truncated = vendorOrderFixture({
    pages: [{ orders: [validPurchaseOrder()], pagination: { nextToken: "next-page" } }],
  });
  const truncatedResult = await truncated.sync({ maxPagesPerChunk: 1 });
  assert.equal(truncatedResult.isSuccess, false);
  assert.match(truncatedResult.message, /maxPagesPerChunk/);
  assert.equal(truncated.orderDetailWrites.length, 0);

  const invalidRange = vendorOrderFixture({ pages: [] });
  const rangeResult = await invalidRange.sync({
    fromDate: "2026-11-03",
    toDate: "2026-11-02",
  });
  assert.equal(rangeResult.isSuccess, false);
  assert.equal(invalidRange.requests.length, 0);
});

test("Vendor Orders sync deduplicates a PO repeated across pages and keeps its latest revision", async () => {
  const original = validPurchaseOrder();
  const revised = validPurchaseOrder({
    purchaseOrderState: "ACKNOWLEDGED",
    orderDetails: {
      ...validPurchaseOrder().orderDetails,
      purchaseOrderChangedDate: "2026-11-04T10:00:00Z",
      items: [
        {
          ...validPurchaseOrder().orderDetails.items[0],
          orderedQuantity: { amount: "3", unitOfMeasure: "Each" },
        },
      ],
    },
  });
  const fixture = vendorOrderFixture({
    pages: [
      { orders: [original], pagination: { nextToken: "next-page" } },
      { orders: [revised] },
    ],
  });
  const result = await fixture.sync({ maxPagesPerChunk: 2 });

  assert.equal(result.isSuccess, true);
  assert.equal(result.count, 1);
  assert.equal(fixture.orderDetailWrites[0].length, 1);
  assert.equal(
    fixture.orderDetailWrites[0][0].updateOne.update.$set.totalQuantity,
    3
  );
});

test("Vendor PO sync fails when Mongo acknowledges fewer upserts than submitted", async () => {
  const fixture = vendorOrderFixture({
    pages: [{ orders: [validPurchaseOrder()] }],
    orderDetailsResult: { matchedCount: 0, upsertedCount: 0 },
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, false);
  assert.match(result.message, /Vendor PO details.*expected 1 applied operation/);
  assert.equal(fixture.orderWrites.length, 0);
});

const matchesFilter = (document, filter) =>
  Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") {
      return expected.some((condition) => matchesFilter(document, condition));
    }
    if (expected && typeof expected === "object" && "$in" in expected) {
      return expected.$in.includes(document[key]);
    }
    if (expected && typeof expected === "object" && "$gte" in expected) {
      return document[key] && new Date(document[key]) >= expected.$gte;
    }
    return document[key] === expected;
  });

function vendorSalesFixture({
  status = "DONE",
  sourcingRows = [],
  manufacturingRows = [],
  bulkWriteError = null,
  bulkWriteResult = null,
  completedViews = [],
  legacyCompletedViews = [],
  existingSalesRows = [],
} = {}) {
  const requests = [];
  const reports = [];
  const salesWrites = [];
  const stagedImports = [];
  let processCalls = 0;
  const logs = [];
  const viewByReportId = new Map();
  let reportNumber = 0;
  const profile = {
    configId: "config-1",
    profileId: 123,
    marketplaceStringId: "IN",
    timezone: "Asia/Kolkata",
  };
  const fromDate = moment().tz(profile.timezone).subtract(4, "days").format("YYYY-MM-DD");
  const completedReports = [
    ...completedViews.map((view) => ({ view, verifiedRows: 1 })),
    ...legacyCompletedViews.map((view) => ({ view })),
  ];
  for (const [index, { view, verifiedRows }] of completedReports.entries()) {
    reports.push({
      _id: `completed-report-${index + 1}`,
      profileId: profile.profileId,
      configId: profile.configId,
      reportId: `already-${view}`,
      reportTypeId:
        view === "MANUFACTURING" ? "VENDOR_SALES_DAY_MFG" : "VENDOR_SALES_DAY",
      adProduct: "vendor-1",
      startDate: fromDate,
      endDate: fromDate,
      status: "COMPLETED",
      verifiedRows,
      updatedAt: new Date(),
    });
    viewByReportId.set(`already-${view}`, view);
  }
  const rowsByView = {
    SOURCING: sourcingRows,
    MANUFACTURING: manufacturingRows,
  };
  const axios = async (request) => {
    requests.push(request);
    const reportId = `report-${++reportNumber}`;
    viewByReportId.set(reportId, request.data.reportOptions.distributorView);
    return { data: { reportId } };
  };
  axios.get = async (url) => {
    requests.push(url);
    const reportMatch = url.match(/\/reports\/([^/]+)$/);
    if (reportMatch && !url.includes("/documents/")) {
      return {
        data: {
          processingStatus: status,
          reportDocumentId: `document-${reportMatch[1]}`,
        },
      };
    }
    const documentMatch = url.match(/\/documents\/document-(.+)$/);
    if (documentMatch) {
      return { data: { url: `https://vendor.invalid/download/${documentMatch[1]}` } };
    }
    const downloadMatch = url.match(/\/download\/(.+)$/);
    if (downloadMatch) {
      const view = viewByReportId.get(downloadMatch[1]);
      return {
        data: Buffer.from(JSON.stringify({ salesByAsin: rowsByView[view] || [] })),
      };
    }
    throw new Error(`Unexpected Vendor Sales URL: ${url}`);
  };

  const reportsSchema = {
    findOne(filter) {
      const found = reports.slice().reverse().find((report) => matchesFilter(report, filter)) || null;
      return query(found);
    },
    async create(document) {
      const created = {
        ...document,
        _id: `db-report-${reports.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      reports.push(created);
      return created;
    },
    async updateOne(filter, update) {
      const document = reports.find((report) => matchesFilter(report, filter));
      if (!document) return { matchedCount: 0 };
      Object.assign(document, update.$set || {});
      for (const key of Object.keys(update.$unset || {})) delete document[key];
      document.updatedAt = new Date();
      return { matchedCount: 1 };
    },
  };

  const vendorSalesModel = {
    find: (filter) =>
      query(existingSalesRows.filter((row) => matchesFilter(row, filter))),
    bulkWrite: async (operations) => {
      if (bulkWriteError) throw bulkWriteError;
      salesWrites.push(operations);
      return bulkWriteResult || { matchedCount: operations.length, upsertedCount: 0 };
    },
  };
  const service = loadService("vendorSales", {
    axios,
    "moment-timezone": moment,
    "../models/report.model": reportsSchema,
    "../models/marketPlaceConfig.model": {
      findOne: () => query({ endPoint: "https://vendor.invalid" }),
    },
    "../models/vendorSales.model": vendorSalesModel,
    "./vendorImportStaging.service": {
      stageVendorImport: async (input) => {
        stagedImports.push(input);
        const operations = input.rows.map((row) => ({
          updateOne: {
            filter: {
              configId: row.configId,
              profileId: row.profileId,
              vendorId: row.vendorId,
              asin: row.asin,
              reportDate: row.reportDate,
            },
            update: { $set: row },
            upsert: true,
          },
        }));
        if (operations.length) {
          validation.verifyVendorBulkWriteResult(
            await vendorSalesModel.bulkWrite(operations),
            operations.length,
            "Vendor Sales"
          );
        }
        for (const record of input.reportRecords) {
          await reportsSchema.updateOne(
            { _id: record.id, status: "IN_PROGRESS" },
            {
              $set: {
                status: "COMPLETED",
                verifiedRows: record.verifiedRows,
                completedAt: new Date(),
              },
            }
          );
        }
        return { importRunId: operations.length ? "sales-run" : null, status: "COMPLETED" };
      },
    },
    "./reportBatchWriter.service": {
      processStagedReportBatches: async () => { processCalls++; },
    },
    "./reportStaging.service": {
      getRunManifest: async () => ({ status: "COMPLETED" }),
      RUN_STATUS: { COMPLETED: "COMPLETED" },
    },
    "../../winston/cronAutomation/logger": { cron_logs: (entry) => logs.push(entry) },
    "../helper/common": { getVendorAccessToken: async () => ({ vendorAccessToken: "token" }) },
    "../helper/vendorDataValidation.helper": validation,
  });
  const sync = (options = {}) =>
    service.syncVendorSalesForRange(
      profile,
      { vendorAccessToken: "token" },
      fromDate,
      fromDate,
      { vendorId: "vendor-1", ...options }
    );
  return { sync, requests, reports, salesWrites, stagedImports, processCalls: () => processCalls, logs, fromDate };
}

const salesRow = (overrides = {}) => ({
  asin: "B0TEST0001",
  startDate: moment().tz("Asia/Kolkata").subtract(4, "days").format("YYYY-MM-DD"),
  orderedRevenue: { amount: "10", currencyCode: "INR" },
  orderedUnits: 2,
  shippedRevenue: { amount: "0", currencyCode: "INR" },
  shippedUnits: 0,
  shippedCogs: { amount: "0", currencyCode: "INR" },
  customerReturns: 0,
  ...overrides,
});

test("Vendor Sales sync validates, merges, persists, and completes both report records", async () => {
  const fixture = vendorSalesFixture({
    sourcingRows: [salesRow()],
    manufacturingRows: [
      salesRow({
        orderedRevenue: { amount: "0", currencyCode: "INR" },
        orderedUnits: 0,
        shippedRevenue: { amount: "8", currencyCode: "INR" },
        shippedUnits: 1,
        shippedCogs: { amount: "6", currencyCode: "INR" },
        customerReturns: 1,
      }),
    ],
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, true);
  assert.equal(result.count, 1);
  const stored = fixture.salesWrites[0][0].updateOne.update.$set;
  assert.equal(stored.orderedRevenue, 10);
  assert.equal(stored.orderedUnits, 2);
  assert.equal(stored.shippedRevenue, 8);
  assert.equal(stored.shippedUnits, 1);
  assert.equal(stored.shippedCogs, 6);
  assert.equal(stored.customerReturns, 1);
  assert.equal(fixture.stagedImports.length, 1);
  assert.equal(fixture.stagedImports[0].entity, "vendorSales");
  assert.equal(fixture.stagedImports[0].configId, "config-1");
  assert.equal(fixture.stagedImports[0].profileId, 123);
  assert.equal(fixture.stagedImports[0].vendorId, "vendor-1");
  assert.equal(fixture.stagedImports[0].rows.length, 1);
  assert.equal(fixture.processCalls(), 2);
  assert.equal(fixture.reports.length, 2);
  assert.ok(fixture.reports.every((report) => report.status === "COMPLETED"));
});

test("Vendor Sales invalid reports and pending reports never write or complete partial data", async () => {
  const invalid = vendorSalesFixture({
    sourcingRows: [salesRow({ orderedUnits: "12x" })],
  });
  const invalidResult = await invalid.sync();
  assert.equal(invalidResult.isSuccess, false);
  assert.match(invalidResult.message, /orderedUnits/);
  assert.equal(invalid.salesWrites.length, 0);
  assert.equal(invalid.reports[0].status, "VALIDATION_FAILED");

  const outOfRange = vendorSalesFixture({
    sourcingRows: [salesRow({ startDate: "2020-01-01" })],
  });
  const outOfRangeResult = await outOfRange.sync();
  assert.equal(outOfRangeResult.isSuccess, false);
  assert.match(outOfRangeResult.message, /outside/);
  assert.equal(outOfRange.salesWrites.length, 0);

  const pending = vendorSalesFixture({ status: "IN_PROGRESS", sourcingRows: [salesRow()] });
  const pendingResult = await pending.sync();
  assert.equal(pendingResult.isSuccess, false);
  assert.equal(pending.salesWrites.length, 0);
  assert.ok(pending.reports.every((report) => report.status === "IN_PROGRESS"));
});

test("Vendor Sales sync retains a negative manufacturing adjustment over a sourcing value", async () => {
  const fixture = vendorSalesFixture({
    sourcingRows: [salesRow()],
    manufacturingRows: [salesRow({ orderedRevenue: { amount: -951.43, currencyCode: "INR" } })],
  });
  assert.equal((await fixture.sync()).isSuccess, true);
  assert.equal(fixture.salesWrites[0][0].updateOne.update.$set.orderedRevenue, -951.43);
});

test("Vendor Sales allowlists exclude all non-approved ASINs, including an empty allowlist", async () => {
  const fixture = vendorSalesFixture({
    sourcingRows: [salesRow(), salesRow({ asin: "B0OTHER0001" })],
  });
  const result = await fixture.sync({ allowedAsins: ["b0other0001"] });
  assert.equal(result.isSuccess, true);
  assert.equal(result.count, 1);
  assert.equal(
    fixture.salesWrites[0][0].updateOne.update.$set.asin,
    "B0OTHER0001"
  );

  const empty = vendorSalesFixture({ sourcingRows: [salesRow()] });
  const skipped = await empty.sync({ allowedAsins: [] });
  assert.equal(skipped.status, "SKIPPED");
  assert.equal(empty.requests.length, 0);
  assert.equal(empty.salesWrites.length, 0);
});

test("Vendor Sales preserves data from an already-completed complementary report", async () => {
  const fixture = vendorSalesFixture({
    completedViews: ["SOURCING"],
    manufacturingRows: [
      salesRow({
        orderedRevenue: { amount: "0", currencyCode: "INR" },
        orderedUnits: 0,
        shippedRevenue: { amount: "8", currencyCode: "INR" },
        shippedUnits: 1,
        shippedCogs: { amount: "6", currencyCode: "INR" },
      }),
    ],
    existingSalesRows: [
      {
        configId: "config-1",
        profileId: 123,
        vendorId: "vendor-1",
        asin: "B0TEST0001",
        reportDate: moment().tz("Asia/Kolkata").subtract(4, "days").format("YYYY-MM-DD"),
        orderedRevenue: 10,
        orderedUnits: 2,
        shippedRevenue: 0,
        shippedUnits: 0,
        shippedCogs: 0,
        customerReturns: 0,
        currencyCode: "INR",
      },
    ],
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, true);
  const stored = fixture.salesWrites[0][0].updateOne.update.$set;
  assert.equal(stored.orderedRevenue, 10);
  assert.equal(stored.orderedUnits, 2);
  assert.equal(stored.shippedRevenue, 8);
  assert.equal(stored.shippedUnits, 1);
});

test("Vendor Sales revalidates legacy completed reports without a verified row count", async () => {
  const fixture = vendorSalesFixture({
    legacyCompletedViews: ["SOURCING"],
    sourcingRows: [salesRow()],
    manufacturingRows: [salesRow({ shippedUnits: 1 })],
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, true);
  assert.equal(fixture.salesWrites.length, 1);
  const legacyReport = fixture.reports.find(
    (report) => report.reportId === "already-SOURCING"
  );
  assert.equal(legacyReport.status, "COMPLETED");
  assert.equal(legacyReport.verifiedRows, 1);
});

test("Vendor Sales report records remain retryable if the database write fails", async () => {
  const fixture = vendorSalesFixture({
    sourcingRows: [salesRow()],
    bulkWriteError: new Error("database write failed"),
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, false);
  assert.match(result.message, /database write failed/);
  assert.ok(fixture.reports.every((report) => report.status === "IN_PROGRESS"));
});

test("Vendor Sales does not complete report manifests when Mongo write counts do not reconcile", async () => {
  const fixture = vendorSalesFixture({
    sourcingRows: [salesRow()],
    bulkWriteResult: { matchedCount: 0, upsertedCount: 0 },
  });
  const result = await fixture.sync();

  assert.equal(result.isSuccess, false);
  assert.match(result.message, /Vendor Sales.*expected 1 applied operation/);
  assert.ok(fixture.reports.every((report) => report.status === "IN_PROGRESS"));
});
