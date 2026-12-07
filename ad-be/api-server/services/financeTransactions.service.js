"use strict";

/**
 * Finances 2024-06-19 listTransactions: read and normalize, plus a read-only comparison
 * against the Finance v0 events the production writer (transactions.controller.js) uses today.
 *
 * Nothing here writes to the transactions collection. The production writer stays on v0 until
 * the comparison shows matching order totals, stable item identity and a SAFE-T source
 * (see the migration plan, SP-02).
 *
 * Amounts: a value Amazon did not send stays null; it is never turned into 0.
 */

const MAX_PAGES = 10_000;
const TOLERANCE = 0.01;

const toAmount = (currency) => {
    if (currency?.currencyAmount === undefined || currency?.currencyAmount === null) return null;
    const value = Number(currency.currencyAmount);
    return Number.isFinite(value) ? value : null;
};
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
        flat.push({ path, amount: toAmount(breakdown.breakdownAmount), currencyCode: breakdown.breakdownAmount?.currencyCode || null,
            leaf: !breakdown.breakdowns?.length });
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

function normalizeTransaction(tx) {
    const relatedIds = identifiers(tx.relatedIdentifiers, "relatedIdentifierName", "relatedIdentifierValue");
    return {
        transactionId: tx.transactionId || null,
        transactionType: tx.transactionType || null,
        transactionStatus: tx.transactionStatus || null,
        description: tx.description || null,
        postedDate: tx.postedDate ? new Date(tx.postedDate) : null,
        marketplaceId: tx.marketplaceDetails?.marketplaceId || tx.sellingPartnerMetadata?.marketplaceId || null,
        currencyCode: tx.totalAmount?.currencyCode || null,
        totalAmount: toAmount(tx.totalAmount),
        relatedIds,
        orderId: relatedIds.ORDER_ID?.[0] || null,
        breakdowns: flattenBreakdowns(tx.breakdowns),
        items: (tx.items || []).map((item) => {
            const product = (item.contexts || []).find((context) => context?.contextType === "ProductContext") || {};
            return {
                description: item.description || null,
                totalAmount: toAmount(item.totalAmount),
                currencyCode: item.totalAmount?.currencyCode || null,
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

const amountOf = (value) => {
    const n = Number(value?.CurrencyAmount);
    return Number.isFinite(n) ? n : 0;
};

/** Adds every money value in `list[key]` into `bucket` (currency -> amount). */
function addMoney(bucket, list, key) {
    for (const entry of list || []) {
        const money = entry?.[key];
        if (!money || money.CurrencyAmount === undefined || money.CurrencyAmount === null) continue;
        const code = money.CurrencyCode || "UNKNOWN";
        bucket[code] = (bucket[code] || 0) + amountOf(money);
    }
}

/** Net of one Shipment or Refund event per currency: charges, fees, promotions and withheld tax. */
function shipmentNet(event, adjusted) {
    const net = {};
    for (const item of (adjusted ? event.ShipmentItemAdjustmentList : event.ShipmentItemList) || []) {
        addMoney(net, adjusted ? item.ItemChargeAdjustmentList : item.ItemChargeList, "ChargeAmount");
        addMoney(net, adjusted ? item.ItemFeeAdjustmentList : item.ItemFeeList, "FeeAmount");
        addMoney(net, adjusted ? item.PromotionAdjustmentList : item.PromotionList, "PromotionAmount");
        for (const withheld of item.ItemTaxWithheldList || []) addMoney(net, withheld.TaxesWithheld, "ChargeAmount");
    }
    addMoney(net, adjusted ? event.OrderChargeAdjustmentList : event.OrderChargeList, "ChargeAmount");
    addMoney(net, adjusted ? event.ShipmentFeeAdjustmentList : event.ShipmentFeeList, "FeeAmount");
    addMoney(net, adjusted ? event.OrderFeeAdjustmentList : event.OrderFeeList, "FeeAmount");
    addMoney(net, event.DirectPaymentList, "DirectPaymentAmount");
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
    const safetClaims = [];
    let events = 0;

    for (const event of financialEvents.ShipmentEventList || []) {
        events++;
        const entry = order(event.AmazonOrderId);
        const net = shipmentNet(event, false);
        mergeInto(entry.net, net);
        entry.kinds.shipment = mergeInto(entry.kinds.shipment || {}, net);
        for (const item of event.ShipmentItemList || []) if (item.OrderItemId) entry.itemIds.add(String(item.OrderItemId));
    }
    for (const event of financialEvents.RefundEventList || []) {
        events++;
        const entry = order(event.AmazonOrderId);
        const net = shipmentNet(event, true);
        mergeInto(entry.net, net);
        entry.kinds.refund = mergeInto(entry.kinds.refund || {}, net);
    }
    for (const event of financialEvents.ServiceFeeEventList || []) {
        events++;
        const net = {};
        addMoney(net, event.FeeList, "FeeAmount");
        if (event.AmazonOrderId) {
            const entry = order(event.AmazonOrderId);
            mergeInto(entry.net, net);
            entry.kinds.serviceFee = mergeInto(entry.kinds.serviceFee || {}, net);
        } else mergeInto(nonOrder.serviceFees, net);
    }
    // Only the event's total value is counted, never its parts too.
    for (const event of financialEvents.ProductAdsPaymentEventList || []) { events++; addMoney(nonOrder.advertising, [event], "transactionValue"); }
    for (const event of financialEvents.AdjustmentEventList || []) { events++; addMoney(nonOrder.adjustments, [event], "AdjustmentAmount"); }
    for (const event of financialEvents.SAFETReimbursementEventList || []) {
        events++;
        addMoney(nonOrder.safet, [event], "ReimbursedAmount");
        safetClaims.push({ claimId: event.SAFETClaimId ? String(event.SAFETClaimId) : null, amount: amountOf(event.ReimbursedAmount),
            currencyCode: event.ReimbursedAmount?.CurrencyCode || null, postedDate: event.PostedDate || null, reasonCode: event.ReasonCode || null });
    }
    const otherEventTypes = Object.entries(financialEvents)
        .filter(([key, value]) => !V0_HANDLED.includes(key) && Array.isArray(value) && value.length)
        .map(([key, value]) => ({ eventType: key, count: value.length }));
    events += otherEventTypes.reduce((sum, entry) => sum + entry.count, 0);
    return { orders, nonOrder, safetClaims, otherEventTypes, events };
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
 */
const NON_ORDER_BUCKETS = Object.freeze({
    serviceFees: { v0Source: "ServiceFeeEventList without AmazonOrderId (FeeAmount)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
    advertising: { v0Source: "ProductAdsPaymentEventList (transactionValue)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
    adjustments: { v0Source: "AdjustmentEventList (AdjustmentAmount)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
    safet: { v0Source: "SAFETReimbursementEventList (ReimbursedAmount)", v2024Types: [], statuses: ["RELEASED", "DEFERRED_RELEASED"] },
});

const nonZero = (map) => Object.fromEntries(Object.entries(map || {}).filter(([, v]) => Math.abs(round2(v)) > TOLERANCE));

function compareMoney(oldNet, newNet) {
    const oldCodes = Object.keys(oldNet).sort();
    const newCodes = Object.keys(newNet).sort();
    if (oldCodes.join() !== newCodes.join()) return "currency-differs";
    return oldCodes.every((code) => Math.abs(round2(oldNet[code]) - round2(newNet[code])) <= TOLERANCE) ? "match" : "amount-differs";
}

/**
 * Compare one posted-date window. A window with no data on either side, or a transaction without
 * an amount, makes the comparison incomplete; it never counts as a pass.
 */
function compareWindow(v0Events, rawTransactions, { nonOrderMap = NON_ORDER_BUCKETS } = {}) {
    const v0 = summarizeV0(v0Events);
    const normalized = rawTransactions.map((raw) => ({ ...normalizeTransaction(raw), tokens: exactTokens(raw) }));

    const byOrder = new Map();
    const nonOrderByType = {};
    const nonOrderByTypeStatus = {};
    const statusCounts = {};
    const breakdownInventory = {};
    let missingAmounts = 0;
    for (const tx of normalized) {
        const status = tx.transactionStatus || "UNKNOWN";
        statusCounts[status] = (statusCounts[status] || 0) + 1;
        if (tx.totalAmount === null) missingAmounts++;
        for (const b of [...tx.breakdowns, ...tx.items.flatMap((item) => item.breakdowns.map((x) => ({ ...x, path: `item:${x.path}` })))]) {
            const key = `${tx.transactionType}|${b.path}|${b.currencyCode}`;
            const entry = breakdownInventory[key] ||= { transactionType: tx.transactionType, path: b.path, currencyCode: b.currencyCode, count: 0, sum: 0, missing: 0 };
            entry.count++;
            if (b.amount === null) entry.missing++; else entry.sum += b.amount;
        }
        const code = tx.currencyCode || "UNKNOWN";
        if (tx.orderId) {
            const entry = byOrder.get(tx.orderId) || { orderId: tx.orderId, net: {}, byStatus: {}, types: {}, itemIds: new Map() };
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
        }
        // Item identity: a v0 OrderItemId counts only when the same order in v2024 carries it as a typed item identifier.
        const itemIdentity = old ? [...old.itemIds].map((id) => ({ orderItemId: id, matchedAs: fresh?.itemIds.get(id) || null })) : [];
        orders.push({ orderId, status, v0Net: old ? roundMap(old.net) : null, v2024Net: fresh ? roundMap(fresh.net) : null,
            v0Kinds: old ? Object.fromEntries(Object.entries(old.kinds).map(([k, v]) => [k, roundMap(v)])) : null,
            v2024Types: fresh ? Object.fromEntries(Object.entries(fresh.types).map(([k, v]) => [k, roundMap(v)])) : null,
            v2024ByStatus: fresh ? Object.fromEntries(Object.entries(fresh.byStatus).map(([k, v]) => [k, roundMap(v)])) : null,
            itemIdentity });
    }

    const safetClaims = v0.safetClaims.map((claim) => {
        const hits = claim.claimId ? normalized.filter((tx) => tx.tokens.has(claim.claimId)) : [];
        const sameAmount = hits.some((tx) => tx.currencyCode === claim.currencyCode && tx.totalAmount !== null
            && Math.abs(round2(tx.totalAmount) - round2(claim.amount)) <= TOLERANCE);
        return { ...claim, foundInV2024: hits.length > 0, amountMatches: sameAmount, v2024TransactionTypes: [...new Set(hits.map((tx) => tx.transactionType))] };
    });

    // Non-order money, bucket by bucket, per currency and applicable status.
    const claimedTypes = new Set();
    const nonOrderBuckets = Object.entries(nonOrderMap).map(([bucket, spec]) => {
        const v0Money = nonZero(v0.nonOrder[bucket]);
        const types = spec.v2024Types || [];
        types.forEach((t) => claimedTypes.add(t));
        const counted = {};
        const otherStatuses = {};
        for (const type of types) {
            for (const [status, money] of Object.entries(nonOrderByTypeStatus[type] || {})) {
                const target = (spec.statuses || []).includes(status) ? counted : (otherStatuses[status] ||= {});
                mergeInto(target, money);
            }
        }
        const v2024Money = nonZero(counted);
        let status;
        if (!types.length) status = Object.keys(v0Money).length ? "unmapped" : "none";
        else if (!Object.keys(v0Money).length && !Object.keys(v2024Money).length) status = "none";
        else status = compareMoney(v0Money, v2024Money);
        return { bucket, v0Source: spec.v0Source, v2024Types: types, statuses: spec.statuses || [], status,
            v0: roundMap(v0Money), v2024: roundMap(v2024Money),
            v2024OtherStatuses: Object.fromEntries(Object.entries(otherStatuses).map(([k, v]) => [k, roundMap(v)])) };
    });
    // v2024 non-order money of a type no bucket accounts for is unexplained.
    const unexplainedNonOrder = Object.entries(nonOrderByType)
        .filter(([type, money]) => !claimedTypes.has(type) && Object.keys(nonZero(money)).length)
        .map(([type, money]) => ({ transactionType: type, money: roundMap(money) }));

    const allItemIds = orders.flatMap((order) => order.itemIdentity);
    const count = (status) => orders.filter((order) => order.status === status).length;
    const empty = v0.events === 0 && normalized.length === 0;
    const summary = {
        v0Events: v0.events, v0Orders: v0.orders.size, v2024Orders: byOrder.size, v2024Transactions: normalized.length,
        match: count("match"), amountDiffers: count("amount-differs"), currencyDiffers: count("currency-differs"),
        mixedDeferredReleased: count("mixed-deferred-released"), v0Only: count("v0-only"), v2024Only: count("v2024-only"),
        v2024MissingAmounts: missingAmounts,
        safetClaims: safetClaims.length, safetClaimsFound: safetClaims.filter((claim) => claim.foundInV2024 && claim.amountMatches).length,
        v0OrderItemIds: allItemIds.length, v0OrderItemIdsMatched: allItemIds.filter((entry) => entry.matchedAs).length,
        nonOrderBucketsFailing: nonOrderBuckets.filter((b) => b.status !== "match" && b.status !== "none").map((b) => `${b.bucket}:${b.status}`),
        v2024UnexplainedNonOrderTypes: unexplainedNonOrder.map((u) => u.transactionType),
        v0UnmappedEventTypes: v0.otherEventTypes.map((e) => e.eventType),
        empty,
    };
    summary.passed = !empty && missingAmounts === 0 && orders.every((order) => order.status === "match")
        && summary.safetClaimsFound === summary.safetClaims && summary.v0OrderItemIdsMatched === summary.v0OrderItemIds
        && summary.nonOrderBucketsFailing.length === 0 && unexplainedNonOrder.length === 0 && v0.otherEventTypes.length === 0;
    return {
        summary,
        orders,
        nonOrder: { v0: Object.fromEntries(Object.entries(v0.nonOrder).map(([k, v]) => [k, roundMap(v)])),
            v2024ByType: Object.fromEntries(Object.entries(nonOrderByType).map(([k, v]) => [k, roundMap(v)])),
            buckets: nonOrderBuckets, unexplained: unexplainedNonOrder },
        safetClaims,
        statusCounts,
        v0OtherEventTypes: v0.otherEventTypes,
        breakdownInventory: Object.values(breakdownInventory).map((entry) => ({ ...entry, sum: round2(entry.sum) }))
            .sort((a, b) => `${a.transactionType}|${a.path}`.localeCompare(`${b.transactionType}|${b.path}`)),
    };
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
function redactReport(report, salt) {
    const crypto = require("node:crypto");
    const mask = (value) => (value === null || value === undefined ? value
        : `#${crypto.createHash("sha256").update(`${salt}:${value}`).digest("hex").slice(0, 10)}`);
    return {
        ...report,
        orders: report.orders.map((order) => ({ ...order, orderId: mask(order.orderId),
            itemIdentity: order.itemIdentity.map((entry) => ({ ...entry, orderItemId: mask(entry.orderItemId) })) })),
        safetClaims: report.safetClaims.map((claim) => ({ ...claim, claimId: mask(claim.claimId) })),
    };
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
    redactReport, createReadOnlySpReader, TOLERANCE, NON_ORDER_BUCKETS,
};
