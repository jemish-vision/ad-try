const mongoose = require("mongoose");

/**
 * AMS V2 management observations: budget and campaign/ad group/target state seen by polling
 * the Amazon Ads API (V2 has no budget or entity-change stream).
 * An observation says "at observedAt the state was X"; it does not prove nothing changed in
 * between. sourceUpdatedAt is Amazon's own change time when the API provides one.
 * observationKey makes re-saving the same observation harmless; it is unique per
 * (configId, profileId), so two configurations watching one advertiser stay separate.
 */
const amsV2ManagementObservationSchema = new mongoose.Schema(
  {
    observationKey: { type: String, required: true },
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    adProduct: { type: String, enum: ["SP", "SB", "SD"], required: true },
    entityType: { type: String, enum: ["CAMPAIGN", "AD_GROUP", "TARGET", "BUDGET"], required: true },
    entityId: { type: String, required: true },
    observedAt: { type: Date, required: true },
    sourceUpdatedAt: { type: Date, default: null },
    provenance: { type: String, enum: ["API_POLL", "STREAM_V1"], required: true },
    state: { type: mongoose.Schema.Types.Mixed, required: true },
    stateHash: { type: String, required: true },
    expireAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

amsV2ManagementObservationSchema.index(
  { configId: 1, profileId: 1, observationKey: 1 },
  { unique: true, name: "amsv2_observation_identity" },
);
amsV2ManagementObservationSchema.index(
  { configId: 1, profileId: 1, entityType: 1, entityId: 1, observedAt: -1 },
  { name: "amsv2_observation_latest" },
);
amsV2ManagementObservationSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_observation_ttl" });

module.exports = mongoose.model("amsV2ManagementObservation", amsV2ManagementObservationSchema);
