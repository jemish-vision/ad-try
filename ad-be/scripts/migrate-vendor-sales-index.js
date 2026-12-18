const OLD_INDEX_KEY = {
  profileId: 1,
  vendorId: 1,
  asin: 1,
  reportDate: 1,
};
const NEW_INDEX_KEY = {
  configId: 1,
  profileId: 1,
  vendorId: 1,
  asin: 1,
  reportDate: 1,
};
const NEW_INDEX_NAME = "configId_1_profileId_1_vendorId_1_asin_1_reportDate_1";

const sameKey = (actual, expected) =>
  JSON.stringify(Object.entries(actual || {}).sort(([a], [b]) => a.localeCompare(b))) ===
  JSON.stringify(Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)));

async function migrateVendorSalesIndex(collection) {
  const indexes = await collection.listIndexes().toArray();
  const oldIndex = indexes.find((index) =>
    index.unique === true && sameKey(index.key, OLD_INDEX_KEY)
  );
  const newIndex = indexes.find((index) => sameKey(index.key, NEW_INDEX_KEY));

  if (newIndex && newIndex.unique !== true) {
    throw new Error("The Vendor Sales account-scoped index exists but is not unique.");
  }
  if (!newIndex) {
    await collection.createIndex(NEW_INDEX_KEY, {
      name: NEW_INDEX_NAME,
      unique: true,
    });
  }
  if (oldIndex) {
    await collection.dropIndex(oldIndex.name);
  }

  return {
    created: !newIndex,
    removedLegacy: Boolean(oldIndex),
    indexName: NEW_INDEX_NAME,
  };
}

async function runMigration() {
  const mongoose = require("mongoose");
  const path = require("path");
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is required to migrate the Vendor Sales index.");
  }

  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 30000,
    socketTimeoutMS: 120000,
  });
  try {
    const result = await migrateVendorSalesIndex(
      mongoose.connection.collection("vendorsales")
    );
    console.log(
      `[OK] Vendor Sales index ready: ${result.indexName}; ` +
      `created=${result.created}; removedLegacy=${result.removedLegacy}`
    );
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) {
  runMigration().catch((error) => {
    console.error("[ERROR] Vendor Sales index migration failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  migrateVendorSalesIndex,
};
