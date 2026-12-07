const mongoose = require("mongoose");
const reportsSchema = new mongoose.Schema(
  {
    configId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "config",
    },
    profileId: {
      type: Number,
      trim: true,
    },
    reportName: {
      type: String,
      trim: true,
    },
    adProduct: {
      type: String,
      trim: true,
    },
    reportTypeId: {
      type: String,
      trim: true,
    },
    reportId: {
      type: String,
      trim: true,
    },
    startDate: {
      type: String,
      trim: true,
    },
    endDate: {
      type: String,
      trim: true,
    },
    status: {
      type: String,
      trim: true,
    },
    importRunId: { type: String },
    verifiedRows: { type: Number },
    errorMessage: { type: String },
    failedAt: { type: Date },
    completedAt: { type: Date },
    cronHistoryId: { type: mongoose.Schema.Types.ObjectId, ref: "cronJobHistory" },
    // Which Amazon Ads reporting API created this report: "v3" (/reporting/reports) or "v1"
    // (/adsApi/v1/create/reports). Absent on every report created before the field existed and on
    // every current Ads writer, which all use v3, so absent means v3 and those jobs are polled and
    // downloaded through v3 until they finish. Not used for Seller (SP-API) reports.
    adsReportingApi: { type: String, enum: ["v3", "v1"] },
    // Reporting v1 only: the flow (reportingV1Definitions FLOWS id) the report was created for, so it is
    // retrieved and imported with that flow's field map. Never set on v3 records.
    adsReportingFlow: { type: String, trim: true },
  },
  { timestamps: true }
);

// Ads report types are the v3 camelCase ids (spCampaigns, sbAdGroup, sdTargeting, ...). Seller (SP-API) report
// records use upper-case ids (BUSINESS_SALES, FBA_RETURNS, ...) and never get the field.
const ADS_REPORT_TYPE = /^(sp|sb|sd)[A-Z]/;
reportsSchema.statics.isAdsReportType = (reportTypeId) => ADS_REPORT_TYPE.test(String(reportTypeId || ""));

// Every Ads writer creates its record with reportsSchema.create(...). New records are stamped with the API that
// created them, so a record never has to be guessed later. Writers that pass adsReportingApi explicitly keep it.
// Records that already exist are not touched: absent still means v3 (adsReportingV1.service adsReportingApiOf).
reportsSchema.pre("save", function stampAdsReportingApi() {
  if (this.isNew && this.adsReportingApi === undefined && ADS_REPORT_TYPE.test(String(this.reportTypeId || ""))) {
    this.adsReportingApi = "v3";
  }
});

// 1. Fast report status polling (Amazon report flow)
reportsSchema.index({
  configId: 1,
  profileId: 1,
  status: 1,
  createdAt: -1,
});

// 2. Report history listing (latest first)
reportsSchema.index({
  configId: 1,
  profileId: 1,
  createdAt: -1,
});

// --- Performance & Lifecycle Indexing ---
// Date-range queries for existing completed/pending reports
reportsSchema.index({ profileId: 1, configId: 1, startDate: 1, endDate: 1, reportTypeId: 1, status: 1 });

// Recent report status queries without date constraints
reportsSchema.index({ profileId: 1, configId: 1, reportTypeId: 1, status: 1 });

// Cron job execution link & history finalization (REQUIRED - DO NOT REMOVE)
reportsSchema.index({ cronHistoryId: 1 }, { name: "cronHistoryId_1" });

// TTL index for 396-day data retention
reportsSchema.index({ createdAt: 1 }, { expireAfterSeconds: 34214400 });

module.exports = new mongoose.model("reports", reportsSchema);
