/**
 * Phase 0: backfill `createdAt` on report rows that were inserted without it.
 *
 * Report imports used pipeline-style upserts, which Mongoose timestamps do not give a `createdAt`.
 * The createdAt TTL index ignores documents without the field, so those rows never expired.
 * The writers now set it on insert (helper/reportNormalization.helper.js); this script fixes old rows.
 *
 * createdAt is taken from the row's reportDate (start of that day, UTC), or "now" if reportDate is missing
 * or invalid. Rows older than the TTL period are therefore removed by MongoDB's TTL monitor after the
 * backfill. That can be a large delete: run off-peak.
 *
 * Usage (dry run by default, only counts):
 *   MONGO_URI=... node scripts/backfill-report-createdAt.js <database-name> [--apply] [--batch=5000] [--sleep-ms=200] [--collections=a,b]
 */
const mongoose = require("mongoose");

const DEFAULT_COLLECTIONS = [
  "campaigns", "sbcampaigns", "sdcampaigns",
  "ad_groups", "sbadgroups", "sdadgroups",
  "product_ads", "sbproductads", "sdproductads",
  "targetings", "sbtargetings", "sdtargetings",
  "keywords",
  "placements", "sbplacements", "sdplacements",
  "searchterms", "sbsearchterms", "sdsearchterms",
];

const parseArgs = (argv) => {
  const [database, ...rest] = argv;
  const options = { database, apply: false, batch: 5000, sleepMs: 200, collections: null };
  for (const arg of rest) {
    if (arg === "--apply") options.apply = true;
    else if (arg.startsWith("--batch=")) options.batch = Number(arg.slice(8));
    else if (arg.startsWith("--sleep-ms=")) options.sleepMs = Number(arg.slice(11));
    else if (arg.startsWith("--collections=")) options.collections = arg.slice(14).split(",").filter(Boolean);
    else throw new Error(`Unknown option ${arg}`);
  }
  if (!process.env.MONGO_URI || !database || !(options.batch > 0) || !(options.sleepMs >= 0)) {
    throw new Error("Set MONGO_URI and run: node scripts/backfill-report-createdAt.js <database-name> [--apply] [--batch=5000] [--sleep-ms=200] [--collections=a,b]");
  }
  return options;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// reportDate is stored as "YYYY-MM-DD".
const CREATED_AT_FROM_REPORT_DATE = [{
  $set: {
    createdAt: {
      $ifNull: [
        "$createdAt",
        { $dateFromString: { dateString: "$reportDate", format: "%Y-%m-%d", onError: "$$NOW", onNull: "$$NOW" } },
      ],
    },
  },
}];

async function backfillCollection(db, name, { apply, batch, sleepMs }) {
  const collection = db.collection(name);
  const missing = { createdAt: { $exists: false } };
  const exists = (await db.listCollections({ name }, { nameOnly: true }).toArray()).length > 0;
  if (!exists) return { collection: name, exists: false };

  const before = await collection.countDocuments(missing);
  if (!apply || before === 0) return { collection: name, missingCreatedAt: before, apply };

  let updated = 0;
  let lastId = null;
  for (;;) {
    // Walk by _id so each batch is an index range scan and the job can be stopped and restarted safely.
    const ids = await collection
      .find({ ...missing, ...(lastId ? { _id: { $gt: lastId } } : {}) }, { projection: { _id: 1 } })
      .sort({ _id: 1 })
      .limit(batch)
      .toArray();
    if (ids.length === 0) break;
    lastId = ids[ids.length - 1]._id;
    const result = await collection.updateMany({ _id: { $in: ids.map((doc) => doc._id) }, ...missing }, CREATED_AT_FROM_REPORT_DATE);
    updated += result.modifiedCount;
    if (sleepMs) await sleep(sleepMs);
  }
  return { collection: name, missingCreatedAt: before, updated, remaining: await collection.countDocuments(missing), apply };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const connection = await mongoose.createConnection(process.env.MONGO_URI, { autoIndex: false, serverSelectionTimeoutMS: 10000 }).asPromise();
  try {
    const db = connection.db;
    if (db.databaseName !== options.database) throw new Error("MONGO_URI does not select the expected database");
    for (const name of options.collections || DEFAULT_COLLECTIONS) {
      console.log(JSON.stringify(await backfillCollection(db, name, options)));
    }
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.codeName || error.message);
    process.exitCode = 1;
  });
}

module.exports = { backfillCollection, CREATED_AT_FROM_REPORT_DATE, DEFAULT_COLLECTIONS };
