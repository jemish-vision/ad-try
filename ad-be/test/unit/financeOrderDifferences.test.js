const { test } = require("node:test");
const assert = require("node:assert/strict");
const { compareWindow, reconcileRange, redactRange, NON_ORDER_BUCKETS, withCandidate, V2024_ONLY_CATEGORIES } = require("../../api-server/services/financeTransactions.service");

// Synthetic data only: fake order IDs, transaction IDs, invoice IDs and amounts.
// Three India report dates, the writer's windows (postedBefore 23:59:59 local, exclusive).
const DAY1 = { reportDate: "2026-11-01", postedAfter: "2026-10-31T18:30:00Z", postedBefore: "2026-11-01T18:29:59Z" };
const DAY2 = { reportDate: "2026-11-02", postedAfter: "2026-11-01T18:30:00Z", postedBefore: "2026-11-02T18:29:59Z" };
const DAY3 = { reportDate: "2026-11-03", postedAfter: "2026-11-02T18:30:00Z", postedBefore: "2026-11-03T18:29:59Z" };
const WINDOW = { postedAfter: DAY1.postedAfter, postedBefore: DAY1.postedBefore };
const money = (amount, code = "INR") => ({ CurrencyAmount: amount, CurrencyCode: code });
const shipment = (orderId, amount, { code = "INR", itemId, posted = "2026-11-01T09:00:00Z" } = {}) => ({ AmazonOrderId: orderId, PostedDate: posted,
    ShipmentItemList: [{ ...(itemId ? { OrderItemId: itemId } : {}), ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: money(amount, code) }] }] });
const refund = (orderId, amount) => ({ AmazonOrderId: orderId, PostedDate: "2026-11-01T09:30:00Z",
    ShipmentItemAdjustmentList: [{ ItemChargeAdjustmentList: [{ ChargeType: "Principal", ChargeAmount: money(amount) }] }] });
const tx = (id, orderId, amount, { status = "RELEASED", type = "Shipment", posted = "2026-11-01T10:00:00Z", links = [], contexts, code = "INR", items, description } = {}) => ({
    transactionId: id, transactionType: type, transactionStatus: status, postedDate: posted, totalAmount: { currencyAmount: amount, currencyCode: code },
    relatedIdentifiers: [...(orderId ? [{ relatedIdentifierName: "ORDER_ID", relatedIdentifierValue: orderId }] : []),
        ...links.map(([name, value]) => ({ relatedIdentifierName: name, relatedIdentifierValue: value }))],
    ...(contexts ? { contexts } : {}), ...(items ? { items } : {}), ...(description ? { description } : {}) });
const deferral = (maturityDate) => [{ contextType: "DeferredContext", deferralReason: "DD7", maturityDate }];
const AFTER = "2026-11-08T00:00:00Z";
const INSIDE = "2026-11-01T05:00:00Z";
const BEFORE = "2026-10-30T00:00:00Z";
const differenceOf = (result, orderId) => result.orders.find((o) => o.orderId === orderId).difference;
const sum = (map) => Object.values(map).reduce((a, b) => a + b, 0);

// ---- ProductAdsPayment: invoice ID is the only identifier both APIs share -----------------------------

const adsEvent = (invoiceId, amount, posted = "2026-11-01T06:00:00Z") => ({ postedDate: posted, transactionType: "Charge", invoiceId,
    baseValue: money(amount, "USD"), taxValue: money(0, "USD"), transactionValue: money(amount, "USD") });
const ads = (id, invoice, amount, { posted = "2026-11-01T06:00:00Z", description } = {}) =>
    tx(id, null, amount, { type: "ProductAdsPayment", posted, code: "USD", links: invoice ? [["INVOICE_ID", invoice]] : [], description });
const candidateMap = withCandidate(NON_ORDER_BUCKETS, "advertising");
const adsBucket = (result) => result.nonOrder.buckets.find((b) => b.bucket === "advertising");

