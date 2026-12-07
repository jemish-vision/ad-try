/**
 * The production Finance writer (transactions.controller.js), run for real with its database, logging and HTTP
 * dependencies replaced in require.cache. Proves (1) it reads Finance v0 by default and whatever
 * FINANCE_WRITER_SOURCE says, and (2) the v2024 adapter's output, fed to the same writer, persists the same rows
 * and the same Profit Analysis totals as the v0 events it replaces. Synthetic data only.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

const root = path.resolve(__dirname, "../..");
function stubModule(relPath, exportsObj) {
    const resolved = require.resolve(path.join(root, relPath));
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

const calls = [];
const written = [];
let payload = null;
process.env.PROCESS_LIMIT = process.env.PROCESS_LIMIT || "1";
require("moment-timezone"); // the writer calls moment().tz
const silent = () => {};
stubModule("winston/cronAutomation/logger.js", { cron_logs: silent });
stubModule("winston/utility/logger.js", { write_logs: silent });
stubModule("api-server/helper/amazonAxios.js", async (options) => { calls.push(options.url); return { data: { payload: { FinancialEvents: payload } } }; });
stubModule("api-server/helper/common.js", {
    getActivePlanProfiles: async () => [{ profileId: 7, configId: "cfg-1", timezone: "Asia/Kolkata", marketplaceStringId: "A21TJRUUN4KGV" }],
    getAllowedSyncProfiles: async () => [{ profileId: 7, configId: "cfg-1" }],
    getSPAccessToken: async () => ({ spAccessToken: "fake-token" }),
    generateDateRange: (from) => [from],
    parallelBulkWrite: async (_model, ops) => { written.push(...ops); },
});
const lean = (value) => ({ lean: async () => value });
stubModule("api-server/models/transactions.model.js", { modelName: "transactions" });
stubModule("api-server/models/cronJobHistory.model.js", { findOneAndUpdate: () => lean({}), findByIdAndUpdate: async () => ({}) });
stubModule("api-server/models/marketPlaceConfig.model.js", { findOne: () => lean({ endPoint: "https://sp.example.test" }) });

const writer = require("../../api-server/controllers/transactions.controller");
const { adaptTransactions, profitAnalysisTotals, compareProfitTotals } = require("../../api-server/services/financeV2024Adapter.service");
const { v0Window, v2024Window, reviewedMapping, safetClaims } = require("../fixtures/finance/v2024AdapterFixtures");

async function runWriter(financialEvents, env = {}) {
    const saved = process.env.FINANCE_WRITER_SOURCE;
    if (env.FINANCE_WRITER_SOURCE === undefined) delete process.env.FINANCE_WRITER_SOURCE;
    else process.env.FINANCE_WRITER_SOURCE = env.FINANCE_WRITER_SOURCE;
    calls.length = 0;
    written.length = 0;
    payload = financialEvents;
    try {
        await writer.cronGenerateTransactionsReport({ startDate: "2026-11-01", endDate: "2026-11-01", recurring: false, cronjobid: null, profileId: 7, configId: "cfg-1" });
    } finally {
        if (saved === undefined) delete process.env.FINANCE_WRITER_SOURCE; else process.env.FINANCE_WRITER_SOURCE = saved;
    }
    return { urls: [...calls], ops: JSON.parse(JSON.stringify(written)) };
}

test("the writer reads Finance v0 by default, and still v0 when FINANCE_WRITER_SOURCE asks for v2024", async () => {
    for (const env of [{}, { FINANCE_WRITER_SOURCE: "v0" }, { FINANCE_WRITER_SOURCE: "v2024" }]) {
        const { urls, ops } = await runWriter(v0Window, env);
        assert.equal(urls.length, 1, JSON.stringify(env));
        assert.match(urls[0], /^https:\/\/sp\.example\.test\/finances\/v0\/financialEvents\?PostedAfter=2026-10-31T18%3A30%3A00Z&PostedBefore=2026-11-01T18%3A29%3A59Z$/, JSON.stringify(env));
        assert.ok(!urls.some((url) => url.includes("2024-06-19")), JSON.stringify(env));
        assert.equal(ops.length, 5, "shipment item, refund item, Easy Ship fee, ads payment, SAFE-T claim");
    }
    // Not wired: the writer source names neither the adapter nor the 2024-06-19 path.
    const source = fs.readFileSync(path.join(root, "api-server/controllers/transactions.controller.js"), "utf8");
    assert.ok(!/financeV2024Adapter|2024-06-19|FINANCE_WRITER_SOURCE/.test(source));
});

test("adapter output fed to the real writer persists the v0 rows (except sellerOrderId) and the same Profit Analysis totals", async () => {
    const fromV0 = await runWriter(v0Window);
    const adapted = adaptTransactions(v2024Window, reviewedMapping, { safetClaims });
    assert.deepEqual(adapted.unresolved, []);
    assert.equal(adapted.deferred.length, 1, "the deferred order is carried, not written");
    const fromV2024 = await runWriter(adapted.financialEvents);
    assert.equal(fromV2024.ops.length, fromV0.ops.length);

    // The one known gap: v2024 has no seller order ID (no reader of transactions.sellerOrderId was found).
    for (let i = 0; i < fromV0.ops.length; i++) {
        const a = fromV0.ops[i].updateOne.update.$set;
        const b = fromV2024.ops[i].updateOne.update.$set;
        const differing = Object.keys({ ...a, ...b }).filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
        assert.deepEqual(differing, "sellerOrderId" in a ? ["sellerOrderId"] : [], `op ${i} ${a.transactionType}`);
    }
    const strip = (ops) => ops.map((op) => { const copy = JSON.parse(JSON.stringify(op)); delete copy.updateOne.update.$set.sellerOrderId; return copy; });
    assert.deepEqual(strip(fromV2024.ops), strip(fromV0.ops), "same filters (order + item identity), same fee columns, same SAFE-T row");

    const shipment = fromV2024.ops[0].updateOne;
    assert.deepEqual(shipment.filter, { configId: "cfg-1", profileId: 7, amazonOrderId: "111-0000001-0000001", orderItemId: "OI-00001", transactionType: "Order Payment", reportDate: "2026-11-01" });
    assert.deepEqual([shipment.update.$set.sellerSKU, shipment.update.$set.commission, shipment.update.$set.tcsIGST, shipment.update.$set.itemTDS, Math.round(shipment.update.$set.total * 100) / 100],
        ["SKU-TEST-A", -50, -5, -5, 480.8]);
    const safet = fromV2024.ops[4].updateOne.update.$set;
    assert.deepEqual([safet.transactionType, safet.safetClaimId, safet.reimbursedAmount, safet.total, safet.currencyCode], ["SAFET Reimbursement", "CLAIM-TEST-1", 300, 300, "INR"]);

    const totalsV0 = profitAnalysisTotals(JSON.parse(JSON.stringify(fromV0.ops)));
    const totalsV2024 = profitAnalysisTotals(JSON.parse(JSON.stringify(fromV2024.ops)));
    assert.deepEqual(compareProfitTotals(totalsV0, totalsV2024), { match: true, differences: [] });
    assert.deepEqual(totalsV0.orders["111-0000001-0000001"], { refunded: -590, amazonFees: -52, shippingFees: -60, otherCost: -70, principal: 500, refundRows: 1 });
    assert.deepEqual(Object.keys(totalsV0.notReadByProfitAnalysis), ["Cost of Advertising", "SAFET Reimbursement"]);

    // And a real difference is caught: one fee cent off in the v2024 data.
    const off = JSON.parse(JSON.stringify(v2024Window));
    off[0].items[0].breakdowns[1].breakdowns[0].breakdownAmount.currencyAmount = -50.01;
    off[0].items[0].totalAmount.currencyAmount = 480.79;
    off[0].totalAmount.currencyAmount = 480.79;
    const offOps = (await runWriter(adaptTransactions(off, reviewedMapping, { safetClaims }).financialEvents)).ops;
    const compared = compareProfitTotals(totalsV0, profitAnalysisTotals(offOps));
    assert.equal(compared.match, false);
    assert.ok(compared.differences.some((d) => d.section === "skus" && d.field === "commission"), JSON.stringify(compared.differences));
});
