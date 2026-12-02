/**
 * AMS V2 database migration: creates the V2 collections' indexes.
 *
 * The app runs with autoIndex:false, so declaring an index in a model does not create it.
 * The dry run writes nothing: automatic collection and index creation are both switched off
 * before any model connects, and collections are only created by --apply (createIndex).
 * This script is additive: it only creates missing V2 indexes and never drops or changes
 * anything, V1 included. An index that exists with a different definition is reported and
 * left alone for a person to decide.
 *
 * Usage:
 *   node scripts/ams-v2-migrate.js            # dry run: show what exists and what is missing
 *   node scripts/ams-v2-migrate.js --apply    # create missing indexes, then verify all of them
 */

require("dotenv").config();
const mongoose = require("mongoose");

// Must run before the models are loaded: otherwise Mongoose creates every collection
// when the connection opens, and a dry run would change the database.
mongoose.set("autoCreate", false);
mongoose.set("autoIndex", false);

const models = require("../ams-v2/models.cjs");
const { declaredIndexes, compareIndexes, existingIndexes } = require("../ams-v2/indexPlan.cjs");

const apply = process.argv.includes("--apply");

async function report() {
    let missing = 0;
    let different = 0;
    for (const model of Object.values(models)) {
        const rows = compareIndexes(declaredIndexes(model), await existingIndexes(model));
        for (const row of rows) {
            if (row.status === "MISSING") missing += 1;
            if (row.status === "DIFFERENT") different += 1;
            const extra = row.status === "DIFFERENT" ? ` (live: ${row.problems.join(", ")})` : "";
            console.log(`${row.status.padEnd(9)} ${model.collection.collectionName}.${row.name}${extra}`);
        }
    }
    return { missing, different };
}

async function main() {
    const uri = process.env.MONGO_URI || process.env.DB_URL;
    if (!uri) throw new Error("MONGO_URI (or DB_URL) is not set");
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 30000, autoIndex: false, autoCreate: false });
    try {
        console.log(`Database: ${mongoose.connection.name}\n`);
        const before = await report();
        if (!apply) {
            console.log(`\nDry run: ${before.missing} missing, ${before.different} different. Add --apply to create the missing ones.`);
            process.exitCode = before.different ? 1 : 0;
            return;
        }
        if (before.different) {
            console.log("\nStopped: an index exists with a different definition. Resolve it by hand first; nothing was changed.");
            process.exitCode = 1;
            return;
        }
        for (const model of Object.values(models)) {
            const existing = await existingIndexes(model);
            for (const index of declaredIndexes(model)) {
                if (existing.some((row) => row.name === index.name)) continue;
                await model.collection.createIndex(index.key, { name: index.name, ...index.options });
                console.log(`created   ${model.collection.collectionName}.${index.name}`);
            }
        }
        console.log("\nVerifying:");
        const after = await report();
        const ok = !after.missing && !after.different;
        console.log(`\n${ok ? "OK: every AMS V2 index exists as declared." : "FAILED: see the lines above."}`);
        process.exitCode = ok ? 0 : 1;
    } finally {
        await mongoose.connection.close();
    }
}

main().catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
});