test("matching counts and totals do not pair ads events without an invoice ID: counted, listed and unresolved", () => {
    const v0 = { ProductAdsPaymentEventList: [adsEvent("INV-S1", -10), adsEvent("INV-S2", -25), adsEvent("INV-S3", -25)] };
    const v2024 = [ads("P1", "INV-S1", -10), ads("P2", null, -25), ads("P3", null, -25)];
    const result = compareWindow(v0, v2024, { nonOrderMap: candidateMap });
    const v = adsBucket(result).candidateVerification;
    assert.equal(adsBucket(result).status, "candidate-rejected", "the plain bucket check matches; only the pairing refuses it");
    assert.deepEqual([result.summary.passed, result.summary.candidateMappings], [false, ["advertising:ProductAdsPayment:rejected"]]);
    assert.deepEqual(v.counts, { v0: 3, v2024: 3, paired: 1, unpairedV0: 2, unpairedV2024: 2 });
    assert.deepEqual([v.pairing.byInvoiceId, v.pairing.v2024WithoutInvoiceId, v.pairing.v0InvoiceIdNotInV2024], [1, 2, 2]);
    assert.equal(v.pairing.fallback, "none: invoice ID is the only identifier both APIs expose");
    assert.deepEqual(v.pairing.unpaired, { v0: 2, v2024: 2, resolution: "unresolved", totalsMatch: true, v0Net: { USD: -50 }, v2024Net: { USD: -50 },
        ambiguousGroups: 1, groups: [{ currencyCode: "USD", amount: -25, postedDay: "2026-11-01", v0: 2, v2024: 2 }] });
    assert.ok(v.failures.includes("2 v2024 transaction(s) have no INVOICE_ID and no other identifier both APIs share: unresolved although the unpaired totals match"), v.failures.join(" | "));
    assert.ok(v.failures.includes("without exactly one invoice ID: v0 0, v2024 2"));
    assert.deepEqual(result.summary.candidatePairing, { advertising: { byInvoiceId: 1, v2024WithoutInvoiceId: 2, unresolvedV0: 2, unresolvedV2024: 2, unresolvedTotalsMatch: true } });
    assert.ok(!JSON.stringify(v).includes("INV-S"), "no invoice IDs in the report");

    // Totals that differ are reported as such; still the same failure, without "although".
    const off = adsBucket(compareWindow(v0, [ads("P1", "INV-S1", -10), ads("P2", null, -25), ads("P3", null, -26)], { nonOrderMap: candidateMap })).candidateVerification;
    assert.deepEqual([off.pairing.unpaired.totalsMatch, off.pairing.unpaired.resolution], [false, "unresolved"]);
    assert.ok(off.failures.includes("2 v2024 transaction(s) have no INVOICE_ID and no other identifier both APIs share: unresolved"));

    // Everything paired by invoice ID: nothing unpaired, nothing to resolve.
    const all = adsBucket(compareWindow(v0, [ads("P1", "INV-S1", -10), ads("P2", "INV-S2", -25), ads("P3", "INV-S3", -25)], { nonOrderMap: candidateMap }));
    assert.deepEqual([all.status, all.candidateVerification.pairing.unpaired.resolution, all.candidateVerification.pairing.unpaired.totalsMatch], ["match", "none", false]);
});

test("an invoice ID found only in free text is a review hint, never a pairing", () => {
    const v0 = { ProductAdsPaymentEventList: [adsEvent("INV-S1", -10), adsEvent("INV-S2", -25)] };
    const v2024 = [ads("P1", "INV-S1", -10), ads("P2", null, -25, { description: "Sponsored ads invoice INV-S2" })];
    const v = adsBucket(compareWindow(v0, v2024, { nonOrderMap: candidateMap })).candidateVerification;
    assert.deepEqual([v.pairing.byInvoiceId, v.pairing.v2024WithoutInvoiceId, v.pairing.invoiceIdInOtherFields, v.pairing.unpaired.resolution], [1, 1, 1, "unresolved"]);
    assert.equal(v.accepted, false);
    // An invoice ID of an already paired event in the text is not a hint.
    const paired = adsBucket(compareWindow(v0, [ads("P1", "INV-S1", -10), ads("P2", null, -25, { description: "see INV-S1" })], { nonOrderMap: candidateMap })).candidateVerification;
    assert.equal(paired.pairing.invoiceIdInOtherFields, 0);
});

