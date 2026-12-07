const mongoose = require("mongoose");

/**
 * AMS V2 latest facts: the newest version of every Amazon record, per AdvertiseIQ profile.
 * factKey = hash of dataset + Global Account + ALL dimension columns (see ams-v2/keys.cjs):
 * the identity of the Amazon record. The stored identity is (configId, profileId, factKey),
 * so two configurations connected to the same advertiser each keep their own copy and
 * never collide or read each other's data. Every write must filter on all three.
 * versionKey is the 20-digit zero-padded streamBatch version, so "newer wins" is a plain
 * string comparison inside one conditional update. Metrics are Decimal128 (exact money).
 * A deleted record stays as a tombstone (tombstone=true, metrics null) so an older replay
 * cannot bring it back. Facts follow the 396-day data retention via expireAt.
 */
const amsV2FactSchema = new mongoose.Schema(
  {
    factKey: { type: String, required: true },
    datasetId: { type: String, required: true },
    advertiserAccountId: { type: String, required: true },
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    dimensions: { type: mongoose.Schema.Types.Mixed, required: true },
    version: { type: String, required: true }, // exact decimal text as delivered
    versionKey: { type: String, required: true }, // zero-padded, comparable
    metrics: { type: mongoose.Schema.Types.Mixed, default: {} },
    contentHash: { type: String, required: true },
    tombstone: { type: Boolean, default: false },
    // Where the record belongs in reports; filled by the dataset decoder.
    reportDate: { type: String, required: true }, // YYYY-MM-DD in the profile's reporting timezone
    reportHour: { type: Number, default: null }, // 0-23, null for daily-only records
    reportStartTime: { type: String, default: null }, // local "HH:mm" (e.g. "15:30" in India), as V1 stores it
    adProduct: { type: String, default: null }, // SP | SB | SD
    sourceTaskKey: { type: String, default: null },
    appliedAt: { type: Date, default: Date.now },
    expireAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

amsV2FactSchema.index(
  { configId: 1, profileId: 1, factKey: 1 },
  { unique: true, name: "amsv2_fact_identity" },
);
amsV2FactSchema.index(
  { configId: 1, profileId: 1, datasetId: 1, reportDate: 1, reportHour: 1 },
  { name: "amsv2_fact_partition" },
);
amsV2FactSchema.index(
  { configId: 1, profileId: 1, appliedAt: -1 },
  { name: "amsv2_fact_latest_applied" },
);
amsV2FactSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_fact_ttl" });

module.exports = mongoose.model("amsV2Fact", amsV2FactSchema);
