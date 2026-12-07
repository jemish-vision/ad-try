const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fetchTransactions, normalizeTransaction, compareWindow, mergeV0Pages, redactReport, createReadOnlySpReader, NON_ORDER_BUCKETS, nonOrderMapProblems } = require("../../api-server/services/financeTransactions.service");

const money = (amount, code = "INR") => ({ CurrencyAmount: amount, CurrencyCode: code });
const cur = (amount, code = "INR") => ({ currencyAmount: amount, currencyCode: code });
const v0 = {
    ShipmentEventList: [{ AmazonOrderId: "O-1", ShipmentItemList: [{ OrderItemId: "11", SellerSKU: "S1",
        ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: money(100) }, { ChargeType: "Tax", ChargeAmount: money(18) }],
        ItemFeeList: [{ FeeType: "Commission", FeeAmount: money(-12) }],
        PromotionList: [{ PromotionAmount: money(-5) }],
        ItemTaxWithheldList: [{ TaxesWithheld: [{ ChargeType: "ItemTDS", ChargeAmount: money(-1) }] }] }] },
    { AmazonOrderId: "O-2", ShipmentItemList: [{ OrderItemId: "22", ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: money(50) }] }] }],
    RefundEventList: [{ AmazonOrderId: "O-1", ShipmentItemAdjustmentList: [{ OrderAdjustmentItemId: "a1",
        ItemChargeAdjustmentList: [{ ChargeType: "Principal", ChargeAmount: money(-100) }], ItemFeeAdjustmentList: [{ FeeType: "Commission", FeeAmount: money(12) }] }] }],
    ServiceFeeEventList: [{ FeeList: [{ FeeType: "StorageFee", FeeAmount: money(-7) }] }],
    ProductAdsPaymentEventList: [{ invoiceId: "INV", baseValue: money(-10), taxValue: money(-1.8), transactionValue: money(-11.8) }],
    SAFETReimbursementEventList: [{ SAFETClaimId: "CLAIM-9", ReimbursedAmount: money(40), SAFETReimbursementItemList: [{ itemChargeList: [{ ChargeAmount: money(40) }] }] },
        { SAFETClaimId: "CLAIM-8", ReimbursedAmount: money(15) }],
    RetrochargeEventList: [{}],
};
const tx = (id, orderId, amount, extra = {}) => ({ transactionId: id, transactionType: extra.type || "Shipment", transactionStatus: extra.status || "RELEASED",
    postedDate: "2026-11-01T10:00:00Z", totalAmount: cur(amount),
    relatedIdentifiers: orderId ? [{ relatedIdentifierName: "ORDER_ID", relatedIdentifierValue: orderId }] : [],
    marketplaceDetails: { marketplaceId: "A21TJRUUN4KGV" }, ...extra.body });

test("normalize keeps identifiers, item context, nested breakdowns and missing amounts as null", () => {
    const n = normalizeTransaction(tx("T1", "O-1", "100.10", { body: {
        breakdowns: [{ breakdownType: "ProductCharges", breakdownAmount: cur(118), breakdowns: [{ breakdownType: "Principal", breakdownAmount: cur(100) }] }],
        items: [{ description: "Mug", totalAmount: cur(118), relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "11" }],
            contexts: [{ contextType: "ProductContext", sku: "S1", asin: "B0", quantityShipped: 2, fulfillmentNetwork: "AFN" }],
            breakdowns: [{ breakdownType: "Tax", breakdownAmount: {} }] }] } }));
    assert.equal(n.orderId, "O-1");
    assert.equal(n.totalAmount, 100.1);
    assert.deepEqual(n.breakdowns.map((b) => [b.path, b.amount, b.leaf]), [["ProductCharges", 118, false], ["ProductCharges/Principal", 100, true]]);
    assert.deepEqual(n.items[0].ids, { ORDER_ADJUSTMENT_ITEM_ID: ["11"] });
    assert.deepEqual([n.items[0].sku, n.items[0].quantityShipped, n.items[0].fulfillmentNetwork], ["S1", 2, "AFN"]);
    assert.equal(n.items[0].breakdowns[0].amount, null, "a missing amount is not turned into 0");
    assert.equal(normalizeTransaction({ totalAmount: null }).totalAmount, null);
});

