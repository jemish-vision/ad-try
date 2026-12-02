const mongoose = require("mongoose");

/**
 * AMS V2: two different payloads delivered with the SAME version for one fact.
 * Amazon's contract says that should not happen; when it does, the stored fact is left
 * unchanged and both payloads are kept here for investigation. Scoped per profile like facts.
 */
const amsV2FactConflictSchema = new mongoose.Schema(
  {
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    factKey: { type: String, required: true },
    version: { type: String, required: true },
    storedContentHash: { type: String, required: true },
    incomingContentHash: { type: String, required: true },
    incomingMetrics: { type: mongoose.Schema.Types.Mixed, default: {} },
    sourceTaskKey: { type: String, default: null },
    expireAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

amsV2FactConflictSchema.index(
  { configId: 1, profileId: 1, factKey: 1, version: 1, incomingContentHash: 1 },
  { unique: true, name: "amsv2_conflict_identity" },
);
amsV2FactConflictSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_conflict_ttl" });

module.exports = mongoose.model("amsV2FactConflict", amsV2FactConflictSchema);
