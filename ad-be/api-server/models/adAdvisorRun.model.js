const mongoose = require("mongoose");

/**
 * One AI Advertising Advisor generation for an organization's profile (Dashboard only).
 * Saved findings are shown on later visits without new AI usage; a newer completed run
 * replaces them. `lockKey` + the partial unique index allow only one RUNNING generation per
 * organization/profile, which together with the AI request id prevents duplicate charges.
 * Kept 180 days (same as sync runs).
 */
const adAdvisorRunSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "organization", required: true },
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
    status: { type: String, enum: ["RUNNING", "COMPLETED", "FAILED", "CANCELLED"], default: "RUNNING" },
    lockKey: { type: String, required: true },
    aiRequestId: { type: String, default: null },
    preflightNonce: { type: String, default: null }, // one confirmed preview → at most one generation
    lang: { type: String, default: "en" },
    profileInfo: { type: mongoose.Schema.Types.Mixed, default: null }, // name, marketplace, currency, timezone
    periods: { type: mongoose.Schema.Types.Mixed, default: null },
    latestDataDates: { type: mongoose.Schema.Types.Mixed, default: null }, // data snapshot / freshness
    versions: { type: mongoose.Schema.Types.Mixed, default: null }, // rules, prompt, config limits
    billing: { type: mongoose.Schema.Types.Mixed, default: null }, // source, provider, model
    usage: { type: mongoose.Schema.Types.Mixed, default: null }, // tokens reported by the provider
    coverage: { type: mongoose.Schema.Types.Mixed, default: null }, // outcome counts per type and case
    selection: { type: mongoose.Schema.Types.Mixed, default: null }, // candidates, selected, dropped (with reasons)
    partial: { type: Boolean, default: false },
    partialReasons: { type: [String], default: [] },
    findings: { type: [mongoose.Schema.Types.Mixed], default: [] },
    aiIssues: { type: [mongoose.Schema.Types.Mixed], default: [] },
    error: { type: mongoose.Schema.Types.Mixed, default: null },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
  },
  { timestamps: true, versionKey: false, minimize: false }
);

adAdvisorRunSchema.index({ organizationId: 1, configId: 1, profileId: 1, createdAt: -1 });
adAdvisorRunSchema.index({ lockKey: 1 }, { unique: true, partialFilterExpression: { status: "RUNNING" } });
adAdvisorRunSchema.index({ preflightNonce: 1 }, { unique: true, partialFilterExpression: { preflightNonce: { $type: "string" } } });
adAdvisorRunSchema.index({ createdAt: 1 }, { expireAfterSeconds: 15552000 });

module.exports = mongoose.models.adAdvisorRun || mongoose.model("adAdvisorRun", adAdvisorRunSchema);
