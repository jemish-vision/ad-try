"use strict";

/**
 * Finances 2024-06-19 listTransactions: read and normalize, plus a read-only comparison
 * against the Finance v0 events the production writer (transactions.controller.js) uses today.
 *
 * Nothing here writes to the transactions collection. The production writer stays on v0 until
 * the comparison shows matching order totals, stable item identity and a SAFE-T source
 * (see the migration plan, SP-02).
 *
 * Amounts: a value Amazon did not send, or sent malformed (false, "", " 42", "1e3", ...), stays null; it is never
 * turned into 0. Both APIs go through the same strict parser (parseAmount) and need a three-letter currency code.
 *
 * Diagnostics never change pass/fail: v2024OnlyDiagnostics (per window), nonOrder.adjustmentClassification, and
 * reconcileRange (coverage over several windows). Checks added with them only make a window stricter: a repeated
 * transaction ID, and a release with its deferred original in the same window ("linked-deferral-pair").
 * The v2024 -> v0 writer adapter lives in financeV2024Adapter.service.js.
 */

const MAX_PAGES = 10_000;
// Amounts are compared to the cent: rounded to two decimals, then equal. A one-cent difference is a difference.
const cents = (value) => Math.round(Number(value) * 100);
const sameCents = (a, b) => cents(a) === cents(b);

/**
 * The one amount parser for both APIs. Accepts a finite JS number, or a plain decimal string ("-12", "100.10").
 * Everything else (booleans, arrays, "", " 42", "1e3", "0x10", ...) is invalid: null, never 0.
 */
const AMOUNT_TEXT = /^-?\d+(\.\d+)?$/;
function parseAmount(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== "string" || !AMOUNT_TEXT.test(raw)) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}
/** ISO 4217 style: exactly three upper-case letters. */
const isCurrencyCode = (code) => typeof code === "string" && /^[A-Z]{3}$/.test(code);

/**
 * A 2024-06-19 money object ({ currencyAmount, currencyCode }). "missing" = absent or null; "invalid" = present
 * but malformed. A problem amount is null; a problem currency code is null.
 */
function readMoney(currency) {
    if (currency === undefined || currency === null) return { amount: null, currencyCode: null, amountProblem: "missing", currencyProblem: "missing" };
    if (typeof currency !== "object" || Array.isArray(currency)) return { amount: null, currencyCode: null, amountProblem: "invalid", currencyProblem: "invalid" };
    const raw = currency.currencyAmount;
    const amount = raw === undefined || raw === null ? null : parseAmount(raw);
    const amountProblem = raw === undefined || raw === null ? "missing" : amount === null ? "invalid" : null;
    const code = currency.currencyCode;
    const currencyProblem = code === undefined || code === null || code === "" ? "missing" : isCurrencyCode(code) ? null : "invalid";
    return { amount, currencyCode: currencyProblem ? null : code, amountProblem, currencyProblem };
}
const round2 = (value) => (value === null ? null : Math.round(value * 100) / 100);

/** @returns every transaction for the window; throws on a repeated or runaway nextToken. */
async function fetchTransactions({ request, endpoint, accessToken, meta, postedAfter, postedBefore, marketplaceId, relatedIdentifier }) {
    const transactions = [];
    const seen = new Set();
    let nextToken = null;
    let pages = 0;
    do {
        if (++pages > MAX_PAGES) throw new Error("listTransactions pagination exceeded its safety limit; the result is incomplete");
        const params = new URLSearchParams();
        if (postedAfter) params.set("postedAfter", postedAfter);
        if (postedBefore) params.set("postedBefore", postedBefore);
        if (marketplaceId) params.set("marketplaceId", marketplaceId);
        if (relatedIdentifier) {
            params.set("relatedIdentifierName", relatedIdentifier.name);
            params.set("relatedIdentifierValue", relatedIdentifier.value);
        }
        // Amazon requires the same arguments with the token.
        if (nextToken) params.set("nextToken", nextToken);
        const response = await request({
            method: "GET",
            url: `${endpoint}/finances/2024-06-19/transactions?${params.toString()}`,
            headers: { "x-amz-access-token": accessToken, "Content-Type": "application/json" },
            meta,
        });
        const payload = response?.data?.payload;
        if (!payload || !Array.isArray(payload.transactions)) throw new Error("listTransactions returned no transactions array");
        transactions.push(...payload.transactions);
        nextToken = payload.nextToken || null;
        if (nextToken) {
            if (seen.has(nextToken)) throw new Error("listTransactions returned a repeated nextToken; the result is incomplete");
            seen.add(nextToken);
        }
    } while (nextToken);
    return transactions;
}

/** Breakdowns as flat paths: "ProductCharges/Principal" -> amount. Keeps every level. */
function flattenBreakdowns(breakdowns, prefix = "") {
    const flat = [];
    for (const breakdown of breakdowns || []) {
        const path = prefix ? `${prefix}/${breakdown.breakdownType}` : String(breakdown.breakdownType);
        const { amount, currencyCode, amountProblem, currencyProblem } = readMoney(breakdown.breakdownAmount);
        flat.push({ path, amount, currencyCode, amountProblem, currencyProblem, leaf: !breakdown.breakdowns?.length });
        flat.push(...flattenBreakdowns(breakdown.breakdowns, path));
    }
    return flat;
}

function identifiers(list, nameKey, valueKey) {
    const result = {};
    for (const entry of list || []) {
        const name = entry?.[nameKey];
        if (!name) continue;
        (result[name] ||= []).push(String(entry[valueKey]));
    }
    return result;
}

const parseDate = (value) => (value ? new Date(value) : null);

/**
 * The DeferredContext of a transaction (or of one of its items): the deferral policy (B2B, DD7, ...) and the
 * maturity (release) date. Only a context typed DeferredContext, or one carrying its fields, counts.
 */
function deferredContextOf(tx) {
    const contexts = [...(Array.isArray(tx.contexts) ? tx.contexts : []), ...(tx.items || []).flatMap((item) => (Array.isArray(item?.contexts) ? item.contexts : []))];
    const context = contexts.find((c) => c && typeof c === "object"
        && (c.contextType === "DeferredContext" || "maturityDate" in c || "deferralReason" in c));
    return context ? { reason: context.deferralReason || null, maturityDate: parseDate(context.maturityDate) } : null;
}

function normalizeTransaction(tx) {
    const relatedIds = identifiers(tx.relatedIdentifiers, "relatedIdentifierName", "relatedIdentifierValue");
    const total = readMoney(tx.totalAmount);
    return {
        // The other half of a deferral: a release names its deferred original, a deferred record its release.
        deferredTransactionIds: relatedIds.DEFERRED_TRANSACTION_ID || [],
        releaseTransactionIds: relatedIds.RELEASE_TRANSACTION_ID || [],
        deferral: deferredContextOf(tx),
        marketplaceName: tx.marketplaceDetails?.marketplaceName || null,
        transactionId: tx.transactionId || null,
        transactionType: tx.transactionType || null,
        transactionStatus: tx.transactionStatus || null,
        description: tx.description || null,
        postedDate: tx.postedDate ? new Date(tx.postedDate) : null,
        marketplaceId: tx.marketplaceDetails?.marketplaceId || tx.sellingPartnerMetadata?.marketplaceId || null,
        currencyCode: total.currencyCode,
        totalAmount: total.amount,
        amountProblem: total.amountProblem,
        currencyProblem: total.currencyProblem,
        relatedIds,
        orderId: relatedIds.ORDER_ID?.[0] || null,
        breakdowns: flattenBreakdowns(tx.breakdowns),
        items: (tx.items || []).map((item) => {
            const product = (item.contexts || []).find((context) => context?.contextType === "ProductContext") || {};
            const itemTotal = readMoney(item.totalAmount);
            return {
                description: item.description || null,
                totalAmount: itemTotal.amount,
                currencyCode: itemTotal.currencyCode,
                ids: identifiers(item.relatedIdentifiers, "itemRelatedIdentifierName", "itemRelatedIdentifierValue"),
                sku: product.sku || null,
                asin: product.asin || null,
                quantityShipped: product.quantityShipped ?? null,
                fulfillmentNetwork: product.fulfillmentNetwork || null,
                breakdowns: flattenBreakdowns(item.breakdowns),
            };
        }),
    };
}

