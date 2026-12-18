const INDEX_KEY = {
  configId: 1,
  profileId: 1,
  myAsin: 1,
  updatedAt: -1,
};
const INDEX_NAME = "configId_1_profileId_1_myAsin_1_updatedAt_-1";

const sameKey = (actual, expected) =>
  JSON.stringify(Object.entries(actual || {}).sort(([a], [b]) => a.localeCompare(b))) ===
  JSON.stringify(Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)));

async function ensureCompetitorMyAsinIndex(collection) {
  const indexes = await collection.listIndexes().toArray();
  const existing = indexes.find((index) => sameKey(index.key, INDEX_KEY));
  if (existing) {
    return { created: false, indexName: existing.name };
  }

  const conflictingName = indexes.find((index) => index.name === INDEX_NAME);
  if (conflictingName) {
    throw new Error(`Index ${INDEX_NAME} exists with an unexpected key.`);
  }

  await collection.createIndex(INDEX_KEY, { name: INDEX_NAME });
  return { created: true, indexName: INDEX_NAME };
}

async function runMigration() {
  const mongoose = require("mongoose");
  const path = require("path");
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is required to migrate the competitor index.");
  }

  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 30000,
    socketTimeoutMS: 120000,
  });
  try {
    const competitorModel = require("../api-server/models/competitor.model");
    const result = await ensureCompetitorMyAsinIndex(competitorModel.collection);
    console.log(`[OK] Competitor lookup index ready: ${result.indexName}; created=${result.created}`);
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) {
  runMigration().catch((error) => {
    console.error("[ERROR] Competitor index migration failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { ensureCompetitorMyAsinIndex };
