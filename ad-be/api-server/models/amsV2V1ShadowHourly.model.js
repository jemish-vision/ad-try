const mongoose = require("mongoose");

/**
 * V1's copy of hours that V2 owns.
 *
 * After a profile is switched to V2 from an hour, the V2 worker writes those hours into
 * keywordshourlyperformances (where every report reads), and the V1 writers put their own rows
 * for the same hours here instead, so the two are never added together. Rolling back moves these
 * rows back. Same fields as keywordshourlyperformances.
 */
const base = require("./keywordsHourlyPerformanceSchema.model").schema;

const amsV2V1ShadowHourlySchema = new mongoose.Schema(base.obj, { timestamps: true });

amsV2V1ShadowHourlySchema.index(
  { configId: 1, profileId: 1, reportDate: 1, campaignId: 1, adGroupId: 1, keywordId: 1, placement: 1, startTime: 1, type: 1 },
  { unique: true, name: "amsv2_shadow_identity" },
);
amsV2V1ShadowHourlySchema.index({ createdAt: 1 }, { expireAfterSeconds: 34214400, name: "amsv2_shadow_ttl" });

module.exports = mongoose.model("amsV2V1ShadowHourly", amsV2V1ShadowHourlySchema);
