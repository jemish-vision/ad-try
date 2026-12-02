const mongoose = require("mongoose");

/**
 * AMS V2 publication pointer: which generation readers use for one (profile, date).
 * Switching is ONE single-document update guarded by `fence`:
 *   updateOne({ _id, fence: expected }, { $set: { generationId, ... }, $inc: { fence: 1 } })
 * A stale or slower publisher matches nothing and cannot overwrite a newer publication.
 * On standalone MongoDB this single-document update is the atomic publish step.
 *
 * The same document tracks whether the (profile, date) needs a rebuild: whoever writes facts
 * sets dirty=true and increments changeRevision AFTER the facts are stored. A builder reads
 * changeRevision before reading facts and clears dirty only if it is unchanged, so a late
 * write always leads to another rebuild (a counter, because timestamps can tie).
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
    dirty: { type: Boolean, default: false },
    changeRevision: { type: Number, default: 0 },
    factsChangedAt: { type: Date, default: null },
    // startedAt of the generation currently published (when its builder began reading facts).
    builtFromFactsAt: { type: Date, default: null },
    // Live mode: the report collection still has to be updated from the published generation.
    // Set before a rebuild, cleared only after the report rows of that same generation were
    // written, so a failed or interrupted update is retried on the next worker pass.
    reportsPending: { type: Boolean, default: false },
    // Last failure of that update (e.g. V2 rows that cannot be written in V1's report format) and
    // when to try again; cleared when the update succeeds.
    reportsError: { type: String, default: null },
    reportsRetryAt: { type: Date, default: null },
  },
  { timestamps: true },
);

amsV2PublicationSchema.index(
  { configId: 1, profileId: 1, reportDate: 1 },
  { unique: true, name: "amsv2_publication_identity" },
);

amsV2PublicationSchema.index({ dirty: 1, factsChangedAt: 1 }, { name: "amsv2_publication_dirty" });

amsV2PublicationSchema.index(
  { reportsPending: 1, reportDate: 1 },
  { name: "amsv2_publication_reports_pending", partialFilterExpression: { reportsPending: true } },
);

module.exports = mongoose.model("amsV2Publication", amsV2PublicationSchema);
