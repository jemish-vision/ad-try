const mongoose = require("mongoose");

/**
 * AMS V2 source ownership: for each profile + ad product, which source (V1 or V2) owns each
 * time interval. No document means V1 everywhere (the live default). Intervals never
 * overlap, so V1 and V2 copies of the same hour are never added together.
 * Changes are guarded by `revision` (compare-and-set), so two operators cannot interleave.
 */
const intervalSchema = new mongoose.Schema(
  {
    from: { type: Date, required: true }, // inclusive, on an hour boundary (UTC)
    to: { type: Date, default: null }, // exclusive; null = open-ended
    source: { type: String, enum: ["V1", "V2"], required: true },
  },
  { _id: false },
);

const amsV2SourceOwnershipSchema = new mongoose.Schema(
  {
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    adProduct: { type: String, enum: ["SP", "SB", "SD"], required: true },
    metricContract: { type: String, default: "performance" },
    intervals: { type: [intervalSchema], default: [] },
    revision: { type: Number, default: 0 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
    note: { type: String, default: null },
  },
  { timestamps: true },
);

amsV2SourceOwnershipSchema.index(
  { configId: 1, profileId: 1, adProduct: 1, metricContract: 1 },
  { unique: true, name: "amsv2_ownership_identity" },
);

module.exports = mongoose.model("amsV2SourceOwnership", amsV2SourceOwnershipSchema);