// ---------------------------------------------------------------- Finance v0 (current writer)

/**
 * A v0 money object is usable only with a CurrencyAmount that parseAmount accepts and a three-letter CurrencyCode.
 * "missing-*" = absent or null; "invalid-*" = present but malformed (false, [], " 42", "1e3", "usd", ...).
 */
function moneyProblem(money) {
    if (!money || typeof money !== "object" || Array.isArray(money)) return "missing";
    const raw = money.CurrencyAmount;
    if (raw === undefined || raw === null) return "missing-amount";
    if (parseAmount(raw) === null) return "invalid-amount";
    const code = money.CurrencyCode;
    if (code === undefined || code === null || code === "") return "missing-currency";
    if (!isCurrencyCode(code)) return "invalid-currency";
    return null;
}
/** Only for money that passed moneyProblem. */
const amountOf = (value) => parseAmount(value.CurrencyAmount);
/** currency -> amount  =>  currency -> integer cents (one event's amount for the event-level coverage check). */
const centsMap = (map) => Object.fromEntries(Object.entries(map).map(([code, amount]) => [code, cents(amount)]));

/**
 * Adds every money value in `list[key]` into `bucket` (currency -> amount). A money object that is present
 * but unusable is recorded in `issues` (never counted as 0). An absent money object is not an error here:
 * order-level lists carry only the charge types that apply.
 */
function addMoney(bucket, list, key, issues, where) {
    for (const entry of list || []) {
        const money = entry?.[key];
        if (money === undefined || money === null) continue;
        const problem = moneyProblem(money);
        if (problem) { issues?.push({ where, field: key, problem }); continue; }
        bucket[money.CurrencyCode] = (bucket[money.CurrencyCode] || 0) + amountOf(money);
    }
}

/** Net of one Shipment or Refund event per currency: charges, fees, promotions and withheld tax. */
function shipmentNet(event, adjusted, issues) {
    const net = {};
    const where = `${adjusted ? "RefundEventList" : "ShipmentEventList"}:${event.AmazonOrderId || "?"}`;
    for (const item of (adjusted ? event.ShipmentItemAdjustmentList : event.ShipmentItemList) || []) {
        addMoney(net, adjusted ? item.ItemChargeAdjustmentList : item.ItemChargeList, "ChargeAmount", issues, where);
        addMoney(net, adjusted ? item.ItemFeeAdjustmentList : item.ItemFeeList, "FeeAmount", issues, where);
        addMoney(net, adjusted ? item.PromotionAdjustmentList : item.PromotionList, "PromotionAmount", issues, where);
        for (const withheld of item.ItemTaxWithheldList || []) addMoney(net, withheld.TaxesWithheld, "ChargeAmount", issues, where);
    }
    addMoney(net, adjusted ? event.OrderChargeAdjustmentList : event.OrderChargeList, "ChargeAmount", issues, where);
    addMoney(net, adjusted ? event.ShipmentFeeAdjustmentList : event.ShipmentFeeList, "FeeAmount", issues, where);
    addMoney(net, adjusted ? event.OrderFeeAdjustmentList : event.OrderFeeList, "FeeAmount", issues, where);
    addMoney(net, event.DirectPaymentList, "DirectPaymentAmount", issues, where);
    return net;
}

const mergeInto = (target, source) => {
    for (const [code, amount] of Object.entries(source)) target[code] = (target[code] || 0) + amount;
    return target;
};

const V0_HANDLED = ["ShipmentEventList", "RefundEventList", "ServiceFeeEventList", "ProductAdsPaymentEventList",
    "AdjustmentEventList", "SAFETReimbursementEventList"];

/** Per-order and non-order totals (per currency) from the v0 FinancialEvents of one window. */
function summarizeV0(financialEvents) {
    const orders = new Map();
    const order = (orderId) => {
        if (!orders.has(orderId)) orders.set(orderId, { orderId, net: {}, kinds: {}, itemIds: new Set() });
        return orders.get(orderId);
    };
    const nonOrder = { serviceFees: {}, advertising: {}, adjustments: {}, safet: {} };
    // Per bucket: how many events, which currencies they carry (whether or not they net to zero), and each
    // usable event's own amount (currency -> cents), so coverage is checked event by event, not on the net alone.
    const nonOrderStats = Object.fromEntries(Object.keys(nonOrder).map((k) => [k, { events: 0, currencies: new Set(), eventAmounts: [] }]));
    const issues = [];
    const safetClaims = [];
    let events = 0;

    // One event that must carry its money in `key`: counted in its bucket even when the amount is unusable.
    const nonOrderEvent = (bucket, eventType, event, key) => {
        nonOrderStats[bucket].events++;
        const money = event?.[key];
        const problem = moneyProblem(money);
        if (problem) { issues.push({ where: eventType, field: key, problem }); return; }
        nonOrderStats[bucket].currencies.add(money.CurrencyCode);
        nonOrderStats[bucket].eventAmounts.push({ [money.CurrencyCode]: cents(amountOf(money)) });
        nonOrder[bucket][money.CurrencyCode] = (nonOrder[bucket][money.CurrencyCode] || 0) + amountOf(money);
    };

    for (const event of financialEvents.ShipmentEventList || []) {
        events++;
        const entry = order(event.AmazonOrderId);
        const net = shipmentNet(event, false, issues);
        mergeInto(entry.net, net);
        entry.kinds.shipment = mergeInto(entry.kinds.shipment || {}, net);
        for (const item of event.ShipmentItemList || []) if (item.OrderItemId) entry.itemIds.add(String(item.OrderItemId));
    }
    for (const event of financialEvents.RefundEventList || []) {
        events++;
        const entry = order(event.AmazonOrderId);
        const net = shipmentNet(event, true, issues);
        mergeInto(entry.net, net);
        entry.kinds.refund = mergeInto(entry.kinds.refund || {}, net);
    }
    for (const event of financialEvents.ServiceFeeEventList || []) {
        events++;
        const net = {};
        const fees = event.FeeList || [];
        addMoney(net, fees, "FeeAmount", issues, "ServiceFeeEventList");
        if (!fees.length) issues.push({ where: "ServiceFeeEventList", field: "FeeList", problem: "missing" });
        if (event.AmazonOrderId) {
            const entry = order(event.AmazonOrderId);
            mergeInto(entry.net, net);
            entry.kinds.serviceFee = mergeInto(entry.kinds.serviceFee || {}, net);
        } else {
            nonOrderStats.serviceFees.events++;
            for (const fee of fees) if (!moneyProblem(fee?.FeeAmount)) nonOrderStats.serviceFees.currencies.add(fee.FeeAmount.CurrencyCode);
            // One event = one entry: its FeeList summed per currency.
            nonOrderStats.serviceFees.eventAmounts.push(centsMap(net));
            mergeInto(nonOrder.serviceFees, net);
        }
    }
    // Only the event's total value is counted, never its parts too.
    // Each event is also kept on its own (invoice, date, amount) for the candidate verification, and each
    // adjustment with its AdjustmentType for the classification report.
    const adsEvents = [];
    const adjustmentEvents = [];
    const oneEvent = (event, key, dateKey) => {
        const problem = moneyProblem(event?.[key]);
        return { postedDate: parseDate(event?.[dateKey]), problem,
            amount: problem ? null : amountOf(event[key]), currencyCode: problem ? null : event[key].CurrencyCode };
    };
    for (const event of financialEvents.ProductAdsPaymentEventList || []) {
        events++;
        nonOrderEvent("advertising", "ProductAdsPaymentEventList", event, "transactionValue");
        adsEvents.push({ ...oneEvent(event, "transactionValue", "postedDate"), invoiceId: event?.invoiceId ? String(event.invoiceId) : null });
    }
    for (const event of financialEvents.AdjustmentEventList || []) {
        events++;
        nonOrderEvent("adjustments", "AdjustmentEventList", event, "AdjustmentAmount");
        adjustmentEvents.push({ ...oneEvent(event, "AdjustmentAmount", "PostedDate"), adjustmentType: event?.AdjustmentType || "UNKNOWN" });
    }
    for (const event of financialEvents.SAFETReimbursementEventList || []) {
        events++;
        nonOrderEvent("safet", "SAFETReimbursementEventList", event, "ReimbursedAmount");
        const usable = !moneyProblem(event.ReimbursedAmount);
        safetClaims.push({ claimId: event.SAFETClaimId ? String(event.SAFETClaimId) : null, amount: usable ? amountOf(event.ReimbursedAmount) : null,
            currencyCode: event.ReimbursedAmount?.CurrencyCode || null, postedDate: event.PostedDate || null, reasonCode: event.ReasonCode || null });
    }
    const otherEventTypes = Object.entries(financialEvents)
        .filter(([key, value]) => !V0_HANDLED.includes(key) && Array.isArray(value) && value.length)
        .map(([key, value]) => ({ eventType: key, count: value.length }));
    events += otherEventTypes.reduce((sum, entry) => sum + entry.count, 0);
    return { orders, nonOrder, nonOrderStats, issues, safetClaims, otherEventTypes, events, adsEvents, adjustmentEvents };
}

