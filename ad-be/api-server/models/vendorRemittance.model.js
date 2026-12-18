const mongoose = require("mongoose");

/**
 * Vendor Remittance Header
 * ----------------------------------------------------------------------------
 * One document per Amazon payment (SP-API Finance Remittance v2026-03-17 =>
 * `getRemittanceHeaders`). Mirrors Vendor Central > Payments > Remittance at
 * the payment level: amount paid, currency, payment method, status.
 *
 * Scoped strictly by (configId, profileId, vendorId) so multi-account Vendor
 * profiles stay isolated exactly like every other Vendor collection.
 */
const vendorRemittanceSchema = new mongoose.Schema(
  {
    configId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "config",
      index: true,
    },
    profileId: {
      type: Number,
      required: true,
      index: true,
    },
    vendorId: {
      type: String,
      trim: true,
      default: "",
      index: true,
    },
    uniquePaymentId: {
      type: String,
      required: true,
      trim: true,
    },
    paymentNumber: {
      type: String,
      trim: true,
      default: "",
    },
    paymentDate: {
      type: Date,
      default: null,
      index: true,
    },
    paymentAmount: {
      type: Number,
      default: 0,
    },
    currencyCode: {
      type: String,
      trim: true,
      default: "USD",
    },
    paymentAmountInInvoiceCurrency: {
      type: Number,
      default: 0,
    },
    invoiceCurrencyCode: {
      type: String,
      trim: true,
      default: "",
    },
    exchangeRate: {
      type: Number,
      default: 0,
    },
    paymentMethod: {
      type: String,
      trim: true,
      default: "",
    },
    remittanceStatus: {
      type: String,
      trim: true,
      default: "",
    },
    countryCode: {
      type: String,
      trim: true,
      default: "",
    },
    lineItemCount: {
      type: Number,
      default: 0,
    },
    relatedIdentifiers: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    // Line-item sync bookkeeping — a header may be stored before its lines.
    linesSynced: {
      type: Boolean,
      default: false,
    },
    linesSyncedAt: {
      type: Date,
      default: null,
    },
    linesSyncedCount: {
      type: Number,
      default: 0,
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

vendorRemittanceSchema.index(
  { configId: 1, profileId: 1, vendorId: 1, uniquePaymentId: 1 },
  { unique: true }
);
vendorRemittanceSchema.index({ configId: 1, profileId: 1, vendorId: 1, paymentDate: -1 });

module.exports = mongoose.model("vendorRemittance", vendorRemittanceSchema);
