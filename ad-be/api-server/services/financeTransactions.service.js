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

const sumAmounts = (list, key) => (list || []).reduce((sum, entry) => sum + (Number(entry?.[key]?.CurrencyAmount) || 0), 0);
const currencyOf = (...lists) => {
    for (const list of lists) for (const entry of list || []) {
        for (const value of Object.values(entry || {})) if (value?.CurrencyCode) return value.CurrencyCode;
    }
    return null;
};

/** Net amount of one Shipment or Refund event: every charge, fee, promotion and withheld tax. */
function shipmentNet(event, adjusted) {
    const items = (adjusted ? event.ShipmentItemAdjustmentList : event.ShipmentItemList) || [];
    let net = 0;
    for (const item of items) {
        net += sumAmounts(adjusted ? item.ItemChargeAdjustmentList : item.ItemChargeList, "ChargeAmount");
        net += sumAmounts(adjusted ? item.ItemFeeAdjustmentList : item.ItemFeeList, "FeeAmount");
        net += sumAmounts(adjusted ? item.PromotionAdjustmentList : item.PromotionList, "PromotionAmount");
        for (const withheld of item.ItemTaxWithheldList || []) net += sumAmounts(withheld.TaxesWithheld, "ChargeAmount");
    }
    net += sumAmounts(adjusted ? event.OrderChargeAdjustmentList : event.OrderChargeList, "ChargeAmount");
    net += sumAmounts(adjusted ? event.ShipmentFeeAdjustmentList : event.ShipmentFeeList, "FeeAmount");
    net += sumAmounts(adjusted ? event.OrderFeeAdjustmentList : event.OrderFeeList, "FeeAmount");
    net += sumAmounts(event.DirectPaymentList, "DirectPaymentAmount");
    return net;
}

const V0_HANDLED = ["ShipmentEventList", "RefundEventList", "ServiceFeeEventList", "ProductAdsPaymentEventList",
    "AdjustmentEventList", "SAFETReimbursementEventList"];

/** Totals per order and per non-order bucket, from the v0 FinancialEvents of one window. */
function summarizeV0(financialEvents) {
    const orders = new Map();
    const addOrder = (orderId, kind, amount) => {
        const entry = orders.get(orderId) || { orderId, net: 0, kinds: {} };
        entry.net += amount;
        entry.kinds[kind] = (entry.kinds[kind] || 0) + amount;
        orders.set(orderId, entry);
    };
    const nonOrder = { serviceFees: 0, advertising: 0, adjustments: 0, safet: 0 };
    const orderItemIds = new Set();
    const safetClaims = [];
    const currencies = new Set();

    for (const event of financialEvents.ShipmentEventList || []) {
        addOrder(event.AmazonOrderId, "shipment", shipmentNet(event, false));
        for (const item of event.ShipmentItemList || []) if (item.OrderItemId) orderItemIds.add(String(item.OrderItemId));
        const code = currencyOf(event.ShipmentItemList?.[0]?.ItemChargeList); if (code) currencies.add(code);
    }
    for (const event of financialEvents.RefundEventList || []) {
        addOrder(event.AmazonOrderId, "refund", shipmentNet(event, true));
    }
    for (const event of financialEvents.ServiceFeeEventList || []) {
        const amount = sumAmounts(event.FeeList, "FeeAmount");
        if (event.AmazonOrderId) addOrder(event.AmazonOrderId, "serviceFee", amount);
        else nonOrder.serviceFees += amount;
    }
    for (const event of financialEvents.ProductAdsPaymentEventList || []) nonOrder.advertising += Number(event.transactionValue?.CurrencyAmount) || 0;
    for (const event of financialEvents.AdjustmentEventList || []) nonOrder.adjustments += Number(event.AdjustmentAmount?.CurrencyAmount) || 0;
    for (const event of financialEvents.SAFETReimbursementEventList || []) {
        const amount = Number(event.ReimbursedAmount?.CurrencyAmount) || 0;
        nonOrder.safet += amount;
        safetClaims.push({ claimId: event.SAFETClaimId ? String(event.SAFETClaimId) : null, amount,
            currencyCode: event.ReimbursedAmount?.CurrencyCode || null, postedDate: event.PostedDate || null, reasonCode: event.ReasonCode || null });
    }
    const otherEventTypes = Object.entries(financialEvents)
        .filter(([key, value]) => !V0_HANDLED.includes(key) && Array.isArray(value) && value.length)
        .map(([key, value]) => ({ eventType: key, count: value.length }));
    return { orders, nonOrder, orderItemIds, safetClaims, currencies: [...currencies], otherEventTypes };
}