test("comparison matches order totals per currency, flags differences, and checks SAFE-T and item identity exactly", () => {
    const transactions = [
        tx("T1", "O-1", 100, { body: { items: [{ relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "11" }] }] } }),
        tx("T2", "O-1", -88, { type: "Refund" }),
        tx("T3", "O-2", 49.5),
        tx("T4", "O-3", 10, { status: "DEFERRED" }),
        tx("T5", null, -11.8, { type: "ProductAdsPayment" }),
        tx("T6", null, 40, { type: "Adjustment", body: { description: "SAFE-T claim CLAIM-9 reimbursed" } }),
    ];
    const result = compareWindow(v0, transactions);
    const byId = Object.fromEntries(result.orders.map((o) => [o.orderId, o]));
    assert.equal(byId["O-1"].status, "match"); // 100 + 18 - 12 - 5 - 1 - 100 + 12 = 12 ; 100 - 88 = 12
    assert.deepEqual(byId["O-1"].v0Net, { INR: 12 });
    assert.deepEqual(byId["O-1"].itemIdentity, [{ orderItemId: "11", matchedAs: "ORDER_ADJUSTMENT_ITEM_ID" }]);
    assert.equal(byId["O-2"].status, "amount-differs");
    assert.deepEqual(byId["O-2"].itemIdentity, [{ orderItemId: "22", matchedAs: null }]);
    assert.equal(byId["O-3"].status, "v2024-only");
    assert.equal(result.summary.safetClaims, 2);
    assert.equal(result.summary.safetClaimsFound, 1);
    assert.equal(result.safetClaims.find((c) => c.claimId === "CLAIM-8").foundInV2024, false);
    assert.deepEqual(result.nonOrder.v0.safet, { INR: 55 }, "SAFE-T uses ReimbursedAmount only, not the item charges too");
    assert.deepEqual(result.nonOrder.v0.advertising, { INR: -11.8 }, "ads use transactionValue only");
    assert.deepEqual(result.nonOrder.v0.serviceFees, { INR: -7 });
    assert.equal(result.summary.v0OrderItemIdsMatched, 1);
    assert.deepEqual(result.v0OtherEventTypes, [{ eventType: "RetrochargeEventList", count: 1 }]);
    assert.equal(result.statusCounts.DEFERRED, 1);
    assert.equal(result.summary.passed, false);
});

test("no false matches: different currency, substring IDs, item IDs from another order, mixed deferred/released", () => {
    const events = { ShipmentEventList: [{ AmazonOrderId: "O-1", ShipmentItemList: [{ OrderItemId: "123", ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: money(10, "USD") }] }] },
        { AmazonOrderId: "O-2", ShipmentItemList: [{ ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: money(20) }] }] }],
        SAFETReimbursementEventList: [{ SAFETClaimId: "777", ReimbursedAmount: money(5) }] };
    const transactions = [
        { ...tx("A", "O-1", 10), totalAmount: cur(10, "EUR") },                       // same number, other currency
        tx("B", "O-2", 15, { status: "DEFERRED" }), tx("C", "O-2", 5, { status: "RELEASED" }), // sums to 20, but deferred + released
        tx("D", "O-9", 1, { body: { description: "claim 17770 and 4123", items: [{ relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "123" }] }] } }),
    ];
    const result = compareWindow(events, transactions);
    const byId = Object.fromEntries(result.orders.map((o) => [o.orderId, o]));
    assert.equal(byId["O-1"].status, "currency-differs");
    assert.equal(byId["O-1"].itemIdentity[0].matchedAs, null, "item 123 on another order does not count");
    assert.equal(byId["O-2"].status, "mixed-deferred-released");
    assert.equal(result.safetClaims[0].foundInV2024, false, "777 inside 17770 is not a match");
    assert.equal(result.summary.passed, false);
});

