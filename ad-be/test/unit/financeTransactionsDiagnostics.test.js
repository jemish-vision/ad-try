const { test } = require("node:test");
const assert = require("node:assert/strict");
const { compareWindow, reconcileRange, redactRange, NON_ORDER_BUCKETS, CANDIDATE_MAPPINGS, withCandidate, nonOrderMapProblems } = require("../../api-server/services/financeTransactions.service");

// Synthetic data only. One India report date: the writer's window for 2026-11-01 in Asia/Kolkata.
const WINDOW = { postedAfter: "2026-10-31T18:30:00Z", postedBefore: "2026-11-01T18:29:59Z" };
const money = (amount, code = "INR") => ({ CurrencyAmount: amount, CurrencyCode: code });
const cur = (amount, code = "INR") => ({ currencyAmount: amount, currencyCode: code });
const shipment = (orderId, amount) => ({ AmazonOrderId: orderId, ShipmentItemList: [{ ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: money(amount) }] }] });
const tx = (id, orderId, amount, { status = "RELEASED", type = "Shipment", posted = "2026-11-01T10:00:00Z", links = [], contexts, code = "INR" } = {}) => ({
    transactionId: id, transactionType: type, transactionStatus: status, postedDate: posted, totalAmount: cur(amount, code),
    relatedIdentifiers: [...(orderId ? [{ relatedIdentifierName: "ORDER_ID", relatedIdentifierValue: orderId }] : []),
        ...links.map(([name, value]) => ({ relatedIdentifierName: name, relatedIdentifierValue: value }))],
    ...(contexts ? { contexts } : {}) });
const deferral = (maturityDate, reason = "DD7") => [{ contextType: "DeferredContext", deferralReason: reason, maturityDate }];

