const mongoose = require("mongoose");

/**
 * One Sponsored Brands create request (createSBCampaigns), recorded server-side so that retries, concurrent
 * duplicates and process restarts cannot write to Amazon twice. See api-server/helpers/sbCreateOperation.store.js.
 *
 * opKey identifies the request: account (configId), profile and campaign name. Amazon campaign names are the
 * natural key here; every retry of the same create shares one record.
 */
const sbCreateOperationSchema = new mongoose.Schema(
  {
    opKey: { type: String, required: true, unique: true },
    configId: { type: String },
    profileId: { type: String },
    campaignName: { type: String },
    // running | pending | failed | completed: the outcome of the last attempt.
    status: { type: String, default: "running" },
    // Execution claim: only the owner may write to Amazon or to this record until `until`.
    claim: {
      type: new mongoose.Schema({ owner: String, until: Date }, { _id: false }),
      default: null,
    },
    version: { type: Number, default: 0 },
    // Hash of the request inputs that produced each completed step (campaign, adGroup, ad).
    inputs: { type: mongoose.Schema.Types.Mixed, default: {} },
    ids: { type: mongoose.Schema.Types.Mixed, default: {} },
    completedSteps: { type: [String], default: [] },
    // Per targeting item: { step, identity, status: done | failed, id, input, message }.
    items: { type: [mongoose.Schema.Types.Mixed], default: [] },
    // Recorded before every Amazon write and cleared only on a definite answer. While set, the write may have
    // happened: the step is reconciled by lookup, or sent again only after the caller confirms this id.
    pendingWrite: { type: mongoose.Schema.Types.Mixed, default: null },
    lastResult: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true, minimize: false },
);

// Records are kept for 90 days; after that a retry is treated like a new request (and stops on the existing name).
sbCreateOperationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

module.exports = mongoose.model("sbCreateOperation", sbCreateOperationSchema);
