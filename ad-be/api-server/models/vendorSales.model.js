const mongoose = require("mongoose");

const vendorSalesSchema = new mongoose.Schema(
  {
    configId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "vendorconfigs",
      index: true,
    },
    profileId: {
      type: Number,
      required: true,
      index: true,
    },
    vendorId: {
      type: String,
      required: true,
      index: true,
    },
    asin: {
      type: String,
      required: true,
      index: true,
    },
    reportDate: {
      type: String,
      required: true,
      index: true,
    },
    orderedRevenue: {
      type: Number,
      default: 0,
    },
    orderedUnits: {
      type: Number,
      default: 0,
    },
    shippedRevenue: {
      type: Number,
      default: 0,
    },
    shippedUnits: {
      type: Number,
      default: 0,
    },
    shippedCogs: {
      type: Number,
      default: 0,
    },
    customerReturns: {
      type: Number,
      default: 0,
    },
    currencyCode: {
      type: String,
      default: "INR",
    },
    vendorImportRunId: {
      type: String,
      index: true,
    },
    vendorImportSourceVersion: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true }
);

vendorSalesSchema.index(
  { configId: 1, profileId: 1, vendorId: 1, asin: 1, reportDate: 1 },
  { unique: true }
);
vendorSalesSchema.index({ profileId: 1, vendorId: 1, reportDate: 1 });

module.exports = mongoose.model("vendorsales", vendorSalesSchema);
