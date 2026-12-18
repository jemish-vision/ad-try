const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const moment = require("moment-timezone");
const mongoose = require("mongoose");
const toPlainObject = (value) => JSON.parse(JSON.stringify(value));

function createDealsController(profile, vendorContext = null, options = {}) {
  const calls = { profileFilter: null, pipelines: [], countFilter: null, vendorContextArgs: null, logs: [] };
  const models = {
    "../models/dealPerformance.model": {
      aggregate: async (pipeline) => {
        calls.pipelines.push(pipeline);
        return [];
      },
      countDocuments: async (filter) => {
        calls.countFilter = filter;
        return 0;
      },
    },
    "../models/profiles.model": {
      findOne: (filter) => {
        calls.profileFilter = filter;
        return { lean: async () => profile };
      },
    },
    "../models/marketPlaceConfig.model": options.marketPlaceConfigSchema || {},
    "../models/report.model": options.reportsSchema || {},
    "../models/cronJobHistory.model": options.cronJobHistorySchema || {},
    "./inventory.controller": {
      resolveVendorInventoryContext: async (...args) => {
        calls.vendorContextArgs = args;
        return vendorContext;
      },
    },
    "../helper/common": options.common || {},
    "../helper/reportFile.helper": options.reportFileHelper || {},
    "../helper/retryHelper": options.retryHelper || {},
    "../helper/amazonAxios": options.amazonAxios || (() => Promise.resolve({ data: {} })),
    "../../winston/cronAutomation/logger": { cron_logs: (entry) => calls.logs.push(entry) },
    "../../winston/utility/logger": { write_logs: () => undefined },
  };
  const fallback = new Proxy({}, { get: () => () => undefined });
  const mockedRequire = (name) => {
    if (models[name]) return models[name];
    if (name === "mongoose") return mongoose;
    if (name === "moment-timezone") return moment;
    if (name === "fs") return options.fs || fs;
    if (name === "stream-chain") {
      const { chain } = require("stream-chain");
      return { chain: (steps) => chain(Array.from(steps)) };
    }
    if (name === "stream-json") return require("stream-json");
    if (name === "stream-json/filters/Pick") return require("stream-json/filters/Pick");
    if (name === "stream-json/streamers/StreamArray") return require("stream-json/streamers/StreamArray");
    if (name === "../helper/dealPerformance.helper") return require("../../api-server/helper/dealPerformance.helper");
    return fallback;
  };

  const controllerModule = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../../api-server/controllers/deals.controller.js"), "utf8"),
    { require: mockedRequire, module: controllerModule, exports: controllerModule.exports, process, console }
  );

  return { controller: controllerModule.exports, calls };
}

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("Vendor Deals endpoints scope records and product metrics to the selected profile", async () => {
  const profile = {
    configId: "config-vendor",
    profileId: 123,
    type: "vendor",
    isActive: true,
    timezone: "UTC",
  };
  const vendorContext = { vendorId: "vendor-1", allowedAsins: ["ASIN-1"] };
  const fixture = createDealsController(profile, vendorContext);
  const listResponse = createResponse();
  await fixture.controller.getDealsList({
    config: { configId: profile.configId },
    query: { profileId: String(profile.profileId), search: "ASIN-2" },
  }, listResponse);

  assert.equal(listResponse.body.isSuccess, true);
  assert.equal(fixture.calls.profileFilter.isActive, true);
  assert.deepEqual(toPlainObject(fixture.calls.vendorContextArgs), [profile.configId, "123"]);
  const listFilter = fixture.calls.pipelines[0][0].$match;
  assert.equal(listFilter.configId, profile.configId);
  assert.equal(listFilter.accountType, "VENDOR");
  assert.equal(listFilter.vendorId, "vendor-1");
  assert.deepEqual(toPlainObject(listFilter["includedProducts.asin"].$in), ["ASIN-1"]);
  assert.deepEqual(
    toPlainObject(listFilter.$and[0].$or[2]["includedProducts.asin"].$in),
    []
  );
  assert.ok(fixture.calls.pipelines[0].some((stage) => stage.$addFields?.includedProducts?.$filter));
  assert.equal(fixture.calls.countFilter.accountType, "VENDOR");

  const statsResponse = createResponse();
  await fixture.controller.getDealsDashboardStats({
    config: { configId: profile.configId },
    query: { profileId: String(profile.profileId) },
  }, statsResponse);
  assert.equal(statsResponse.body.isSuccess, true);
  assert.ok(fixture.calls.pipelines[1].some((stage) => stage.$unwind === "$includedProducts"));
  assert.deepEqual(toPlainObject(fixture.calls.pipelines[1][2].$match["includedProducts.asin"].$in), ["ASIN-1"]);
});

