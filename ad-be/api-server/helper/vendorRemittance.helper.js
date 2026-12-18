const crypto = require("crypto");

/**
 * Vendor Remittance helpers (pure — no DB access, fully unit-testable)
 * ---------------------------------------------------------------------------
 * Amazon SP-API Finance Remittance v2026-03-17 gives vendors invoice-level
 * remittance data only. These helpers normalise that payload and derive the
 * reporting categories the Returns & Refunds page needs:
 * vendor returns, damage allowances, shortage deductions, advertising,
 * credit/adjustment lines and plain invoice payments.
 *
 * Nothing here mutates Amazon data: raw `invoiceType` / `description` are always
 * persisted next to the derived `category`, so a classification fix is a
 * re-run and never a re-sync.
 */

const REMITTANCE_CATEGORIES = Object.freeze([
  "INVOICE_PAYMENT",
  "VENDOR_RETURN",
  "DAMAGE_ALLOWANCE",
  "SHORTAGE_DEDUCTION",
  "ADVERTISING",
  "CREDIT_ADJUSTMENT",
  "OTHER",
]);

const REMITTANCE_CATEGORY_LABELS = Object.freeze({
  INVOICE_PAYMENT: "Invoice Payment",
  VENDOR_RETURN: "Vendor Return",
  DAMAGE_ALLOWANCE: "Damage Allowance",
  SHORTAGE_DEDUCTION: "Shortage Deduction",
  ADVERTISING: "Advertising",
  CREDIT_ADJUSTMENT: "Credit / Adjustment",
  OTHER: "Other",
});

/**
 * Ordered rules — FIRST match wins, so the most specific wording is checked
 * before the generic "return"/"invoice" fallbacks.
 */
const CATEGORY_RULES = Object.freeze([
  // Damage / spoilage allowances come before the generic return rules because
  // Vendor Central often labels them "Return – damage allowance".
  {
    category: "DAMAGE_ALLOWANCE",
    pattern:
      /(damage|damaged|damages|spoilage|allowance\s*(for)?\s*damage|defective|unsaleable|unsellable|salvage|unsalable)/i,
  },
  { category: "SHORTAGE_DEDUCTION", pattern: /(shortage|short\s*ship|short\s*supplied|missing\s*units|short\s*qty|short\s*quantity|under\s*supply)/i },
  { category: "VENDOR_RETURN", pattern: /(vendor\s*return|return\s*to\s*vendor|rtr|return\s*chargeback|return\s*freight|return\s*handling|return\s*shipping|return\s*postage|return\s*authorization|recall|customer\s*return\s*deduction)/i },
  { category: "ADVERTISING", pattern: /(advertis|vendor\s*ads|sponsored\s*(products|brands|display)|co-?op|coop|marketing|promotion|promo\s*fund|deal\s*fee)/i },
  { category: "CREDIT_ADJUSTMENT", pattern: /(credit|adjust|rebate|price\s*protection|post\s*audit|reconcil|chargeback\s*reversal|dispute|claim|reimbursement)/i },
  { category: "INVOICE_PAYMENT", pattern: /(invoice|payment|remittance|paid|balance|net\s*due)/i },
]);

const CATEGORY_KEYWORDS = Object.freeze({
  VENDOR_RETURN: /return/i,
  DAMAGE_ALLOWANCE: /damag|spoilage|defective|unsaleab|unsalable/i,
  SHORTAGE_DEDUCTION: /shortage|short\s*ship|missing/i,
  ADVERTISING: /advertis|sponsored|co-?op|marketing|promo/i,
  CREDIT_ADJUSTMENT: /credit|adjust|rebate|audit|reconcil|reimburs/i,
});

/** Coerce Amazon money shapes (Currency, BigDecimal, string, number) to Number. */
const toNumber = (value, fallback = 0) => {
  if (value === null || value === undefined || value === "") return fallback;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/,/g, "").trim());
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  if (typeof value === "object") {
    if ("currencyAmount" in value) return toNumber(value.currencyAmount, fallback);
    if ("amount" in value) return toNumber(value.amount, fallback);
  }
  return fallback;
};

