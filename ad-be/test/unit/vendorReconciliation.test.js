const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveMigratedSchedule } = require("../../queue-service/scheduler/scheduleRegistry");
const { SP_API_TASKS, QUEUES } = require("../../queue-service/queues/queueNames");
const fs = require("fs");
const path = require("path");
const {
  computePoShortageStatus,
  readVendorPo,
  mapVendorRemittanceLineToRow,
  resolveRemittanceSortField,
  getVendorPoShortageReconciliation,
  getVendorPoShortageDetails,
  getVendorRemittanceClaims,
} = require("../../api-server/services/vendorReconciliation.service");

test("computePoShortageStatus classifies SHORTAGE, MATCHED, and OVER_RECEIVED accurately", () => {
  assert.equal(computePoShortageStatus(100, 80), "SHORTAGE");
  assert.equal(computePoShortageStatus(100, 100), "MATCHED");
  assert.equal(computePoShortageStatus(100, 110), "OVER_RECEIVED");
  assert.equal(computePoShortageStatus(0, 0), "MATCHED");
});

test("queue-service scheduleRegistry resolves Amazon Vendor Remittance Sync", () => {
  const resolved = resolveMigratedSchedule("Amazon Vendor Remittance Sync");
  assert.deepEqual(resolved, {
    queue: QUEUES.SP_API,
    task: SP_API_TASKS.VENDOR_REMITTANCE_SYNC,
    family: "sp-api",
  });
});

test("vendorReconciliation service exports all required functions", () => {
  assert.equal(typeof getVendorPoShortageReconciliation, "function");
  assert.equal(typeof getVendorPoShortageDetails, "function");
  assert.equal(typeof getVendorRemittanceClaims, "function");
});

test("readVendorPo reads the vendor PO fields written by vendorOrder.service", () => {
  const po = readVendorPo({
    orderId: "4IPZ9IEK",
    purchaseOrderNumber: "4IPZ9IEK",
    orderStatus: "SHIPPED",
    orderCreatedTime: new Date("2026-12-06T21:09:41.000Z"),
    vendorId: "amzn1.vg.10633362",
    currencyCode: "INR",
    shipToParty: { partyId: "ISK3" },
    orderItems: [
      {
        quantityOrdered: 9,
        product: { asin: "B0GN9381N6", sellerSku: "BLK-ND23", title: "Black curtain" },
        netCost: { amount: "259.05", currencyCode: "INR" },
        orderedQuantityDetails: { amount: 9 },
      },
    ],
  });

  assert.equal(po.poNumber, "4IPZ9IEK");
  assert.equal(po.status, "SHIPPED");
  assert.equal(po.shipToCode, "ISK3");
  assert.equal(po.poDate.toISOString(), "2026-12-06T21:09:41.000Z");
  assert.equal(po.items.length, 1);
  assert.deepEqual(po.items[0], {
    asin: "B0GN9381N6",
    sku: "BLK-ND23",
    title: "Black curtain",
    orderedQty: 9,
    acceptedQty: 9,
    unitCost: 259.05,
  });
});

test("readVendorPo still accepts legacy PO documents with amazonOrderId and purchaseDate", () => {
  const po = readVendorPo({
    amazonOrderId: "PO-1",
    purchaseDate: new Date("2026-01-01T00:00:00.000Z"),
    shipToPartyId: "FC1",
    orderItems: [{ asin: "B0TEST", sku: "SKU1", orderedQuantity: 5, netCost: { amount: 10 } }],
  });
  assert.equal(po.poNumber, "PO-1");
  assert.equal(po.shipToCode, "FC1");
  assert.equal(po.items[0].orderedQty, 5);
  assert.equal(po.items[0].unitCost, 10);
});

test("mapVendorRemittanceLineToRow maps stored remittance fields to grid columns", () => {
  const paymentDate = new Date("2026-11-20T00:00:00.000Z");
  const row = mapVendorRemittanceLineToRow(
    {
      invoiceNumber: "INV-100",
      paymentNumber: "PAY-9",
      invoiceType: "Credit Memo",
      description: "Return to Vendor - damaged",
      category: "DAMAGE_ALLOWANCE",
      paymentDate,
      totalAmount: 1000,
      netAmountPaid: 800,
      deductionAmount: 200,
      currencyCode: "INR",
      vendorId: "amzn1.vg.10633362",
    },
    "amzn1.vg.10633362"
  );

  assert.equal(row.reimbursementId, "INV-100");
  assert.equal(row.reason, "DAMAGE_ALLOWANCE");
  assert.equal(row.productName, "Return to Vendor - damaged");
  assert.equal(row.amountPerUnit, 1000);
  assert.equal(row.amountTotal, 800);
  assert.equal(row.deductionAmount, 200);
  assert.equal(row.currencyUnit, "INR");
  assert.equal(row.reimbursementStatus, "DEDUCTION");
  assert.equal(row.approvalDate, paymentDate);
  assert.equal(row.sku, "amzn1.vg.10633362");
});

test("mapVendorRemittanceLineToRow marks plain invoice payments as PAID", () => {
  const row = mapVendorRemittanceLineToRow({
    invoiceNumber: "INV-200",
    category: "INVOICE_PAYMENT",
    totalAmount: 500,
    netAmountPaid: 500,
    deductionAmount: 0,
    paymentDate: new Date("2026-11-21T00:00:00.000Z"),
    currencyCode: "INR",
  });
  assert.equal(row.amountPerUnit, 500);
  assert.equal(row.amountTotal, 500);
  assert.equal(row.reimbursementStatus, "PAID");
});

test("resolveRemittanceSortField maps grid sort keys to stored fields", () => {
  assert.equal(resolveRemittanceSortField("approvalDate"), "paymentDate");
  assert.equal(resolveRemittanceSortField("amountTotal"), "netAmountPaid");
  assert.equal(resolveRemittanceSortField("reason"), "category");
  assert.equal(resolveRemittanceSortField("notAField"), "paymentDate");
  assert.equal(resolveRemittanceSortField(undefined), "paymentDate");
});

test("seed-vendor-cron seeds one Vendor Remittance Sync cron and cleans isVendorSyncEnabled", () => {
  const script = fs.readFileSync(path.join(__dirname, "../../scripts/seed-vendor-cron.js"), "utf8");
  const cronList = script.slice(script.indexOf("const vendorCrons = ["), script.indexOf("// --only-competitor"));
  assert.ok(cronList.includes('cronName: "Vendor Remittance Sync"'));
  assert.ok(!cronList.includes("Amazon Vendor Remittance Sync"));
  assert.ok(script.includes(`cronName: "Amazon Vendor Remittance Sync"`));
  assert.ok(script.includes("isVendorSyncEnabled"));
  assert.ok(script.includes("vendorconfigs"));
});
