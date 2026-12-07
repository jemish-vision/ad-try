const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_ADAPTER_MAPPING, adapterMappingProblems, adaptTransactions, fetchOrderFinancialEvents, profitAnalysisTotals,
    compareProfitTotals, resolveWriterSource } = require("../../api-server/services/financeV2024Adapter.service");
const { ORDER, DEFERRED_ORDER, v2024Window, reviewedMapping, safetClaims } = require("../fixtures/finance/v2024AdapterFixtures");

const copy = (value) => JSON.parse(JSON.stringify(value));
const reasons = (result) => result.unresolved.map((u) => u.reason);
const conserved = ({ stats }) => stats.transactions === stats.used + stats.deferred + stats.unresolved + stats.duplicatesCollapsed;

test("adapter: shipment, refund, Easy Ship fee and ads payment become the v0 events the writer reads; deferred money is carried", () => {
    const result = adaptTransactions(v2024Window, reviewedMapping, { safetClaims });
    assert.deepEqual(result.unresolved, []);
    assert.ok(conserved(result));
    assert.deepEqual(result.stats, { transactions: 5, used: 4, deferred: 1, unresolved: 0, duplicatesCollapsed: 0, safetClaims: 1, safetDuplicatesCollapsed: 0 });
    const { ShipmentEventList, RefundEventList, ServiceFeeEventList, ProductAdsPaymentEventList, SAFETReimbursementEventList } = result.financialEvents;
    const item = ShipmentEventList[0].ShipmentItemList[0];
    assert.deepEqual([ShipmentEventList[0].AmazonOrderId, item.OrderItemId, item.SellerSKU, item.QuantityShipped], [ORDER, "OI-00001", "SKU-TEST-A", 2]);
    assert.deepEqual(item.ItemFeeList.map((f) => [f.FeeType, f.FeeAmount.CurrencyAmount]),
        [["Commission", -50], ["FixedClosingFee", -10], ["TechnologyFee", -2], ["FBAPerUnitFulfillmentFee", -30]]);
    assert.deepEqual(item.ItemChargeList.map((c) => c.ChargeType), ["Principal", "Tax", "ShippingCharge", "TCS-IGST"]);
    assert.deepEqual(item.ItemTaxWithheldList, [{ TaxesWithheld: [{ ChargeType: "ItemTDS", ChargeAmount: { CurrencyAmount: -5, CurrencyCode: "INR" } }] }]);
    assert.equal(RefundEventList[0].ShipmentItemAdjustmentList[0].OrderAdjustmentItemId, "OA-00001");
    assert.deepEqual(ServiceFeeEventList, [{ AmazonOrderId: ORDER, FeeList: [{ FeeType: "MFNPostageFee", FeeAmount: { CurrencyAmount: -60, CurrencyCode: "INR" } }] }]);
    assert.deepEqual(ProductAdsPaymentEventList[0].transactionValue, { CurrencyAmount: -118, CurrencyCode: "INR" }, "Amazon's sign is kept");
    assert.equal(SAFETReimbursementEventList[0].SAFETClaimId, "CLAIM-TEST-1");
    assert.deepEqual(result.deferred.map((d) => [d.orderId, d.deferralReason, d.maturityDate]), [[DEFERRED_ORDER, "DD7", "2026-11-08T00:00:00.000Z"]]);
});

test("adapter: with the documented defaults only Shipment is mapped, and even that needs a reviewed shipment item identifier", () => {
    const result = adaptTransactions(v2024Window, DEFAULT_ADAPTER_MAPPING);
    assert.equal(result.stats.used, 0);
    assert.ok(conserved(result));
    assert.deepEqual(reasons(result), ["no reviewed item identifier for shipment items", "no reviewed mapping for transaction type Refund",
        "no reviewed mapping for transaction type ServiceFee", "no reviewed mapping for transaction type ProductAdsPayment"]);
});

