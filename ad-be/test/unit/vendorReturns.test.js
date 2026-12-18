const test = require("node:test");
const assert = require("node:assert/strict");

const {
  REMITTANCE_CATEGORIES,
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
  readMoney,
} = require("../../api-server/helper/vendorRemittance.helper");

const headerFixture = (overrides = {}) => ({
  configId: "68c0ffee0000000000000001",
  profileId: 1234567,
  vendorId: "VENDOR-XYZ",
  ...overrides,
});

test("classifyRemittanceLine separates damage allowances from vendor returns", () => {
  assert.equal(
    classifyRemittanceLine({ invoiceType: "Return - Damaged", description: "Damage allowance for returned units" }),
    "DAMAGE_ALLOWANCE"
  );
  assert.equal(
    classifyRemittanceLine({ invoiceType: "Vendor Return", description: "Return to vendor freight" }),
    "VENDOR_RETURN"
  );
  assert.equal(
    classifyRemittanceLine({ invoiceType: "Deduction", description: "Shortage claim on PO 55" }),
    "SHORTAGE_DEDUCTION"
  );
  assert.equal(
    classifyRemittanceLine({ invoiceType: "Invoice", description: "Co-op advertising Q3" }),
    "ADVERTISING"
  );
  assert.equal(
    classifyRemittanceLine({ invoiceType: "Credit Note", description: "Post audit price protection" }),
    "CREDIT_ADJUSTMENT"
  );
  assert.equal(classifyRemittanceLine({ invoiceType: "Invoice", description: "Standard invoice" }), "INVOICE_PAYMENT");
});

test("classifyRemittanceLine always returns a known category", () => {
  const samples = [
    {},
    { invoiceType: "", description: "" },
    { invoiceType: "Unknown thing", description: "no keywords here" },
    { invoiceType: null, description: null },
  ];
  for (const sample of samples) {
    assert.ok(REMITTANCE_CATEGORIES.includes(classifyRemittanceLine(sample)), `unexpected for ${JSON.stringify(sample)}`);
  }
});

test("isDeductionCategory flags only money-withholding categories", () => {
  assert.equal(isDeductionCategory("VENDOR_RETURN"), true);
  assert.equal(isDeductionCategory("DAMAGE_ALLOWANCE"), true);
  assert.equal(isDeductionCategory("SHORTAGE_DEDUCTION"), true);
  assert.equal(isDeductionCategory("ADVERTISING"), true);
  assert.equal(isDeductionCategory("INVOICE_PAYMENT"), false);
  assert.equal(isDeductionCategory("CREDIT_ADJUSTMENT"), false);
});

test("toNumber/readMoney understand Amazon Currency + BigDecimal shapes", () => {
  assert.equal(toNumber({ currencyAmount: 12.345 }), 12.345);
  assert.equal(toNumber("1,234.50"), 1234.5);
  assert.equal(toNumber(null, 7), 7);
  assert.deepEqual(readMoney({ currencyCode: "usd", currencyAmount: 10 }), { amount: 10, currencyCode: "USD" });
  assert.deepEqual(readMoney(5), { amount: 5, currencyCode: "" });
});

test("deriveDeductionAmount is total minus net paid, rounded", () => {
  assert.equal(deriveDeductionAmount(100, 82.5), 17.5);
  assert.equal(deriveDeductionAmount({ currencyAmount: 100 }, { currencyAmount: 100 }), 0);
  assert.equal(deriveDeductionAmount(100, 120), -20); // credit added, not a deduction
  assert.equal(deriveDeductionAmount(0.1 + 0.2, 0), 0.3);
});

test("buildRemittanceLineKey is stable and identity-sensitive", () => {
  const base = {
    invoiceNumber: "INV-1",
    invoiceIssueDate: "2026-01-02T00:00:00Z",
    invoiceType: "Invoice",
    description: "Standard",
    totalAmount: 10,
    netAmountPaid: 10,
    currencyCode: "USD",
  };
  assert.equal(buildRemittanceLineKey(base), buildRemittanceLineKey({ ...base }));
  assert.notEqual(buildRemittanceLineKey(base), buildRemittanceLineKey({ ...base, invoiceNumber: "INV-2" }));
  assert.notEqual(buildRemittanceLineKey(base), buildRemittanceLineKey({ ...base, netAmountPaid: 9 }));
});