test("a repeated or unknown invoice ID is counted on its own side and stays unpaired", () => {
    const v0 = { ProductAdsPaymentEventList: [adsEvent("INV-S1", -10), adsEvent("INV-S2", -25)] };
    const v = adsBucket(compareWindow(v0, [ads("P1", "INV-S1", -10), ads("P2", "INV-S1", -25)], { nonOrderMap: candidateMap })).candidateVerification;
    assert.deepEqual([v.pairing.byInvoiceId, v.pairing.v2024RepeatedInvoiceId, v.pairing.v0InvoiceIdNotInV2024, v.pairing.unpaired.totalsMatch], [1, 1, 1, true]);
    assert.equal(v.accepted, false, "totals match, but a repeated invoice ID is not a pairing");
    const unknown = adsBucket(compareWindow(v0, [ads("P1", "INV-S1", -10), ads("P2", "INV-OTHER", -25)], { nonOrderMap: candidateMap })).candidateVerification;
    assert.deepEqual([unknown.pairing.v2024InvoiceIdNotInV0, unknown.pairing.v0InvoiceIdNotInV2024, unknown.accepted], [1, 1, false]);
});

// ---- order differences in one window ------------------------------------------------------------------

const windowFixture = () => {
    const v0 = {
        ShipmentEventList: [
            shipment("O-MATCH", 10, { itemId: "ITEM-1" }), shipment("O-MIX", 30), shipment("O-LINK", 200), shipment("O-V0", 40),
            shipment("O-DP", 50), shipment("O-RAW", 50), shipment("O-POW", 50), shipment("O-ONCE", 100), shipment("O-TYPE", 80),
            shipment("O-KIND", 80), shipment("O-CUR", 10), shipment("O-SIGN", 10), shipment("O-UNX", 10, { itemId: "ITEM-2" }),
        ],
        RefundEventList: [refund("O-KIND", -15)],
        SAFETReimbursementEventList: [{ SAFETClaimId: "CLAIM-1", PostedDate: "2026-11-01T08:00:00Z", ReimbursedAmount: money(55) }],
    };
    const transactions = [
        tx("T-MATCH", "O-MATCH", 10, { items: [{ relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "ITEM-1" }],
            totalAmount: { currencyAmount: 10, currencyCode: "INR" }, breakdowns: [{ breakdownType: "ProductCharges", breakdownAmount: { currencyAmount: 10, currencyCode: "INR" } }] }] }),
        tx("T-MIX1", "O-MIX", 10, { status: "DEFERRED", contexts: deferral(AFTER) }), tx("T-MIX2", "O-MIX", 20),
        tx("T-LD", "O-LINK", 100, { status: "DEFERRED_RELEASED" }), tx("T-LR", "O-LINK", 100, { links: [["DEFERRED_TRANSACTION_ID", "T-LD"]] }),
        // v2024-only, one cause each
        tx("T-D", "O-D", 20, { status: "DEFERRED", contexts: deferral(AFTER) }),
        tx("T-DPM", "O-DPM", 20, { status: "DEFERRED", contexts: deferral(INSIDE) }),
        tx("T-DRA", "O-DRA", 20, { status: "DEFERRED_RELEASED", contexts: deferral(AFTER) }),
        tx("T-DRI", "O-DRI", 20, { status: "DEFERRED_RELEASED", contexts: deferral(INSIDE) }),
        tx("T-DRB", "O-DRB", 20, { status: "DEFERRED_RELEASED", contexts: deferral(BEFORE) }),
        tx("T-DRN", "O-DRN", 20, { status: "DEFERRED_RELEASED" }),
        tx("T-RO", "O-RO", 20, { links: [["DEFERRED_TRANSACTION_ID", "T-ELSEWHERE"]] }),
        tx("T-RIN-D", "O-RIN", 20, { status: "DEFERRED_RELEASED", contexts: deferral(AFTER) }), tx("T-RIN-R", "O-RIN", 20, { links: [["DEFERRED_TRANSACTION_ID", "T-RIN-D"]] }),
        tx("T-RN", "O-RN", 20),
        tx("T-OUT", "O-OUT", 20, { posted: "2026-11-01T18:29:59Z" }),
        tx("T-UNK", "O-UNK", 20, { status: "ON_HOLD" }),
        // on both sides
        tx("T-DP1", "O-DP", 50), tx("T-DP2", "O-DP", 20, { status: "DEFERRED", contexts: deferral(AFTER) }),
        tx("T-RAW1", "O-RAW", 50), tx("T-RAW2", "O-RAW", 7, { status: "DEFERRED_RELEASED", contexts: deferral(AFTER) }),
        tx("T-POW1", "O-POW", 50), tx("T-POW2", "O-POW", 9, { posted: "2026-11-01T18:29:59Z" }),
        tx("T-ONCE-D", "O-ONCE", 100, { status: "DEFERRED_RELEASED" }), tx("T-ONCE-R", "O-ONCE", 100, { links: [["DEFERRED_TRANSACTION_ID", "T-ONCE-D"]], posted: "2026-11-01T11:00:00Z" }),
        tx("T-TYPE1", "O-TYPE", 80), tx("T-TYPE2", "O-TYPE", -15, { type: "Refund" }),
        tx("T-KIND", "O-KIND", 80),
        tx("T-CUR", "O-CUR", 10, { code: "USD" }),
        tx("T-SIGN", "O-SIGN", -10),
        tx("T-UNX", "O-UNX", 13),
        tx("T-SAFET", null, 55, { type: "SAFETReimbursement", description: "claim CLAIM-1" }),
    ];
    return { v0, transactions };
};