// ---------------------------------------------------------------- comparison

/** Every string value in an object, and the exact tokens inside free text. No substring matches. */
function exactTokens(value, out = new Set()) {
    if (value === null || value === undefined) return out;
    if (typeof value === "string" || typeof value === "number") {
        const text = String(value);
        out.add(text);
        for (const token of text.split(/[^A-Za-z0-9_-]+/)) if (token) out.add(token);
    } else if (Array.isArray(value)) value.forEach((entry) => exactTokens(entry, out));
    else if (typeof value === "object") Object.values(value).forEach((entry) => exactTokens(entry, out));
    return out;
}

const roundMap = (map) => Object.fromEntries(Object.entries(map).sort().map(([k, v]) => [k, round2(v)]));
const RELEASED = new Set(["RELEASED", "DEFERRED_RELEASED"]);

/**
 * v0 money that is not tied to an order, and the v2024 transactions that must account for it.
 * `v2024Types` lists the v2024 `transactionType` values for the bucket; `statuses` the transaction
 * statuses that count. Amazon's 2024-06-19 spec documents only `Shipment` as a transaction type, so
 * no non-order type is verified and every list starts empty: any v0 non-order money is then
 * "unmapped" and the gate stays closed. Fill a list only from Amazon's documentation or a reviewed
 * live sample, and pass it to compareWindow (or the script's --non-order-map).
 *
 * Coverage is checked event by event: each v0 event needs its own v2024 transaction with the same amount and
 * currency (order-independent). A matching net is not enough: +42 and -42 against one 0.00 transaction is
 * unresolved. Only a bucket with `aggregationEvidence` (a non-empty string citing the Amazon documentation or the
 * reviewed sample that shows Amazon aggregates these events) may have a different number of transactions than
 * events; it is then compared on per-currency net totals, to the cent.
 */
