const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ensureDealPerformanceAccountIndex } = require("../../scripts/migrate-deal-performance-account-index");

const LEGACY_INDEX = {
  key: { profileId: 1, promotionId: 1 },
  name: "profileId_1_promotionId_1",
  unique: true,
};

function createCollection(initialIndexes = [], duplicateRows = []) {
  const indexes = [...initialIndexes];
  const operations = [];
  const collection = {
    listIndexes: () => ({ toArray: async () => indexes }),
    updateMany: async (...args) => operations.push(["updateMany", ...args]),
    aggregate: () => ({ toArray: async () => duplicateRows }),
    createIndex: async (key, options) => {
      operations.push(["createIndex", key, options]);
      indexes.push({ key, name: options.name, unique: options.unique });
      return options.name;
    },
    dropIndex: async (name) => {
      operations.push(["dropIndex", name]);
      const index = indexes.findIndex((item) => item.name === name);
      if (index >= 0) indexes.splice(index, 1);
    },
  };
  return { collection, indexes, operations };
}

test("Deals account index migration backfills, replaces legacy index, and is idempotent", async () => {
  const { collection, indexes, operations } = createCollection([LEGACY_INDEX]);

  const first = await ensureDealPerformanceAccountIndex(collection);
  const second = await ensureDealPerformanceAccountIndex(collection);

  assert.equal(first.created, true);
  assert.equal(first.removedLegacy, true);
  assert.equal(second.created, false);
  assert.equal(indexes.length, 1);
  assert.equal(indexes[0].name, "configId_1_profileId_1_accountType_1_promotionId_1");
  assert.equal(operations.filter(([name]) => name === "updateMany").length, 2);
  assert.equal(operations.filter(([name]) => name === "dropIndex").length, 1);
});

test("Deals account index migration stops before index changes when duplicates exist", async () => {
  const { collection, operations } = createCollection([LEGACY_INDEX], [{ _id: "duplicate" }]);

  await assert.rejects(ensureDealPerformanceAccountIndex(collection), /Duplicate Deals records/);
  assert.equal(operations.some(([name]) => name === "createIndex" || name === "dropIndex"), false);
});

test("Deals account index migration rejects an unexpected index with the target name", async () => {
  const { collection } = createCollection([{
    key: { configId: 1 },
    name: "configId_1_profileId_1_accountType_1_promotionId_1",
  }]);

  await assert.rejects(ensureDealPerformanceAccountIndex(collection), /unexpected key/);
});
