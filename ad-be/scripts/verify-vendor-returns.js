/**
 * Vendor Returns & Refunds — database-backed verification.
 *
 * Seeds an isolated scratch database with Vendor Sales + Vendor Remittance
 * fixtures, runs the real controller handlers (fake req/res), and asserts the
 * numbers the UI will show. It never touches the application database.
 *
 *   node scripts/verify-vendor-returns.js
 *
 * Exits non-zero on any mismatch, so it can gate a release.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const mongoose = require("mongoose");

const SCRATCH_URI =
  process.env.VENDOR_RETURNS_VERIFY_URI || "mongodb://localhost:27017/AdvertiseIQ_vendor_returns_verify";

const results = [];
let failures = 0;

const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  if (!pass) failures++;
  results.push(`${pass ? "PASS" : "FAIL"}  ${label}${pass ? "" : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`}`);
};

const checkClose = (label, actual, expected, tolerance = 0.01) => {
  const pass = Math.abs(Number(actual) - Number(expected)) <= tolerance;
  if (!pass) failures++;
  results.push(`${pass ? "PASS" : "FAIL"}  ${label}${pass ? "" : ` (expected ${expected}, got ${actual})`}`);
};

const fakeRes = () => {
  const res = {
    statusCode: null,
    payload: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.payload = payload;
      return res;
    },
  };
  return res;
};

async function main() {
  const controller = require("../api-server/controllers/vendorReturns.controller");

  await mongoose.connect(SCRATCH_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  await db.dropDatabase();

  const configId = new mongoose.Types.ObjectId();
  const vendorProfileId = 777001;
  const sellerProfileId = 777002;

  // ── Fixtures (raw inserts: this verifies the aggregation, not the schemas) ──
  await db.collection("profiles").insertMany([
    {
      configId,
      profileId: vendorProfileId,
      name: "ACME Vendor",
      type: "vendor",
      isActive: true,
      isVendorSyncEnabled: true,
      marketplaceStringId: "ATVPDKIKX0DER",
      currencyCode: "USD",
      timezone: "America/Los_Angeles",
    },
    {
      configId,
      profileId: sellerProfileId,
      name: "ACME Seller",
      type: "seller",
      isActive: true,
      isSpSyncEnabled: true,
      marketplaceStringId: "ATVPDKIKX0DER",
    },
  ]);

  await db.collection("vendorconfigs").insertOne({
    configId,
    profileId: vendorProfileId,
    vendorId: "V-TEST",
    isActive: true,
    allowedBrands: [],
  });

  await db.collection("productlistings").insertMany([
    { configId, profileId: vendorProfileId, asin: "A1", sku: "S1", itemName: "Widget A", brandName: "ACME", accountType: "VENDOR" },
    { configId, profileId: vendorProfileId, asin: "A2", sku: "S2", itemName: "Widget B", brandName: "ACME", accountType: "VENDOR" },
  ]);

  const salesBase = {
    configId,
    profileId: vendorProfileId,
    vendorId: "V-TEST",
    currencyCode: "USD",
    orderedUnits: 0,
    orderedRevenue: 0,
    shippedRevenue: 0,
  };
  await db.collection("vendorsales").insertMany([
    { ...salesBase, asin: "A1", reportDate: "2026-01-02", shippedUnits: 100, customerReturns: 5, shippedCogs: 1000, shippedRevenue: 2000, orderedUnits: 90 },
    { ...salesBase, asin: "A1", reportDate: "2026-01-03", shippedUnits: 100, customerReturns: 5, shippedCogs: 1000, shippedRevenue: 2000 },
    { ...salesBase, asin: "A2", reportDate: "2026-01-03", shippedUnits: 50, customerReturns: 0, shippedCogs: 200, shippedRevenue: 400 },
    { ...salesBase, asin: "A2", reportDate: "2026-01-04", shippedUnits: 50, customerReturns: 10, shippedCogs: 200, shippedRevenue: 400 },
  ]);

  const paymentDate = new Date("2026-01-15T00:00:00.000Z");
  await db.collection("vendorremittances").insertOne({
    configId,
    profileId: vendorProfileId,
    vendorId: "V-TEST",
    uniquePaymentId: "PAY-1",
    paymentNumber: "PN-1",
    paymentDate,
    paymentAmount: 1000,
    currencyCode: "USD",
    lineItemCount: 3,
    linesSynced: true,
  });

  const lineBase = {
    configId,
    profileId: vendorProfileId,
    vendorId: "V-TEST",
    uniquePaymentId: "PAY-1",
    paymentDate,
    paymentNumber: "PN-1",
    invoiceNumber: "INV-1",
    currencyCode: "USD",
  };
  await db.collection("vendorremittancelines").insertMany([
    { ...lineBase, lineKey: "k1", invoiceType: "Vendor Return", description: "Return freight + handling", category: "VENDOR_RETURN", totalAmount: 100, netAmountPaid: 0, deductionAmount: 100 },
    { ...lineBase, lineKey: "k2", invoiceType: "Damage allowance", description: "Damaged units allowance", category: "DAMAGE_ALLOWANCE", totalAmount: 50, netAmountPaid: 0, deductionAmount: 50 },
    { ...lineBase, lineKey: "k3", invoiceType: "Invoice", description: "Standard invoice payment", category: "INVOICE_PAYMENT", totalAmount: 1000, netAmountPaid: 1000, deductionAmount: 0 },
  ]);

  const body = { profileId: vendorProfileId, configId: String(configId), startDate: "2026-01-01", endDate: "2026-01-31" };

  // ── Units: grid ──────────────────────────────────────────────────────────
  let res = fakeRes();
  await controller.vendorReturnsGrid({ body: { ...body, pageNo: 1, perPage: 25 } }, res);
  const unitsGrid = res.payload;
  check("units grid isSuccess", unitsGrid.isSuccess, true);
  check("units grid row count", unitsGrid.totalRecords, 2);
  check("units grid default sort desc by customerReturns", unitsGrid.data.map((r) => r.asin), ["A1", "A2"]);
  const a1 = unitsGrid.data.find((r) => r.asin === "A1");
  const a2 = unitsGrid.data.find((r) => r.asin === "A2");
  check("A1 shipped units", a1.shippedUnits, 200);
  check("A1 customer returns", a1.customerReturns, 10);
  check("A1 return rate %", a1.returnRate, 5);
  check("A1 est returned COGS", a1.estReturnedCogs, 100);
  check("A1 product name joined", a1.productName, "Widget A");
  check("A1 sku joined", a1.sku, "S1");
  check("A2 return rate %", a2.returnRate, 10);
  check("A2 est returned COGS", a2.estReturnedCogs, 40);

  // ── Units: graph ─────────────────────────────────────────────────────────
  res = fakeRes();
  await controller.vendorReturnsGraph({ body }, res);
  const unitsGraph = res.payload;
  check("units graph isSuccess", unitsGraph.isSuccess, true);
  check("units graph granularity", unitsGraph.granularity, "day");
  check("units graph totals returns", unitsGraph.data.totals.customerReturns, 20);
  check("units graph totals shipped", unitsGraph.data.totals.shippedUnits, 300);
  check("units graph return rate", unitsGraph.data.totals.returnRate, 6.67);
  check("units graph est returned COGS", unitsGraph.data.totals.estReturnedCogs, 140);
  check("units graph distinct ASINs", unitsGraph.data.totals.asins, 2);
  check("units graph trend points", unitsGraph.data.trend.length, 3);
  check("units graph top asins only with returns", unitsGraph.data.topAsins.length, 2);
  check("units graph top asin first", unitsGraph.data.topAsins[0].asin, "A1");

  // ── Units: dropdowns + search ────────────────────────────────────────────
  res = fakeRes();
  await controller.vendorReturnsFilterDropdowns({ body }, res);
  check("units dropdowns asin count", res.payload.data.asins.length, 2);

  res = fakeRes();
  await controller.vendorReturnsGrid({ body: { ...body, search: "Widget B" } }, res);
  check("units grid search by product name", res.payload.data.map((r) => r.asin), ["A2"]);

  res = fakeRes();
  await controller.vendorReturnsGrid({ body: { ...body, asins: ["A1"] } }, res);
  check("units grid asin filter", res.payload.data.map((r) => r.asin), ["A1"]);

  // ── Deductions: grid ─────────────────────────────────────────────────────
  res = fakeRes();
  await controller.vendorDeductionsGrid({ body: { ...body, startDate: "2026-01-01", endDate: "2026-01-31" } }, res);
  const dedGrid = res.payload;
  check("deductions grid isSuccess", dedGrid.isSuccess, true);
  check("deductions grid row count", dedGrid.totalRecords, 3);
  const dedTotals = dedGrid.totals.currencies.find((c) => c.currencyCode === "USD");
  check("deductions grid total amount", dedTotals.totalAmount, 1150);
  check("deductions grid net paid", dedTotals.netAmountPaid, 1000);
  check("deductions grid deduction total", dedTotals.deductionAmount, 150);
  check("deductions grid row label translated source", dedGrid.data.find((r) => r.category === "VENDOR_RETURN").label, "Vendor Return");

  // ── Deductions: graph ────────────────────────────────────────────────────
  res = fakeRes();
  await controller.vendorDeductionsGraph({ body }, res);
  const dedGraph = res.payload;
  const usd = dedGraph.data.totals.currencies.find((c) => c.currencyCode === "USD");
  check("deductions graph payments", usd.payments, 1);
  check("deductions graph payment amount", usd.paymentAmount, 1000);
  check("deductions graph vendor returns", usd.vendorReturns, 100);
  check("deductions graph damage allowances", usd.damageAllowances, 50);
  check("deductions graph total deduction", usd.deductionAmount, 150);
  check("deductions graph breakdown rows", dedGraph.data.breakdown.length, 3);
  check("deductions graph trend months", dedGraph.data.trend.map((t) => t.month), ["2026-01"]);

  // ── Deductions: dropdowns + category filter ──────────────────────────────
  res = fakeRes();
  await controller.vendorDeductionsFilterDropdowns({ body }, res);
  check("deductions dropdowns categories", res.payload.data.categories.map((c) => c.value).sort(), [
    "DAMAGE_ALLOWANCE",
    "INVOICE_PAYMENT",
    "VENDOR_RETURN",
  ]);
  check("deductions dropdowns currencies", res.payload.data.currencies.map((c) => c.value), ["USD"]);

  res = fakeRes();
  await controller.vendorDeductionsGrid({ body: { ...body, categories: ["VENDOR_RETURN", "DAMAGE_ALLOWANCE"] } }, res);
  check("deductions grid category filter", res.payload.totalRecords, 2);

  // ── Isolation: a Seller profile must never read Vendor data ──────────────
  for (const [name, handler] of [
    ["units grid", controller.vendorReturnsGrid],
    ["units graph", controller.vendorReturnsGraph],
    ["deductions grid", controller.vendorDeductionsGrid],
  ]) {
    res = fakeRes();
    await handler({ body: { ...body, profileId: sellerProfileId } }, res);
    check(`${name} rejects seller profile`, res.payload.isSuccess, false);
    check(`${name} seller rejection status is 200`, res.statusCode, 200);
  }

  // ── Isolation: empty range returns zeroes, not an error ──────────────────
  res = fakeRes();
  await controller.vendorReturnsGrid({ body: { ...body, startDate: "2025-01-01", endDate: "2025-01-31" } }, res);
  check("empty range isSuccess", res.payload.isSuccess, true);
  check("empty range zero rows", res.payload.totalRecords, 0);

  await db.dropDatabase();
  await mongoose.disconnect();

  console.log(results.join("\n"));
  console.log(`\n${results.length - failures}/${results.length} checks passed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error("[verify-vendor-returns] FAILED:", error);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
