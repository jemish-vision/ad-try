const { MongoClient } = require("mongoose").mongo;
const { snapshotTargetingExistsIndex } = require("../api-server/constants/recommendationSnapshotIndexes");

async function main() {
    const [database, ...flags] = process.argv.slice(2);
    if (!process.env.MONGO_URI || !database || flags.some(flag => flag !== "--apply")) {
        throw new Error("Set MONGO_URI and run: node scripts/create-recommendation-snapshot-index.js <database> [--apply]");
    }
    const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    const db = client.db();
    if (db.databaseName !== database) throw new Error("MONGO_URI does not select the expected database");
    try {
        await client.connect();
        const collection = db.collection("targetings");
        const { key, name } = snapshotTargetingExistsIndex;
        const apply = flags.includes("--apply");
        if (apply) await collection.createIndex(key, { name });
        const indexes = await collection.listIndexes().toArray();
        const expected = JSON.stringify(key);
        const present = indexes.some(index => JSON.stringify(index.key) === expected && !index.hidden && !index.partialFilterExpression);
        console.log(JSON.stringify({ database, collection: collection.collectionName, name, apply, present }));
        if (apply && !present) throw new Error("Snapshot Targeting index could not be verified");
    } finally {
        await client.close();
    }
}

main().catch(error => {
    console.error(error.codeName || error.message);
    process.exitCode = 1;
});
