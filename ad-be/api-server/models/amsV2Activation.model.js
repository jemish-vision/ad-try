const mongoose = require("mongoose");

const amsV2ActivationSchema = new mongoose.Schema({
    configId: { type: mongoose.Schema.Types.ObjectId, required: true },
    profileId: { type: Number, required: true },
    state: {
        type: String,
        enum: ["WAITING_FOR_DATA", "ACTIVATING", "ROLLING_BACK", "ACTIVE", "NEEDS_ATTENTION", "CANCELLED"],
        required: true,
    },
    subscriptionId: { type: mongoose.Schema.Types.ObjectId },
    advertiserAccountId: { type: String },
    realm: { type: String, enum: ["NA", "EU", "FE"] },
    requestedAt: { type: Date },
    cancelledAt: { type: Date },
    requestedBy: { type: mongoose.Schema.Types.ObjectId },
    boundary: { type: Date },
    adProducts: { type: [String], default: undefined },
    nextCheckAt: { type: Date },
    failures: { type: Number, default: 0 },
    message: { type: String },
    leaseToken: { type: String },
    leaseUntil: { type: Date },
}, { timestamps: true });

amsV2ActivationSchema.index({ configId: 1, profileId: 1 }, { unique: true, name: "amsv2_activation_profile" });
amsV2ActivationSchema.index({ state: 1, nextCheckAt: 1, leaseUntil: 1 }, { name: "amsv2_activation_claim" });

module.exports = mongoose.model("amsV2Activation", amsV2ActivationSchema);
