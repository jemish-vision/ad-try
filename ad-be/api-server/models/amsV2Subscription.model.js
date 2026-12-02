const mongoose = require("mongoose");

/**
 * AMS V2 stream subscriptions (one Global Account + dataset + destination).
 * localState tracks what AdvertiseIQ knows; remoteStatus is Amazon's own value, kept as-is.
 * CREATE_UNKNOWN means a create call timed out: reconcile with retrieve/query before
 * retrying, never create blindly. `isCurrent` marks the one live record per
 * (account, dataset, destination); archived or failed records keep history with isCurrent=false.
 */
const amsV2SubscriptionSchema = new mongoose.Schema(
  {
    realm: { type: String, enum: ["NA", "EU", "FE"], required: true },
    advertiserAccountId: { type: String, required: true, trim: true },
    datasetId: { type: String, required: true, trim: true }, // e.g. ads-performance-v1
    destination: {
      bucketArn: { type: String, required: true },
      queueArn: { type: String, required: true },
    },
    remoteSubscriptionId: { type: String, default: null },
    remoteStatus: { type: String, default: null },
    localState: {
      type: String,
      enum: ["CREATE_PENDING", "CREATE_UNKNOWN", "ACTIVE", "FAILED", "ARCHIVE_PENDING", "ARCHIVED"],
      default: "CREATE_PENDING",
    },
    isCurrent: { type: Boolean, default: true },
    grantConfigId: { type: mongoose.Schema.Types.ObjectId, ref: "config", required: true },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "user", default: null },
    // Client-side id of the create attempt, kept for reconciling an ambiguous create.
    createAttemptId: { type: String, default: null },
    lastReconciledAt: { type: Date, default: null },
    lastDeliveryAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true },
);

amsV2SubscriptionSchema.index(
  { realm: 1, advertiserAccountId: 1, datasetId: 1, "destination.bucketArn": 1 },
  { unique: true, partialFilterExpression: { isCurrent: true }, name: "amsv2_subscription_current" },
);
amsV2SubscriptionSchema.index(
  { remoteSubscriptionId: 1 },
  { unique: true, partialFilterExpression: { remoteSubscriptionId: { $type: "string" } }, name: "amsv2_subscription_remote_id" },
);
amsV2SubscriptionSchema.index({ localState: 1, lastReconciledAt: 1 }, { name: "amsv2_subscription_reconcile" });

module.exports = mongoose.model("amsV2Subscription", amsV2SubscriptionSchema);
