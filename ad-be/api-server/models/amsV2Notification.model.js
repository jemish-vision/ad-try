const mongoose = require("mongoose");

/**
 * AMS V2: every SQS notification as received, kept as replay evidence.
 * `rawBody` is the unparsed message text so large numeric versions are never rounded.
 * One notification can name several files (split notifications); each becomes a file task,
 * and the notification is only "accounted" once all its tasks exist.
 */
const amsV2NotificationSchema = new mongoose.Schema(
  {
    realm: { type: String, enum: ["NA", "EU", "FE"], required: true },
    queueArn: { type: String, required: true },
    sqsMessageId: { type: String, required: true },
    sentAt: { type: Date, default: null },
    receivedAt: { type: Date, default: Date.now },
    rawBody: { type: String, required: true },
    datasetId: { type: String, default: null },
    taskKeys: { type: [String], default: [] },
    state: { type: String, enum: ["RECEIVED", "ACCOUNTED", "REJECTED"], default: "RECEIVED" },
    rejectReason: { type: String, default: null },
    expireAt: { type: Date, required: true }, // replay-evidence retention
  },
  { timestamps: true },
);

amsV2NotificationSchema.index({ queueArn: 1, sqsMessageId: 1 }, { unique: true, name: "amsv2_notification_identity" });
amsV2NotificationSchema.index({ state: 1, receivedAt: 1 }, { name: "amsv2_notification_state" });
amsV2NotificationSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_notification_ttl" });

module.exports = mongoose.model("amsV2Notification", amsV2NotificationSchema);
