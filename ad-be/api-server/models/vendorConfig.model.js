const mongoose = require("mongoose");
const { encrypt, decrypt } = require("../helper/crypto.helper");

const vendorConfigSchema = new mongoose.Schema(
    {
        organizationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "organization",
            required: false,
            default: null,
        },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "user",
            required: false,
            default: null,
        },
        configId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "config",
        },
        profileId: {
            type: Number,
            trim: true,
        },

        vendorClientId: { type: String, required: false },
        vendorClientSecret: { type: String, required: false },
        vendorAccessToken: { type: String, required: false },
        vendorRefreshToken: { type: String, required: false },
        vendorId: { type: String, required: false },
        allowedBrands: { type: [String], default: [] },

        isActive: { type: Boolean, trim: true, default: true },
        tokenExpire: { type: Number, required: false },
        vendorTokenExpiresAt: { type: Date, required: false },
        disconnectedAt: { type: Date, default: null },
    },
    { timestamps: true }
);

// Helper to encrypt sensitive fields
const encryptDoc = (doc) => {
    if (!doc) return;
    if (doc.vendorAccessToken) doc.vendorAccessToken = encrypt(doc.vendorAccessToken);
    if (doc.vendorRefreshToken) doc.vendorRefreshToken = encrypt(doc.vendorRefreshToken);
    if (doc.vendorClientSecret) doc.vendorClientSecret = encrypt(doc.vendorClientSecret);
};

// Helper to decrypt sensitive fields
const decryptDoc = (doc) => {
    if (!doc) return;
    if (doc.vendorAccessToken) doc.vendorAccessToken = decrypt(doc.vendorAccessToken);
    if (doc.vendorRefreshToken) doc.vendorRefreshToken = decrypt(doc.vendorRefreshToken);
    if (doc.vendorClientSecret) doc.vendorClientSecret = decrypt(doc.vendorClientSecret);
};

// Pre-save hook
vendorConfigSchema.pre("save", function (next) {
    encryptDoc(this);
    next();
});

// Post-save hook
vendorConfigSchema.post("save", function (doc) {
    decryptDoc(doc);
});

// Pre-update hooks
vendorConfigSchema.pre(["updateOne", "findOneAndUpdate", "updateMany"], function (next) {
    const update = this.getUpdate();
    if (!update) return next();

    encryptDoc(update);
    if (update.$set) {
        encryptDoc(update.$set);
    }
    next();
});

// Post-init hook
vendorConfigSchema.post("init", function (doc) {
    decryptDoc(doc);
});

// Post-query hooks
vendorConfigSchema.post("find", function (docs) {
    if (Array.isArray(docs)) {
        docs.forEach(decryptDoc);
    }
});

vendorConfigSchema.post("findOne", function (doc) {
    decryptDoc(doc);
});

vendorConfigSchema.post("findOneAndUpdate", function (doc) {
    decryptDoc(doc);
});

// Performance indexing
vendorConfigSchema.index({ profileId: 1, configId: 1 });
vendorConfigSchema.index({ isActive: 1, disconnectedAt: 1 });

module.exports = mongoose.model("vendorConfig", vendorConfigSchema);