/** Round to 2dp without float drift (money only). */
const roundMoney = (value) => Math.round((toNumber(value) + Number.EPSILON) * 100) / 100;

/** Extract {amount, currencyCode} from an Amazon Currency/amount shape. */
const readMoney = (value) => {
  if (value === null || value === undefined) return { amount: 0, currencyCode: "" };
  if (typeof value === "number" || typeof value === "string") {
    return { amount: toNumber(value), currencyCode: "" };
  }
  return {
    amount: toNumber(value.currencyAmount ?? value.amount),
    currencyCode: String(value.currencyCode || "").trim().toUpperCase(),
  };
};

/** ISO date-time / date string -> Date (or null). */
const toDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};

/**
 * Classify a remittance line into one of REMITTANCE_CATEGORIES.
 * `invoiceType` is considered first (it is the most reliable signal), then the
 * free-text description, then — for unlabelled deduction lines — the shape of
 * the money (amount billed but nothing paid is a deduction, not a payment).
 */
const classifyRemittanceLine = ({ invoiceType = "", description = "", totalAmount = 0, netAmountPaid = 0 } = {}) => {
  const typeText = String(invoiceType || "").trim();
  const descText = String(description || "").trim();
  const haystack = `${typeText} ${descText}`.trim();

  if (haystack) {
    for (const rule of CATEGORY_RULES) {
      if (rule.pattern.test(haystack)) return rule.category;
    }
  }

  // No usable text: infer from the money. A line that bills an amount but pays
  // nothing (or less) is a deduction; a paid line is an invoice payment.
  const billed = toNumber(totalAmount);
  const paid = toNumber(netAmountPaid);
  if (billed > 0 && paid <= 0) return "OTHER";
  return "OTHER";
};

/** True when the category represents money withheld from the vendor. */
const isDeductionCategory = (category) =>
  category === "VENDOR_RETURN" ||
  category === "DAMAGE_ALLOWANCE" ||
  category === "SHORTAGE_DEDUCTION" ||
  category === "ADVERTISING";

/** totalAmount - netAmountPaid => money withheld (positive) or credited (negative). */
const deriveDeductionAmount = (totalAmount, netAmountPaid) =>
  roundMoney(toNumber(totalAmount) - toNumber(netAmountPaid));

/** Stable identity for a line item — the API returns no line identifier. */
const buildRemittanceLineKey = ({
  invoiceNumber = "",
  invoiceIssueDate = "",
  invoiceType = "",
  description = "",
  totalAmount = 0,
  netAmountPaid = 0,
  currencyCode = "",
} = {}) => {
  const basis = [
    String(invoiceNumber || "").trim(),
    String(invoiceIssueDate || "").trim().slice(0, 24),
    String(invoiceType || "").trim(),
    String(description || "").trim(),
    roundMoney(totalAmount).toFixed(2),
    roundMoney(netAmountPaid).toFixed(2),
    String(currencyCode || "").trim().toUpperCase(),
  ].join("|");
  return crypto.createHash("sha1").update(basis).digest("hex");
};

/** Flatten a breakdown array into {tax, termsDiscount, ...} amounts. */
const readBreakdown = (breakdown, key) =>
  roundMoney(
    (Array.isArray(breakdown) ? breakdown : []).reduce((total, entry) => {
      const type = String(entry?.breakdownType || "").trim().toLowerCase();
      return type === key.toLowerCase() ? total + toNumber(entry?.breakdownAmount) : total;
    }, 0)
  );

const readRemittanceStatus = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "object") {
    return String(value.status || value.remittanceStatus || value.value || "").trim();
  }
  return "";
};

/**
 * Normalise a `getRemittanceHeaders` record into a persistable document.
 * Throws when the mandatory identity is missing so nothing is silently dropped.
 */
