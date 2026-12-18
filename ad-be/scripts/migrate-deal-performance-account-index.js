const LEGACY_INDEX_KEY = {
  profileId: 1,
  promotionId: 1,
};
const ACCOUNT_INDEX_KEY = {
  configId: 1,
  profileId: 1,
  accountType: 1,
  promotionId: 1,
};
const ACCOUNT_INDEX_NAME = "configId_1_profileId_1_accountType_1_promotionId_1";

const sameKey = (actual, expected) =>
  JSON.stringify(Object.entries(actual || {}).sort(([a], [b]) => a.localeCompare(b))) ===
  JSON.stringify(Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)));

async function ensureDealPerformanceAccountIndex(collection) {
  const indexes = await collection.listIndexes().toArray();
  const accountIndex = indexes.find((index) => sameKey(index.key, ACCOUNT_INDEX_KEY));
  const conflictingName = indexes.find((index) => index.name === ACCOUNT_INDEX_NAME && !sameKey(index.key, ACCOUNT_INDEX_KEY));
  if (conflictingName) {
    throw new Error(`Index ${ACCOUNT_INDEX_NAME} exists with an unexpected key.`);
  }
  if (accountIndex && accountIndex.unique !== true) {
    throw new Error("The Deals account-scoped index exists but is not unique.");
  }

  await collection.updateMany(
    { $or: [{ accountType: { $exists: false } }, { accountType: null }] },
    { $set: { accountType: "SELLER" } }
  );

  const duplicate = await collection.aggregate([
    {
      $group: {
        _id: {
          configId: "$configId",
          profileId: "$profileId",
          accountType: "$accountType",
          promotionId: "$promotionId",
        },
        count: { $sum: 1 },
      },
    },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).toArray();
  if (duplicate.length > 0) {
    throw new Error("Duplicate Deals records exist for the account-scoped key; resolve them before migrating.");
  }

  const legacyIndex = indexes.find((index) =>
    index.unique === true && sameKey(index.key, LEGACY_INDEX_KEY)
  );
  if (!accountIndex) {
    await collection.createIndex(ACCOUNT_INDEX_KEY, {
      name: ACCOUNT_INDEX_NAME,
      unique: true,
    });
  }
  if (legacyIndex) {
    await collection.dropIndex(legacyIndex.name);
  }

  return {
    created: !accountIndex,
    removedLegacy: Boolean(legacyIndex),
    indexName: ACCOUNT_INDEX_NAME,
  };
}

async function runMigration() {
  const mongoose = require("mongoose");
  const path = require("path");
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is required to migrate the Deals account index.");
  }

  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 30000,
    socketTimeoutMS: 120000,
  });
  try {
    const result = await ensureDealPerformanceAccountIndex(
      mongoose.connection.collection("dealperformances")
    );
    console.log(
      `[OK] Deals account index ready: ${result.indexName}; ` +
      `created=${result.created}; removedLegacy=${result.removedLegacy}`
    );
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) {
  runMigration().catch((error) => {
    console.error("[ERROR] Deals account index migration failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { ensureDealPerformanceAccountIndex };