// ---------------------------------------------------------------- comparison


/**
 * @param v0Events merged v0 FinancialEvents (all pages) for the window
 * @param rawTransactions listTransactions results for the same window
 */
function compareWindow(v0Events, rawTransactions) {
    const v0 = summarizeV0(v0Events);
    const normalized = rawTransactions.map(normalizeTransaction);

    const byOrder = new Map();
    const nonOrderByType = {};
    const statusCounts = {};
    const breakdownInventory = {};
    let missingAmounts = 0;
    for (const tx of normalized) {
        statusCounts[tx.transactionStatus || "UNKNOWN"] = (statusCounts[tx.transactionStatus || "UNKNOWN"] || 0) + 1;
        if (tx.totalAmount === null) missingAmounts++;
        for (const b of [...tx.breakdowns, ...tx.items.flatMap((item) => item.breakdowns.map((x) => ({ ...x, path: `item:${x.path}` })))]) {
            const key = `${tx.transactionType}|${b.path}`;
            const entry = breakdownInventory[key] ||= { transactionType: tx.transactionType, path: b.path, count: 0, sum: 0, missing: 0 };
            entry.count++;
            if (b.amount === null) entry.missing++; else entry.sum += b.amount;
        }
        if (tx.orderId) {
            const entry = byOrder.get(tx.orderId) || { orderId: tx.orderId, net: 0, types: {}, statuses: {} };
            entry.net += tx.totalAmount ?? 0;
            entry.types[tx.transactionType] = (entry.types[tx.transactionType] || 0) + (tx.totalAmount ?? 0);
            entry.statuses[tx.transactionStatus] = (entry.statuses[tx.transactionStatus] || 0) + 1;
            byOrder.set(tx.orderId, entry);
        } else {
            nonOrderByType[tx.transactionType || "UNKNOWN"] = (nonOrderByType[tx.transactionType || "UNKNOWN"] || 0) + (tx.totalAmount ?? 0);
        }
    }

    const orders = [];
    for (const orderId of new Set([...v0.orders.keys(), ...byOrder.keys()])) {
        const old = v0.orders.get(orderId);
        const fresh = byOrder.get(orderId);
        const oldNet = old ? round2(old.net) : null;
        const newNet = fresh ? round2(fresh.net) : null;
        const status = !old ? "v2024-only" : !fresh ? "v0-only"
            : Math.abs(oldNet - newNet) <= TOLERANCE ? "match" : "amount-differs";
        orders.push({ orderId, status, v0Net: oldNet, v2024Net: newNet, diff: old && fresh ? round2(newNet - oldNet) : null,
            v0Kinds: old?.kinds || null, v2024Types: fresh?.types || null, v2024Statuses: fresh?.statuses || null });
    }

    const rawText = rawTransactions.map((raw) => JSON.stringify(raw)).join("\n");
    const safetClaims = v0.safetClaims.map((claim) => ({ ...claim, foundInV2024: claim.claimId ? rawText.includes(claim.claimId) : false }));
    const itemIds = [...v0.orderItemIds];
    const itemIdsFound = itemIds.filter((id) => rawText.includes(id)).length;

    const count = (status) => orders.filter((order) => order.status === status).length;
    return {
        summary: {
            v0Orders: v0.orders.size, v2024Orders: byOrder.size, v2024Transactions: normalized.length,
            match: count("match"), amountDiffers: count("amount-differs"), v0Only: count("v0-only"), v2024Only: count("v2024-only"),
            v2024MissingAmounts: missingAmounts,
            safetClaims: safetClaims.length, safetClaimsFound: safetClaims.filter((claim) => claim.foundInV2024).length,
            v0OrderItemIds: itemIds.length, v0OrderItemIdsFoundInV2024: itemIdsFound,
        },
        orders,
        nonOrder: { v0: Object.fromEntries(Object.entries(v0.nonOrder).map(([k, v]) => [k, round2(v)])),
            v2024ByType: Object.fromEntries(Object.entries(nonOrderByType).map(([k, v]) => [k, round2(v)])) },
        safetClaims,
        statusCounts,
        v0OtherEventTypes: v0.otherEventTypes,
        breakdownInventory: Object.values(breakdownInventory).map((entry) => ({ ...entry, sum: round2(entry.sum) }))
            .sort((a, b) => a.transactionType.localeCompare(b.transactionType) || a.path.localeCompare(b.path)),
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

module.exports = {
    fetchTransactions, normalizeTransaction, flattenBreakdowns, summarizeV0, compareWindow, mergeV0Pages, TOLERANCE,
};