const normalizeRemittanceHeader = (raw, { configId, profileId, vendorId = "" } = {}) => {
  const uniquePaymentId = String(raw?.uniquePaymentId || "").trim();
  if (!uniquePaymentId) {
    throw new Error("[Vendor Remittance] Header is missing uniquePaymentId.");
  }
  const payment = readMoney(raw?.paymentAmount);
  const invoiceCurrencyPayment = readMoney(raw?.paymentAmountInInvoiceCurrency);
  const paymentDate = toDate(raw?.paymentDate);
  if (!paymentDate) {
    throw new Error(`[Vendor Remittance] Payment ${uniquePaymentId} has an invalid paymentDate.`);
  }
  return {
    configId,
    profileId: Number(profileId),
    vendorId: String(vendorId || "").trim(),
    uniquePaymentId,
    paymentNumber: String(raw?.paymentNumber || "").trim(),
    paymentDate,
    paymentAmount: roundMoney(payment.amount),
    currencyCode: payment.currencyCode || invoiceCurrencyPayment.currencyCode || "USD",
    paymentAmountInInvoiceCurrency: roundMoney(invoiceCurrencyPayment.amount),
    invoiceCurrencyCode: invoiceCurrencyPayment.currencyCode || "",
    exchangeRate: toNumber(raw?.exchangeRate),
    paymentMethod: String(raw?.paymentMethod || "").trim(),
    remittanceStatus: readRemittanceStatus(raw?.remittanceStatus),
    countryCode: String(raw?.countryCode || "").trim(),
    lineItemCount: Number.isFinite(Number(raw?.lineItemCount)) ? Number(raw.lineItemCount) : 0,
    relatedIdentifiers: Array.isArray(raw?.relatedIdentifiers) ? raw.relatedIdentifiers : null,
  };
};

/**
 * Normalise a `getRemittance` line item into a persistable document.
 * `header` supplies the denormalised payment identity/date.
 */
const normalizeRemittanceLine = (raw, { header }) => {
  if (!header?.uniquePaymentId) {
    throw new Error("[Vendor Remittance] Line item has no parent remittance header.");
  }
  const totalAmount = readMoney(raw?.totalAmount);
  const netPaid = readMoney(raw?.netAmountPaid);
  const withholding = readMoney(raw?.withholdingAmount);
  const currencyCode =
    totalAmount.currencyCode || netPaid.currencyCode || withholding.currencyCode || header.currencyCode || "USD";
  const invoiceIssueDateRaw = String(raw?.invoiceIssueDate || "").trim();
  const invoiceNumber = String(raw?.invoiceNumber || "").trim();
  const invoiceType = String(raw?.invoiceType || "").trim();
  const description = String(raw?.description || "").trim();

  return {
    configId: header.configId,
    profileId: header.profileId,
    vendorId: header.vendorId,
    uniquePaymentId: header.uniquePaymentId,
    paymentDate: header.paymentDate,
    paymentNumber: header.paymentNumber || "",
    invoiceNumber,
    invoiceIssueDateRaw,
    invoiceIssueDate: toDate(invoiceIssueDateRaw),
    invoiceType,
    description,
    paymentTerms: String(raw?.paymentTerms || "").trim(),
    category: classifyRemittanceLine({
      invoiceType,
      description,
      totalAmount: totalAmount.amount,
      netAmountPaid: netPaid.amount,
    }),
    totalAmount: roundMoney(totalAmount.amount),
    netAmountPaid: roundMoney(netPaid.amount),
    deductionAmount: deriveDeductionAmount(totalAmount.amount, netPaid.amount),
    withholdingAmount: roundMoney(withholding.amount),
    taxAmount: readBreakdown(raw?.totalAmountBreakdown, "TaxAmount"),
    termsDiscountTaken: readBreakdown(raw?.netAmountPaidBreakdown, "TermsDiscountTaken"),
    currencyCode,
    totalAmountBreakdown: Array.isArray(raw?.totalAmountBreakdown) ? raw.totalAmountBreakdown : null,
    netAmountPaidBreakdown: Array.isArray(raw?.netAmountPaidBreakdown) ? raw.netAmountPaidBreakdown : null,
    relatedItemIdentifiers: Array.isArray(raw?.relatedItemIdentifiers) ? raw.relatedItemIdentifiers : null,
    lineKey: buildRemittanceLineKey({
      invoiceNumber,
      invoiceIssueDate: invoiceIssueDateRaw,
      invoiceType,
      description,
      totalAmount: totalAmount.amount,
      netAmountPaid: netPaid.amount,
      currencyCode,
    }),
  };
};