test("normalizeRemittanceHeader maps the header payload and requires identity", () => {
  const doc = normalizeRemittanceHeader(
    {
      uniquePaymentId: "PAY-1",
      paymentNumber: "PN-9",
      paymentDate: "2026-05-01T00:00:00Z",
      paymentAmount: { currencyCode: "usd", currencyAmount: "1500.5" },
      paymentAmountInInvoiceCurrency: { currencyCode: "USD", currencyAmount: 1500.5 },
      paymentMethod: "ACH",
      remittanceStatus: { status: "PAID" },
      lineItemCount: "3",
      countryCode: "US",
      relatedIdentifiers: [{ relatedIdentifierName: "VENDOR_CODE", relatedIdentifierValue: ["XYZ"] }],
    },
    headerFixture()
  );

  assert.equal(doc.uniquePaymentId, "PAY-1");
  assert.equal(doc.paymentAmount, 1500.5);
  assert.equal(doc.currencyCode, "USD");
  assert.equal(doc.remittanceStatus, "PAID");
  assert.equal(doc.lineItemCount, 3);
  assert.ok(doc.paymentDate instanceof Date);

  assert.throws(() => normalizeRemittanceHeader({ paymentDate: "2026-05-01" }, headerFixture()), /uniquePaymentId/);
  assert.throws(
    () => normalizeRemittanceHeader({ uniquePaymentId: "PAY-2", paymentDate: "not-a-date" }, headerFixture()),
    /invalid paymentDate/
  );
});

test("normalizeRemittanceLine derives category, currency and deduction", () => {
  const header = normalizeRemittanceHeader(
    {
      uniquePaymentId: "PAY-1",
      paymentNumber: "PN-9",
      paymentDate: "2026-05-01T00:00:00Z",
      paymentAmount: { currencyCode: "USD", currencyAmount: 100 },
    },
    headerFixture()
  );

  const line = normalizeRemittanceLine(
    {
      invoiceNumber: "INV-7",
      invoiceIssueDate: "2026-04-20T00:00:00Z",
      invoiceType: "Deduction",
      description: "Damage allowance",
      totalAmount: { currencyCode: "USD", currencyAmount: 200 },
      netAmountPaid: { currencyCode: "USD", currencyAmount: 150 },
      withholdingAmount: { currencyCode: "USD", currencyAmount: 0 },
      totalAmountBreakdown: [{ breakdownType: "TaxAmount", breakdownAmount: { currencyCode: "USD", currencyAmount: 12 } }],
      netAmountPaidBreakdown: [{ breakdownType: "TermsDiscountTaken", breakdownAmount: { currencyCode: "USD", currencyAmount: 2 } }],
    },
    { header }
  );

  assert.equal(line.category, "DAMAGE_ALLOWANCE");
  assert.equal(line.currencyCode, "USD");
  assert.equal(line.totalAmount, 200);
  assert.equal(line.netAmountPaid, 150);
  assert.equal(line.deductionAmount, 50);
  assert.equal(line.taxAmount, 12);
  assert.equal(line.termsDiscountTaken, 2);
  assert.equal(line.paymentDate.getTime(), header.paymentDate.getTime());
  assert.equal(line.profileId, headerFixture().profileId);
  assert.ok(line.lineKey.length === 40);
});

test("return metrics are safe when nothing shipped", () => {
  assert.equal(computeReturnRate(0, 0), 0);
  assert.equal(computeReturnRate(5, 100), 5);
  assert.equal(computeReturnRate(1, 3), 33.33);
  assert.equal(computeEstimatedReturnedCogs({ customerReturns: 10, shippedUnits: 100, shippedCogs: 500 }), 50);
  assert.equal(computeEstimatedReturnedCogs({ customerReturns: 10, shippedUnits: 0, shippedCogs: 500 }), 0);
});

test("resolveTrendGranularity scales with the range", () => {
  assert.equal(resolveTrendGranularity("2026-01-01", "2026-01-30"), "day");
  assert.equal(resolveTrendGranularity("2026-01-01", "2026-06-30"), "week");
  assert.equal(resolveTrendGranularity("2025-01-01", "2026-06-30"), "month");
});

test("bucketReturnsTrend folds daily rows per bucket and keeps rate honest", () => {
  const rows = [
    { date: "2026-01-01", customerReturns: 2, shippedUnits: 100 },
    { date: "2026-01-02", customerReturns: 3, shippedUnits: 100 },
    { date: "2026-02-01", customerReturns: 0, shippedUnits: 50 },
  ];

  const daily = bucketReturnsTrend(rows, "day");
  assert.equal(daily.length, 3);
  assert.equal(daily[0].bucket, "2026-01-01");
  assert.equal(daily[0].returnRate, 2);

  const monthly = bucketReturnsTrend(rows, "month");
  assert.deepEqual(monthly, [
    { bucket: "2026-01", customerReturns: 5, shippedUnits: 200, returnRate: 2.5 },
    { bucket: "2026-02", customerReturns: 0, shippedUnits: 50, returnRate: 0 },
  ]);

  const weekly = bucketReturnsTrend(rows, "week");
  assert.equal(weekly.length, 2);
  assert.equal(weekly[0].bucket, "2026-W01");
});

test("clampDateRange keeps the end date and bounds the span", () => {
  const clamped = clampDateRange("2020-01-01", "2026-01-31", 30);
  assert.equal(clamped.endDate, "2026-01-31");
  assert.equal(clamped.startDate, "2026-01-02");

  const untouched = clampDateRange("2026-01-10", "2026-01-31", 30);
  assert.equal(untouched.startDate, "2026-01-10");
});