test("v2024-only orders are broken down by status, type, posting window position, maturity and cause; output only", () => {
    const v0 = { ShipmentEventList: [shipment("O-KEEP", 10)] };
    const transactions = [
        tx("T0", "O-KEEP", 10),
        tx("T1", "O-D", 20, { status: "DEFERRED", contexts: deferral("2026-11-08T00:00:00Z") }),
        tx("T2", "O-DR", 30, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-05T00:00:00Z") }),
        tx("T3", "O-DR2", 40, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-01T12:00:00Z", "B2B") }),
        tx("T4", "O-R", 50, { links: [["DEFERRED_TRANSACTION_ID", "TX-OLD"]] }),
        tx("T5", "O-R2", 60),
        tx("T6", "O-OUT", 70, { posted: "2026-11-01T18:29:59Z" }), // postedBefore itself is outside
        tx("T7", "O-DR", 5, { type: "Refund", status: "DEFERRED_RELEASED", posted: "2026-11-01T11:00:00Z" }),
    ];
    const result = compareWindow(v0, transactions, { window: WINDOW });
    const d = result.v2024OnlyDiagnostics;
    assert.equal(result.summary.v2024Only, 6);
    assert.deepEqual([d.orders, d.transactions], [6, 7]);
    assert.deepEqual(d.ordersByStatusSet, { DEFERRED: 1, DEFERRED_RELEASED: 2, RELEASED: 3 });
    assert.deepEqual(d.byStatus, { DEFERRED: 1, DEFERRED_RELEASED: 3, RELEASED: 3 });
    assert.deepEqual(d.byType, { Shipment: 6, Refund: 1 });
    assert.deepEqual(d.byPostedPosition, { inside: 6, after: 1 });
    assert.deepEqual(d.byMaturityPosition, { after: 2, inside: 1, none: 4 });
    assert.deepEqual(d.byDeferralReason, { DD7: 2, B2B: 1, none: 4 });
    assert.deepEqual(d.byCause, {
        "deferred:maturity-after-window": 1,
        "deferred-released:maturity-after-window": 1,
        "deferred-released:no-maturity-date": 1,
        "deferred-released:maturity-inside-window": 1,
        "released:deferred-original-outside-window": 1,
        "released:no-deferral-link": 1,
        "posted-outside-requested-window": 1,
    });
    const order = result.orders.find((o) => o.orderId === "O-R");
    assert.deepEqual(order.v2024Diagnostics, [{ status: "RELEASED", type: "Shipment", posted: "inside", maturity: "none", deferralReason: null,
        deferredOriginal: "outside-window", release: null, cause: "released:deferred-original-outside-window" }]);
    assert.equal(result.orders.find((o) => o.orderId === "O-KEEP").v2024Diagnostics, undefined, "only v2024-only orders are diagnosed");
    assert.ok(!JSON.stringify(d).includes("TX-OLD") && !JSON.stringify(order.v2024Diagnostics).includes("T4"), "no identifiers in diagnostics");

    // Output only: the same window without diagnostics has the same summary and order statuses.
    const plain = compareWindow(v0, transactions);
    assert.deepEqual(result.summary, plain.summary);
    assert.deepEqual(result.orders.map((o) => o.status), plain.orders.map((o) => o.status));
    assert.equal(result.summary.passed, false);
    assert.deepEqual(plain.v2024OnlyDiagnostics.byCause, { "window-not-given": 7 });
});

test("the same transaction ID twice in one window fails it, even when the doubled total matches v0", () => {
    const v0 = { ShipmentEventList: [shipment("O-1", 20)] };
    const doubled = compareWindow(v0, [tx("T1", "O-1", 10, { status: "DEFERRED_RELEASED" }), tx("T1", "O-1", 10, { status: "DEFERRED_RELEASED" })]);
    assert.equal(doubled.orders[0].status, "match");
    assert.deepEqual([doubled.summary.v2024DuplicateTransactionIds, doubled.summary.passed], [1, false]);
    const distinct = compareWindow(v0, [tx("T1", "O-1", 10), tx("T2", "O-1", 10)]);
    assert.deepEqual([distinct.summary.v2024DuplicateTransactionIds, distinct.summary.passed], [0, true], JSON.stringify(distinct.summary));
});

test("a release and its deferred original in the same window do not pass on their sum, whichever side names the other", () => {
    const v0 = { ShipmentEventList: [shipment("O-1", 200)] };
    const original = tx("TD", "O-1", 100, { status: "DEFERRED_RELEASED" });
    const namedByRelease = compareWindow(v0, [original, tx("TR", "O-1", 100, { links: [["DEFERRED_TRANSACTION_ID", "TD"]] })]);
    assert.deepEqual([namedByRelease.orders[0].status, namedByRelease.summary.linkedDeferralPairs, namedByRelease.summary.passed], ["linked-deferral-pair", 1, false]);
    const namedByOriginal = compareWindow(v0, [tx("TD", "O-1", 100, { status: "DEFERRED_RELEASED", links: [["RELEASE_TRANSACTION_ID", "TR"]] }), tx("TR", "O-1", 100)]);
    assert.equal(namedByOriginal.orders[0].status, "linked-deferral-pair");
    const unlinked = compareWindow(v0, [original, tx("TR", "O-1", 100)]);
    assert.deepEqual([unlinked.orders[0].status, unlinked.summary.passed], ["match", true]);
    // A link to a transaction outside the window is not a pair here.
    const outside = compareWindow({ ShipmentEventList: [shipment("O-1", 100)] }, [tx("TR", "O-1", 100, { links: [["DEFERRED_TRANSACTION_ID", "TX-ELSEWHERE"]] })]);
    assert.deepEqual([outside.orders[0].status, outside.summary.passed], ["match", true]);
});

test("range reconciliation counts a transaction once across windows and explains v2024-only orders by window shift", () => {
    const days = [
        { reportDate: "2026-11-01", v0Events: { ShipmentEventList: [shipment("O-B", 50)] }, transactions: [
            tx("TA", "O-A", 30, { status: "DEFERRED_RELEASED", contexts: deferral("2026-11-02T00:00:00Z") }),
            tx("TB", "O-B", 50),
            tx("TC", "O-C", 70, { status: "DEFERRED" }),
            tx("TX-E", "O-E", 15, { status: "DEFERRED" }),
            tx("TX-G", "O-G", 10),
        ] },
        { reportDate: "2026-11-02", v0Events: { ShipmentEventList: [shipment("O-A", 30), shipment("O-E", 15), shipment("O-F", 6), shipment("O-G", 10)] }, transactions: [
            tx("TX-E", "O-E", 15, { status: "DEFERRED_RELEASED" }), // the same transaction, released, seen again
            tx("TF", "O-F", 5),
            tx("TX-G", "O-G", 11), // the same ID with another amount
        ] },
        { reportDate: "2026-11-03", v0Events: { ShipmentEventList: [shipment("O-H", 100), shipment("O-I", 40)] }, transactions: [
            tx("TH-D", "O-H", 100, { status: "DEFERRED_RELEASED" }),
            tx("TH-R", "O-H", 100, { links: [["DEFERRED_TRANSACTION_ID", "TH-D"]] }),
            tx("TI1", "O-I", 40),
            tx("TI2", "O-I", 25, { status: "DEFERRED" }),
        ] },
    ];
    const range = reconcileRange(days);
    const status = Object.fromEntries(range.orders.map((o) => [o.orderId, o.status]));
    assert.deepEqual(status, { "O-B": "match", "O-A": "match", "O-E": "match", "O-F": "differs", "O-G": "conflict", "O-H": "match-linked-once", "O-I": "match-released-only", "O-C": "pending-deferred" });
    const e = range.orders.find((o) => o.orderId === "O-E");
    assert.deepEqual([e.v2024Net.asIs, e.v2024Days, e.v2024Statuses, e.v2024OnlyInWindows, e.shiftDays], [{ INR: 15 }, ["2026-11-01", "2026-11-02"], ["DEFERRED", "DEFERRED_RELEASED"], ["2026-11-01"], 1],
        "seen as DEFERRED and then released: counted once, not 30, not 0");
    assert.deepEqual(range.orders.find((o) => o.orderId === "O-A").shiftDays, 1);
    assert.deepEqual(range.summary.transactions, { seen: 12, unique: 10, duplicatesCollapsed: 2, conflicts: 1, withoutId: 0, assigned: 10, conserved: true });
    assert.deepEqual(range.summary.v2024OnlyResolvedAcrossWindows, { orders: 2, byStatusSet: { DEFERRED_RELEASED: 1, "DEFERRED+DEFERRED_RELEASED": 1 }, byShiftDays: { 1: 2 },
        byMaturity: { "no-window-bounds": 1, "no-maturity-date": 1 } });
    assert.equal(range.summary.unresolvedAtRangeEdge, 2, "O-C and O-G touch the range edge: widen the range before concluding");

    // Per window, the same data shows O-A as v2024-only on day 1 and v0-only on day 2.
    assert.equal(compareWindow(days[0].v0Events, days[0].transactions).orders.find((o) => o.orderId === "O-A").status, "v2024-only");
    assert.equal(compareWindow(days[1].v0Events, days[1].transactions).orders.find((o) => o.orderId === "O-A").status, "v0-only");

    // Transactions without an ID cannot be deduplicated: both are counted and reported.
    const noId = reconcileRange([{ reportDate: "2026-11-01", v0Events: { ShipmentEventList: [shipment("O-1", 10)] }, transactions: [tx(undefined, "O-1", 10), tx(undefined, "O-1", 10)] }]);
    assert.deepEqual([noId.orders[0].status, noId.summary.transactions.withoutId, noId.summary.transactions.conserved], ["differs", 2, true]);

    const redacted = JSON.stringify(redactRange(range, "salt"));
    for (const raw of ["O-A", "O-E", "O-H"]) assert.equal(redacted.includes(`"${raw}"`), false, raw);
});

// ---- ProductAdsPayment as a candidate for the v0 advertising bucket --------------------------

const adsV0 = { ProductAdsPaymentEventList: [
    { postedDate: "2026-11-01T06:00:00Z", transactionType: "Charge", invoiceId: "INV-T1", baseValue: money(-10, "USD"), taxValue: money(-1.8, "USD"), transactionValue: money(-11.8, "USD") },
    { postedDate: "2026-11-01T07:00:00Z", transactionType: "Charge", invoiceId: "INV-T2", baseValue: money(-20, "USD"), taxValue: money(0, "USD"), transactionValue: money(-20, "USD") },
] };
const ads = (id, invoice, amount, { posted = "2026-11-01T06:00:00Z", code = "USD", status = "RELEASED" } = {}) =>
    tx(id, null, amount, { type: "ProductAdsPayment", status, posted, code, links: invoice ? [["INVOICE_ID", invoice]] : [] });
const adsOk = () => [ads("A1", "INV-T1", -11.8), ads("A2", "INV-T2", -20, { posted: "2026-11-01T07:00:00Z" })];
const candidateMap = withCandidate(NON_ORDER_BUCKETS, "advertising");
const bucket = (result) => result.nonOrder.buckets.find((b) => b.bucket === "advertising");

test("ProductAdsPayment is off by default and, when enabled as a candidate, accepted only with matching counts, signs, amounts, currencies and dates", () => {
    const off = compareWindow(adsV0, adsOk());
    assert.deepEqual([off.summary.nonOrderBucketsFailing, off.summary.v2024UnexplainedNonOrderTypes, off.summary.candidateMappings], [["advertising:unmapped"], ["ProductAdsPayment"], []]);
    assert.equal(NON_ORDER_BUCKETS.advertising.v2024Types.length, 0, "the default map stays empty");
    assert.deepEqual(CANDIDATE_MAPPINGS.advertising.v2024Types, ["ProductAdsPayment"]);

    const on = compareWindow(adsV0, adsOk(), { nonOrderMap: candidateMap });
    assert.equal(on.summary.passed, true, JSON.stringify(on.summary));
    assert.deepEqual(on.summary.candidateMappings, ["advertising:ProductAdsPayment:accepted"]);
    const v = bucket(on).candidateVerification;
    assert.deepEqual([v.accepted, v.counts, v.signs, v.currencies, v.dates], [true, { v0: 2, v2024: 2, paired: 2, unpairedV0: 0, unpairedV2024: 0 },
        { v0: { "-1": 2 }, v2024: { "-1": 2 }, mismatches: 0 }, { v0: ["USD"], v2024: ["USD"], mismatches: 0 }, { mismatches: 0, maxDifferenceSeconds: 0 }]);
    assert.ok(!JSON.stringify(v).includes("INV-T"), "no invoice IDs in the report");
    // Dates are compared to the second.
    assert.equal(compareWindow(adsV0, [ads("A1", "INV-T1", -11.8, { posted: "2026-11-01T06:00:00.400Z" }), adsOk()[1]], { nonOrderMap: candidateMap }).summary.passed, true);

    const rejected = (transactions, events = adsV0) => compareWindow(events, transactions, { nonOrderMap: candidateMap });
    // Same amounts as a multiset (the plain bucket check matches), but on the wrong invoices.
    const swapped = rejected([ads("A1", "INV-T2", -11.8), ads("A2", "INV-T1", -20, { posted: "2026-11-01T07:00:00Z" })]);
    assert.deepEqual([bucket(swapped).status, swapped.summary.passed, swapped.summary.candidateMappings], ["candidate-rejected", false, ["advertising:ProductAdsPayment:rejected"]]);
    assert.ok(bucket(swapped).candidateVerification.failures.includes("2 pair(s) with a different amount"));
    const late = rejected([ads("A1", "INV-T1", -11.8, { posted: "2026-11-01T07:00:00Z" }), ads("A2", "INV-T2", -20, { posted: "2026-11-01T07:00:00Z" })]);
    assert.deepEqual([bucket(late).status, bucket(late).candidateVerification.dates], ["candidate-rejected", { mismatches: 1, maxDifferenceSeconds: 3600 }]);
    const noInvoice = rejected([ads("A1", null, -11.8), adsOk()[1]]);
    assert.equal(bucket(noInvoice).status, "candidate-rejected");
    assert.ok(bucket(noInvoice).candidateVerification.failures.includes("without exactly one invoice ID: v0 0, v2024 1"));
    const repeatedInvoice = rejected(adsOk(), { ProductAdsPaymentEventList: [adsV0.ProductAdsPaymentEventList[0], { ...adsV0.ProductAdsPaymentEventList[1], invoiceId: "INV-T1" }] });
    assert.equal(bucket(repeatedInvoice).status, "candidate-rejected");
    // Sign, currency and count failures already fail the plain comparison; the verification names them too.
    const flipped = rejected([ads("A1", "INV-T1", 11.8), ads("A2", "INV-T2", 20, { posted: "2026-11-01T07:00:00Z" })]);
    assert.deepEqual([bucket(flipped).status, bucket(flipped).candidateVerification.signs.mismatches, flipped.summary.passed], ["amount-differs", 2, false]);
    const euro = rejected([ads("A1", "INV-T1", -11.8, { code: "EUR" }), ads("A2", "INV-T2", -20, { code: "EUR", posted: "2026-11-01T07:00:00Z" })]);
    assert.deepEqual([bucket(euro).status, bucket(euro).candidateVerification.currencies.mismatches], ["currency-differs", 2]);
    const extra = rejected([...adsOk(), ads("A3", "INV-T3", 0)]);
    assert.deepEqual([bucket(extra).status, bucket(extra).candidateVerification.failures[0]], ["coverage-unresolved", "event counts differ: v0 2, v2024 3"]);
    // A DEFERRED ads transaction does not count toward the candidate (applicable statuses only).
    const deferred = rejected([adsOk()[0], ads("A2", "INV-T2", -20, { posted: "2026-11-01T07:00:00Z", status: "DEFERRED" })]);
    assert.deepEqual([bucket(deferred).status, bucket(deferred).candidateVerification.counts.v2024], ["coverage-unresolved", 1]);
});

test("only the advertising bucket can be a candidate, and candidate must be a boolean", () => {
    assert.deepEqual(nonOrderMapProblems({ safet: { v2024Types: ["X"], candidate: true } }), ["safet cannot be a candidate: only advertising has a candidate verification"]);
    assert.deepEqual(nonOrderMapProblems({ advertising: { v2024Types: ["ProductAdsPayment"], candidate: "yes" } }), ["advertising.candidate must be true or false"]);
    assert.deepEqual(nonOrderMapProblems(candidateMap), []);
    assert.throws(() => compareWindow(adsV0, adsOk(), { nonOrderMap: { ...NON_ORDER_BUCKETS, safet: { ...NON_ORDER_BUCKETS.safet, candidate: true } } }), /safet cannot be a candidate/);
    assert.throws(() => withCandidate(NON_ORDER_BUCKETS, "adjustments"), /No candidate mapping/);
});

test("adjustments are listed by AdjustmentType and stay unresolved (and failing) without a reviewed map", () => {
    const v0 = { AdjustmentEventList: [
        { AdjustmentType: "ReserveDebit", AdjustmentAmount: money(-42, "USD") },
        { AdjustmentType: "ReserveCredit", AdjustmentAmount: money(42, "USD") },
        { AdjustmentType: "PostageRefund", AdjustmentAmount: money(5, "USD") },
    ] };
    const v2024 = [tx("J1", null, 42, { type: "Adjustment", code: "USD" }), tx("J2", null, -42, { type: "Adjustment", code: "USD" }), tx("J3", null, 5, { type: "Adjustment", code: "USD" })];
    const result = compareWindow(v0, v2024);
    assert.equal(result.summary.passed, false);
    assert.deepEqual(result.summary.nonOrderBucketsFailing, ["adjustments:unmapped"]);
    assert.deepEqual(result.summary.unresolvedAdjustmentTypes, ["PostageRefund", "ReserveCredit", "ReserveDebit"]);
    assert.deepEqual(result.nonOrder.adjustmentClassification.find((a) => a.adjustmentType === "ReserveDebit"), { adjustmentType: "ReserveDebit", events: 1, invalid: 0,
        net: { USD: -42 }, sameAmountV2024: { Adjustment: 1 }, classification: "unresolved", reason: "Amazon documents no 2024-06-19 transaction type for this AdjustmentType" });
    const reviewed = compareWindow(v0, v2024, { nonOrderMap: { ...NON_ORDER_BUCKETS, adjustments: { ...NON_ORDER_BUCKETS.adjustments, v2024Types: ["Adjustment"] } } });
    assert.deepEqual([reviewed.summary.passed, reviewed.summary.unresolvedAdjustmentTypes], [true, []]);
    assert.equal(reviewed.nonOrder.adjustmentClassification[0].classification, "covered-by-reviewed-map");
    const wrong = compareWindow(v0, v2024.slice(0, 2), { nonOrderMap: { ...NON_ORDER_BUCKETS, adjustments: { ...NON_ORDER_BUCKETS.adjustments, v2024Types: ["Adjustment"] } } });
    assert.deepEqual([wrong.summary.passed, wrong.nonOrder.adjustmentClassification[0].reason], [false, "adjustments bucket is coverage-unresolved"]);
});