const NON_ORDER_BUCKETS = Object.freeze({
    serviceFees: { v0Source: "ServiceFeeEventList without AmazonOrderId (FeeAmount)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
    advertising: { v0Source: "ProductAdsPaymentEventList (transactionValue)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
    adjustments: { v0Source: "AdjustmentEventList (AdjustmentAmount)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
    safet: { v0Source: "SAFETReimbursementEventList (ReimbursedAmount)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
});

/**
 * Candidate mappings: seen in a live comparison, not documented by Amazon. Off unless a map entry sets
 * `candidate: true` (withCandidate below, or the script's --non-order-map). A candidate bucket is still compared
 * event by event, and its verification must also pass, or the bucket is "candidate-rejected".
 */
const CANDIDATE_MAPPINGS = Object.freeze({
    advertising: Object.freeze({ v2024Types: Object.freeze(["ProductAdsPayment"]), statuses: Object.freeze(["RELEASED", "DEFERRED_RELEASED"]), candidate: true }),
});
/** The given map with the candidate entry for `bucket` switched on. */
function withCandidate(map, bucket) {
    if (!CANDIDATE_MAPPINGS[bucket]) throw new Error(`No candidate mapping for ${bucket}`);
    return { ...map, [bucket]: { ...map[bucket], ...CANDIDATE_MAPPINGS[bucket], v2024Types: [...CANDIDATE_MAPPINGS[bucket].v2024Types],
        statuses: [...CANDIDATE_MAPPINGS[bucket].statuses] } };
}

const toSecond = (date) => (date && !Number.isNaN(date.getTime()) ? Math.floor(date.getTime() / 1000) : null);

/**
 * ProductAdsPayment against v0 ProductAdsPaymentEventList, pair by pair. The writer keys an ads row by its
 * invoice (adInvoiceId) and stores transactionValue with Amazon's sign, so each v0 event must pair with exactly
 * one v2024 transaction carrying the same INVOICE_ID, and each pair must agree on sign, amount to the cent,
 * currency and posted date to the second. Counts must agree too. Accepted only when nothing fails.
 * The output carries counts only: no invoice IDs.
 */
function verifyAdsCandidate(v0Events, transactions) {
    const failures = [];
    const v0Problems = v0Events.filter((e) => e.problem).length;
    const v2024Problems = transactions.filter((t) => t.amountProblem || t.currencyProblem).length;
    if (v0Problems) failures.push(`${v0Problems} v0 event(s) without a usable transactionValue`);
    if (v2024Problems) failures.push(`${v2024Problems} v2024 transaction(s) without a usable totalAmount`);
    if (v0Events.length !== transactions.length) failures.push(`event counts differ: v0 ${v0Events.length}, v2024 ${transactions.length}`);

    const v0ByInvoice = new Map();
    let v0WithoutInvoice = 0;
    let v0DuplicateInvoices = 0;
    for (const event of v0Events) {
        if (!event.invoiceId) v0WithoutInvoice++;
        else if (v0ByInvoice.has(event.invoiceId)) v0DuplicateInvoices++;
        else v0ByInvoice.set(event.invoiceId, event);
    }
    let v2024WithoutInvoice = 0;
    let v2024DuplicateInvoices = 0;
    const pairs = [];
    const used = new Set();
    for (const tx of transactions) {
        const invoices = tx.relatedIds.INVOICE_ID || [];
        if (invoices.length !== 1) { v2024WithoutInvoice++; continue; }
        if (used.has(invoices[0])) { v2024DuplicateInvoices++; continue; }
        used.add(invoices[0]);
        if (v0ByInvoice.has(invoices[0])) pairs.push([v0ByInvoice.get(invoices[0]), tx]);
    }
    if (v0WithoutInvoice || v2024WithoutInvoice) failures.push(`without exactly one invoice ID: v0 ${v0WithoutInvoice}, v2024 ${v2024WithoutInvoice}`);
    if (v0DuplicateInvoices || v2024DuplicateInvoices) failures.push(`repeated invoice IDs: v0 ${v0DuplicateInvoices}, v2024 ${v2024DuplicateInvoices}`);
    const unpairedV0 = v0Events.length - pairs.length;
    const unpairedV2024 = transactions.length - pairs.length;
    if (unpairedV0 || unpairedV2024) failures.push(`unpaired by invoice ID: v0 ${unpairedV0}, v2024 ${unpairedV2024}`);

    const sign = (amount) => (amount === null ? null : Math.sign(cents(amount)));
    const signs = { v0: {}, v2024: {}, mismatches: 0 };
    let amountMismatches = 0;
    let currencyMismatches = 0;
    let dateMismatches = 0;
    let maxDateDifferenceSeconds = 0;
    for (const event of v0Events) tally(signs.v0, String(sign(event.amount) ?? "invalid"));
    for (const tx of transactions) tally(signs.v2024, String(sign(tx.totalAmount) ?? "invalid"));
    for (const [event, tx] of pairs) {
        if (sign(event.amount) === null || sign(event.amount) !== sign(tx.totalAmount)) signs.mismatches++;
        if (event.amount === null || tx.totalAmount === null || !sameCents(event.amount, tx.totalAmount)) amountMismatches++;
        if (!event.currencyCode || event.currencyCode !== tx.currencyCode) currencyMismatches++;
        const a = toSecond(event.postedDate);
        const b = toSecond(tx.postedDate);
        if (a === null || b === null || a !== b) dateMismatches++;
        if (a !== null && b !== null) maxDateDifferenceSeconds = Math.max(maxDateDifferenceSeconds, Math.abs(a - b));
    }
    if (signs.mismatches) failures.push(`${signs.mismatches} pair(s) with a different sign`);
    if (amountMismatches) failures.push(`${amountMismatches} pair(s) with a different amount`);
    if (currencyMismatches) failures.push(`${currencyMismatches} pair(s) with a different currency`);
    if (dateMismatches) failures.push(`${dateMismatches} pair(s) with a different posted date`);
    return {
        accepted: failures.length === 0,
        failures,
        counts: { v0: v0Events.length, v2024: transactions.length, paired: pairs.length, unpairedV0, unpairedV2024 },
        signs,
        amounts: { mismatches: amountMismatches },
        currencies: { v0: [...new Set(v0Events.map((e) => e.currencyCode).filter(Boolean))].sort(),
            v2024: [...new Set(transactions.map((t) => t.currencyCode).filter(Boolean))].sort(), mismatches: currencyMismatches },
        dates: { mismatches: dateMismatches, maxDifferenceSeconds: maxDateDifferenceSeconds },
    };
}
const CANDIDATE_VERIFIERS = Object.freeze({ advertising: (v0, transactions) => verifyAdsCandidate(v0.adsEvents, transactions) });

/**
 * Problems that make a non-order map unusable. A v2024 transaction is assigned to a bucket only by its
 * `transactionType`, so a type listed in two buckets (or twice in one) would let one transaction satisfy two v0
 * buckets. There is no finer classifier, so such a map is refused rather than guessed at.
 */
function nonOrderMapProblems(map) {
    const problems = [];
    const owner = new Map();
    for (const [bucket, spec] of Object.entries(map || {})) {
        if (spec?.aggregationEvidence !== undefined && !validEvidence(spec.aggregationEvidence)) {
            problems.push(`${bucket}.aggregationEvidence must be a non-empty string citing the documentation or reviewed sample`);
        }
        if (spec?.candidate !== undefined) {
            if (typeof spec.candidate !== "boolean") problems.push(`${bucket}.candidate must be true or false`);
            else if (spec.candidate && !CANDIDATE_VERIFIERS[bucket]) {
                problems.push(`${bucket} cannot be a candidate: only ${Object.keys(CANDIDATE_VERIFIERS).join(", ")} has a candidate verification`);
            }
        }
        const seen = new Set();
        for (const type of spec?.v2024Types || []) {
            if (seen.has(type)) problems.push(`${bucket} lists v2024 type "${type}" more than once`);
            seen.add(type);
            if (owner.has(type) && owner.get(type) !== bucket) problems.push(`v2024 type "${type}" is mapped to both ${owner.get(type)} and ${bucket}; each transaction may count toward one bucket only`);
            else owner.set(type, bucket);
        }
    }
    return problems;
}
const validEvidence = (value) => typeof value === "string" && value.trim() !== "";

/** Event amounts (currency -> cents) compared as multisets: same entries, any order. */
const eventKey = (entry) => Object.keys(entry).sort().map((code) => `${code}:${entry[code]}`).join(",");
const sameEventAmounts = (a, b) => a.length === b.length && JSON.stringify(a.map(eventKey).sort()) === JSON.stringify(b.map(eventKey).sort());
/** For output: cents back to amounts, entries in a stable order. */
const showEventAmounts = (list) => list.map((entry) => Object.fromEntries(Object.keys(entry).sort().map((code) => [code, entry[code] / 100])))
    .sort((x, y) => eventKey(x).localeCompare(eventKey(y)));

/**
 * Currencies first (every currency either side carries, even one that nets to zero), then amounts to the cent.
 * `oldCodes` / `newCodes` default to the currencies present in the totals.
 */
function compareMoney(oldNet, newNet, oldCodes = Object.keys(oldNet), newCodes = Object.keys(newNet)) {
    const a = [...new Set(oldCodes)].sort();
    const b = [...new Set(newCodes)].sort();
    if (a.join() !== b.join()) return "currency-differs";
    return a.every((code) => sameCents(oldNet[code] || 0, newNet[code] || 0)) ? "match" : "amount-differs";
}

/**
 * Compare one posted-date window. A window with no data on either side, or a transaction without
 * an amount, makes the comparison incomplete; it never counts as a pass.
 */
function compareWindow(v0Events, rawTransactions, { nonOrderMap = NON_ORDER_BUCKETS, window = null } = {}) {
    const mapProblems = nonOrderMapProblems(nonOrderMap);
    if (mapProblems.length) throw new Error(`Non-order map refused: ${mapProblems.join("; ")}.`);
    const v0 = summarizeV0(v0Events);
    const normalized = rawTransactions.map((raw) => ({ ...normalizeTransaction(raw), tokens: exactTokens(raw) }));

    // The same transaction ID twice in one window (a repeated page, or a deferred record returned again after its
    // release) would be counted twice. It fails the window; reconcileRange shows it counted once.
    const idCounts = new Map();
    for (const tx of normalized) if (tx.transactionId) idCounts.set(tx.transactionId, (idCounts.get(tx.transactionId) || 0) + 1);
    const duplicateTransactionIds = [...idCounts.values()].filter((n) => n > 1).length;
    const idsInWindow = new Set(idCounts.keys());
    // Deferral links inside the window. Either side may name the other, so both ends are marked, and a
    // deferred original also learns of a release that names it.
    const linkedIds = new Set();
    const namedAsOriginal = new Set();
    for (const tx of normalized) {
        tx.deferredTransactionIds.forEach((id) => namedAsOriginal.add(id));
        for (const id of [...tx.deferredTransactionIds, ...tx.releaseTransactionIds]) {
            if (id !== tx.transactionId && idsInWindow.has(id)) { linkedIds.add(id); linkedIds.add(tx.transactionId); }
        }
    }
    const linkedInWindow = (tx) => Boolean(tx.transactionId) && linkedIds.has(tx.transactionId);

    const byOrder = new Map();
    const nonOrderByType = {};
    const nonOrderByTypeStatus = {};
    const statusCounts = {};
    const breakdownInventory = {};
    // Absent (missing) and present-but-malformed (invalid) totals are counted apart; either fails the window.
    let missingAmounts = 0;
    let invalidAmounts = 0;
    let missingCurrencies = 0;
    let invalidCurrencies = 0;
    const nonOrderCounts = {}; // type -> status -> { count, currencies, eventAmounts }
    const nonOrderTransactions = {}; // type -> normalized transactions
    for (const tx of normalized) {
        const status = tx.transactionStatus || "UNKNOWN";
        statusCounts[status] = (statusCounts[status] || 0) + 1;
        if (tx.amountProblem === "missing") missingAmounts++;
        else if (tx.amountProblem) invalidAmounts++;
        if (tx.currencyProblem === "missing") missingCurrencies++;
        else if (tx.currencyProblem) invalidCurrencies++;
        const code = tx.currencyCode || "UNKNOWN";
        if (!tx.orderId) {
            const type = tx.transactionType || "UNKNOWN";
            const slot = ((nonOrderCounts[type] ||= {})[status] ||= { count: 0, currencies: new Set(), eventAmounts: [] });
            slot.count++;
            (nonOrderTransactions[type] ||= []).push(tx);
            if (tx.currencyCode) slot.currencies.add(tx.currencyCode);
            if (tx.totalAmount !== null) slot.eventAmounts.push({ [code]: cents(tx.totalAmount) });
        }
        for (const b of [...tx.breakdowns, ...tx.items.flatMap((item) => item.breakdowns.map((x) => ({ ...x, path: `item:${x.path}` })))]) {
            const key = `${tx.transactionType}|${b.path}|${b.currencyCode}`;
            const entry = breakdownInventory[key] ||= { transactionType: tx.transactionType, path: b.path, currencyCode: b.currencyCode, count: 0, sum: 0, missing: 0, invalid: 0 };
            entry.count++;
            if (b.amountProblem === "invalid" || b.currencyProblem === "invalid") entry.invalid++;
            if (b.amount === null) { if (b.amountProblem !== "invalid") entry.missing++; } else entry.sum += b.amount;
        }
        if (tx.orderId) {
            const entry = byOrder.get(tx.orderId) || { orderId: tx.orderId, net: {}, byStatus: {}, types: {}, itemIds: new Map(), transactions: [], linkedPairs: 0 };
            entry.transactions.push(tx);
            if (linkedInWindow(tx)) entry.linkedPairs++;
            if (tx.totalAmount !== null) {
                entry.net[code] = (entry.net[code] || 0) + tx.totalAmount;
                entry.byStatus[status] = entry.byStatus[status] || {};
                entry.byStatus[status][code] = (entry.byStatus[status][code] || 0) + tx.totalAmount;
                entry.types[tx.transactionType] = entry.types[tx.transactionType] || {};
                entry.types[tx.transactionType][code] = (entry.types[tx.transactionType][code] || 0) + tx.totalAmount;
            }
            for (const item of tx.items) {
                for (const [name, values] of Object.entries(item.ids)) for (const value of values) entry.itemIds.set(value, name);
            }
            byOrder.set(tx.orderId, entry);
        } else if (tx.totalAmount !== null) {
            const type = tx.transactionType || "UNKNOWN";
            nonOrderByType[type] = nonOrderByType[type] || {};
            nonOrderByType[type][code] = (nonOrderByType[type][code] || 0) + tx.totalAmount;
            const byStatus = (nonOrderByTypeStatus[type] ||= {});
            byStatus[status] = byStatus[status] || {};
            byStatus[status][code] = (byStatus[status][code] || 0) + tx.totalAmount;
        }
    }

    const orders = [];
    for (const orderId of new Set([...v0.orders.keys(), ...byOrder.keys()])) {
        const old = v0.orders.get(orderId);
        const fresh = byOrder.get(orderId);
        let status;
        if (!old) status = "v2024-only";
        else if (!fresh) status = "v0-only";
        else {
            status = compareMoney(old.net, fresh.net);
            const statuses = Object.keys(fresh.byStatus);
            // Deferred and released records for one order can describe the same money twice.
            if (status === "match" && statuses.includes("DEFERRED") && statuses.some((s) => RELEASED.has(s))) status = "mixed-deferred-released";
            // A release and its deferred original (linked by DEFERRED_TRANSACTION_ID / RELEASE_TRANSACTION_ID) in the
            // same window: whether both carry the money is not documented, so a total that only matches with both is
            // not accepted.
            if (status === "match" && fresh.linkedPairs) status = "linked-deferral-pair";
        }
        // Item identity: a v0 OrderItemId counts only when the same order in v2024 carries it as a typed item identifier.
        const itemIdentity = old ? [...old.itemIds].map((id) => ({ orderItemId: id, matchedAs: fresh?.itemIds.get(id) || null })) : [];
        orders.push({ orderId, status, v0Net: old ? roundMap(old.net) : null, v2024Net: fresh ? roundMap(fresh.net) : null,
            v0Kinds: old ? Object.fromEntries(Object.entries(old.kinds).map(([k, v]) => [k, roundMap(v)])) : null,
            v2024Types: fresh ? Object.fromEntries(Object.entries(fresh.types).map(([k, v]) => [k, roundMap(v)])) : null,
            v2024ByStatus: fresh ? Object.fromEntries(Object.entries(fresh.byStatus).map(([k, v]) => [k, roundMap(v)])) : null,
            itemIdentity,
            ...(status === "v2024-only" ? { v2024Diagnostics: fresh.transactions.map((tx) => diagnoseTransaction(tx, window, idsInWindow, namedAsOriginal)) } : {}) });
    }

    const safetClaims = v0.safetClaims.map((claim) => {
        const hits = claim.claimId ? normalized.filter((tx) => tx.tokens.has(claim.claimId)) : [];
        const sameAmount = claim.amount !== null && hits.some((tx) => tx.currencyCode === claim.currencyCode && tx.totalAmount !== null
            && sameCents(tx.totalAmount, claim.amount));
        return { ...claim, foundInV2024: hits.length > 0, amountMatches: sameAmount, v2024TransactionTypes: [...new Set(hits.map((tx) => tx.transactionType))] };
    });

    // Non-order money, bucket by bucket. Coverage first: a bucket with any v0 event (even one that nets to
    // zero) needs v2024 transactions of its mapped types in an applicable status, in the same currencies.
    // Then event by event: as many transactions as events, with the same amounts (any order). A different
    // count is "coverage-unresolved" (Amazon may aggregate, but nothing shows it) unless the bucket carries
    // aggregationEvidence; only then are the per-currency net totals compared instead, to the cent.
    const claimedTypes = new Set();
    const nonOrderBuckets = Object.entries(nonOrderMap).map(([bucket, spec]) => {
        const stats = v0.nonOrderStats[bucket] || { events: 0, currencies: new Set(), eventAmounts: [] };
        const types = spec.v2024Types || [];
        types.forEach((t) => claimedTypes.add(t));
        const counted = {};
        const countedCurrencies = new Set();
        const countedEventAmounts = [];
        let countedTransactions = 0;
        const otherStatuses = {};
        for (const type of types) {
            for (const [status, money] of Object.entries(nonOrderByTypeStatus[type] || {})) {
                const target = (spec.statuses || []).includes(status) ? counted : (otherStatuses[status] ||= {});
                mergeInto(target, money);
            }
            for (const [status, slot] of Object.entries(nonOrderCounts[type] || {})) {
                if (!(spec.statuses || []).includes(status)) continue;
                countedTransactions += slot.count;
                slot.currencies.forEach((c) => countedCurrencies.add(c));
                countedEventAmounts.push(...slot.eventAmounts);
            }
        }
        const evidence = validEvidence(spec.aggregationEvidence) ? spec.aggregationEvidence : null;
        const v0Populated = stats.events > 0;
        let status;
        let comparedBy = null;
        if (!types.length) status = v0Populated ? "unmapped" : "none";
        else if (!v0Populated && countedTransactions === 0) status = "none";
        else if (v0Populated && countedTransactions === 0) status = "missing-in-v2024";
        else if (!v0Populated) status = "v2024-only";
        else {
            status = compareMoney(v0.nonOrder[bucket], counted, [...stats.currencies], [...countedCurrencies]);
            if (status !== "currency-differs") {
                if (stats.events === countedTransactions) {
                    comparedBy = "events";
                    status = sameEventAmounts(stats.eventAmounts, countedEventAmounts) ? "match" : "amount-differs";
                } else if (evidence) {
                    comparedBy = "net (aggregationEvidence)"; // status stays the net comparison
                } else status = "coverage-unresolved";
            }
        }
        // A candidate type must also pass its own verification; a bucket that otherwise matches is rejected.
        let candidateVerification = null;
        if (spec.candidate === true) {
            const applicable = types.flatMap((type) => (nonOrderTransactions[type] || []).filter((tx) => (spec.statuses || []).includes(tx.transactionStatus || "UNKNOWN")));
            candidateVerification = CANDIDATE_VERIFIERS[bucket](v0, applicable);
            if (status === "match" && !candidateVerification.accepted) status = "candidate-rejected";
        }
        return { bucket, v0Source: spec.v0Source, v2024Types: types, statuses: spec.statuses || [], status, comparedBy,
            candidate: spec.candidate === true, candidateVerification,
            aggregationEvidence: evidence,
            v0Events: stats.events, v2024Transactions: countedTransactions,
            v0: roundMap(v0.nonOrder[bucket] || {}), v2024: roundMap(counted),
            v0EventAmounts: showEventAmounts(stats.eventAmounts), v2024EventAmounts: showEventAmounts(countedEventAmounts),
            v2024OtherStatuses: Object.fromEntries(Object.entries(otherStatuses).map(([k, v]) => [k, roundMap(v)])) };
    });
    // Any v2024 non-order transaction of a type no bucket accounts for is unexplained, whatever its amount.
    const unexplainedNonOrder = Object.entries(nonOrderCounts)
        .filter(([type]) => !claimedTypes.has(type))
        .map(([type, byStatus]) => ({ transactionType: type, transactions: Object.values(byStatus).reduce((n, s) => n + s.count, 0),
            money: roundMap(nonOrderByType[type] || {}) }));

    // Adjustments by AdjustmentType. Amazon documents no 2024-06-19 type for any of them, so each stays
    // "unresolved" unless the adjustments bucket of a reviewed map matched. Same-amount v2024 non-order
    // transactions are listed as hints only. Output only: the bucket status decides pass/fail, as before.
    const adjustmentsBucket = nonOrderBuckets.find((b) => b.bucket === "adjustments");
    const adjustmentClassification = Object.values(v0.adjustmentEvents.reduce((acc, event) => {
        const entry = acc[event.adjustmentType] ||= { adjustmentType: event.adjustmentType, events: 0, invalid: 0, net: {}, sameAmountV2024: {} };
        entry.events++;
        if (event.problem) { entry.invalid++; return acc; }
        entry.net[event.currencyCode] = (entry.net[event.currencyCode] || 0) + event.amount;
        for (const [type, list] of Object.entries(nonOrderTransactions)) {
            const hits = list.filter((tx) => tx.currencyCode === event.currencyCode && tx.totalAmount !== null && sameCents(tx.totalAmount, event.amount)).length;
            if (hits) entry.sameAmountV2024[type] = (entry.sameAmountV2024[type] || 0) + hits;
        }
        return acc;
    }, {})).map((entry) => {
        const covered = adjustmentsBucket?.status === "match";
        return { ...entry, net: roundMap(entry.net), classification: covered ? "covered-by-reviewed-map" : "unresolved",
            reason: covered ? `adjustments bucket matched as ${adjustmentsBucket.v2024Types.join(", ")}`
                : adjustmentsBucket?.v2024Types.length ? `adjustments bucket is ${adjustmentsBucket.status}`
                    : "Amazon documents no 2024-06-19 transaction type for this AdjustmentType" };
    }).sort((a, b) => a.adjustmentType.localeCompare(b.adjustmentType));

    const allItemIds = orders.flatMap((order) => order.itemIdentity);
    const count = (status) => orders.filter((order) => order.status === status).length;
    const empty = v0.events === 0 && normalized.length === 0;
    const summary = {
        v0Events: v0.events, v0Orders: v0.orders.size, v2024Orders: byOrder.size, v2024Transactions: normalized.length,
        match: count("match"), amountDiffers: count("amount-differs"), currencyDiffers: count("currency-differs"),
        mixedDeferredReleased: count("mixed-deferred-released"), linkedDeferralPairs: count("linked-deferral-pair"),
        v0Only: count("v0-only"), v2024Only: count("v2024-only"),
        v2024DuplicateTransactionIds: duplicateTransactionIds,
        v2024MissingAmounts: missingAmounts,
        v2024InvalidAmounts: invalidAmounts,
        v2024MissingCurrencies: missingCurrencies,
        v2024InvalidCurrencies: invalidCurrencies,
        v0InvalidAmounts: v0.issues.length,
        safetClaims: safetClaims.length, safetClaimsFound: safetClaims.filter((claim) => claim.foundInV2024 && claim.amountMatches).length,
        v0OrderItemIds: allItemIds.length, v0OrderItemIdsMatched: allItemIds.filter((entry) => entry.matchedAs).length,
        nonOrderBucketsFailing: nonOrderBuckets.filter((b) => b.status !== "match" && b.status !== "none").map((b) => `${b.bucket}:${b.status}`),
        v2024UnexplainedNonOrderTypes: unexplainedNonOrder.map((u) => u.transactionType),
        v0UnmappedEventTypes: v0.otherEventTypes.map((e) => e.eventType),
        candidateMappings: nonOrderBuckets.filter((b) => b.candidate)
            .map((b) => `${b.bucket}:${b.v2024Types.join("+")}:${b.candidateVerification.accepted ? "accepted" : "rejected"}`),
        unresolvedAdjustmentTypes: adjustmentClassification.filter((a) => a.classification === "unresolved").map((a) => a.adjustmentType),
        empty,
    };
    summary.passed = !empty && missingAmounts === 0 && invalidAmounts === 0 && missingCurrencies === 0 && invalidCurrencies === 0
        && duplicateTransactionIds === 0
        && v0.issues.length === 0 && orders.every((order) => order.status === "match")
        && summary.safetClaimsFound === summary.safetClaims && summary.v0OrderItemIdsMatched === summary.v0OrderItemIds
        && summary.nonOrderBucketsFailing.length === 0 && unexplainedNonOrder.length === 0 && v0.otherEventTypes.length === 0;
    return {
        summary,
        // Output only: v2024-only orders by status, type, posting window position and likely cause.
        v2024OnlyDiagnostics: summarizeV2024OnlyDiagnostics(orders.filter((order) => order.status === "v2024-only")),
        orders,
        nonOrder: { v0: Object.fromEntries(Object.entries(v0.nonOrder).map(([k, v]) => [k, roundMap(v)])),
            v2024ByType: Object.fromEntries(Object.entries(nonOrderByType).map(([k, v]) => [k, roundMap(v)])),
            buckets: nonOrderBuckets, unexplained: unexplainedNonOrder, adjustmentClassification },
        safetClaims,
        v0InvalidAmounts: v0.issues,
        statusCounts,
        v0OtherEventTypes: v0.otherEventTypes,
        breakdownInventory: Object.values(breakdownInventory).map((entry) => ({ ...entry, sum: round2(entry.sum) }))
            .sort((a, b) => `${a.transactionType}|${a.path}`.localeCompare(`${b.transactionType}|${b.path}`)),
    };
}

// ---------------------------------------------------------------- diagnostics (output only)

const tally = (target, key) => { target[key] = (target[key] || 0) + 1; return target; };

/** Where a date falls against the requested window [postedAfter, postedBefore): Amazon excludes postedBefore itself. */
function windowPosition(date, window) {
    if (!date) return "missing";
    const time = date.getTime();
    if (Number.isNaN(time)) return "invalid";
    if (!window?.postedAfter || !window?.postedBefore) return "unknown-window";
    if (time < Date.parse(window.postedAfter)) return "before";
    if (time >= Date.parse(window.postedBefore)) return "after";
    return "inside";
}
const linkPosition = (ids, idsInWindow) => (!ids.length ? null : ids.some((id) => idsInWindow.has(id)) ? "in-window" : "outside-window");

/**
 * One transaction of a v2024-only order: its status, type, where it was posted against the window, where its
 * deferral matures (DeferredContext.maturityDate), whether its deferred original or its release is in the same
 * window, and a cause label built from those facts. No identifiers are returned.
 */
function diagnoseTransaction(tx, window, idsInWindow, namedAsOriginal = new Set()) {
    const status = tx.transactionStatus || "UNKNOWN";
    const posted = windowPosition(tx.postedDate, window);
    const maturity = tx.deferral ? windowPosition(tx.deferral.maturityDate, window) : "none";
    const deferredOriginal = linkPosition(tx.deferredTransactionIds, idsInWindow);
    // A release in this window that names this transaction as its deferred original counts as its release.
    const release = tx.transactionId && namedAsOriginal.has(tx.transactionId) ? "in-window" : linkPosition(tx.releaseTransactionIds, idsInWindow);
    const maturityLabel = { inside: "maturity-inside-window", before: "maturity-before-window", after: "maturity-after-window" }[maturity] || "no-maturity-date";
    let cause;
    if (posted === "unknown-window") cause = "window-not-given";
    else if (posted !== "inside") cause = "posted-outside-requested-window";
    else if (status === "DEFERRED") cause = `deferred:${maturityLabel}`;
    else if (status === "DEFERRED_RELEASED") cause = `deferred-released:${maturityLabel}`;
    else if (status === "RELEASED") {
        cause = deferredOriginal === "outside-window" ? "released:deferred-original-outside-window"
            : deferredOriginal === "in-window" ? "released:deferred-original-in-window" : "released:no-deferral-link";
    } else cause = "unknown-status";
    return { status, type: tx.transactionType || "UNKNOWN", posted, maturity, deferralReason: tx.deferral?.reason || null, deferredOriginal, release, cause };
}

function summarizeV2024OnlyDiagnostics(orders) {
    const out = { orders: orders.length, transactions: 0, ordersByStatusSet: {}, byStatus: {}, byType: {}, byPostedPosition: {},
        byMaturityPosition: {}, byDeferralReason: {}, byCause: {} };
    for (const order of orders) {
        const diagnostics = order.v2024Diagnostics || [];
        tally(out.ordersByStatusSet, [...new Set(diagnostics.map((d) => d.status))].sort().join("+") || "none");
        for (const d of diagnostics) {
            out.transactions++;
            tally(out.byStatus, d.status);
            tally(out.byType, d.type);
            tally(out.byPostedPosition, d.posted);
            tally(out.byMaturityPosition, d.maturity);
            tally(out.byDeferralReason, d.deferralReason || "none");
            tally(out.byCause, d.cause);
        }
    }
    return out;
}

// ---------------------------------------------------------------- coverage across windows (output only)

const STATUS_RANK = { DEFERRED: 0, RELEASED: 1, DEFERRED_RELEASED: 1 };
const dayDiff = (later, earlier) => Math.round((Date.parse(later) - Date.parse(earlier)) / 86_400_000);

/**
 * Order coverage over a run of windows, so money that moves between windows when a deferral is released is
 * neither counted twice nor lost. `days` = [{ reportDate, v0Events, transactions }] in date order.
 *
 * - A transaction ID seen in more than one window (or twice in one) is counted once, in its later state
 *   (RELEASED / DEFERRED_RELEASED over DEFERRED); a repeat with a different amount or currency is a conflict.
 * - A transaction without an ID cannot be deduplicated: it is counted and reported.
 * - Each order is compared with its v0 total over the whole range, under three policies, reported apart:
 *   "match" (every unique transaction), "match-released-only" (DEFERRED left out, as v0 is believed to
 *   publish money only once released), "match-linked-once" (also a release and its linked deferred original of
 *   the same amount counted once). Orders whose v2024 money is all still DEFERRED are "pending-deferred".
 * Output only: it changes no window's pass/fail. The policies other than "match" are hypotheses to confirm.
 */
function reconcileRange(days) {
    const v0Orders = new Map();
    const seen = new Map();
    const withoutId = [];
    const conflicts = new Set();
    let seenCount = 0;
    let duplicatesCollapsed = 0;
    const reportDates = days.map((day) => day.reportDate);
    for (const day of days) {
        for (const [orderId, entry] of summarizeV0(day.v0Events || {}).orders) {
            const order = v0Orders.get(orderId) || { net: {}, days: new Set() };
            mergeInto(order.net, entry.net);
            order.days.add(day.reportDate);
            v0Orders.set(orderId, order);
        }
        for (const raw of day.transactions || []) {
            seenCount++;
            const tx = { ...normalizeTransaction(raw), days: [day.reportDate], statusHistory: [] };
            tx.statusHistory.push(tx.transactionStatus || "UNKNOWN");
            if (!tx.transactionId) { withoutId.push(tx); continue; }
            const prior = seen.get(tx.transactionId);
            if (!prior) { seen.set(tx.transactionId, tx); continue; }
            duplicatesCollapsed++;
            const same = prior.currencyCode === tx.currencyCode && prior.totalAmount !== null && tx.totalAmount !== null && sameCents(prior.totalAmount, tx.totalAmount);
            if (!same) conflicts.add(tx.transactionId);
            const keep = (STATUS_RANK[tx.transactionStatus] ?? -1) > (STATUS_RANK[prior.transactionStatus] ?? -1) ? tx : prior;
            keep.days = [...new Set([...prior.days, day.reportDate])];
            keep.statusHistory = [...prior.statusHistory, tx.transactionStatus || "UNKNOWN"];
            seen.set(tx.transactionId, keep);
        }
    }

    // Deferral chains: a release and its deferred original, when both are in the range.
    const parent = new Map([...seen.keys()].map((id) => [id, id]));
    const root = (id) => { while (parent.get(id) !== id) id = parent.get(id); return id; };
    for (const tx of seen.values()) {
        for (const other of [...tx.deferredTransactionIds, ...tx.releaseTransactionIds]) {
            if (other !== tx.transactionId && parent.has(other) && root(other) !== root(tx.transactionId)) parent.set(root(other), root(tx.transactionId));
        }
    }

    const unique = [...seen.values(), ...withoutId];
    const byOrder = new Map();
    const nonOrderTypes = {};
    let assigned = 0;
    for (const tx of unique) {
        assigned++;
        if (!tx.orderId) { tally(nonOrderTypes, tx.transactionType || "UNKNOWN"); continue; }
        if (!byOrder.has(tx.orderId)) byOrder.set(tx.orderId, []);
        byOrder.get(tx.orderId).push(tx);
    }

    const add = (net, tx) => { if (tx.totalAmount !== null) net[tx.currencyCode || "UNKNOWN"] = (net[tx.currencyCode || "UNKNOWN"] || 0) + tx.totalAmount; return net; };
    const orders = [];
    for (const orderId of new Set([...v0Orders.keys(), ...byOrder.keys()])) {
        const old = v0Orders.get(orderId);
        const txs = byOrder.get(orderId) || [];
        const released = txs.filter((tx) => tx.transactionStatus !== "DEFERRED");
        const chains = new Map();
        for (const tx of released) {
            const key = tx.transactionId ? root(tx.transactionId) : Symbol("no-id");
            if (!chains.has(key)) chains.set(key, []);
            chains.get(key).push(tx);
        }
        const linkedOnce = {};
        let collapsedChains = 0;
        for (const chain of chains.values()) {
            const same = chain.length > 1 && chain.every((tx) => tx.totalAmount !== null && tx.currencyCode === chain[0].currencyCode && sameCents(tx.totalAmount, chain[0].totalAmount));
            if (same) { collapsedChains++; add(linkedOnce, chain[0]); } else chain.forEach((tx) => add(linkedOnce, tx));
        }
        const nets = { asIs: txs.reduce(add, {}), releasedOnly: released.reduce(add, {}), linkedOnce };
        const v2024Days = [...new Set(txs.flatMap((tx) => tx.days))].sort();
        const v0Days = old ? [...old.days].sort() : [];
        let status;
        if (!txs.length) status = "v0-only";
        else if (!old) status = released.length ? "v2024-only" : "pending-deferred";
        else if (txs.some((tx) => conflicts.has(tx.transactionId))) status = "conflict";
        else if (compareMoney(old.net, nets.asIs) === "match") status = "match";
        else if (compareMoney(old.net, nets.releasedOnly) === "match") status = "match-released-only";
        else if (collapsedChains && compareMoney(old.net, nets.linkedOnce) === "match") status = "match-linked-once";
        else status = "differs";
        const v2024OnlyInWindows = v2024Days.filter((day) => !v0Days.includes(day));
        orders.push({ orderId, status, v0Days, v2024Days,
            shiftDays: v0Days.length && v2024Days.length ? dayDiff(v0Days[0], v2024Days[0]) : null,
            v2024Statuses: [...new Set(txs.flatMap((tx) => tx.statusHistory))].sort(),
            v0Net: old ? roundMap(old.net) : null,
            v2024Net: { asIs: roundMap(nets.asIs), releasedOnly: roundMap(nets.releasedOnly), linkedOnce: roundMap(nets.linkedOnce) },
            collapsedChains, v2024OnlyInWindows,
            atRangeEdge: !status.startsWith("match") && [...v0Days, ...v2024Days].some((day) => day === reportDates[0] || day === reportDates[reportDates.length - 1]) });
    }

    const resolved = orders.filter((order) => order.status.startsWith("match") && order.v2024OnlyInWindows.length);
    const summary = {
        windows: days.length,
        orders: orders.length,
        byStatus: orders.reduce((acc, order) => tally(acc, order.status), {}),
        // Orders that were v2024-only in some window but whose money is accounted for over the range.
        v2024OnlyResolvedAcrossWindows: {
            orders: resolved.length,
            byStatusSet: resolved.reduce((acc, order) => tally(acc, order.v2024Statuses.join("+")), {}),
            byShiftDays: resolved.reduce((acc, order) => tally(acc, String(order.shiftDays)), {}),
        },
        unresolvedAtRangeEdge: orders.filter((order) => order.atRangeEdge).length,
        transactions: { seen: seenCount, unique: unique.length, duplicatesCollapsed, conflicts: conflicts.size, withoutId: withoutId.length, assigned,
            conserved: seenCount === unique.length + duplicatesCollapsed && assigned === unique.length },
        nonOrderTypes,
    };
    return { summary, orders };
}

/** Merge v0 FinancialEvents pages into one object of lists. */
function mergeV0Pages(pages) {
    const merged = {};
    for (const page of pages) {
        for (const [key, value] of Object.entries(page || {})) {
            if (Array.isArray(value)) (merged[key] ||= []).push(...value);
        }
    }
    return merged;
}

// ---------------------------------------------------------------- evidence redaction

/** Replaces identifiers with a stable short hash so evidence can be shared without raw order data. */
function masker(salt) {
    const crypto = require("node:crypto");
    return (value) => (value === null || value === undefined ? value
        : `#${crypto.createHash("sha256").update(`${salt}:${value}`).digest("hex").slice(0, 10)}`);
}
function redactReport(report, salt) {
    const mask = masker(salt);
    return {
        ...report,
        orders: report.orders.map((order) => ({ ...order, orderId: mask(order.orderId),
            itemIdentity: order.itemIdentity.map((entry) => ({ ...entry, orderItemId: mask(entry.orderItemId) })) })),
        safetClaims: report.safetClaims.map((claim) => ({ ...claim, claimId: mask(claim.claimId) })),
    };
}
/** The same masking for reconcileRange output (same salt = same hashes as the day reports). */
function redactRange(range, salt) {
    const mask = masker(salt);
    return { ...range, orders: range.orders.map((order) => ({ ...order, orderId: mask(order.orderId) })) };
}

// ---------------------------------------------------------------- read-only SP-API access

/**
 * SP-API reader for comparison scripts. The access token is exchanged in memory and never saved;
 * no account state is changed on errors. Spaces requests to the slowest Finance rate (0.5/s)
 * and retries 429 and 5xx with backoff.
 */
function createReadOnlySpReader({ http, credentials, authUrl = "https://api.amazon.com/auth/o2/token", sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    minIntervalMs = 2100, maxAttempts = 5, clock = () => Date.now() }) {
    let token = null;
    let tokenExpiresAt = 0;
    let lastCall = 0;
    async function accessToken() {
        if (token && clock() < tokenExpiresAt - 60_000) return token;
        const response = await http({ method: "POST", url: authUrl, headers: { "Content-Type": "application/x-www-form-urlencoded" },
            data: new URLSearchParams({ grant_type: "refresh_token", client_id: credentials.clientId,
                client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken }).toString() });
        if (!response?.data?.access_token) throw new Error("Amazon did not return an access token");
        token = response.data.access_token;
        tokenExpiresAt = clock() + (Number(response.data.expires_in) || 3600) * 1000;
        return token;
    }
    return async function request({ method = "GET", url, headers = {} }) {
        let reexchanged = false;
        for (let attempt = 1; ; attempt++) {
            const wait = lastCall + minIntervalMs - clock();
            if (wait > 0) await sleep(wait);
            lastCall = clock();
            try {
                return await http({ method, url, headers: { ...headers, "x-amz-access-token": await accessToken() } });
            } catch (error) {
                const status = error?.response?.status;
                if (status === 403 && !reexchanged) { reexchanged = true; token = null; continue; } // expired token: exchange again once
                if ((status === 429 || status >= 500) && attempt < maxAttempts) { await sleep(Math.min(2000 * 2 ** attempt, 30_000)); continue; }
                throw error;
            }
        }
    };
}

module.exports = {
    fetchTransactions, normalizeTransaction, flattenBreakdowns, summarizeV0, compareWindow, mergeV0Pages, exactTokens,
    redactReport, redactRange, createReadOnlySpReader, NON_ORDER_BUCKETS, sameCents, nonOrderMapProblems, parseAmount,
    CANDIDATE_MAPPINGS, withCandidate, verifyAdsCandidate, reconcileRange, windowPosition, isCurrencyCode, readMoney, cents,
};
