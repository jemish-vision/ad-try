const mongoose = require("mongoose");

/**
 * Vendor Remittance Line Item
 * ----------------------------------------------------------------------------
 * One document per invoice-level line of an Amazon payment
 * (SP-API Finance Remittance v2026-03-17 => `getRemittance`).
 *
 * IMPORTANT — this is invoice level, NOT ASIN level. Amazon does not expose an
 * ASIN on remittance line items (`relatedItemIdentifiers` only carries
 * VENDOR_CODE), so no per-ASIN money attribution is stored or implied.
 *
 * `category` is derived from the raw `invoiceType` / `description` by
 * `helper/vendorRemittance.helper.js#classifyRemittanceLine`. The raw strings
 * are always persisted so re-classification is a re-run, never a re-sync.
 */
const vendorRemittanceLineSchema = new mongoose.Schema(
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
    // Denormalised from the header so trend/total queries need no $lookup.
    paymentDate: {
      type: Date,
      default: null,
      index: true,
    },
    paymentNumber: {
      type: String,
      trim: true,
      default: "",
    },
    lineKey: {
      type: String,
      required: true,
      trim: true,
    },
    invoiceNumber: {
      type: String,
      trim: true,
      default: "",
    },
    invoiceIssueDate: {
      type: Date,
      default: null,
      index: true,
    },
    invoiceIssueDateRaw: {
      type: String,
      trim: true,
      default: "",
    },
    invoiceType: {
      type: String,
      trim: true,
      default: "",
    },
    description: {
      type: String,
      trim: true,
      default: "",
    },
    paymentTerms: {
      type: String,
      trim: true,
      default: "",
    },
    category: {
      type: String,
      trim: true,
      default: "OTHER",
      index: true,
    },
    totalAmount: {
      type: Number,
      default: 0,
    },
    netAmountPaid: {
      type: Number,
      default: 0,
    },
    // totalAmount - netAmountPaid (> 0 => money withheld, < 0 => credit added)
    deductionAmount: {
      type: Number,
      default: 0,
    },
    withholdingAmount: {
      type: Number,
      default: 0,
    },
    taxAmount: {
      type: Number,
      default: 0,
    },
    termsDiscountTaken: {
      type: Number,
      default: 0,
    },
    currencyCode: {
      type: String,
      trim: true,
      default: "USD",
    },
    totalAmountBreakdown: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    netAmountPaidBreakdown: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    relatedItemIdentifiers: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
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

vendorRemittanceLineSchema.index(
  { configId: 1, profileId: 1, vendorId: 1, uniquePaymentId: 1, lineKey: 1 },
  { unique: true }
);
vendorRemittanceLineSchema.index({ configId: 1, profileId: 1, vendorId: 1, paymentDate: -1 });
vendorRemittanceLineSchema.index({
  configId: 1,
  profileId: 1,
  vendorId: 1,
  category: 1,
  paymentDate: -1,
});

module.exports = mongoose.model("vendorRemittanceLine", vendorRemittanceLineSchema);
