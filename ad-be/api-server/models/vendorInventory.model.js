const mongoose = require("mongoose");

const vendorInventorySchema = new mongoose.Schema(
  {
    configId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "config",
      required: false,
    },
    profileId: {
      type: Number,
      required: true,
      trim: true,
    },
    vendorId: {
      type: String,
      trim: true,
      default: "",
    },
    asin: {
      type: String,
      trim: true,
      required: true,
    },
    sku: {
      type: String,
      trim: true,
      default: "",
    },
    name: {
      type: String,
      trim: true,
      default: "",
    },
    fulfillmentType: {
      type: String,
      trim: true,
      default: "VENDOR", // "VENDOR" | "DIRECT_FULFILLMENT"
    },
    // Stock Metrics (Vendor Retail / Direct Fulfillment)
    currentStock: {
      type: Number,
      default: 0, // Sellable on-hand inventory
    },
    inboundStock: {
      type: Number,
      default: 0, // Open purchase order quantity
    },
    reservedStock: {
      type: Number,
      default: 0, // Unsellable on-hand inventory
    },
    totalStock: {
      type: Number,
      default: 0,
    },
    netReceived: {
      type: Number,
      default: 0,
    },
    aged90PlusDaysUnits: {
      type: Number,
      default: 0,
    },
    unfilledCustomerOrders: {
      type: Number,
      default: 0,
    },
    salesPerDay: {
      type: Number,
      default: 0,
    },
    daysLeft: {
      type: Number,
      default: 30,
    },
    status: {
      type: String,
      trim: true,
      enum: ["HEALTHY", "MEDIUM", "LOW", "OUT_OF_STOCK", "DEAD_INVENTORY"],
      default: "HEALTHY",
    },
    reportDate: {
      type: String,
      trim: true, // YYYY-MM-DD (or period start date for WEEK/MONTH/YEAR)
    },
    reportPeriod: {
      type: String,
      enum: ["DAY", "WEEK", "MONTH", "YEAR"],
      default: "DAY",
      trim: true,
    },
    inventoryDetails: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true }
);

vendorInventorySchema.index(
  { profileId: 1, vendorId: 1, asin: 1, reportDate: 1, reportPeriod: 1 },
  { unique: true }
);

vendorInventorySchema.index({ configId: 1, profileId: 1, asin: 1 });
vendorInventorySchema.index({ configId: 1, profileId: 1, vendorId: 1, reportPeriod: 1, reportDate: 1 });
vendorInventorySchema.index({ profileId: 1, sku: 1 });
vendorInventorySchema.index({ profileId: 1, reportDate: -1 });

module.exports = mongoose.model("vendorInventory", vendorInventorySchema);
