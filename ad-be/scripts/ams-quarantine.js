/**
 * AMS staged-queue recovery CLI.
 *
 * Lists staged AMS messages (sqsMessages) that stopped retrying: rows marked
 * QUARANTINED, and older rows that reached 3 failures before quarantine existed.
 * Requeue puts them back to PENDING with a fresh retry count.
 *
 * Usage:
 *   node scripts/ams-quarantine.js list
 *   node scripts/ams-quarantine.js requeue --id <messageRowId> [--apply]
 *   node scripts/ams-quarantine.js requeue --all [--apply]
 *
 * Requeue is a dry run unless --apply is given. Fix the cause first (for example,
 * reactivate the profile) or the messages will be quarantined again.
 */

require("dotenv").config();
const mongoose = require("mongoose");
const SQSMessageSchema = require("../api-server/models/sqsMessages.model");

const MAX_RETRIES = 3;
const STUCK_FILTER = {
  $or: [
    { status: "QUARANTINED" },
    { status: { $ne: "QUARANTINED" }, retryCount: { $gte: MAX_RETRIES } },
  ],
};

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function list() {
  const rows = await SQSMessageSchema.find(STUCK_FILTER)
    .select("_id messageId status retryCount lastError quarantineReason quarantinedAt createdAt body.dataset_id body.advertiser_id")
    .sort({ createdAt: 1 })
    .lean();
  console.log(`${rows.length} stuck AMS message(s)`);
  for (const row of rows) {
    console.log([
      String(row._id),
      row.status || "(no status)",
      `retries=${row.retryCount ?? 0}`,
      row.body?.dataset_id || "?",
      `advertiser=${row.body?.advertiser_id || "?"}`,
      `staged=${row.createdAt?.toISOString?.() || "?"}`,
      `reason=${row.quarantineReason || row.lastError || ""}`,
    ].join(" | "));
  }
}

async function requeue() {
  const id = argValue("--id");
  const all = process.argv.includes("--all");
  const apply = process.argv.includes("--apply");
  if (!id && !all) throw new Error("requeue needs --id <messageRowId> or --all");
  if (id && !mongoose.isValidObjectId(id)) throw new Error(`Not a valid row id: ${id}`);

  const filter = id ? { $and: [STUCK_FILTER, { _id: new mongoose.Types.ObjectId(id) }] } : STUCK_FILTER;
  const count = await SQSMessageSchema.countDocuments(filter);
  if (!apply) {
    console.log(`Dry run: ${count} message(s) would be requeued. Add --apply to requeue them.`);
    return;
  }
  const result = await SQSMessageSchema.updateMany(filter, {
    $set: { status: "PENDING", retryCount: 0, nextRetryAt: null, leaseOwner: null, leaseUntil: null },
    $unset: { quarantinedAt: "", quarantineReason: "" },
  });
  console.log(`Requeued ${result.modifiedCount} message(s).`);
}

async function main() {
  const command = process.argv[2];
  if (!["list", "requeue"].includes(command)) {
    console.log("Usage: node scripts/ams-quarantine.js list | requeue (--id <id> | --all) [--apply]");
    process.exitCode = 1;
    return;
  }
  const uri = process.env.MONGO_URI || process.env.DB_URL;
  if (!uri) throw new Error("MONGO_URI (or DB_URL) is not set");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 30000, autoIndex: false });
  try {
    if (command === "list") await list();
    else await requeue();
  } finally {
    await mongoose.connection.close();
  }
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
});
