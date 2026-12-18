const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

async function seedVendorCron() {
  const uri = process.env.MONGO_URI || "mongodb://localhost:27017/LocalAdminDB";
  console.log("Connecting to MongoDB:", uri);
  await mongoose.connect(uri);

  const cronJobsCol = mongoose.connection.collection("cronjobs");
  const cronSchedCol = mongoose.connection.collection("cronjobschedulars");
  const profilesCol = mongoose.connection.collection("profiles");

  const now = new Date();
  const vendorCrons = [
    {
      cronName: "Amazon Vendor Catalog & BSR Sync",
      cronDescription: "Daily sync of Amazon Vendor Central products, live Best Seller Ranks (BSR), purchase order cost prices, and catalog attributes",
      cronExpression: "0 0 3 * * *",
      frequency: "Daily",
      times: ["03:00"],
      interval: null,
    },
    {
      cronName: "Amazon Vendor Purchase Orders Sync",
      cronDescription: "Incremental sync of Amazon Vendor Central Purchase Orders, line items, net cost, logistics windows, and PO status updates",
      cronExpression: "0 0 */3 * * *",
      frequency: "Every_X_Hours",
      times: [],
      interval: 3,
    },
    {
      cronName: "Amazon Vendor Sales Sync",
      cronDescription: "Daily sync of Amazon Vendor Central Sales, Shipped Revenue, Shipped COGS, and Customer Returns (SOURCING & MANUFACTURING) for Profit Analysis and Product Performance",
      cronExpression: "0 30 3 * * *",
      frequency: "Daily",
      times: ["03:30"],
      interval: null,
    },
    {
      cronName: "Sync Vendor Inventory",
      cronDescription: "Daily sync of Amazon Vendor Central inventory (Sourcing & Manufacturing), sellable/unsellable units & cost, aged 90+ days stock, net received, and Direct Fulfillment stock",
      cronExpression: "0 0 4 * * *",
      frequency: "Daily",
      times: ["04:00"],
      interval: null,
    },
    {
      cronName: "Vendor Competitor Analysis",
      cronDescription: "Daily competitor discovery for Vendor Central profiles: searches the Amazon catalog by each product's keyword and stores rivals for the View Competitors and Competitor Comparison pages",
      cronExpression: "0 30 6 * * *",
      frequency: "Daily",
      times: ["06:30"],
      interval: null,
    },
    {
      cronName: "Vendor Remittance Sync",
      cronDescription: "Daily sync of Amazon Vendor Central payment remittances (headers + line items) used by Returns & Refunds for vendor returns, damage allowances, deductions and credit adjustments",
      cronExpression: "0 30 5 * * *",
      frequency: "Daily",
      times: ["05:30"],
      interval: null,
    },
  ];

  // --only-competitor: seed just the Vendor Competitor Analysis cron.
  const onlyCompetitor = process.argv.includes("--only-competitor");
  const cronList = onlyCompetitor
    ? vendorCrons.filter((c) => c.cronName === "Vendor Competitor Analysis")
    : vendorCrons;

  const allVendorProfiles = await profilesCol.find({ type: { $regex: /^vendor$/i } }).toArray();
  console.log("Found vendor profiles count:", allVendorProfiles.length);

  // isVendorSyncEnabled cleanup: the flag must be true only when an active vendorConfig exists.
  const activeVendorConfigs = await mongoose.connection
    .collection("vendorconfigs")
    .find({ isActive: true })
    .project({ configId: 1, profileId: 1 })
    .toArray();
  const activeVendorKeys = new Set(
    activeVendorConfigs.map((v) => `${String(v.configId)}:${Number(v.profileId)}`)
  );
  for (const vp of allVendorProfiles) {
    const shouldEnable = activeVendorKeys.has(`${String(vp.configId)}:${Number(vp.profileId)}`);
    if (Boolean(vp.isVendorSyncEnabled) !== shouldEnable || typeof vp.isVendorSyncEnabled !== "boolean") {
      await profilesCol.updateOne({ _id: vp._id }, { $set: { isVendorSyncEnabled: shouldEnable } });
      console.log(`isVendorSyncEnabled=${shouldEnable} for profile:`, vp.profileId);
    }
    vp.isVendorSyncEnabled = shouldEnable;
  }

  // The remittance cron was seeded twice under two names. Keep only "Vendor Remittance Sync"
  // (the name the cron handler and worker use) so a profile cannot sync twice a day.
  const duplicateRemittanceCron = await cronJobsCol.findOne({ cronName: "Amazon Vendor Remittance Sync" });
  if (duplicateRemittanceCron) {
    const removedSchedules = await cronSchedCol.deleteMany({ cronId: duplicateRemittanceCron._id });
    await cronJobsCol.deleteOne({ _id: duplicateRemittanceCron._id });
    console.log(
      `Removed duplicate cron [Amazon Vendor Remittance Sync] and ${removedSchedules.deletedCount} scheduler row(s)`
    );
  }

  const vendorProfiles = allVendorProfiles.filter(
    (vp) => vp.isActive !== false && vp.isVendorSyncEnabled === true
  );
  console.log("Vendor profiles with active sync:", vendorProfiles.length);

  for (const vc of cronList) {
    const masterDoc = await cronJobsCol.findOneAndUpdate(
      { cronName: vc.cronName },
      {
        $set: {
          cronName: vc.cronName,
          cronDescription: vc.cronDescription,
          isActive: true,
          cronExpression: vc.cronExpression,
          frequency: vc.frequency,
          dates: [],
          days: [],
          hours: [],
          interval: vc.interval,
          minutes: null,
          times: vc.times,
          running: false,
          updatedAt: now
        },
        $setOnInsert: {
          createdAt: now
        }
      },
      { upsert: true, returnDocument: "after" }
    );

    const cronId = masterDoc?._id || (await cronJobsCol.findOne({ cronName: vc.cronName }))._id;
    console.log(`Master Cron Job [${vc.cronName}] ID:`, cronId);

    for (const vp of vendorProfiles) {
      const res = await cronSchedCol.findOneAndUpdate(
        { configId: vp.configId, profileId: vp.profileId, cronId: cronId },
        {
          $set: {
            configId: vp.configId,
            profileId: vp.profileId,
            cronId: cronId,
            cronName: vc.cronName,
            isActive: true,
            timezone: vp.timezone || "Asia/Kolkata",
            updatedAt: now
          },
          $setOnInsert: {
            createdAt: now,
            lastRun: "",
            nextRun: ""
          }
        },
        { upsert: true, returnDocument: "after" }
      );
      console.log(`Upserted scheduler [${vc.cronName}] for profile:`, vp.profileId, "ID:", res?._id || "updated");
    }
  }

  await mongoose.disconnect();
  console.log("Vendor Cron seeding complete!");
  process.exit(0);
}

seedVendorCron().catch((err) => {
  console.error("Seeding error:", err);
  process.exit(1);
});