test("Seller Deals list remains compatible with untagged historical rows", async () => {
  const profile = {
    configId: "config-seller",
    profileId: 456,
    type: "sp",
    isActive: true,
    timezone: "UTC",
  };
  const fixture = createDealsController(profile);
  const response = createResponse();

  await fixture.controller.getDealsList({
    config: { configId: profile.configId },
    query: { profileId: String(profile.profileId) },
  }, response);

  const sellerScope = fixture.calls.pipelines[0][0].$match.$or;
  assert.deepEqual(toPlainObject(sellerScope[0]), { accountType: "SELLER" });
  assert.deepEqual(toPlainObject(sellerScope[1]), { accountType: { $exists: false } });
  assert.deepEqual(toPlainObject(sellerScope[2]), { accountType: null });
  assert.equal(response.body.isSuccess, true);
});

test("Vendor Deals cron uses Vendor credentials and persists scoped report rows", async () => {
  const profile = {
    configId: "config-vendor",
    profileId: 123,
    type: "vendor",
    isActive: true,
    timezone: "UTC",
    marketplaceStringId: "marketplace-1",
  };
  const writes = [];
  const amazonRequests = [];
  const reportUpdates = [];
  let reportFileCalls = 0;
  let streamCalls = 0;
  const cronHistoryQuery = {
    lean: async () => ({ _id: "cron-1" }),
  };
  const common = {
    getActivePlanProfiles: async (_profileId, accountType) => accountType === "vendor" ? [profile] : [],
    getAllowedSyncProfiles: async () => [],
    getVendorAccessToken: async () => ({ vendorAccessToken: "vendor-access-token", vendorId: "vendor-1" }),
    getSPAccessToken: async () => {
      throw new Error("Vendor sync must not request Seller credentials");
    },
    parallelBulkWrite: async (_model, operations) => writes.push(...operations),
  };
  const reportsSchema = {
    findOne: () => ({
      lean() { return this; },
      sort: async () => ({ reportId: "report-1", status: "PENDING" }),
    }),
    updateOne: async (...args) => reportUpdates.push(args),
  };
  const fixture = createDealsController(profile, {
    vendorId: "vendor-1",
    allowedAsins: ["ASIN-1"],
  }, {
    common,
    reportsSchema,
    marketPlaceConfigSchema: {
      findOne: () => ({ lean: async () => ({ endPoint: "https://amazon.invalid" }) }),
    },
    cronJobHistorySchema: {
      findOneAndUpdate: () => cronHistoryQuery,
      findByIdAndUpdate: async () => undefined,
    },
    reportFileHelper: {
      withDownloadedReportFile: async (_url, _downloadFile, processFile) => {
        reportFileCalls += 1;
        return processFile("report.json");
      },
    },
    retryHelper: {
      retryWithBackoff: async (request) => request(),
    },
    fs: {
      createReadStream: () => {
        streamCalls += 1;
        return Readable.from([JSON.stringify({
          promotions: [{
            promotionId: "promotion-1",
            revenue: 500,
            unitsSold: 50,
            glanceViews: 500,
            includedProducts: [
              { asin: "ASIN-1", productRevenue: 30, productUnitsSold: 2, productGlanceViews: 10 },
              { asin: "ASIN-2", productRevenue: 70, productUnitsSold: 8, productGlanceViews: 90 },
            ],
          }],
        })]);
      },
    },
    amazonAxios: async (request) => {
      amazonRequests.push(request);
      if (request.url.includes("/documents/")) {
        return { data: { url: "https://amazon.invalid/report-document" } };
      }
      return {
        data: {
          processingStatus: "DONE",
          reportDocumentId: "document-1",
        },
      };
    },
  });

  await fixture.controller.cronSyncDealPerformance();

  assert.equal(amazonRequests.length, 2, JSON.stringify(toPlainObject(fixture.calls.logs)));
  assert.ok(amazonRequests.every((request) => request.headers["x-amz-access-token"] === "vendor-access-token"));
  assert.ok(amazonRequests.every((request) => request.meta.vendor === true));
  assert.equal(reportFileCalls, 1);
  assert.equal(streamCalls, 1);
  assert.equal(writes.length, 1, JSON.stringify(toPlainObject(fixture.calls.logs)));
  assert.equal(writes[0].updateOne.filter.accountType, "VENDOR");
  assert.equal(writes[0].updateOne.filter.configId, profile.configId);
  assert.equal(writes[0].updateOne.filter.profileId, profile.profileId);
  assert.equal(writes[0].updateOne.update.$set.vendorId, "vendor-1");
  assert.deepEqual(toPlainObject(writes[0].updateOne.update.$set.includedProducts.map(({ asin }) => asin)), ["ASIN-1"]);
  assert.equal(writes[0].updateOne.update.$set.revenue, 30);
  assert.equal(reportUpdates[0][1].$set.status, "COMPLETED");
});
