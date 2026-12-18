/**
 * Idempotent seed script for standard Amazon Fulfillment Center master metadata
 * (fulfillmentcentermasters) used by Warehouse Planning across Vendor and Seller accounts.
 *
 * Usage: node scripts/seed-fc-master.js
 */
const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const FulfillmentCenterMaster = require("../api-server/models/fulfillmentCenterMaster.model");

const STANDARD_FCS = [
  // Amazon India (IN)
  { fcCode: "BOM1", fcName: "Mumbai FC", city: "Bhiwandi", state: "Maharashtra", country: "IN" },
  { fcCode: "BOM3", fcName: "Mumbai FC", city: "Bhiwandi", state: "Maharashtra", country: "IN" },
  { fcCode: "BOM4", fcName: "Mumbai FC", city: "Bhiwandi", state: "Maharashtra", country: "IN" },
  { fcCode: "BOM5", fcName: "Bhiwandi FC", city: "Bhiwandi", state: "Maharashtra", country: "IN" },
  { fcCode: "BOM7", fcName: "Mumbai FC", city: "Bhiwandi", state: "Maharashtra", country: "IN" },
  { fcCode: "ISK3", fcName: "Nashik FC", city: "Nashik", state: "Maharashtra", country: "IN" },
  { fcCode: "PNQ2", fcName: "Pune FC", city: "Pune", state: "Maharashtra", country: "IN" },
  { fcCode: "PNQ3", fcName: "Pune FC", city: "Pune", state: "Maharashtra", country: "IN" },
  { fcCode: "NAG1", fcName: "Nagpur FC", city: "Nagpur", state: "Maharashtra", country: "IN" },
  { fcCode: "DEL2", fcName: "Delhi NCR FC", city: "Gurugram", state: "Haryana", country: "IN" },
  { fcCode: "DEL4", fcName: "Delhi NCR FC", city: "Gurugram", state: "Haryana", country: "IN" },
  { fcCode: "DEL5", fcName: "Delhi NCR FC", city: "Gurugram", state: "Haryana", country: "IN" },
  { fcCode: "DEL8", fcName: "Delhi NCR FC", city: "Faridabad", state: "Haryana", country: "IN" },
  { fcCode: "BLR5", fcName: "Bengaluru FC", city: "Bengaluru", state: "Karnataka", country: "IN" },
  { fcCode: "BLR7", fcName: "Bengaluru FC", city: "Bengaluru", state: "Karnataka", country: "IN" },
  { fcCode: "BLR8", fcName: "Bengaluru FC", city: "Bengaluru", state: "Karnataka", country: "IN" },
  { fcCode: "MAA4", fcName: "Chennai FC", city: "Chennai", state: "Tamil Nadu", country: "IN" },
  { fcCode: "MAA5", fcName: "Chennai FC", city: "Chennai", state: "Tamil Nadu", country: "IN" },
  { fcCode: "CJB1", fcName: "Coimbatore FC", city: "Coimbatore", state: "Tamil Nadu", country: "IN" },
  { fcCode: "HYD3", fcName: "Hyderabad FC", city: "Hyderabad", state: "Telangana", country: "IN" },
  { fcCode: "HYD8", fcName: "Hyderabad FC", city: "Hyderabad", state: "Telangana", country: "IN" },
  { fcCode: "CCU1", fcName: "Kolkata FC", city: "Kolkata", state: "West Bengal", country: "IN" },
  { fcCode: "CCU2", fcName: "Kolkata FC", city: "Howrah", state: "West Bengal", country: "IN" },
  { fcCode: "AMD1", fcName: "Ahmedabad FC", city: "Ahmedabad", state: "Gujarat", country: "IN" },
  { fcCode: "AMD2", fcName: "Ahmedabad FC", city: "Ahmedabad", state: "Gujarat", country: "IN" },
  { fcCode: "LKO1", fcName: "Lucknow FC", city: "Lucknow", state: "Uttar Pradesh", country: "IN" },
  { fcCode: "JAI1", fcName: "Jaipur FC", city: "Jaipur", state: "Rajasthan", country: "IN" },
  { fcCode: "PAT1", fcName: "Patna FC", city: "Patna", state: "Bihar", country: "IN" },
  { fcCode: "GAU1", fcName: "Guwahati FC", city: "Guwahati", state: "Assam", country: "IN" },
  { fcCode: "COK1", fcName: "Kochi FC", city: "Kochi", state: "Kerala", country: "IN" },
  { fcCode: "IDR1", fcName: "Indore FC", city: "Indore", state: "Madhya Pradesh", country: "IN" },
  { fcCode: "BBI1", fcName: "Bhubaneswar FC", city: "Bhubaneswar", state: "Odisha", country: "IN" },
  { fcCode: "ATQ1", fcName: "Ludhiana FC", city: "Ludhiana", state: "Punjab", country: "IN" },
  { fcCode: "IXC1", fcName: "Chandigarh FC", city: "Zirakpur", state: "Punjab", country: "IN" },
];

async function run() {
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is not defined in .env");
  }
  await mongoose.connect(process.env.MONGO_URI);

  const ops = STANDARD_FCS.map((fc) => ({
    updateOne: {
      filter: { fcCode: fc.fcCode },
      update: {
        $set: {
          fcCode: fc.fcCode,
          fcName: fc.fcName,
          city: fc.city,
          state: fc.state,
          country: fc.country,
          source: "AMAZON_DIRECTORY",
          verifiedAt: new Date(),
        },
      },
      upsert: true,
    },
  }));

  const res = await FulfillmentCenterMaster.bulkWrite(ops, { ordered: false });
  console.log("Seeded fulfillmentcentermasters:", {
    upserted: res.upsertedCount,
    modified: res.modifiedCount,
    matched: res.matchedCount,
  });

  await mongoose.disconnect();
  process.exit(0);
}

run().catch((err) => {
  console.error("seed-fc-master error:", err);
  process.exit(1);
});
