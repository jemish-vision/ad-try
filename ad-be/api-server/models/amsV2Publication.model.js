const mongoose = require("mongoose");

/**
 * AMS V2 publication pointer: which generation readers use for one (profile, date).
 * Switching is ONE single-document update guarded by `fence`:
 *   updateOne({ _id, fence: expected }, { $set: { generationId, ... }, $inc: { fence: 1 } })
 * A stale or slower publisher matches nothing and cannot overwrite a newer publication.
 * On standalone MongoDB this single-document update is the atomic publish step.
 */
const amsV2PublicationSchema = new mongoose.Schema(
  {
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    reportDate: { type: String, required: true },
    generationId: { type: mongoose.Schema.Types.ObjectId, ref: "amsV2Generation", default: null },
    generation: { type: Number, default: 0 },
    previousGenerationId: { type: mongoose.Schema.Types.ObjectId, ref: "amsV2Generation", default: null },
    fence: { type: Number, default: 0 },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

amsV2PublicationSchema.index(
  { configId: 1, profileId: 1, reportDate: 1 },
  { unique: true, name: "amsv2_publication_identity" },
);

module.exports = mongoose.model("amsV2Publication", amsV2PublicationSchema);