test("a SAFE-T claim needs the exact ID and the same amount and currency", () => {
    const events = { SAFETReimbursementEventList: [{ SAFETClaimId: "C-1", ReimbursedAmount: money(5) }] };
    const wrongAmount = compareWindow(events, [tx("S", null, 6, { type: "Adjustment", body: { description: "C-1" } })]);
    assert.deepEqual([wrongAmount.safetClaims[0].foundInV2024, wrongAmount.safetClaims[0].amountMatches], [true, false]);
    assert.equal(wrongAmount.summary.safetClaimsFound, 0);
    const right = compareWindow(events, [tx("S", null, 5, { type: "Adjustment", body: { description: "C-1" } })]);
    assert.equal(right.summary.safetClaimsFound, 1);
    assert.equal(right.summary.passed, false, "no verified v2024 type for SAFE-T money: the gate stays closed");
    assert.deepEqual(right.summary.nonOrderBucketsFailing, ["safet:unmapped"]);
    const reviewed = compareWindow(events, [tx("S", null, 5, { type: "Adjustment", body: { description: "C-1" } })],
        { nonOrderMap: { ...NON_ORDER_BUCKETS, safet: { ...NON_ORDER_BUCKETS.safet, v2024Types: ["Adjustment"] } } });
    assert.equal(reviewed.summary.passed, true, "with a reviewed type, exact ID + amount + bucket total pass");
});

// ---- non-order buckets (regression: reproduced false PASS) -------------------------------

const adjustmentMap = { ...NON_ORDER_BUCKETS, adjustments: { ...NON_ORDER_BUCKETS.adjustments, v2024Types: ["Adjustment"], statuses: ["RELEASED"] } };
const usd42 = { AdjustmentEventList: [{ AdjustmentType: "ReserveDebit", AdjustmentAmount: money(42, "USD") }] };

test("regression: a USD 42 v0 adjustment with no v2024 transactions does not pass", () => {
    const result = compareWindow(usd42, []);
    assert.equal(result.summary.empty, false);
    assert.equal(result.summary.passed, false);
    assert.deepEqual(result.summary.nonOrderBucketsFailing, ["adjustments:unmapped"]);
    const mapped = compareWindow(usd42, [], { nonOrderMap: adjustmentMap });
    assert.equal(mapped.summary.passed, false);
    assert.deepEqual(mapped.summary.nonOrderBucketsFailing, ["adjustments:missing-in-v2024"], "USD 42 against nothing");
});

// Reviewer reproductions: each of these returned passed: true with zero v2024 transactions.
const oneCent = { AdjustmentEventList: [{ AdjustmentType: "ReserveDebit", AdjustmentAmount: money(0.01, "USD") }] };
const offsetting = { AdjustmentEventList: [{ AdjustmentType: "ReserveCredit", AdjustmentAmount: money(42, "USD") },
    { AdjustmentType: "ReserveDebit", AdjustmentAmount: money(-42, "USD") }] };
const missingAmount = { AdjustmentEventList: [{ AdjustmentType: "ReserveDebit", AdjustmentAmount: { CurrencyCode: "USD" } }] };

test("regression: one-cent, offsetting and missing-amount v0 adjustments with zero v2024 transactions never pass", () => {
    for (const [label, events] of [["one cent", oneCent], ["offsetting", offsetting], ["missing amount", missingAmount]]) {
        const unmapped = compareWindow(events, []);
        assert.equal(unmapped.summary.passed, false, `${label}: default map`);
        assert.deepEqual(unmapped.summary.nonOrderBucketsFailing, ["adjustments:unmapped"], label);
        const mapped = compareWindow(events, [], { nonOrderMap: adjustmentMap });
        assert.equal(mapped.summary.passed, false, `${label}: reviewed map`);
        assert.deepEqual(mapped.summary.nonOrderBucketsFailing, ["adjustments:missing-in-v2024"], label);
    }
    const bad = compareWindow(missingAmount, [], { nonOrderMap: adjustmentMap });
    assert.equal(bad.summary.v0InvalidAmounts, 1);
    assert.deepEqual(bad.v0InvalidAmounts, [{ where: "AdjustmentEventList", field: "AdjustmentAmount", problem: "missing-amount" }]);
    assert.equal(compareWindow({ AdjustmentEventList: [{ AdjustmentAmount: { CurrencyAmount: 5 } }] }, []).summary.v0InvalidAmounts, 1, "no currency");
});

