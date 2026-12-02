const mongoose = require("mongoose");

/**
 * AMS V2 durable inbox: one task per delivered S3 object version.
 * A task is created before its SQS notification is deleted, so a restart cannot lose a file.
 * Workers lease a task (leaseOwner/leaseUntil, renewed while working); fact writes are
 * safe to repeat, so a task whose worker died is simply processed again.
 * Completed tasks get expireAt and age out after the replay horizon.
 */
const amsV2FileTaskSchema = new mongoose.Schema(
  {
    taskKey: { type: String, required: true }, // bucket/key#versionId
    realm: { type: String, enum: ["NA", "EU", "FE"], required: true },
    bucket: { type: String, required: true },
    key: { type: String, required: true },
    versionId: { type: String, default: null },
    etag: { type: String, default: null },
    size: { type: Number, default: null },
    datasetId: { type: String, default: null },
    notificationIds: { type: [String], default: [] }, // amsV2Notification sqsMessageIds
    state: {
      type: String,
      enum: ["PENDING", "PROCESSING", "DONE", "FAILED", "QUARANTINED"],
      default: "PENDING",
    },
    attempts: { type: Number, default: 0 },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    rowsRead: { type: Number, default: 0 },
    rowsApplied: { type: Number, default: 0 },
    completedAt: { type: Date, default: null },
    expireAt: { type: Date, default: null }, // set only when DONE
  },
  { timestamps: true },
);

amsV2FileTaskSchema.index({ taskKey: 1 }, { unique: true, name: "amsv2_task_identity" });
amsV2FileTaskSchema.index({ state: 1, nextAttemptAt: 1, createdAt: 1 }, { name: "amsv2_task_claim" });
amsV2FileTaskSchema.index({ realm: 1, state: 1, createdAt: 1 }, { name: "amsv2_task_realm_state" });
amsV2FileTaskSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: "amsv2_task_ttl" });

module.exports = mongoose.model("amsV2FileTask", amsV2FileTaskSchema);