// ── Reporting maths ─────────────────────────────────────────────────────────

/** returns / shipped as a percentage (0 when nothing shipped). */
const computeReturnRate = (customerReturns, shippedUnits) => {
  const shipped = toNumber(shippedUnits);
  if (shipped <= 0) return 0;
  const rate = (toNumber(customerReturns) / shipped) * 100;
  return Math.round(rate * 100) / 100;
};

/**
 * Estimated value of returned units for one ASIN/period.
 * Amazon exposes no returned-unit valuation, so this scales the period COGS by
 * the ASIN's own return ratio. The UI must label it an estimate.
 */
const computeEstimatedReturnedCogs = ({ customerReturns, shippedUnits, shippedCogs }) => {
  const shipped = toNumber(shippedUnits);
  if (shipped <= 0) return 0;
  const ratio = toNumber(customerReturns) / shipped;
  return roundMoney(ratio * toNumber(shippedCogs));
};

/** Pick the trend bucket granularity for a date span. */
const resolveTrendGranularity = (startDate, endDate) => {
  const start = toDate(startDate);
  const end = toDate(endDate);
  if (!start || !end) return "day";
  const days = Math.max(1, Math.round((end - start) / 86400000) + 1);
  if (days <= 62) return "day";
  if (days <= 400) return "week";
  return "month";
};

/** YYYY-MM-DD -> ISO week bucket key (YYYY-Www) without extra deps. */
const toWeekBucket = (dateString) => {
  const date = toDate(dateString);
  if (!date) return String(dateString);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNumber);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
};

const toMonthBucket = (dateString) => String(dateString || "").slice(0, 7);

/**
 * Collapse daily return rows ({ date, customerReturns, shippedUnits }) into a
 * trend series at the requested granularity. Rows arrive pre-aggregated per
 * date from Mongo, so this is a small in-memory fold (never per-ASIN).
 */
const bucketReturnsTrend = (rows, granularity = "day") => {
  const buckets = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const date = String(row?.date || "").slice(0, 10);
    if (!date) continue;
    const key =
      granularity === "week" ? toWeekBucket(date) : granularity === "month" ? toMonthBucket(date) : date;
    const current = buckets.get(key) || { bucket: key, customerReturns: 0, shippedUnits: 0 };
    current.customerReturns += toNumber(row.customerReturns);
    current.shippedUnits += toNumber(row.shippedUnits);
    buckets.set(key, current);
  }
  return [...buckets.values()]
    .sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0))
    .map((bucket) => ({
      ...bucket,
      returnRate: computeReturnRate(bucket.customerReturns, bucket.shippedUnits),
    }));
};

/** Clamp an inclusive YYYY-MM-DD range to maxDays, keeping the end date. */
const clampDateRange = (startDate, endDate, maxDays) => {
  const end = toDate(endDate);
  const start = toDate(startDate);
  if (!end || !start) return { startDate, endDate };
  const maxStart = new Date(end.getTime() - (maxDays - 1) * 86400000);
  return {
    startDate: start < maxStart ? maxStart.toISOString().slice(0, 10) : start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10),
  };
};

module.exports = {
  REMITTANCE_CATEGORIES,
  REMITTANCE_CATEGORY_LABELS,
  classifyRemittanceLine,
  isDeductionCategory,
  deriveDeductionAmount,
  buildRemittanceLineKey,
  normalizeRemittanceHeader,
  normalizeRemittanceLine,
  computeReturnRate,
  computeEstimatedReturnedCogs,
  resolveTrendGranularity,
  bucketReturnsTrend,
  clampDateRange,
  toNumber,
  roundMoney,
  readMoney,
  toDate,
};