test("adapter: unmapped, unbalanced or unidentified money is unresolved, never dropped or zeroed", () => {
    const cases = [
        ["unmapped breakdown", (w) => { w[0].items[0].breakdowns[0].breakdowns.push({ breakdownType: "GiftWrap", breakdownAmount: { currencyAmount: 0, currencyCode: "INR" } }); }, 'unmapped breakdown "ProductCharges/GiftWrap"'],
        ["breakdowns do not add up", (w) => { w[0].items[0].totalAmount.currencyAmount = 480.81; w[0].totalAmount.currencyAmount = 480.81; }, "shipment item breakdowns do not add up to the item total"],
        ["order-level money", (w) => { w[0].totalAmount.currencyAmount = 470.8; }, "money outside the items (order-level charges or fees) is not itemized"],
        ["no item identifier", (w) => { w[0].items[0].relatedIdentifiers = []; }, "shipment item has 0 ORDER_ADJUSTMENT_ITEM_ID values, needs exactly 1"],
        ["no SKU", (w) => { w[0].items[0].contexts = []; }, "shipment item has no ProductContext sku (Profit Analysis joins on SKU)"],
        ["invalid breakdown amount", (w) => { w[0].items[0].breakdowns[0].breakdowns[0].breakdownAmount.currencyAmount = "1e3"; }, 'breakdown "ProductCharges/Principal" has no usable amount'],
        ["ads without invoice", (w) => { w[3].relatedIdentifiers = []; }, "advertising transaction without exactly one INVOICE_ID (the writer keys ads rows by invoice)"],
        ["ads base + tax", (w) => { w[3].breakdowns[0].breakdowns[1].breakdownAmount.currencyAmount = -17; }, "advertising base + tax does not equal the total"],
        ["fee breakdowns", (w) => { w[2].totalAmount.currencyAmount = -61; }, "fee breakdowns do not add up to the transaction total"],
        ["adjustment", (w) => { w.push({ transactionId: "TX-ADJ", transactionType: "Adjustment", transactionStatus: "RELEASED", totalAmount: { currencyAmount: 42, currencyCode: "INR" } }); }, "no reviewed mapping for transaction type Adjustment"],
    ];
    for (const [label, change, reason] of cases) {
        const window = copy(v2024Window);
        change(window);
        const result = adaptTransactions(window, reviewedMapping);
        assert.deepEqual(reasons(result), [reason], label);
        assert.ok(conserved(result), label);
        assert.equal(result.stats.used + result.stats.unresolved, label === "adjustment" ? 5 : 4, label);
    }
});

test("adapter: a transaction seen twice is used once in its released state; a repeat with another amount, or a linked pair, is unresolved", () => {
    const deferredThenReleased = [{ ...copy(v2024Window[0]), transactionStatus: "DEFERRED" }, copy(v2024Window[0])];
    const once = adaptTransactions(deferredThenReleased, reviewedMapping);
    assert.deepEqual([once.stats.used, once.stats.deferred, once.stats.duplicatesCollapsed, once.financialEvents.ShipmentEventList.length], [1, 0, 1, 1]);
    assert.ok(conserved(once));

    const conflicting = [copy(v2024Window[0]), { ...copy(v2024Window[0]), totalAmount: { currencyAmount: 1, currencyCode: "INR" } }];
    const conflict = adaptTransactions(conflicting, reviewedMapping);
    assert.deepEqual([conflict.stats.used, conflict.stats.unresolved, reasons(conflict)[0]], [0, 2, "transaction ID repeated with a different amount or currency"]);

    const original = { ...copy(v2024Window[0]), transactionId: "TX-D", transactionStatus: "DEFERRED_RELEASED" };
    const release = { ...copy(v2024Window[0]), transactionId: "TX-R",
        relatedIdentifiers: [...v2024Window[0].relatedIdentifiers, { relatedIdentifierName: "DEFERRED_TRANSACTION_ID", relatedIdentifierValue: "TX-D" }] };
    const pair = adaptTransactions([original, release], reviewedMapping);
    assert.deepEqual([pair.stats.used, pair.stats.unresolved], [0, 2]);
    assert.match(reasons(pair)[0], /deferred original are both present/);
    // The release alone (its original was released in an earlier window) is used.
    assert.equal(adaptTransactions([release], reviewedMapping).stats.used, 1);
});

test("adapter: SAFE-T claims need an ID, amount, currency and posting date; duplicates are used once, conflicts are unresolved", () => {
    const claim = safetClaims[0];
    const twice = adaptTransactions([], reviewedMapping, { safetClaims: [claim, copy(claim)] });
    assert.deepEqual([twice.financialEvents.SAFETReimbursementEventList.length, twice.stats.safetDuplicatesCollapsed, twice.unresolved.length], [1, 1, 0]);
    const conflict = adaptTransactions([], reviewedMapping, { safetClaims: [claim, { ...copy(claim), amount: 301 }] });
    assert.deepEqual([conflict.financialEvents.SAFETReimbursementEventList.length, reasons(conflict)], [0, ["SAFE-T claim given twice with different amounts"]]);
    // The Returns data has no currency and only a claim creation time: neither is guessed.
    const fromReturns = { claimId: "CLAIM-TEST-2", amount: 120 };
    assert.deepEqual(reasons(adaptTransactions([], reviewedMapping, { safetClaims: [fromReturns] })), ["SAFE-T claim: no three-letter currencyCode"]);
    assert.deepEqual(reasons(adaptTransactions([], reviewedMapping, { safetClaims: [{ ...fromReturns, currencyCode: "INR" }] })),
        ["SAFE-T claim: no usable postedDate (the claim creation time is not a posting date)"]);
});