test("coverage before tolerance: a one-cent difference fails, offsetting money needs offsetting evidence", () => {
    const adj = (id, amount, extra = {}) => ({ ...tx(id, null, amount, { type: "Adjustment", ...extra }), totalAmount: cur(amount, "USD") });
    const centOff = compareWindow(usd42, [adj("C1", 42.01)], { nonOrderMap: adjustmentMap });
    assert.deepEqual(centOff.summary.nonOrderBucketsFailing, ["adjustments:amount-differs"], "one cent is a difference");
    const oneCentMatched = compareWindow(oneCent, [adj("C2", 0.01)], { nonOrderMap: adjustmentMap });
    assert.equal(oneCentMatched.summary.passed, true, JSON.stringify(oneCentMatched.summary));
    const offsetMatched = compareWindow(offsetting, [adj("C3", 42), adj("C4", -42)], { nonOrderMap: adjustmentMap });
    assert.equal(offsetMatched.summary.passed, true, JSON.stringify(offsetMatched.summary));
    const offsetOtherCurrency = compareWindow(offsetting, [{ ...adj("C5", 0), totalAmount: cur(0, "EUR") }], { nonOrderMap: adjustmentMap });
    assert.deepEqual(offsetOtherCurrency.summary.nonOrderBucketsFailing, ["adjustments:currency-differs"], "a zero net still has a currency");
    // v2024 non-order money with no v0 event is not silently accepted either.
    const extra = compareWindow({ ...v0Only42 }, [adj("C6", 42), adj("C7", 0.01)], { nonOrderMap: { ...adjustmentMap, serviceFees: { ...adjustmentMap.serviceFees, v2024Types: ["ServiceFee"] } } });
    assert.equal(extra.summary.passed, true, JSON.stringify(extra.summary));
    const stray = compareWindow(v0Only42, [adj("C8", 42.01), { ...tx("C9", null, 0, { type: "ServiceFee" }), totalAmount: cur(0, "USD") }],
        { nonOrderMap: { ...adjustmentMap, serviceFees: { ...adjustmentMap.serviceFees, v2024Types: ["ServiceFee"] } } });
    assert.deepEqual(stray.summary.nonOrderBucketsFailing, ["serviceFees:v2024-only"]);
    const unclaimedZero = compareWindow(v0Only42, [adj("C10", 42.01), { ...tx("C11", null, 0, { type: "Retrocharge" }), totalAmount: cur(0, "USD") }], { nonOrderMap: adjustmentMap });
    assert.deepEqual(unclaimedZero.summary.v2024UnexplainedNonOrderTypes, ["Retrocharge"], "an unclaimed type counts even at 0.00");
    // A v2024 transaction without a currency is invalid too.
    const noCurrency = compareWindow(usd42, [{ ...adj("C12", 42), totalAmount: { currencyAmount: 42 } }], { nonOrderMap: adjustmentMap });
    assert.deepEqual([noCurrency.summary.v2024MissingCurrencies, noCurrency.summary.passed], [1, false]);
});
const v0Only42 = { AdjustmentEventList: [{ AdjustmentType: "ReserveDebit", AdjustmentAmount: money(42.01, "USD") }] };

test("non-order buckets compare by currency and applicable status", () => {
    const eur = compareWindow(usd42, [tx("A1", null, 42, { type: "Adjustment" })].map((t) => ({ ...t, totalAmount: cur(42, "EUR") })), { nonOrderMap: adjustmentMap });
    assert.deepEqual([eur.summary.passed, eur.summary.nonOrderBucketsFailing], [false, ["adjustments:currency-differs"]]);
    const deferred = compareWindow(usd42, [{ ...tx("A2", null, 42, { type: "Adjustment", status: "DEFERRED" }), totalAmount: cur(42, "USD") }], { nonOrderMap: adjustmentMap });
    assert.equal(deferred.summary.passed, false, "deferred money does not count as released");
    assert.deepEqual(deferred.nonOrder.buckets.find((b) => b.bucket === "adjustments").v2024OtherStatuses, { DEFERRED: { USD: 42 } });
    const wrongAmount = compareWindow(usd42, [{ ...tx("A3", null, 40, { type: "Adjustment" }), totalAmount: cur(40, "USD") }], { nonOrderMap: adjustmentMap });
    assert.deepEqual(wrongAmount.summary.nonOrderBucketsFailing, ["adjustments:amount-differs"]);
    const ok = compareWindow(usd42, [{ ...tx("A4", null, 42, { type: "Adjustment" }), totalAmount: cur(42, "USD") }], { nonOrderMap: adjustmentMap });
    assert.equal(ok.summary.passed, true, JSON.stringify(ok.summary));
});