test("every non-matching order in a window gets one category and one class; the window still fails", () => {
    const { v0, transactions } = windowFixture();
    const result = compareWindow(v0, transactions, { window: WINDOW });
    const expected = {
        "O-MIX": ["deferred-and-released-both-counted", "explained"],
        "O-LINK": ["linked-pair-both-counted", "explained"],
        "O-V0": ["v0-event-without-v2024-transaction", "needs-range"],
        "O-D": ["deferred-not-released", "explained"],
        "O-DPM": ["deferred-past-maturity", "unexplained"],
        "O-DRA": ["released-after-window", "explained"],
        "O-DRI": ["released-inside-window-without-v0-event", "unexplained"],
        "O-DRB": ["released-before-posting", "unexplained"],
        "O-DRN": ["released-without-maturity-date", "needs-range"],
        "O-RO": ["release-record-without-v0-event", "needs-range"],
        "O-RIN": ["mixed", "unexplained"],
        "O-RN": ["released-without-v0-event", "needs-range"],
        "O-OUT": ["posted-outside-window", "explained"],
        "O-UNK": ["unknown-status", "unexplained"],
        "O-DP": ["deferred-portion", "explained"],
        "O-RAW": ["released-after-window", "explained"],
        "O-POW": ["posted-outside-window", "explained"],
        "O-ONCE": ["linked-pair-counted-once", "explained"],
        "O-TYPE": ["v2024-type-not-in-v0-window", "needs-range"],
        "O-KIND": ["v0-kind-not-in-v2024-window", "needs-range"],
        "O-CUR": ["currency-mismatch", "unexplained"],
        "O-SIGN": ["sign-differs", "unexplained"],
        "O-UNX": ["unexplained", "unexplained"],
    };
    const got = Object.fromEntries(result.orders.filter((o) => o.difference).map((o) => [o.orderId, [o.difference.category, o.difference.class]]));
    assert.deepEqual(got, expected);
    assert.equal(differenceOf(result, "O-MATCH"), undefined, "a matching order has no difference");
    assert.deepEqual(differenceOf(result, "O-RIN").parts, { "released-after-window": 1, "linked-pair-without-v0-event": 1 });
    assert.equal(differenceOf(result, "O-TYPE").transactionType, "Refund");
    assert.equal(differenceOf(result, "O-KIND").v0Kind, "refund");

    // Facts: status transition, type, posting and maturity position, signed delta; no identifiers.
    assert.deepEqual(differenceOf(result, "O-DP").facts, { v2024Statuses: ["DEFERRED", "RELEASED"], v2024Types: ["Shipment"], v0Kinds: ["shipment"],
        postedPositions: { inside: 2 }, maturityPositions: { none: 1, after: 1 }, deferralReasons: { none: 1, DD7: 1 }, postedGapSeconds: 3600, delta: { INR: 20 }, transactions: 2 });
    assert.deepEqual(differenceOf(result, "O-SIGN").facts.delta, { INR: -20 });
    assert.deepEqual(differenceOf(result, "O-CUR").facts.delta, { INR: -10, USD: 10 });
    const text = JSON.stringify(result.orders.map((o) => o.difference));
    for (const id of ["O-", "T-", "ITEM-", "CLAIM-"]) assert.equal(text.includes(id), false, id);

    // Totals and conservation.
    const od = result.orderDifferences;
    assert.deepEqual(od.byClass, { explained: 9, "needs-range": 6, unexplained: 8 });
    assert.equal(od.orders, Object.keys(expected).length);
    assert.equal(od.orders, result.orders.length - result.summary.match);
    assert.equal(od.transactions, transactions.filter((t) => t.relatedIdentifiers.length && !["O-MATCH"].includes(t.relatedIdentifiers[0].relatedIdentifierValue)).length);
    assert.deepEqual([sum(od.byClass), sum(od.byCategory), od.conserved], [od.orders, od.orders, true]);
    assert.equal(result.summary.passed, false);
});

