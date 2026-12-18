/**
 * Creates the Vendor Remittance indexes (payment headers + invoice lines).
 *
 * Safe to run repeatedly: `createIndex` is a no-op when the index already
 * exists with the same key and unique flag. Never drops or rewrites data.
 *
 *   npm run migrate:vendor-remittance-index
 */
async function migrateVendorRemittanceIndexes(db) {
  const headers = db.collection("vendorremittances");
  const lines = db.collection("vendorremittancelines");

  const created = [];

  await headers.createIndex(
    { configId: 1, profileId: 1, vendorId: 1, uniquePaymentId: 1 },
    { name: "vendorRemittance_payment_unique", unique: true }
  );
  created.push("vendorremittances: vendorRemittance_payment_unique");

  await headers.createIndex(
    { configId: 1, profileId: 1, vendorId: 1, paymentDate: -1 },
    { name: "vendorRemittance_paymentDate" }
  );
  created.push("vendorremittances: vendorRemittance_paymentDate");

  await lines.createIndex(
    { configId: 1, profileId: 1, vendorId: 1, uniquePaymentId: 1, lineKey: 1 },
    { name: "vendorRemittanceLine_unique", unique: true }
  );
  created.push("vendorremittancelines: vendorRemittanceLine_unique");

  await lines.createIndex(
    { configId: 1, profileId: 1, vendorId: 1, paymentDate: -1 },
    { name: "vendorRemittanceLine_paymentDate" }
  );
  created.push("vendorremittancelines: vendorRemittanceLine_paymentDate");

  await lines.createIndex(
    { configId: 1, profileId: 1, vendorId: 1, category: 1, paymentDate: -1 },
    { name: "vendorRemittanceLine_category_paymentDate" }
  );
  created.push("vendorremittancelines: vendorRemittanceLine_category_paymentDate");

  return created;
}

async function runMigration() {
  const mongoose = require("mongoose");
  const path = require("path");
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is required to migrate the Vendor Remittance indexes.");
  }

  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 30000,
    socketTimeoutMS: 120000,
  });
  try {
    const created = await migrateVendorRemittanceIndexes(mongoose.connection.db);
    for (const name of created) console.log(`[OK] index ready -> ${name}`);
  } finally {
    await mongoose.connection.close();
  }
}

if (require.main === module) {
  runMigration().catch((error) => {
    console.error("[ERROR] Vendor Remittance index migration failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { migrateVendorRemittanceIndexes };