test("regression: one v2024 transaction type mapped to two buckets is refused, so one $42 transaction cannot satisfy two $42 buckets", () => {
    const v0Fee42AndAdjustment42 = { ServiceFeeEventList: [{ FeeList: [{ FeeType: "Subscription", FeeAmount: money(42, "USD") }] }],
        AdjustmentEventList: [{ AdjustmentType: "ReserveDebit", AdjustmentAmount: money(42, "USD") }] };
    const overlapping = { ...NON_ORDER_BUCKETS,
        serviceFees: { ...NON_ORDER_BUCKETS.serviceFees, v2024Types: ["Charge"], statuses: ["RELEASED"] },
        adjustments: { ...NON_ORDER_BUCKETS.adjustments, v2024Types: ["Charge"], statuses: ["RELEASED"] } };
    const oneTransaction = [{ ...tx("C1", null, 42, { type: "Charge" }), totalAmount: cur(42, "USD") }];
    assert.throws(() => compareWindow(v0Fee42AndAdjustment42, oneTransaction, { nonOrderMap: overlapping }),
        /"Charge" is mapped to both serviceFees and adjustments/);
    assert.deepEqual(nonOrderMapProblems({ adjustments: { v2024Types: ["Charge", "Charge"] } }), ['adjustments lists v2024 type "Charge" more than once']);
    assert.deepEqual(nonOrderMapProblems(NON_ORDER_BUCKETS), []);

    // With disjoint types the same window needs two transactions, one per bucket.
    const disjoint = { ...overlapping, adjustments: { ...overlapping.adjustments, v2024Types: ["Adjustment"] } };
    const one = compareWindow(v0Fee42AndAdjustment42, oneTransaction, { nonOrderMap: disjoint });
    assert.deepEqual([one.summary.passed, one.summary.nonOrderBucketsFailing], [false, ["adjustments:missing-in-v2024"]]);
    const two = compareWindow(v0Fee42AndAdjustment42, [...oneTransaction, { ...tx("A1", null, 42, { type: "Adjustment" }), totalAmount: cur(42, "USD") }], { nonOrderMap: disjoint });
    assert.equal(two.summary.passed, true, JSON.stringify(two.summary));
});

test("unexplained v2024 non-order money and unmapped v0 event types keep the gate closed", () => {
    const base = compareWindow(v0, [tx("T1", "O-1", 12)]);
    const extra = compareWindow(v0, [tx("T1", "O-1", 12), tx("F1", null, -3, { type: "ServiceFee" })]);
    assert.deepEqual(extra.summary.v2024UnexplainedNonOrderTypes, ["ServiceFee"]);
    assert.equal(extra.summary.passed, false);
    const chargeback = compareWindow({ ...v0, ChargebackEventList: [{ AmazonOrderId: "O-9" }] }, [tx("T1", "O-1", 12)]);
    assert.ok(chargeback.summary.v0UnmappedEventTypes.includes("ChargebackEventList"));
    assert.equal(chargeback.summary.passed, false);
    assert.deepEqual(base.summary.v0UnmappedEventTypes, ["RetrochargeEventList"], "the shared fixture's Retrocharge event is unmapped too");
    assert.equal(base.summary.passed, false);
});

test("an incomplete non-order transaction (no amount) keeps the gate closed even when buckets match", () => {
    const result = compareWindow(usd42, [{ ...tx("A5", null, 42, { type: "Adjustment" }), totalAmount: cur(42, "USD") },
        { transactionId: "A6", transactionType: "Adjustment", transactionStatus: "RELEASED", relatedIdentifiers: [] }], { nonOrderMap: adjustmentMap });
    assert.deepEqual([result.summary.v2024MissingAmounts, result.summary.passed], [1, false]);
});

