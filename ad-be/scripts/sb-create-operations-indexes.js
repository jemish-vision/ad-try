/**
 * Check, or provision, the indexes of the Sponsored Brands operation record collection (`sbcreateoperations`).
 *
 * Run by the deployment operator before the Sponsored Brands create endpoint is released, in each environment:
 *   - unique { opKey: 1 }                                   the duplicate guard for concurrent first requests
 *   - { createdAt: 1 } with expireAfterSeconds 7776000      records expire after 90 days
 *
 * Usage:
 *   SB_OPERATIONS_MONGO_URI=<uri of the app database> node scripts/sb-create-operations-indexes.js            # check only
 *   SB_OPERATIONS_MONGO_URI=<uri of the app database> node scripts/sb-create-operations-indexes.js --apply    # create what is missing
 *
 * The default is read-only (listIndexes). --apply creates only missing indexes, needs a user with createIndex on
 * the collection, and never drops or changes an existing index: an index on opKey or createdAt with other options is
 * reported as a conflict and nothing is created. The URI is never printed.
 *
 * Output: a JSON report. Exit code: 0 = both indexes present, 1 = missing or conflicting (or --apply failed),
 * 2 = error (no URI, cannot connect).
 */
require("dotenv").config();
const { MongoClient } = require("mongoose").mongo;
const { COLLECTION, provisionIndexes } = require("../api-server/helpers/sbCreateOperation.indexes");

async function main(argv = process.argv.slice(2), env = process.env) {
    const unknown = argv.filter((a) => a !== "--apply");
    if (unknown.length) {
        console.error(`Unknown argument: ${unknown[0]}. Usage: node scripts/sb-create-operations-indexes.js [--apply]`);
        return 2;
    }
    const apply = argv.includes("--apply");
    const uri = env.SB_OPERATIONS_MONGO_URI;
    if (!uri) {
        console.error("Set SB_OPERATIONS_MONGO_URI to the app database (the one the API server uses).");
        return 2;
    }
    let client = null;
    try {
        client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 }); // a malformed URI throws here
        await client.connect();
        const db = client.db(); // the database named in the URI
        const report = await provisionIndexes(db.collection(COLLECTION), { apply });
        console.log(JSON.stringify({ database: db.databaseName, collection: COLLECTION, mode: apply ? "apply" : "check", ...report }, null, 2));
        return report.ok ? 0 : 1;
    } catch (error) {
        console.error(`Index check failed: ${String(error?.message || error).split(uri).join("<SB_OPERATIONS_MONGO_URI>")}`);
        return 2;
    } finally {
        if (client) await client.close().catch(() => {});
    }
}

if (require.main === module) {
    main().then((code) => { process.exitCode = code; });
}

module.exports = { main };
