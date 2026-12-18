#!/usr/bin/env node
/**
 * AdvertiseIQ Manual Redis Staging Batch Drainer & Stalled Manifest Cleaner
 * Location: Node-AdvertiseIQ/unittest/drain-redis-staging.js
 * Command : npm run drain:redis
 */

require("dotenv").config();
const mongoose = require("mongoose");
const { processStagedReportBatches } = require("../api-server/services/reportBatchWriter.service");
const { createRedisClient } = require("../queue-service/config/bullmq.config");
const reportsSchema = require("../api-server/models/report.model");
const profileSchema = require("../api-server/models/profiles.model");

async function main() {
  const mongoUrl = process.env.MONGO_URI || process.env.MONGO_DB_URL || process.env.MONGODB_URI;
  if (!mongoUrl) {
    console.error("Error: MONGO_URI is missing in .env");
    process.exit(1);
  }

  console.log("Connecting to MongoDB...");
  await mongoose.connect(mongoUrl, { serverSelectionTimeoutMS: 8000 });

  let redis = null;
  const startTime = Date.now();
  try {
    // 1. Ensure profile indexes are synced
    console.log("Ensuring profile collection indexes...");
    await profileSchema.createIndexes();

    // 2. Clean up dead VALIDATION_FAILED or COMPLETED manifests in Redis
    redis = createRedisClient("producer");
    redis.on("error", () => {});
    const manifestKeys = await redis.keys("import_manifest:*");
    let cleanedManifests = 0;

    for (const mKey of manifestKeys) {
      if (mKey.endsWith(":keys") || mKey.endsWith(":retries")) continue;
      let manifest = null;
      try {
        manifest = await redis.hgetall(mKey);
      } catch (_) {
        try {
          const rawStr = await redis.get(mKey);
          if (rawStr) manifest = JSON.parse(rawStr);
        } catch (_) {}
      }
      if (!manifest || Object.keys(manifest).length === 0) continue;

      const runId = manifest.importRunId || mKey.replace("import_manifest:", "");
      const status = manifest.status || "";

      if (status === "VALIDATION_FAILED" || status === "COMPLETED") {
        if (status === "VALIDATION_FAILED") {
          // Ensure corresponding Mongo report is marked FAILED if it was stuck in STAGED
          await reportsSchema.updateMany(
            { importRunId: runId, status: { $in: ["STAGED", "STAGE", "PENDING"] } },
            {
              $set: {
                status: "FAILED",
                failureReason: manifest.lastError || "Validation failed in Redis staging buffer",
              },
            }
          );
        }
        await redis.del(mKey, `${mKey}:keys`, `${mKey}:retries`);
        cleanedManifests++;
        console.log(`✔ Cleaned dead Redis manifest: ${mKey} (status=${status})`);
      }
    }

    // 3. Drain any ready report batches from Redis streams to MongoDB
    console.log("Draining staged report batches from Redis to MongoDB...");
    const result = await processStagedReportBatches();
    const duration = Date.now() - startTime;
    console.log(
      `\n✔ Completed in ${duration}ms! Drained ${result.totalBatchesProcessed || 0} batch(es), cleaned ${cleanedManifests} dead manifest(s).`
    );
  } catch (err) {
    console.error("\n✖ Error draining batches:", err.message);
  } finally {
    if (redis) {
      try {
        await redis.quit();
      } catch (_) {}
    }
    await mongoose.disconnect();
    process.exit(0);
  }
}

main();