test("each explained difference still fails its window on its own", () => {
    const { v0, transactions } = windowFixture();
    for (const orderId of ["O-MIX", "O-LINK", "O-D", "O-DRA", "O-OUT", "O-DP", "O-RAW", "O-POW", "O-ONCE"]) {
        const own = transactions.filter((t) => t.relatedIdentifiers[0]?.relatedIdentifierValue === orderId);
        const events = { ShipmentEventList: v0.ShipmentEventList.filter((e) => e.AmazonOrderId === orderId) };
        const result = compareWindow(events, own, { window: WINDOW });
        assert.equal(differenceOf(result, orderId).class, "explained", orderId);
        assert.equal(result.summary.passed, false, orderId);
    }
});

test("classification is output only: summary, statuses, item identity, SAFE-T, fee breakdowns and non-order buckets are unchanged", () => {
    const { v0, transactions } = windowFixture();
    const withWindow = compareWindow(v0, transactions, { window: WINDOW });
    const without = compareWindow(v0, transactions);
    assert.deepEqual(withWindow.summary, without.summary);
    assert.deepEqual(withWindow.orders.map((o) => [o.orderId, o.status, o.v0Net, o.v2024Net, o.itemIdentity]),
        without.orders.map((o) => [o.orderId, o.status, o.v0Net, o.v2024Net, o.itemIdentity]));
    assert.deepEqual(withWindow.safetClaims, without.safetClaims);
    assert.deepEqual(withWindow.breakdownInventory, without.breakdownInventory);
    assert.deepEqual(withWindow.nonOrder, without.nonOrder);
    assert.deepEqual(withWindow.orders.find((o) => o.orderId === "O-MATCH").itemIdentity, [{ orderItemId: "ITEM-1", matchedAs: "ORDER_ADJUSTMENT_ITEM_ID" }]);
    assert.deepEqual(withWindow.orders.find((o) => o.orderId === "O-UNX").itemIdentity, [{ orderItemId: "ITEM-2", matchedAs: null }]);
    assert.deepEqual([withWindow.summary.safetClaims, withWindow.summary.safetClaimsFound], [1, 1]);
    // The same SAFE-T claim returned twice is one claim, found once (no double count from the classification).
    const twice = compareWindow(v0, [...transactions, tx("T-SAFET", null, 55, { type: "SAFETReimbursement", description: "claim CLAIM-1" })], { window: WINDOW });
    assert.deepEqual([twice.safetClaims.length, twice.summary.safetClaimsFound, twice.summary.v2024DuplicateTransactionIds, twice.summary.passed], [1, 1, 1, false]);
    // Without a window, v2024-only orders are not explained by position.
    assert.deepEqual(without.orders.filter((o) => o.status === "v2024-only").map((o) => o.difference.category).filter((c, i, a) => a.indexOf(c) === i), ["window-not-given"]);
    assert.equal(without.orderDifferences.byClass.explained, 4, "only the status-based and transition-based explanations remain");
});

