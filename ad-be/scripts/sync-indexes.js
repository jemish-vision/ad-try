const mongoose = require("mongoose");
const path = require("path");
const fs = require("fs");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

async function syncAllIndexes() {
  try {
    console.log("Connecting to MongoDB...");
    const conn = await mongoose.connect(process.env.MONGO_URI, {
      autoIndex: false,
      serverSelectionTimeoutMS: 30000,
      socketTimeoutMS: 120000,
    });
    console.log(`Connected to database: ${conn.connection.name}`);

    const modelsDir = path.join(__dirname, "../api-server/models");
    let totalLoadFailures = 0;

    function loadModelsRecursively(dir) {
      const files = fs.readdirSync(dir);
      for (const file of files) {
        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          loadModelsRecursively(fullPath);
        } else if (file.endsWith(".js")) {
          try {
            require(fullPath);
          } catch (error) {
            console.error(`[ERROR] Failed to load ${path.relative(modelsDir, fullPath)}:`, error.message);
            totalLoadFailures++;
          }
        }
      }
    }

    loadModelsRecursively(modelsDir);

    const modelNames = mongoose.modelNames();
    console.log(`Found ${modelNames.length} registered Mongoose models. Syncing indexes...`);

    let totalSynced = 0;
    let totalFailed = 0;

    for (const name of modelNames) {
      const model = mongoose.model(name);
      try {
        await model.syncIndexes();
        console.log(`[OK] Synced indexes for model: ${name}`);
        totalSynced++;
      } catch (err) {
        console.error(`[ERROR] Failed to sync indexes for ${name}:`, err.message);
        totalFailed++;
      }
    }

    console.log(`\n========================================`);
    console.log(`Index synchronization complete!`);
    console.log(`Successfully synced: ${totalSynced} models`);
    console.log(`Failed / Skipped:    ${totalFailed} models`);
    console.log(`Model load failures: ${totalLoadFailures} files`);
    console.log(`========================================\n`);

    process.exitCode = totalFailed || totalLoadFailures || !modelNames.length ? 1 : 0;
  } catch (error) {
    console.error("Critical error during index sync:", error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

async function main() {
  try {
    await syncAllIndexes();
  } catch (error) {
    console.error("Failed to close MongoDB connection:", error.message);
    process.exitCode = 1;
  }

  // Loaded models can keep background handles open after MongoDB disconnects.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write("", resolve))));
  process.exit(process.exitCode);
}

main();
