const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveMigratedSchedule } = require("../../queue-service/scheduler/scheduleRegistry");
const { SP_API_TASKS, QUEUES } = require("../../queue-service/queues/queueNames");
const {
  buildVendorSummaryAndMonthly,
  getVendorProfitAnalysisProducts,
  cronVendorSalesSync,
} = require("../../api-server/services/vendorProfitAnalysis.service");

test("queue-service scheduleRegistry resolves Amazon Vendor Sales Sync", () => {
  const resolved = resolveMigratedSchedule("Amazon Vendor Sales Sync");
  assert.deepEqual(resolved, {
    queue: QUEUES.SP_API,
    task: SP_API_TASKS.VENDOR_SALES_SYNC,
    family: "sp-api",
  });
});

test("vendorProfitAnalysis exports summary, products, and cronVendorSalesSync functions", () => {
  assert.equal(typeof buildVendorSummaryAndMonthly, "function");
  assert.equal(typeof getVendorProfitAnalysisProducts, "function");
  assert.equal(typeof cronVendorSalesSync, "function");
});
