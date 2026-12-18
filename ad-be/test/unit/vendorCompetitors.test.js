const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const pLimit = require("p-limit");

function createProductsController() {
  const configId = "64b000000000000000000001";
  const profile = {
    configId: new mongoose.Types.ObjectId(configId),
    profileId: 123,
    type: "VENDOR",
    marketplaceStringId: "MARKETPLACE",
    timezone: "UTC",
  };
  const cache = new Map();
  const requests = [];
  const bulkWrites = [];
  const pipelines = [];
  let sellerTokenRequests = 0;

  const competitorQuery = {
    select() { return this; },
    sort() { return this; },
    async lean() { return null; },
  };
  const models = {
    "../models/productListing.model": {},
    "../models/competitor.model": {
      findOne: () => competitorQuery,
      aggregate: async (pipeline) => {
        pipelines.push(pipeline);
        if (pipeline.some((stage) => stage.$group)) {
          return [{ brand: "Competitor Brand", count: 1 }];
        }
        return [{
          lists: [{
            asin: "B000COMP01",
            brand: "Competitor Brand",
            price: null,
            classificationRanks: 12,
          }],
          totalRecords: 1,
        }];
      },
    },
    "../models/cronJobHistory.model": {},
    "../models/cronJob.model": {
      findOne: () => ({ lean: async () => null }),
    },
    "../models/vendorConfig.model": {
      findOne: () => ({ lean: async () => ({ vendorId: "amzn1.vg.test", isActive: true }) }),
    },
    "../helper/cronHistory.helper": {
      recordCronStart: async () => ({ _id: "history-id" }),
      recordCronSuccess: async () => ({ _id: "history-id" }),
      recordCronFailure: async () => ({ _id: "history-id" }),
      recordCronExecution: async () => ({ _id: "history-id" }),
    },
    "../models/marketPlaceConfig.model": {
      findOne: () => ({ lean: async () => ({ endPoint: "https://amazon.example", marketPlaceId: "MARKETPLACE" }) }),
    },
    "../models/profiles.model": {
      findOne: () => ({
        select() { return this; },
        lean: async () => null,
      }),
    },
  };

  const amazonAxios = async (request) => {
    requests.push(request);
    if (request.url.includes("keywords=")) {
      return {
        status: 200,
        data: {
          items: [{
            asin: "B000COMP01",
            summaries: [{ itemName: "Competitor Product", brand: "Competitor Brand" }],
            attributes: { item_form: [{ value: "capsule" }] },
            salesRanks: [{ classificationRanks: [{ rank: 12, title: "Health" }] }],
          }],
        },
      };
    }
    if (request.url.includes("identifiers=")) {
      return {
        status: 200,
        data: {
          items: [{
            asin: "B000COMP01",
            summaries: [{ itemName: "Competitor Product", brand: "Competitor Brand" }],
            attributes: { item_form: [{ value: "capsule" }] },
            salesRanks: [{ classificationRanks: [{ rank: 12, title: "Health" }] }],
          }],
        },
      };
    }
    return {
      status: 200,
      data: {
        summaries: [{ itemName: "My Brand Product", brand: "My Brand" }],
        attributes: { item_form: [{ value: "capsule" }] },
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
        getSPAccessToken: async () => { sellerTokenRequests += 1; return null; },
        getVendorAccessToken: async () => ({ vendorAccessToken: "vendor-token" }),
        parallelBulkWrite: async (_model, operations) => { bulkWrites.push(...operations); },
        getProfile: async () => profile,
        getAllowedSyncProfiles: async () => [],
      };
    }
    if (name === "../services/redis.service") {
      return {
        getCacheWithLog: async (key) => cache.get(key) || null,
        setCacheWithLog: async (key, value) => { cache.set(key, value); },
      };
    }
    if (name.includes("logger")) return { cron_logs: () => {}, write_logs: () => {}, product_write_logs: () => {} };
    throw new Error(`Unexpected dependency: ${name}`);
  };

  const controllerModule = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../../api-server/controllers/products.controller.js"), "utf8"),
    { require: mockedRequire, module: controllerModule, exports: controllerModule.exports, process, console }
  );

  return { controller: controllerModule.exports, configId, profile, requests, bulkWrites, pipelines, getSellerTokenRequests: () => sellerTokenRequests };
}

test("Vendor competitor list uses Vendor Catalog auth and includes items when Seller pricing auth is unavailable", async () => {
  const fixture = createProductsController();
  const response = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
  };

  await fixture.controller.getCompetitorsData({
    config: { configId: fixture.configId },
    body: { profileId: fixture.profile.profileId, asin: "B000MYASIN" },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.isSuccess, true);
  assert.equal(response.body.data.lists[0].asin, "B000COMP01");
  assert.equal(response.body.data.showUnpriced, true);
  assert.equal(response.body.data.priceAvailable, false);
  assert.equal(response.body.data.isVendor, true);
  assert.equal(fixture.getSellerTokenRequests(), 0);
  assert.ok(fixture.requests.length >= 3);
  assert.ok(fixture.requests.every((request) => request.meta.vendor === true && request.meta.sp !== true));
  assert.equal(fixture.bulkWrites[0].updateOne.update.$set.price, null);

  const match = fixture.pipelines[0][0].$match;
  assert.equal(String(match.configId), fixture.configId);
  assert.equal(Object.hasOwn(match, "price"), false);

  const brandsResponse = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
  };
  await fixture.controller.getCompetitorBrands({
    config: { configId: fixture.configId },
    body: { profileId: fixture.profile.profileId, asin: "B000MYASIN" },
  }, brandsResponse);
  assert.equal(brandsResponse.body.isSuccess, true);
  assert.equal(brandsResponse.body.data[0].brand, "Competitor Brand");
  assert.equal(Object.hasOwn(fixture.pipelines[1][0].$match, "price"), false);
});
