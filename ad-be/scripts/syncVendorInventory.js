require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const path = require("path");
const mongoose = require("mongoose");

// ============================================================================
// CONFIGURATION: Set your profileId and configId here, or pass via CLI flags:
// Example CLI usage:
//   node scripts/syncVendorInventory.js
//   node scripts/syncVendorInventory.js --profileId=12345678 --configId=65a123...
// ============================================================================
const CONFIG = {
    profileId: 3929166014795683, // <-- Replace with your target profileId (e.g., 2362095818987019) or leave null to sync all
    configId: "6a2fd9dbdec3c6e2d5b466a6",  // <-- Replace with your target configId (e.g., "65f8c...") or leave null
    date: null, // <-- Optional YYYY-MM-DD date, or null to auto-target latest finalized Amazon vendor date (T-3 days)
};

// Parse command line arguments if provided
process.argv.slice(2).forEach(arg => {
    if (arg.startsWith("--profileId=")) CONFIG.profileId = arg.split("=")[1];
    if (arg.startsWith("--configId=")) CONFIG.configId = arg.split("=")[1];
    if (arg.startsWith("--date=")) CONFIG.date = arg.split("=")[1];
});

const vendorInventorySchema = require("../api-server/models/vendorInventory.model");
const inventorySchema = require("../api-server/models/inventory.model");
const vendorConfigSchema = require("../api-server/models/vendorConfig.model");
const profileSchema = require("../api-server/models/profiles.model");
const { cronGenerateVendorInventoryReport } = require("../api-server/controllers/inventory.controller");

async function runVendorInventorySync() {
    console.log("====================================================================");
    console.log("         🚀 AMAZON VENDOR INVENTORY DOWNLOAD & SYNC SCRIPT          ");
    console.log("====================================================================\n");

    try {
        // 1. Connect to MongoDB
        const mongoUri = process.env.MONGO_URI || "mongodb://localhost:27017/LocalAmayaKD";
        console.log(`[1/4] Connecting to Database...`);
        await mongoose.connect(mongoUri);
        console.log(`✅ Connected to MongoDB: ${mongoUri}\n`);

        // 2. Validate configuration / profiles
        console.log(`[2/4] Checking target profile & configuration...`);
        console.log(`      Configured ProfileId : ${CONFIG.profileId || "(All active vendor profiles)"}`);
        console.log(`      Configured ConfigId  : ${CONFIG.configId || "(Any linked config)"}\n`);

        const queryFilter = {
            isActive: true,
            ...(CONFIG.profileId && { profileId: Number(CONFIG.profileId) }),
            ...(CONFIG.configId && { configId: CONFIG.configId }),
        };

        const availableVendorConfigs = await vendorConfigSchema.find(queryFilter).lean();
        console.log(`      Found ${availableVendorConfigs.length} active Vendor Central configuration(s) in database.`);

        if (availableVendorConfigs.length === 0) {
            console.warn(`\n⚠️  Warning: No active vendorConfig documents found matching the filter.`);
            console.log(`   Make sure your Vendor Central account is connected via the Vendor Config UI or`);
            console.log(`   tokens are saved in the vendorConfig collection.`);
        }

        // 3. Trigger the Vendor Inventory Cron Function
        console.log(`\n[3/4] Triggering cronGenerateVendorInventoryReport...`);
        console.log(`      Calling Amazon SP-API (GET_VENDOR_INVENTORY_REPORT / Direct Fulfillment)...`);

        const syncParam = {
            profileId: CONFIG.profileId ? Number(CONFIG.profileId) : null,
            configId: CONFIG.configId || null,
            date: CONFIG.date || null,
            recurring: false,
        };

        const startTime = Date.now();
        await cronGenerateVendorInventoryReport(syncParam);
        const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);

        console.log(`\n✅ Vendor Inventory Sync completed in ${durationSec}s!\n`);

        // 4. Verify & Display Synced Records
        console.log(`[4/4] Verifying saved records in Database...`);

        const targetProfileFilter = CONFIG.profileId ? { profileId: Number(CONFIG.profileId) } : {};

        const reports = await require("../api-server/models/report.model")
            .find({ ...targetProfileFilter, reportTypeId: "VENDOR_INVENTORY" })
            .sort({ createdAt: -1 })
            .limit(3)
            .lean();

        console.log(`\n--- 📋 Amazon SP-API Report Tracking (Collection: reports) ---`);
        if (reports.length > 0) {
            console.table(reports.map(r => ({
                ReportId: r.reportId,
                Status: r.status,
                StartDate: r.startDate,
                EndDate: r.endDate,
                CreatedAt: r.createdAt ? new Date(r.createdAt).toISOString() : "N/A",
            })));
        } else {
            console.log(`    (No reports found)`);
        }

        const vendorTableRecords = await vendorInventorySchema
            .find(targetProfileFilter)
            .sort({ updatedAt: -1 })
            .limit(10)
            .lean();

        console.log(`\n--- 📊 Records in [vendorInventory] Collection (Top 10 Recent) ---`);
        if (vendorTableRecords.length === 0) {
            console.log(`    (No records found yet. Check logs or verify if Amazon report was PENDING).`);
        } else {
            console.table(vendorTableRecords.map(r => ({
                ProfileId: r.profileId,
                ASIN: r.asin,
                SKU: r.sku,
                Fulfillment: r.fulfillmentType,
                CurrentStock: r.currentStock,
                InboundStock: r.inboundStock,
                ReservedStock: r.reservedStock,
                TotalStock: r.totalStock,
                Status: r.status,
                ReportDate: r.reportDate,
            })));
        }

        const unifiedTableRecords = await inventorySchema
            .find({ ...targetProfileFilter, fulfillmentType: "VENDOR" })
            .sort({ updatedAt: -1 })
            .limit(10)
            .lean();

        console.log(`\n--- 📦 Records in Unified [inventory] Collection (fulfillmentType: "VENDOR") ---`);
        if (unifiedTableRecords.length === 0) {
            console.log(`    (No unified vendor records found yet).`);
        } else {
            console.table(unifiedTableRecords.map(r => ({
                ProfileId: r.profileId,
                ASIN: r.asin,
                SKU: r.sku,
                Name: (r.name || "").substring(0, 30),
                CurrentStock: r.currentStock,
                InboundStock: r.inboundStock,
                TotalStock: r.totalStock,
                Status: r.status,
            })));
        }

        console.log("\n====================================================================");
        console.log("                     🎉 SCRIPT EXECUTION FINISHED                   ");
        console.log("====================================================================\n");

    } catch (err) {
        console.error("\n❌ Fatal Error running vendor inventory sync:", err);
    } finally {
        await mongoose.disconnect();
        console.log("Disconnected from MongoDB.");
        process.exit(0);
    }
}

// Execute
runVendorInventorySync();