test("adapter mapping: undocumented choices need cited evidence, and conflicting or malformed entries are refused", () => {
    assert.deepEqual(adapterMappingProblems(DEFAULT_ADAPTER_MAPPING), []);
    assert.deepEqual(adapterMappingProblems(reviewedMapping), []);
    const noEvidence = { ...reviewedMapping, evidence: {} };
    assert.deepEqual(adapterMappingProblems(noEvidence).length, 6);
    assert.throws(() => adaptTransactions([], noEvidence), /Adapter mapping refused: orderTypes.Refund needs evidence/);
    assert.deepEqual(adapterMappingProblems({ ...reviewedMapping, orderTypes: { ...reviewedMapping.orderTypes, ProductAdsPayment: "shipment" }, evidence: { ...reviewedMapping.evidence } }),
        ["ProductAdsPayment is both an order and a non-order type"]);
    assert.deepEqual(adapterMappingProblems({ orderTypes: { Shipment: "payment" } }), ["orderTypes.Shipment must be one of shipment, refund, serviceFee"]);
    assert.deepEqual(adapterMappingProblems({ breakdowns: { X: { list: "tax", type: "T" } }, evidence: { breakdowns: "x" } }), ['breakdowns["X"] must be { list: charge|fee|promotion|withheld, type: "<v0 name>" }']);
    assert.deepEqual(adapterMappingProblems({ nonOrderTypes: { ProductAdsPayment: "advertising" }, evidence: { ProductAdsPayment: "x", adsBreakdowns: "x" } }),
        ["advertising needs adsBreakdowns { base, tax } paths (the writer stores baseValue and taxValue)"]);
});

test("by-order entry point: filters by ORDER_ID without dates or marketplace, returns v0 FinancialEvents, refuses another order's data", async () => {
    const urls = [];
    const pages = [{ transactions: v2024Window.slice(0, 3), nextToken: "n1" }, { transactions: [] }];
    const request = async ({ url }) => { urls.push(url); return { data: { payload: pages[urls.length - 1] } }; };
    const result = await fetchOrderFinancialEvents({ request, endpoint: "https://sp.example.test", accessToken: "fake", orderId: ORDER, mapping: reviewedMapping });
    assert.equal(urls[0], `https://sp.example.test/finances/2024-06-19/transactions?relatedIdentifierName=ORDER_ID&relatedIdentifierValue=${ORDER}`);
    assert.equal(urls[1], `https://sp.example.test/finances/2024-06-19/transactions?relatedIdentifierName=ORDER_ID&relatedIdentifierValue=${ORDER}&nextToken=n1`);
    assert.deepEqual([result.FinancialEvents.ShipmentEventList.length, result.FinancialEvents.RefundEventList.length, result.FinancialEvents.ServiceFeeEventList.length], [1, 1, 1]);
    assert.deepEqual(result.unresolved, []);

    const other = async () => ({ data: { payload: { transactions: [v2024Window[0], v2024Window[4]] } } });
    await assert.rejects(fetchOrderFinancialEvents({ request: other, endpoint: "https://sp.example.test", orderId: ORDER, mapping: reviewedMapping }), /another order/);
    const noOrder = async () => ({ data: { payload: { transactions: [v2024Window[3]] } } });
    await assert.rejects(fetchOrderFinancialEvents({ request: noOrder, endpoint: "https://sp.example.test", orderId: ORDER, mapping: reviewedMapping }), /another order/);
    for (const bad of ["", "a&b", "1 2", null, 42]) {
        await assert.rejects(fetchOrderFinancialEvents({ request, endpoint: "https://sp.example.test", orderId: bad }), /needs an Amazon order ID/, String(bad));
    }
});

const op = (filter, set) => ({ updateOne: { filter, update: { $set: { ...filter, ...set } }, upsert: true } });

