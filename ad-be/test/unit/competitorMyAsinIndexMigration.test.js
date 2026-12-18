const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ensureCompetitorMyAsinIndex } = require("../../scripts/migrate-competitor-my-asin-index");

function createCollection(initialIndexes = []) {
  const indexes = [...initialIndexes];
  const collection = {
    listIndexes: () => ({ toArray: async () => indexes }),
    createIndex: async (key, options) => {
      indexes.push({ key, name: options.name });
      return options.name;
    },
  };
  return { collection, indexes };
}

test("competitor account/ASIN index migration is idempotent", async () => {
  const { collection, indexes } = createCollection();

  const first = await ensureCompetitorMyAsinIndex(collection);
  const second = await ensureCompetitorMyAsinIndex(collection);

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(indexes.length, 1);
  assert.equal(first.indexName, "configId_1_profileId_1_myAsin_1_updatedAt_-1");
});

test("competitor index migration rejects a conflicting index name", async () => {
  const { collection } = createCollection([{
    key: { configId: 1 },
    name: "configId_1_profileId_1_myAsin_1_updatedAt_-1",
  }]);

  await assert.rejects(ensureCompetitorMyAsinIndex(collection), /unexpected key/);
});
