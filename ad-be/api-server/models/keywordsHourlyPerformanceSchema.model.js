const mongoose = require("mongoose");

const keywordsHourlyPerformanceSchema = new mongoose.Schema(
  {
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, trim: true, required: true },
    marketplaceId: { type: String, required: true },

    // Time
    reportDate: { type: String, trim: true, default: null },
    startTime: { type: String, trim: true, default: null },
    endTime: { type: String, trim: true, default: null },
    type: { type: String },

    // Campaign hierarchy
    campaignId: { type: Number, required: true },
    adGroupId: { type: Number, required: true },

    // Targeting
    keywordId: { type: Number },
    keywordText: { type: String },
    matchType: { type: String },

    placement: { type: String },

    // Metrics
    impressions: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
    spends: { type: Number, default: 0 },
    sales: { type: Number, default: 0 },
    units: { type: Number, default: 0 },
    orders: { type: Number, default: 0 },

    currency: { type: String },
    conversionUpdatedAt: { type: Date, default: null },
    // Applied AMS traffic message ids retained for this row's lifetime. Do not
    // truncate: unfinished messages can be retried after arbitrary later traffic.
    streamMessageIds: { type: [String], default: undefined, select: false },
    v1WriteRevision: { type: Number },
    v1TransferPending: { type: Boolean },
    v1TransferIds: { type: [String], default: undefined, select: false },

    // Retention & Consolidation Flag
    isHourlyAggregated: { type: Boolean, default: false },

    // AMS V2: "AMS_V2" on rows written by the V2 worker for hours a profile has moved to V2
    // (null for V1 rows), and the V2 report generation they came from.
    source: { type: String, default: null },
    v2GenerationId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

// Secondary index for profile-level reporting / account cleanup fallback
keywordsHourlyPerformanceSchema.index({ profileId: 1, marketplaceId: 1, reportDate: 1 });

// Real-time stream identity and compound performance analytics index
// Matches ams-worker stream_hourly_identity and all campaign hourly queries
keywordsHourlyPerformanceSchema.index(
  {
    configId: 1,
    profileId: 1,
    reportDate: 1,
    campaignId: 1,
    adGroupId: 1,
    keywordId: 1,
    placement: 1,
    startTime: 1,
    type: 1,
  },
  { name: "stream_hourly_identity" }
);

// Hourly consolidation service index
keywordsHourlyPerformanceSchema.index({ reportDate: 1, isHourlyAggregated: 1 });

// TTL index for 396-day data retention
keywordsHourlyPerformanceSchema.index({ createdAt: 1 }, { expireAfterSeconds: 34214400 });

module.exports = mongoose.model("KeywordsHourlyPerformance", keywordsHourlyPerformanceSchema);

