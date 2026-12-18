const { MongoClient } = require("mongoose").mongo;
const {
  notificationIndexes,
  nullableSearchTermIndex,
  pendingRecommendationIndex,
  appliedSearchTermByRuleIndex,
  reportStatusReconcileIndex,
  campaignLatestStatusIndex,
} = require("../api-server/constants/queryPerformanceIndexes");

async function main() {
  const [expectedDatabase, ...options] = process.argv.slice(2);
  if (!process.env.MONGO_URI || !expectedDatabase || options.some(option => option !== "--apply")) {
    throw new Error("Set MONGO_URI and run: node scripts/create-query-performance-indexes.js <database-name> [--apply]");
  }
  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  const db = client.db();
  if (db.databaseName !== expectedDatabase) throw new Error("MONGO_URI does not select the expected database");
  const apply = options.includes("--apply");
  try {
    await client.connect();
    const groups = [
      ["adnotifications", notificationIndexes],
      ["searchterms", [nullableSearchTermIndex]],
      ["recommandationcampaignbyrules", [pendingRecommendationIndex, appliedSearchTermByRuleIndex]],
      ["reports", [reportStatusReconcileIndex]],
      ["campaigns", [campaignLatestStatusIndex]],
      ["sbcampaigns", [campaignLatestStatusIndex]],
      ["sdcampaigns", [campaignLatestStatusIndex]],
    ];
    for (const [collectionName, specifications] of groups) {
      const collection = db.collection(collectionName);
      if (apply) {
        for (const [key, indexOptions] of specifications) await collection.createIndex(key, indexOptions);
      }
      const present = await collection.indexes().catch(error => {
        if (error.code === 26) return [];
        throw error;
      });
      console.log(JSON.stringify({ database: db.databaseName, collection: collectionName, apply, indexes: specifications.map(([, spec]) => ({
        name: spec.name,
        present: present.some(index => index.name === spec.name),
      })) }));
    }
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error(error.codeName || error.message);
  process.exitCode = 1;
});
