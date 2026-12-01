const mongoose = require("mongoose");

const SQSMessageSchema = new mongoose.Schema({
    messageId: { type: String },
    receiptHandle: { type: String },
    body: { type: Object },
    message: { type: String },
    // SQS SentTimestamp: orders conversion snapshots for the same hour.
    sentAt: { type: Date, default: null },
    status: {
        type: String,
        enum: ["PENDING", "PROCESSING", "QUARANTINED"],
        default: "PENDING",
        index: true,
    },
    leaseOwner: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    nextRetryAt: { type: Date, default: null },
    retryCount: { type: Number, default: 0 },
    lastError: { type: String },
    quarantinedAt: { type: Date, default: null },
    quarantineReason: { type: String, default: null },
}, { timestamps: true });

SQSMessageSchema.index({ status: 1, nextRetryAt: 1, createdAt: 1 });

module.exports = mongoose.model("sqsMessages", SQSMessageSchema);