test("explanations need the exact currency and at least one transaction kept; currency is named before sign", () => {
    // Removing the deferred part leaves the right amount in the wrong currency: not explained.
    const wrongCurrency = compareWindow({ ShipmentEventList: [shipment("O-1", 50)] },
        [tx("T1", "O-1", 50, { code: "USD" }), tx("T2", "O-1", 20, { status: "DEFERRED", contexts: deferral(AFTER) })], { window: WINDOW });
    assert.deepEqual([differenceOf(wrongCurrency, "O-1").category, differenceOf(wrongCurrency, "O-1").class], ["currency-mismatch", "unexplained"]);
    // Both sides in another currency set and an opposite sign in the shared one: currency first.
    const both = compareWindow({ ShipmentEventList: [shipment("O-1", 10), shipment("O-1", 5, { code: "USD" })] }, [tx("T1", "O-1", -10)], { window: WINDOW });
    assert.equal(differenceOf(both, "O-1").category, "currency-mismatch");
    // Every transaction deferred and a v0 event without money: removing them all is not an explanation.
    const allDeferred = compareWindow({ ShipmentEventList: [{ AmazonOrderId: "O-1", ShipmentItemList: [] }] },
        [tx("T1", "O-1", 20, { status: "DEFERRED", contexts: deferral(AFTER) })], { window: WINDOW });
    assert.deepEqual([allDeferred.orders[0].status, differenceOf(allDeferred, "O-1").category], ["currency-differs", "currency-mismatch"]);
    // A v2024 transaction without an amount: dropping the only v0 kind is not an explanation either.
    const noAmount = compareWindow({ ShipmentEventList: [shipment("O-1", 10)] }, [tx("T1", "O-1", undefined)], { window: WINDOW });
    assert.deepEqual([noAmount.orders[0].status, differenceOf(noAmount, "O-1").category], ["currency-differs", "currency-mismatch"]);
    // A release repeating a different amount than its original is not counted once.
    const different = compareWindow({ ShipmentEventList: [shipment("O-1", 100)] },
        [tx("TD", "O-1", 100, { status: "DEFERRED_RELEASED" }), tx("TR", "O-1", 90, { links: [["DEFERRED_TRANSACTION_ID", "TD"]] })], { window: WINDOW });
    assert.equal(differenceOf(different, "O-1").category, "unexplained");
    // The original naming its release works the same way.
    const byOriginal = compareWindow({ ShipmentEventList: [shipment("O-1", 100)] },
        [tx("TD", "O-1", 100, { status: "DEFERRED_RELEASED", links: [["RELEASE_TRANSACTION_ID", "TR"]] }), tx("TR", "O-1", 100)], { window: WINDOW });
    assert.equal(differenceOf(byOriginal, "O-1").category, "linked-pair-counted-once");
});

