const mongoose = require("mongoose");

/**
 * AMS V2: which AdvertiseIQ profiles a Global Advertiser Account may feed.
 * One document per (Global Account, config, profile). V2 rows are routed to a profile only
 * through an ACTIVE mapping; unknown or ambiguous scope is quarantined, never guessed.
 * `v2Allowed` is the per-advertiser switch for V2 (the database allowlist).
 */
const amsV2AccountMappingSchema = new mongoose.Schema(
  {
    advertiserAccountId: { type: String, required: true, trim: true }, // amzn1.ads-account.g.*
    realm: { type: String, enum: ["NA", "EU", "FE"], required: true },
    configId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    profileId: { type: Number, required: true },
    // Used to route rows that carry a marketplace; null when the account has one profile.
    marketplaceId: { type: String, default: null },
    countryCode: { type: String, default: null },
    // Whose Amazon Ads authorization discovered this account. Later subscription calls must
    // use the same grant: another user's grant can see nothing yet collide on create.
    grantConfigId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    status: { type: String, enum: ["ACTIVE", "REVOKED", "UNRESOLVED"], default: "ACTIVE" },
    v2Allowed: { type: Boolean, default: false },
    discoveredAt: { type: Date, default: Date.now },
    lastVerifiedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    // Budget / campaign-state polling (V2 has no budget or entity-change stream).
    lastManagementPollAt: { type: Date, default: null },
    lastManagementPollError: { type: String, default: null },
  },
  { timestamps: true },
);

amsV2AccountMappingSchema.index(
  { advertiserAccountId: 1, configId: 1, profileId: 1 },
  { unique: true, name: "amsv2_mapping_identity" },
);
amsV2AccountMappingSchema.index({ configId: 1, profileId: 1, status: 1 }, { name: "amsv2_mapping_profile" });
amsV2AccountMappingSchema.index({ advertiserAccountId: 1, status: 1, marketplaceId: 1 }, { name: "amsv2_mapping_routing" });

module.exports = mongoose.model("amsV2AccountMapping", amsV2AccountMappingSchema);