test("empty windows and transactions without amounts never pass", () => {
    const empty = compareWindow({}, []);
    assert.deepEqual([empty.summary.empty, empty.summary.passed], [true, false]);
    const missing = compareWindow({}, [{ transactionId: "x", transactionType: "Shipment", relatedIdentifiers: [] }]);
    assert.deepEqual([missing.summary.v2024MissingAmounts, missing.summary.passed], [1, false]);
});

test("redaction replaces order, item and claim IDs with stable hashes", () => {
    const result = compareWindow(v0, [tx("T1", "O-1", 12)]);
    const redacted = redactReport(result, "salt");
    const text = JSON.stringify(redacted);
    for (const raw of ["O-1", "O-2", "CLAIM-9", "\"11\""]) assert.equal(text.includes(raw), false, raw);
    assert.equal(redactReport(result, "salt").orders[0].orderId, redacted.orders[0].orderId);
});

test("read-only reader exchanges the token in memory, spaces calls, retries 429 and re-exchanges once on 403", async () => {
    const calls = [];
    let now = 0;
    const sleeps = [];
    const responses = [{ status: 429 }, { status: 403 }, null];
    const http = async (options) => {
        calls.push(options);
        if (options.url.includes("o2/token")) return { data: { access_token: `tok${calls.filter((c) => c.url.includes("o2/token")).length}`, expires_in: 3600 } };
        const next = responses.shift();
        if (next) throw Object.assign(new Error(`HTTP ${next.status}`), { response: next });
        return { data: { ok: options.headers["x-amz-access-token"] } };
    };
    const reader = createReadOnlySpReader({ http, credentials: { clientId: "c", clientSecret: "s", refreshToken: "r" },
        sleep: async (ms) => { sleeps.push(ms); now += ms; }, clock: () => now });
    const result = await reader({ url: "https://sp/finances/2024-06-19/transactions" });
    assert.equal(result.data.ok, "tok2", "a 403 triggers one fresh in-memory exchange");
    assert.equal(calls.filter((c) => c.url.includes("o2/token")).length, 2);
    assert.ok(sleeps.length >= 2, "429 backs off and calls are spaced");
    const forbidden = createReadOnlySpReader({ http: async (o) => (o.url.includes("o2/token") ? { data: { access_token: "t" } } : Promise.reject(Object.assign(new Error("no"), { response: { status: 403 } }))),
        credentials: {}, sleep: async () => {} });
    await assert.rejects(forbidden({ url: "https://sp/x" }), /no/);
});

test("fetch pages with the same arguments plus nextToken, and stops on a repeated token", async () => {
    const urls = [];
    const pages = [{ transactions: [{ transactionId: "a" }], nextToken: "t1" }, { transactions: [{ transactionId: "b" }] }];
    const request = async ({ url }) => { urls.push(url); return { data: { payload: pages[urls.length - 1] } }; };
    const all = await fetchTransactions({ request, endpoint: "https://sp", accessToken: "x", postedAfter: "2026-11-01T00:00:00Z", postedBefore: "2026-11-02T00:00:00Z", marketplaceId: "M" });
    assert.deepEqual(all.map((t) => t.transactionId), ["a", "b"]);
    assert.match(urls[0], /^https:\/\/sp\/finances\/2024-06-19\/transactions\?postedAfter=.*&postedBefore=.*&marketplaceId=M$/);
    assert.match(urls[1], /postedAfter=.*&marketplaceId=M&nextToken=t1$/);

    const loop = async () => ({ data: { payload: { transactions: [], nextToken: "same" } } });
    await assert.rejects(fetchTransactions({ request: loop, endpoint: "https://sp" }), /repeated nextToken/);
    await assert.rejects(fetchTransactions({ request: async () => ({ data: {} }), endpoint: "https://sp" }), /no transactions array/);
});

test("v0 pages merge list by list", () => {
    const merged = mergeV0Pages([{ ShipmentEventList: [1], RefundEventList: [] }, { ShipmentEventList: [2], AdjustmentEventList: [3] }]);
    assert.deepEqual(merged, { ShipmentEventList: [1, 2], RefundEventList: [], AdjustmentEventList: [3] });
});
