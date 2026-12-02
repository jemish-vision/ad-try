const mongoose = require("mongoose");

/**
 * AMS V2 report rows built from facts, always tied to one generation.
 * Readers only read rows of the published generation, so a half-built generation is never seen.
 * Metrics are Decimal128; ratios (ACoS, CTR, ...) are computed from summed numerators and
 * denominators when read, never stored and averaged.
 */
const amsV2ReportRowSchema = new mongoose.Schema(
  {
    generationId: { type: mongoose.Schema.Types.ObjectId, ref: "amsV2Generation", required: true },
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    reportDate: { type: String, required: true },
    grain: { type: String, enum: ["HOURLY", "DAILY"], required: true },
    reportHour: { type: Number, default: null }, // 0-23 for HOURLY
    startTime: { type: String, default: null }, // local "HH:mm" for HOURLY, as V1 stores it
    adProduct: { type: String, enum: ["SP", "SB", "SD"], required: true },
    // Report identity (campaignId, adGroupId, targetId, placement, ...) as strings.
    dimensions: { type: mongoose.Schema.Types.Mixed, required: true },
    metrics: { type: mongoose.Schema.Types.Mixed, default: {} },
    currency: { type: String, default: null },
    expireAt: { type: Date, default: null }, // set when the generation is superseded
  },
  { timestamps: false, minimize: false },
);

amsV2ReportRowSchema.index({ generationId: 1, grain: 1, reportHour: 1 }, { name: "amsv2_row_generation" });
amsV2ReportRowSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_row_ttl" });

module.exports = mongoose.model("amsV2ReportRow", amsV2ReportRowSchema);
