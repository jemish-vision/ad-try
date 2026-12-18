const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const mongoose = require("mongoose");
const moment = require("moment-timezone");

function createInventoryController() {
  const profile = {
    configId: "config-1",
    profileId: 123,
    type: "VENDOR",
    name: "Vendor Test",
    marketplaceStringId: "MARKETPLACE",
    timezone: "UTC",
  };
  const warehouseCounts = [];
  const historyUpdates = [];
  const historyQuery = {
    lean: async () => ({ _id: "cron-history-id" }),
  };
  const query = (value) => ({
    sort() { return this; },
    select() { return this; },
    lean: async () => value,
  });
  const models = {
    "../models/profiles.model": {
      findOne: () => query(profile),
    },
    "../models/vendorConfig.model": {
      findOne: () => ({
        sort() { return this; },
        lean: async () => ({ vendorId: "vendor-1", isActive: true }),
      }),
      countDocuments: async () => 1,
      find: () => query([]),
    },
    "../models/vendorInventory.model": {
      countDocuments: async (filter) => {
        warehouseCounts.push(filter);
        return 0;
      },
      findOne: () => query(null),
      find: () => query([]),
    },
    "../models/inventory.model": {
      countDocuments: async () => {
        throw new Error("Vendor summary must not use the unified inventory collection");
      },
    },
    "../models/productListing.model": {
      distinct: async () => [],
      find: () => query([]),
    },
    "../models/cronJobHistory.model": {
      findOneAndUpdate: () => historyQuery,
      findByIdAndUpdate: async (_id, update) => {
        historyUpdates.push(update);
      },
    },
  };

  const common = {
    getVendorAccessToken: async () => null,
    getActivePlanProfiles: async () => [profile],
    parallelBulkWrite: async () => {},
  };
  const fallback = new Proxy({}, {
    get: () => () => undefined,
  });
  const mockedRequire = (name) => {
    if (models[name]) return models[name];
    if (name === "mongoose") return mongoose;
    if (name === "moment-timezone") return moment;
    if (name === "p-limit") return { default: () => (callback) => callback() };
    if (name === "../helper/common") return common;
    if (name === "../../winston/cronAutomation/logger" || name === "../../winston/inventory/logger") {
      return { cron_logs: () => undefined, write_logs: () => undefined };
    }
    if (name === "fs") return fs;
    return fallback;
  };

  const controllerModule = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../../api-server/controllers/inventory.controller.js"), "utf8"),
    { require: mockedRequire, module: controllerModule, exports: controllerModule.exports, process, console, global: {} }
  );

  return {
    controller: controllerModule.exports,
    profile,
    warehouseCounts,
    historyUpdates,
  };
}

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}

test("Vendor warehouse summary checks vendorInventory before starting an auto-sync", async () => {
  const fixture = createInventoryController();
  const response = createResponse();

  await fixture.controller.getWarehouseInventorySummary({
    config: { configId: fixture.profile.configId },
    body: { profileId: fixture.profile.profileId },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.isSuccess, false);
  assert.equal(response.body.syncInProgress, false);
  assert.equal(fixture.warehouseCounts.length, 1);
  assert.equal(fixture.warehouseCounts[0].profileId, fixture.profile.profileId);
  assert.equal(fixture.warehouseCounts[0].reportPeriod, "DAY");
});

test("Vendor inventory cron history is marked failed when the Vendor token is unavailable", async () => {
  const fixture = createInventoryController();

  await fixture.controller.cronGenerateVendorInventoryReport();

  assert.equal(fixture.historyUpdates.length, 1);
  assert.equal(fixture.historyUpdates[0].status, "FAILED");
  assert.match(fixture.historyUpdates[0].error, /token missing/);
});
