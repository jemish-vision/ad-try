const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const pLimit = require("p-limit");

function createHarness({ cronActive = true } = {}) {
  // No per-ASIN delay in tests, and the vm sandbox has no setTimeout.
  process.env.VENDOR_COMPETITOR_DELAY_MS = "0";
  const configId = "64b000000000000000000001";
  const vendorProfile = {
    configId,
    profileId: 123,
    type: "VENDOR",
    isActive: true,
    marketplaceStringId: "MARKETPLACE",
    timezone: "Asia/Kolkata",
  };
  const sellerProfile = {
    configId: "64b000000000000000000777",
    profileId: 999,
    type: "SELLER",
    isActive: true,
    marketplaceStringId: "MARKETPLACE",
    timezone: "Asia/Kolkata",
  };

  const requests = [];
  const bulkWrites = [];
  const history = [];
  let sellerTokenCalls = 0;
  let selectedProfileFilter = null;

  const competitorModel = {
    findOne: () => ({ select() { return this; }, sort() { return this; }, lean: async () => null }),
    aggregate: async () => [],
    deleteMany: async () => ({ deletedCount: 0 }),
  };

  const models = {
    "../models/productListing.model": {
      aggregate: async () => [{ asin: "B000MYASIN" }],
    },
    "../models/competitor.model": competitorModel,
    "../models/cronJobHistory.model": {},
    "../models/cronJob.model": {
      findOne: () => ({ lean: async () => (cronActive ? null : { isActive: false }) }),
    },
    "../models/vendorConfig.model": {
      findOne: () => ({ lean: async () => ({ vendorId: "amzn1.vg.test", isActive: true }) }),
    },
    "../models/marketPlaceConfig.model": {
      findOne: () => ({ lean: async () => ({ endPoint: "https://amazon.example", marketPlaceId: "MARKETPLACE" }) }),
    },
    "../models/profiles.model": {
      find: (filter) => {
        selectedProfileFilter = filter;
        const typePattern = String(filter?.type?.$regex || filter?.type || "");
        const wantsVendor = /vendor/i.test(typePattern);
        const rows = wantsVendor ? [vendorProfile] : [vendorProfile, sellerProfile];
        return { lean: async () => rows };
      },
      findOne: () => ({ select() { return this; }, lean: async () => null }),
    },
  };

  const amazonAxios = async (request) => {
    requests.push(request);
    if (request.url.includes("keywords=")) {
      return {
        status: 200,
        data: {
          items: [
            { asin: "B000MYASIN", summaries: [{ itemName: "My Brand Product", brand: "My Brand" }], attributes: {} },
            { asin: "B000COMP01", summaries: [{ itemName: "Rival Product", brand: "Rival Brand" }], attributes: {}, salesRanks: [{ classificationRanks: [{ rank: 5, title: "Health" }] }] },
          ],
        },
      };
    }
    return {
      status: 200,
      data: {
        summaries: [{ itemName: "My Brand Product", brand: "My Brand" }],
        attributes: {},
      },
    };
  };

  const mockedRequire = (name) => {
    if (models[name]) return models[name];
    if (name === "mongoose") return mongoose;
    if (name === "moment-timezone") return moment;
    if (name === "p-limit") return pLimit;
    if (name === "../helper/retryHelper") return { retryWithBackoff: (fn) => fn() };
    if (name === "../helper/amazonAxios") return amazonAxios;
    if (name === "../helper/common") {
      return {
        getActivePlanProfiles: async () => [],
        getSPAccessToken: async () => { sellerTokenCalls += 1; return null; },
        getVendorAccessToken: async () => ({ vendorAccessToken: "vendor-token" }),
        parallelBulkWrite: async (_model, operations) => { bulkWrites.push(...operations); },
        getProfile: async () => vendorProfile,
        getAllowedSyncProfiles: async () => [],
        wait: async () => {},
      };
    }
    if (name === "../helper/cronHistory.helper") {
      return {
        recordCronStart: async (payload) => { history.push({ type: "start", payload }); return { _id: "h1" }; },
        recordCronSuccess: async (payload) => { history.push({ type: "success", payload }); return { _id: "h1" }; },
        recordCronFailure: async (payload) => { history.push({ type: "failure", payload }); return { _id: "h1" }; },
        recordCronExecution: async () => ({ _id: "h1" }),
      };
    }
    if (name === "../services/redis.service") {
      return { getCacheWithLog: async () => null, setCacheWithLog: async () => true };
    }
    if (name.includes("logger")) return { cron_logs: () => {}, write_logs: () => {}, product_write_logs: () => {} };
    throw new Error(`Unexpected dependency: ${name}`);
  };

  const controllerModule = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../../api-server/controllers/products.controller.js"), "utf8"),
    { require: mockedRequire, module: controllerModule, exports: controllerModule.exports, process, console }
  );

  return {
    controller: controllerModule.exports,
    requests,
    bulkWrites,
    history,
    getSellerTokenCalls: () => sellerTokenCalls,
    getProfileFilter: () => selectedProfileFilter,
  };
}

test("Vendor competitor cron refreshes rivals with Vendor auth and records cron history", async () => {
  const harness = createHarness();

  const result = await harness.controller.cronFetchVendorCompetitors();

  assert.equal(result.isSuccess, true);
  assert.equal(result.successCount, 1);
  assert.equal(result.failCount, 0);

  // Only vendor profiles are selected; Seller data is never touched.
  assert.match(String(harness.getProfileFilter().type?.$regex || ""), /vendor/i);
  assert.equal(harness.getProfileFilter().isActive, true);
  assert.equal(harness.getSellerTokenCalls(), 0);

  // Every Amazon call used the Vendor token context.
  assert.ok(harness.requests.length >= 2);
  assert.ok(harness.requests.every((r) => r.meta.vendor === true && r.meta.sp !== true));

  // Rival written with no price (vendor has no seller pricing token).
  assert.equal(harness.bulkWrites.length, 1);
  assert.equal(harness.bulkWrites[0].updateOne.filter.asin, "B000COMP01");
  assert.equal(harness.bulkWrites[0].updateOne.update.$set.price, null);

  const success = harness.history.find((h) => h.type === "success");
  assert.ok(success, "cron success history row must be written");
  assert.equal(success.payload.cronName, "Vendor Competitor Analysis");
  assert.equal(success.payload.profileId, 123);
});

test("Vendor competitor cron does nothing when the cron is switched off", async () => {
  const harness = createHarness({ cronActive: false });

  const result = await harness.controller.cronFetchVendorCompetitors();

  assert.equal(result.skipped, true);
  assert.equal(harness.requests.length, 0);
  assert.equal(harness.history.length, 0);
});
