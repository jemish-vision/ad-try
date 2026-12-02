const mongoose = require("mongoose");

/**
 * AMS V2 reporting generation: one complete rebuild of a profile's report rows for one date
 * (hourly and daily rows together, so they always agree). A generation is built while the
 * previous one stays readable; it becomes visible only when the publication pointer
 * (amsV2Publication) is switched to it. A builder that dies leaves a BUILDING generation that
 * is never published; its lease expires and a new generation is built.
 */
const amsV2GenerationSchema = new mongoose.Schema(
  {
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    reportDate: { type: String, required: true },
    generation: { type: Number, required: true }, // increases per (profile, date)
    state: {
      type: String,
      enum: ["BUILDING", "COMPLETE", "PUBLISHED", "SUPERSEDED", "ABANDONED"],
      default: "BUILDING",
    },
    buildOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    // Facts applied up to this time were included; later facts need a new generation.
    factsAppliedUpTo: { type: Date, default: null },
    // The publication's changeRevision read before the facts; see amsV2Publication.
    builtFromRevision: { type: Number, default: 0 },
    rowCounts: {
      hourly: { type: Number, default: 0 },
      daily: { type: Number, default: 0 },
    },
    checksum: { type: String, default: null },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
    publishedAt: { type: Date, default: null },
    expireAt: { type: Date, default: null }, // set when superseded or abandoned
  },
  { timestamps: true },
);

amsV2GenerationSchema.index(
  { configId: 1, profileId: 1, reportDate: 1, generation: 1 },
  { unique: true, name: "amsv2_generation_identity" },
);
amsV2GenerationSchema.index({ state: 1, leaseUntil: 1 }, { name: "amsv2_generation_state" });
amsV2GenerationSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_generation_ttl" });

module.exports = mongoose.model("amsV2Generation", amsV2GenerationSchema);
