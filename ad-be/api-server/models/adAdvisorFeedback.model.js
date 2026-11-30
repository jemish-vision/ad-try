const mongoose = require("mongoose");

/**
 * A user's decision on an AI Advertising Advisor finding ("Mark reviewed" / "Dismiss").
 * Keyed by the finding fingerprint (type + action + entities + proposed values), so the same
 * finding stays reviewed/dismissed after a refresh, while a materially different proposal
 * (new values) shows again. Kept 396 days like other history.
 */
const adAdvisorFeedbackSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "organization", required: true },
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    fingerprint: { type: String, required: true },
    findingType: { type: String, default: null },
    state: { type: String, enum: ["REVIEWED", "DISMISSED"], required: true },
    reason: { type: String, enum: ["INTENTIONAL_LAUNCH", "NOT_RELEVANT", "ALREADY_HANDLED", "DISAGREE", "OTHER", null], default: null },
    note: { type: String, default: null, maxlength: 300 },
    runId: { type: mongoose.Schema.Types.ObjectId, ref: "adAdvisorRun", default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
  },
  { timestamps: true, versionKey: false }
);

adAdvisorFeedbackSchema.index({ organizationId: 1, configId: 1, profileId: 1, fingerprint: 1 }, { unique: true });
adAdvisorFeedbackSchema.index({ createdAt: 1 }, { expireAfterSeconds: 34214400 });

module.exports = mongoose.models.adAdvisorFeedback || mongoose.model("adAdvisorFeedback", adAdvisorFeedbackSchema);