test("Profit Analysis totals follow the writer's upserts: the same filter is one row, last write wins", () => {
    const base = { configId: "c", profileId: 1, reportDate: "2026-11-01" };
    const ops = [
        op({ ...base, amazonOrderId: "O-1", orderItemId: "I-1", transactionType: "Order Payment" }, { sellerSKU: "S-1", totalAmazonFees: -10, commission: -8, fixedClosingFee: -2, principal: 100, itemTDS: -1, tcsIGST: -1 }),
        // Same filter again (a second page): replaces, never adds.
        op({ ...base, amazonOrderId: "O-1", orderItemId: "I-1", transactionType: "Order Payment" }, { sellerSKU: "S-1", totalAmazonFees: -12, commission: -10, fixedClosingFee: -2, principal: 100, itemTDS: -1, tcsIGST: -1 }),
        op({ ...base, amazonOrderId: "O-1", orderItemId: "A-1", transactionType: "Refund" }, { sellerSKU: "S-1", totalAmazonFees: 8, totalProductCharges: -100, commission: 8 }),
        op({ ...base, amazonOrderId: "O-1", transactionType: "Amazon Easy Ship Charges" }, { totalAmazonFees: -30, mfnPostageFee: -30 }),
        op({ ...base, amazonOrderId: undefined, transactionType: "Service Fees" }, { total: -5 }),
        op({ ...base, amazonOrderId: undefined, transactionType: "Service Fees" }, { total: -7 }),
    ];
    const totals = profitAnalysisTotals(ops);
    assert.equal(totals.rows, 4);
    assert.deepEqual(totals.orders["O-1"], { refunded: -100, amazonFees: -4, shippingFees: -30, otherCost: -32, principal: 100, refundRows: 1 });
    assert.deepEqual(totals.skus["O-1|S-1"], { commission: 18, fbaPickPack: 0, fbaWeight: 0, closingFees: 2, easyShipFees: 0, techFees: 0, amazonFees: 20, otherCost: -2 });
    assert.deepEqual(totals.notReadByProfitAnalysis, { "Service Fees": { rows: 1, total: -7 } }, "two non-order service fees on one day collapse in the writer");
    const changed = profitAnalysisTotals([...ops, op({ ...base, amazonOrderId: "O-2", orderItemId: "I-2", transactionType: "Order Payment" }, { sellerSKU: "S-2" })]);
    assert.deepEqual(compareProfitTotals(totals, changed).differences.map((d) => [d.section, d.key, d.a, d.b]), [["orders", "O-2", "absent", "present"], ["skus", "O-2|S-2", "absent", "present"]]);
    assert.equal(compareProfitTotals(totals, profitAnalysisTotals(ops)).match, true);
});

const evidence = { reviewer: "Finance reviewer", reviewedAt: "2027-01-15", windows: ["US", "IN", "SAFE-T"].map((label) => ({ label, comparisonPassed: true, profitAnalysisMatched: true, adapterUnresolved: 0 })) };

test("cutover gate: v0 unless v2024 is asked for and the recorded evidence covers US, IN and SAFE-T windows", () => {
    assert.deepEqual(resolveWriterSource({ setting: undefined }), { source: "v0", refused: null });
    assert.deepEqual(resolveWriterSource({ setting: "v0", evidence }), { source: "v0", refused: null });
    assert.deepEqual(resolveWriterSource({ setting: "v2024" }), { source: "v0", refused: "no reviewer evidence recorded" });
    assert.deepEqual(resolveWriterSource({ setting: "V2024", evidence }), { source: "v0", refused: 'unknown FINANCE_WRITER_SOURCE "V2024"' });
    const without = (change) => resolveWriterSource({ setting: "v2024", evidence: change(copy(evidence)) }).refused;
    assert.equal(without((e) => { e.reviewer = " "; return e; }), "evidence names no reviewer");
    assert.equal(without((e) => { e.reviewedAt = "soon"; return e; }), "evidence has no review date");
    assert.equal(without((e) => { e.windows = e.windows.filter((w) => w.label !== "SAFE-T"); return e; }), "evidence has no SAFE-T window");
    assert.equal(without((e) => { e.windows[0].comparisonPassed = "yes"; return e; }), "US window: comparison did not pass");
    assert.equal(without((e) => { e.windows[1].profitAnalysisMatched = false; return e; }), "IN window: Profit Analysis totals did not match");
    assert.equal(without((e) => { e.windows[2].adapterUnresolved = 1; return e; }), "SAFE-T window: adapter output has unresolved transactions");
    assert.deepEqual(resolveWriterSource({ setting: "v2024", evidence }), { source: "v2024", refused: null });
    const saved = process.env.FINANCE_WRITER_SOURCE;
    delete process.env.FINANCE_WRITER_SOURCE;
    try { assert.equal(resolveWriterSource().source, "v0", "the environment default is v0"); } finally { if (saved !== undefined) process.env.FINANCE_WRITER_SOURCE = saved; }
});