test("every v2024-only cause the diagnostics can produce has a category", () => {
    const causes = ["deferred", "deferred-released"].flatMap((s) => ["maturity-after-window", "maturity-inside-window", "maturity-before-window", "no-maturity-date"].map((m) => `${s}:${m}`))
        .concat(["released:deferred-original-outside-window", "released:deferred-original-in-window", "released:no-deferral-link", "posted-outside-requested-window"]);
    for (const cause of causes) assert.ok(V2024_ONLY_CATEGORIES[cause], cause);
    assert.ok(Object.isFrozen(V2024_ONLY_CATEGORIES));
});

// ---- order differences over a range of windows ----------------------------------------------------------

const rangeFixture = () => [
    { ...DAY1, v0Events: { ShipmentEventList: [shipment("O-EDGE", 9)] }, transactions: [
        tx("T-M0", "O-MAT0", 30, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-02T06:00:00Z") }),
        tx("T-M1", "O-MAT1", 30, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-01T06:00:00Z") }),
        tx("T-MG", "O-GAP", 30, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-01T18:29:59Z") }),
    ] },
    { ...DAY2, v0Events: { ShipmentEventList: [shipment("O-MAT0", 30), shipment("O-MAT1", 30), shipment("O-GAP", 30),
        shipment("O-PEND", 40), shipment("O-PAST", 40), shipment("O-ONCE", 100), shipment("O-CONF", 10), shipment("O-V0", 12),
        shipment("O-TYPE", 80), shipment("O-KIND", 80), shipment("O-CUR", 10), shipment("O-SIGN", 10), shipment("O-UNX", 10)],
    RefundEventList: [refund("O-KIND", -15)] }, transactions: [
        tx("T-PEND1", "O-PEND", 40, { posted: "2026-11-02T05:00:00Z" }), tx("T-PEND2", "O-PEND", 5, { status: "DEFERRED", contexts: deferral("2026-11-20T00:00:00Z"), posted: "2026-11-02T05:00:00Z" }),
        tx("T-PAST1", "O-PAST", 40, { posted: "2026-11-02T05:00:00Z" }), tx("T-PAST2", "O-PAST", 5, { status: "DEFERRED", contexts: deferral("2026-11-02T00:00:00Z"), posted: "2026-11-02T05:00:00Z" }),
        tx("T-ONLYP", "O-ONLYP", 5, { status: "DEFERRED", contexts: deferral("2026-11-20T00:00:00Z"), posted: "2026-11-02T05:00:00Z" }),
        tx("T-ONCE-D", "O-ONCE", 100, { status: "DEFERRED_RELEASED", posted: "2026-11-02T05:00:00Z" }),
        tx("T-ONCE-R", "O-ONCE", 100, { links: [["DEFERRED_TRANSACTION_ID", "T-ONCE-D"]], posted: "2026-11-02T06:00:00Z" }),
        tx("T-CONF", "O-CONF", 10, { posted: "2026-11-02T05:00:00Z" }),
        tx("T-LATE", "O-LATE", 20, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-10T00:00:00Z"), posted: "2026-11-02T05:00:00Z" }),
        tx("T-SOLO", "O-SOLO", 20, { posted: "2026-11-02T05:00:00Z" }),
        tx("T-TYPE1", "O-TYPE", 80), tx("T-TYPE2", "O-TYPE", -15, { type: "Refund" }),
        tx("T-KIND", "O-KIND", 80), tx("T-CUR", "O-CUR", 10, { code: "USD" }), tx("T-SIGN", "O-SIGN", -10), tx("T-UNX", "O-UNX", 13),
    ] },
    { ...DAY3, v0Events: {}, transactions: [tx("T-CONF", "O-CONF", 11, { posted: "2026-11-02T05:00:00Z" }), tx("T-E3", "O-EDGE3", 3, { posted: "2026-11-03T05:00:00Z" })] },
];

test("over a range, each remaining difference is classified; range-edge and unexplained stay separate", () => {
    const range = reconcileRange(rangeFixture());
    const got = Object.fromEntries(range.orders.filter((o) => o.difference).map((o) => [o.orderId, [o.status, o.difference.category, o.difference.class]]));
    assert.deepEqual(got, {
        "O-EDGE": ["v0-only", "range-edge", "range-edge"],
        "O-PEND": ["match-released-only", "deferred-pending-at-range-end", "explained"],
        "O-PAST": ["match-released-only", "deferred-past-maturity", "unexplained"],
        "O-ONLYP": ["pending-deferred", "deferred-pending-at-range-end", "explained"],
        "O-ONCE": ["match-linked-once", "linked-pair-counted-once", "explained"],
        "O-CONF": ["conflict", "conflicting-repeat", "unexplained"],
        "O-V0": ["v0-only", "v0-only-in-range", "unexplained"],
        "O-LATE": ["v2024-only", "released-after-range", "range-edge"],
        "O-SOLO": ["v2024-only", "v2024-only-in-range", "unexplained"],
        "O-TYPE": ["differs", "v2024-type-not-in-v0", "unexplained"],
        "O-KIND": ["differs", "v0-kind-not-in-v2024", "unexplained"],
        "O-CUR": ["differs", "currency-mismatch", "unexplained"],
        "O-SIGN": ["differs", "sign-differs", "unexplained"],
        "O-UNX": ["differs", "unexplained", "unexplained"],
        "O-EDGE3": ["v2024-only", "range-edge", "range-edge"],
    });
    assert.deepEqual([range.orders.find((o) => o.orderId === "O-TYPE").difference.transactionType, range.orders.find((o) => o.orderId === "O-KIND").difference.v0Kind], ["Refund", "refund"]);
    const d = range.summary.differences;
    assert.deepEqual(d.byClass, { explained: 3, "needs-range": 0, "range-edge": 3, unexplained: 9 });
    assert.equal(d.orders, range.orders.filter((o) => o.status !== "match").length);
    assert.deepEqual([sum(d.byClass), sum(d.byCategory)], [d.orders, d.orders]);
    assert.equal(range.summary.transactions.conserved, true);
    const redacted = JSON.stringify(redactRange(range, "salt"));
    for (const raw of ["O-SOLO", "O-UNX", "T-UNX"]) assert.equal(redacted.includes(raw), false, raw);
});

test("over a range, v2024-only orders resolved later carry where the deferral matured against where v0 shows them", () => {
    const range = reconcileRange(rangeFixture());
    const maturity = Object.fromEntries(range.orders.filter((o) => ["O-MAT0", "O-MAT1", "O-GAP"].includes(o.orderId)).map((o) => [o.orderId, [o.status, o.maturity]]));
    assert.deepEqual(maturity, {
        "O-MAT0": ["match", "v0-0-days-after-maturity-window"],
        "O-MAT1": ["match", "v0-1-days-after-maturity-window"],
        "O-GAP": ["match", "between-windows"],
    });
    assert.deepEqual(range.summary.v2024OnlyResolvedAcrossWindows.byMaturity, { "v0-0-days-after-maturity-window": 1, "v0-1-days-after-maturity-window": 1, "between-windows": 1 });

    // Without window bounds nothing is placed and a pending deferral is not called explained.
    const unbounded = reconcileRange(rangeFixture().map(({ reportDate, v0Events, transactions }) => ({ reportDate, v0Events, transactions })));
    assert.deepEqual(unbounded.summary.v2024OnlyResolvedAcrossWindows.byMaturity, { "no-window-bounds": 3 });
    const pend = unbounded.orders.find((o) => o.orderId === "O-PEND").difference;
    assert.deepEqual([pend.category, pend.class], ["deferred-pending-no-window-bounds", "needs-range"]);
    assert.equal(unbounded.orders.find((o) => o.orderId === "O-LATE").difference.category, "v2024-only-in-range");
    // Statuses do not depend on the bounds.
    assert.deepEqual(unbounded.orders.map((o) => [o.orderId, o.status]), reconcileRange(rangeFixture()).orders.map((o) => [o.orderId, o.status]));
});
