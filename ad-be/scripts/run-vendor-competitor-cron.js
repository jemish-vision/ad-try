/**
 * Manual runner for the Vendor Competitor Analysis cron.
 *
 * Usage:
 *   node scripts/run-vendor-competitor-cron.js
 *   node scripts/run-vendor-competitor-cron.js --profile 3929166014795683 --config 6b0555d8b3fd8cd71419fcef
 *
 * It runs the same code the worker runs, so the result matches production.
 */

const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const args = process.argv.slice(2);
const getArg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};

(async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set in .env");

  await mongoose.connect(uri);
  console.log("MongoDB connected.");

  const { cronFetchVendorCompetitors } = require("../api-server/controllers/products.controller");

  const profileId = getArg("profile");
  const configId = getArg("config");
  const pastSyncObj = {
    ...(profileId ? { profileId: Number(profileId) } : {}),
    ...(configId ? { configId } : {}),
  };

  const result = await cronFetchVendorCompetitors(pastSyncObj);
  console.log("RESULT:", JSON.stringify(result, null, 2));

  await mongoose.disconnect();
  process.exit(0);
})().catch(async (err) => {
  console.error("RUNNER FAILED:", err?.message || err);
  try { await mongoose.disconnect(); } catch (_) { }
  process.exit(1);
});
