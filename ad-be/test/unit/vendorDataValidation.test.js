const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
  normalizeVendorOrder,
  normalizeVendorSalesRow,
} = require("../../api-server/helper/vendorDataValidation.helper");

const reportNormalizationModule = { exports: {} };
const reportNormalizationFile = path.resolve(
  __dirname,
  "../../api-server/helper/reportNormalization.helper.js"
);
vm.runInNewContext(fs.readFileSync(reportNormalizationFile, "utf8"), {
  module: reportNormalizationModule,
  require(name) {
    if (name === "mongoose") return {};
    if (name === "../helper/common") {
      return {
        parseStrictMetric(value, field) {
          if (value === undefined || value === null || !Number.isFinite(Number(value))) {
            throw new Error(`Invalid metric ${field}`);
          }
          return Number(value);
        },
        calcMetrics: () => ({}),
      };
    }
    throw new Error(`Unexpected dependency: ${name}`);
  },
});
const { normalizeReportRow } = reportNormalizationModule.exports;

const vendorOrder = (overrides = {}) => ({
  purchaseOrderNumber: " PO-1001 ",
  purchaseOrderState: "NEW",
  orderDetails: {
    purchaseOrderDate: "2026-11-02T10:00:00Z",
    purchaseOrderChangedDate: "2026-11-03T10:00:00Z",
    items: [
      {
        itemSequenceNumber: 1,
        amazonProductIdentifier: "B0TEST0001",
        vendorProductIdentifier: "SKU-1",
        netCost: { amount: "12.50", currencyCode: "INR" },
        listPrice: { amount: "15.00", currencyCode: "INR" },
        orderedQuantity: { amount: "2", unitOfMeasure: "Each" },
      },
    ],
  },
  ...overrides,
});

test("Vendor PO normalization validates fields and preserves legitimate zero values", () => {
  const result = normalizeVendorOrder(
    vendorOrder({
      orderDetails: {
        purchaseOrderDate: "2026-11-02T10:00:00Z",
        items: [
          {
            amazonProductIdentifier: "B0TEST0001",
            netCost: { amount: "0", currencyCode: "INR" },
            orderedQuantity: { amount: 0 },
          },
        ],
      },
    })
  );

  assert.equal(result.purchaseOrderNumber, "PO-1001");
  assert.equal(result.items[0].unitCost, 0);
  assert.equal(result.items[0].orderedUnits, 0);
  assert.equal(result.currencyCode, "INR");
});

test("Vendor PO normalization rejects invalid dates, quantities, costs, and duplicate line identities", () => {
  const invalidCost = vendorOrder();
  invalidCost.orderDetails.items[0].netCost.amount = "not-a-number";
  assert.throws(() => normalizeVendorOrder(invalidCost), /netCost\.amount/);

  const invalidQuantity = vendorOrder();
  invalidQuantity.orderDetails.items[0].orderedQuantity.amount = "2.5";
  assert.throws(() => normalizeVendorOrder(invalidQuantity), /finite integer/);

  const invalidDate = vendorOrder();
  invalidDate.orderDetails.purchaseOrderDate = "2026-02-31T10:00:00Z";
  assert.throws(() => normalizeVendorOrder(invalidDate), /purchaseOrderDate/);

  const duplicateLine = vendorOrder();
  duplicateLine.orderDetails.items.push({ ...duplicateLine.orderDetails.items[0] });
  assert.throws(() => normalizeVendorOrder(duplicateLine), /duplicate line item identity/);
});

test("Vendor Sales normalization validates report identity and normalizes metric values", () => {
  const result = normalizeVendorSalesRow({
    asin: " B0TEST0001 ",
    startDate: "2026-11-02T00:00:00Z",
    orderedRevenue: { amount: "12.50", currencyCode: "inr" },
    orderedUnits: "2",
    shippedRevenue: { amount: "10", currencyCode: "INR" },
    shippedUnits: 1,
    shippedCogs: { amount: "6", currencyCode: "INR" },
    customerReturns: "0",
  });

  assert.equal(result.asin, "B0TEST0001");
  assert.equal(result.startDate, "2026-11-02");
  assert.equal(result.orderedRevenue.amount, 12.5);
  assert.equal(result.orderedUnits, 2);
  assert.equal(result.customerReturns, 0);
  assert.equal(result.currencyCode, "INR");
});

test("Vendor normalization preserves the signed amounts returned by Amazon for adjustments", () => {
  const order = vendorOrder();
  order.orderDetails.items[0].orderedQuantity = { amount: -136, unitOfMeasure: "Eaches", unitSize: 1 };
  assert.equal(normalizeVendorOrder(order).items[0].orderedUnits, -136);
  const sales = normalizeVendorSalesRow({ asin: "B0TEST0001", startDate: "2026-12-17",
    orderedRevenue: { amount: -951.43, currencyCode: "INR" } });
  assert.equal(sales.orderedRevenue.amount, -951.43);
});

test("Vendor Sales normalization rejects malformed metrics, dates, and mixed currencies", () => {
  assert.throws(
    () =>
      normalizeVendorSalesRow({
        asin: "B0TEST0001",
        startDate: "2026-11-02",
        orderedUnits: "12x",
      }),
    /orderedUnits/
  );

  assert.throws(
    () =>
      normalizeVendorSalesRow({
        asin: "B0TEST0001",
        startDate: "2026-02-31",
      }),
    /startDate/
  );

  assert.throws(
    () =>
      normalizeVendorSalesRow({
        asin: "B0TEST0001",
        startDate: "2026-11-02",
        orderedRevenue: { amount: "5", currencyCode: "USD" },
        shippedRevenue: { amount: "4", currencyCode: "INR" },
      }),
    /currency differs/
  );
});

test("Vendor Ads report rows use 14-day attribution while Seller rows retain 7-day attribution", () => {
  const commonRow = {
    campaignId: "123",
    impressions: "100",
    clicks: "5",
    spend: "12.50",
    date: "2026-11-02",
  };
  const vendor = normalizeReportRow(
    { ...commonRow, purchases14d: "2", sales14d: "25" },
    { importRunId: "vendor-run", entity: "campaign", configId: "config", profileId: 123, accountType: "VENDOR" }
  );
  const seller = normalizeReportRow(
    { ...commonRow, purchases7d: "1", sales7d: "10" },
    { importRunId: "seller-run", entity: "campaign", configId: "config", profileId: 123, accountType: "SELLER" }
  );

  assert.equal(vendor.attributionDays, 14);
  assert.equal(vendor.metrics.purchases, 2);
  assert.equal(vendor.metrics.sales, 25);
  assert.equal(seller.attributionDays, 7);
  assert.equal(seller.metrics.purchases, 1);
  assert.equal(seller.metrics.sales, 10);
  assert.throws(
    () =>
      normalizeReportRow(
        commonRow,
        { importRunId: "invalid-vendor-run", entity: "campaign", configId: "config", profileId: 123, accountType: "VENDOR" }
      ),
    /purchases14d/
  );
});
