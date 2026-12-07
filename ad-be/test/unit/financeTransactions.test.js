const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fetchTransactions, normalizeTransaction, compareWindow, mergeV0Pages } = require("../../api-server/services/financeTransactions.service");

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

test("comparison matches order net totals, flags differences, and reports SAFE-T and item identity coverage", () => {
    const transactions = [
        tx("T1", "O-1", 100, { body: { items: [{ relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "11" }] }] } }),
        tx("T2", "O-1", -88, { type: "Refund" }),
        tx("T3", "O-2", 49.5),
        tx("T4", "O-3", 10, { status: "DEFERRED" }),
        tx("T5", null, -11.8, { type: "ProductAdsPayment" }),
        tx("T6", null, 40, { type: "Adjustment", body: { description: "SAFE-T claim CLAIM-9" } }),
    ];
    const result = compareWindow(v0, transactions);
    const byId = Object.fromEntries(result.orders.map((o) => [o.orderId, o]));
    assert.equal(byId["O-1"].status, "match"); // 100 + 18 - 12 - 5 - 1 - 100 + 12 = 12 ; 100 - 88 = 12
    assert.equal(byId["O-1"].v0Net, 12);
    assert.equal(byId["O-2"].status, "amount-differs");
    assert.equal(byId["O-2"].diff, -0.5);
    assert.equal(byId["O-3"].status, "v2024-only");
    assert.deepEqual(result.summary.safetClaims, 2);
    assert.equal(result.summary.safetClaimsFound, 1);
    assert.equal(result.safetClaims.find((c) => c.claimId === "CLAIM-8").foundInV2024, false);
    assert.equal(result.nonOrder.v0.safet, 55, "SAFE-T uses ReimbursedAmount only, not the item charges too");
    assert.equal(result.nonOrder.v0.advertising, -11.8, "ads use transactionValue only");
    assert.equal(result.nonOrder.v0.serviceFees, -7);
    assert.deepEqual(result.summary.v0OrderItemIdsFoundInV2024, 1);
    assert.deepEqual(result.v0OtherEventTypes, [{ eventType: "RetrochargeEventList", count: 1 }]);
    assert.equal(result.statusCounts.DEFERRED, 1);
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
