"use strict";

/**
 * Finances 2024-06-19 transactions -> the Finance v0 FinancialEvents the production writer persists (SP-02).
 *
 * Prepared for review, NOT wired: transactions.controller.js still reads v0 and nothing here is called by it.
 * The adapter returns v0-shaped FinancialEvents, so a later cutover feeds them to the writer's existing
 * buildBulkOps and the persisted records keep one code path (order and item identity, fee columns, SAFE-T rows,
 * upsert keys). Nothing is guessed: whatever cannot be mapped from documented or reviewed facts is returned in
 * `unresolved`, never dropped and never turned into 0.
 *
 * Parts:
 *   adaptTransactions          v2024 transactions (one window, or one order) -> { financialEvents, deferred, unresolved, stats }
 *   fetchOrderFinancialEvents  the by-order entry point for callers of GET /finances/v0/orders/{orderId}/financialEvents
 *   profitAnalysisTotals       the per-order and per-SKU amounts Profit Analysis reads from the transactions rows
 *   compareProfitTotals        two of those, to the cent
 *   resolveWriterSource        the cutover gate: v0 unless reviewer evidence is recorded
 */

const { normalizeTransaction, fetchTransactions, isCurrencyCode, parseAmount, cents } = require("./financeTransactions.service");

const ORDER_KINDS = ["shipment", "refund", "serviceFee"];
const NON_ORDER_KINDS = ["advertising"];
const BREAKDOWN_LISTS = ["charge", "fee", "promotion", "withheld"];
const ITEM_IDENTIFIER_NAMES = ["ORDER_ADJUSTMENT_ITEM_ID", "COUPON_ID", "REMOVAL_SHIPMENT_ITEM_ID", "TRANSACTION_ID"];
// The only transaction type Amazon documents for 2024-06-19 (spec: "Possible value: Shipment").
const DOCUMENTED_TYPES = new Set(["Shipment"]);

/**
 * Defaults hold only documented facts:
 *   - `Shipment` is an order payment (the only documented type);
 *   - refund items are identified by ORDER_ADJUSTMENT_ITEM_ID ("defined for refunds, guarantee claims, and
 *     chargeback events"), which the writer stores as orderItemId for refunds (v0 OrderAdjustmentItemId).
 * Everything else must come from reviewed evidence and is refused without it (see adapterMappingProblems):
 *   orderTypes     v2024 type -> "shipment" | "refund" | "serviceFee" (Easy Ship and other order service fees)
 *   nonOrderTypes  v2024 type -> "advertising" (only after the ProductAdsPayment candidate verification passed)
 *   itemIdentity   { shipment: <item identifier name>, refund: <...> } that carries the v0 OrderItemId
 *   breakdowns     "<breakdown path>" -> { list: "charge" | "fee" | "promotion" | "withheld", type: "<v0 ChargeType or FeeType>" }
 *   adsBreakdowns  { base: "<path>", tax: "<path>" } for baseValue and taxValue (the writer reads both)
 *   evidence       one non-empty citation per undocumented choice: each type other than Shipment,
 *                  "breakdowns", "shipmentItemIdentity", "adsBreakdowns"
 */
const DEFAULT_ADAPTER_MAPPING = Object.freeze({
    orderTypes: Object.freeze({ Shipment: "shipment" }),
    nonOrderTypes: Object.freeze({}),
    itemIdentity: Object.freeze({ shipment: null, refund: "ORDER_ADJUSTMENT_ITEM_ID" }),
    breakdowns: Object.freeze({}),
    adsBreakdowns: null,
    evidence: Object.freeze({}),
});

const cited = (value) => typeof value === "string" && value.trim() !== "";

/** Problems that make a mapping unusable; adaptTransactions refuses a mapping with any. */
function adapterMappingProblems(mapping) {
    const problems = [];
    const m = mapping || {};
    const evidence = m.evidence || {};
    const needs = (key, what) => { if (!cited(evidence[key])) problems.push(`${what} needs evidence["${key}"] citing the documentation or a reviewed sample`); };
    for (const [type, kind] of Object.entries(m.orderTypes || {})) {
        if (!ORDER_KINDS.includes(kind)) problems.push(`orderTypes.${type} must be one of ${ORDER_KINDS.join(", ")}`);
        if (!DOCUMENTED_TYPES.has(type)) needs(type, `orderTypes.${type}`);
    }
    for (const [type, kind] of Object.entries(m.nonOrderTypes || {})) {
        if (!NON_ORDER_KINDS.includes(kind)) problems.push(`nonOrderTypes.${type} must be one of ${NON_ORDER_KINDS.join(", ")}`);
        if (m.orderTypes && Object.prototype.hasOwnProperty.call(m.orderTypes, type)) problems.push(`${type} is both an order and a non-order type`);
        needs(type, `nonOrderTypes.${type}`);
    }
    for (const [kind, name] of Object.entries(m.itemIdentity || {})) {
        if (!["shipment", "refund"].includes(kind)) problems.push(`itemIdentity.${kind} is not an item kind`);
        else if (name !== null && !ITEM_IDENTIFIER_NAMES.includes(name)) problems.push(`itemIdentity.${kind} must be null or one of ${ITEM_IDENTIFIER_NAMES.join(", ")}`);
    }
    if (m.itemIdentity?.shipment) needs("shipmentItemIdentity", "itemIdentity.shipment");
    const paths = Object.entries(m.breakdowns || {});
    for (const [path, target] of paths) {
        if (!BREAKDOWN_LISTS.includes(target?.list) || !cited(target?.type)) problems.push(`breakdowns["${path}"] must be { list: ${BREAKDOWN_LISTS.join("|")}, type: "<v0 name>" }`);
    }
    if (paths.length) needs("breakdowns", "breakdowns");
    if (Object.values(m.nonOrderTypes || {}).includes("advertising")) {
        if (!cited(m.adsBreakdowns?.base) || !cited(m.adsBreakdowns?.tax)) problems.push("advertising needs adsBreakdowns { base, tax } paths (the writer stores baseValue and taxValue)");
        needs("adsBreakdowns", "adsBreakdowns");
    }
    return problems;
}

const v0Money = (amount, currencyCode) => ({ CurrencyAmount: amount, CurrencyCode: currencyCode });
const sumCents = (values) => values.reduce((sum, value) => sum + cents(value), 0);

/** Item lists in v0 form, in breakdown order, from mapped leaf breakdowns; null + reason when anything is off. */
function itemLists(leaves, mapping, currencyCode) {
    const lists = { charge: [], fee: [], promotion: [], withheld: [] };
    for (const leaf of leaves) {
        const target = mapping.breakdowns?.[leaf.path];
        if (!target) return { reason: `unmapped breakdown "${leaf.path}"` };
        if (leaf.amount === null) return { reason: `breakdown "${leaf.path}" has no usable amount` };
        if (leaf.currencyCode !== currencyCode) return { reason: `breakdown "${leaf.path}" is in ${leaf.currencyCode}, the transaction in ${currencyCode}` };
        lists[target.list].push({ type: target.type, money: v0Money(leaf.amount, leaf.currencyCode) });
    }
    return { lists };
}

/** One item of a Shipment or Refund transaction -> a v0 ShipmentItem / ShipmentItemAdjustment. */
function adaptItem(item, kind, mapping, currencyCode) {
    const identityName = mapping.itemIdentity?.[kind];
    if (!identityName) return { reason: `no reviewed item identifier for ${kind} items` };
    const ids = item.ids[identityName] || [];
    if (ids.length !== 1) return { reason: `${kind} item has ${ids.length} ${identityName} values, needs exactly 1` };
    if (!item.sku) return { reason: `${kind} item has no ProductContext sku (Profit Analysis joins on SKU)` };
    if (item.totalAmount === null || item.currencyCode !== currencyCode) return { reason: `${kind} item has no usable total in ${currencyCode}` };
    const leaves = item.breakdowns.filter((b) => b.leaf);
    const built = itemLists(leaves, mapping, currencyCode);
    if (built.reason) return built;
    // Every cent of the item must land in a mapped breakdown, so nothing is silently left out.
    if (sumCents(leaves.map((leaf) => leaf.amount)) !== cents(item.totalAmount)) return { reason: `${kind} item breakdowns do not add up to the item total` };
    const { charge, fee, promotion, withheld } = built.lists;
    const withheldList = withheld.length ? [{ TaxesWithheld: withheld.map((w) => ({ ChargeType: w.type, ChargeAmount: w.money })) }] : [];
    const quantity = item.quantityShipped;
    if (kind === "shipment") {
        return { item: { OrderItemId: ids[0], SellerSKU: item.sku, QuantityShipped: quantity,
            ItemChargeList: charge.map((c) => ({ ChargeType: c.type, ChargeAmount: c.money })),
            ItemFeeList: fee.map((f) => ({ FeeType: f.type, FeeAmount: f.money })),
            PromotionList: promotion.map((p) => ({ PromotionType: p.type, PromotionAmount: p.money })),
            ItemTaxWithheldList: withheldList } };
    }
    return { item: { OrderAdjustmentItemId: ids[0], SellerSKU: item.sku, QuantityShipped: quantity,
        ItemChargeAdjustmentList: charge.map((c) => ({ ChargeType: c.type, ChargeAmount: c.money })),
        ItemFeeAdjustmentList: fee.map((f) => ({ FeeType: f.type, FeeAmount: f.money })),
        PromotionAdjustmentList: promotion.map((p) => ({ PromotionType: p.type, PromotionAmount: p.money })),
        ItemTaxWithheldList: withheldList } };
}

/** A SAFE-T claim from a second source (the Returns pipeline or a Seller Central export) -> a v0 SAFETReimbursementEvent. */
function adaptSafetClaim(claim) {
    if (!claim || typeof claim !== "object") return { reason: "not a claim object" };
    if (!cited(claim.claimId)) return { reason: "no claimId" };
    const amount = parseAmount(claim.amount);
    if (amount === null) return { reason: "no usable amount" };
    // No default currency: the Returns data carries none, and a guessed "INR" would be wrong elsewhere.
    if (!isCurrencyCode(claim.currencyCode)) return { reason: "no three-letter currencyCode" };
    if (!claim.postedDate || Number.isNaN(new Date(claim.postedDate).getTime())) return { reason: "no usable postedDate (the claim creation time is not a posting date)" };
    const items = [];
    for (const item of claim.items || []) {
        const charges = [];
        for (const charge of item.charges || []) {
            const value = parseAmount(charge.amount);
            if (value === null || charge.currencyCode !== claim.currencyCode) return { reason: "an item charge has no usable amount in the claim currency" };
            charges.push({ ChargeType: charge.chargeType || null, ChargeAmount: v0Money(value, charge.currencyCode) });
        }
        items.push({ itemChargeList: charges, productDescription: item.productDescription || null, quantity: item.quantity ?? null });
    }
    return { event: { PostedDate: claim.postedDate, SAFETClaimId: String(claim.claimId), ReasonCode: claim.reasonCode || null,
        ReimbursedAmount: v0Money(amount, claim.currencyCode), SAFETReimbursementItemList: items } };
}

/**
 * v2024 transactions -> v0 FinancialEvents for the writer.
 *
 * Rules (each one keeps money visible rather than guessing):
 *   - A repeated transactionId (a repeated page, or one transaction seen as DEFERRED and later as released) is used
 *     once, in its released state; a repeat with another amount or currency is unresolved.
 *   - A release and its deferred original both present (DEFERRED_TRANSACTION_ID / RELEASE_TRANSACTION_ID) are
 *     unresolved: Amazon does not document whether both carry the money.
 *   - DEFERRED transactions are not turned into events: they are returned in `deferred` (v0 is believed to publish
 *     money once released; the range reconciliation in the comparison checks this per seller).
 *   - Shipment/refund transactions need an order ID, items with the reviewed identifier, a SKU, and mapped leaf
 *     breakdowns that add up to the item total; the items must add up to the transaction total.
 *   - Unmapped types (adjustments, non-order service fees, SAFE-T-looking money, ...) are unresolved.
 *   - SAFE-T events come only from `safetClaims` (v2024 samples carried no claim data); a claim ID given twice
 *     with the same amount is used once, otherwise unresolved.
 * stats: transactions = used + deferred + unresolved + duplicatesCollapsed.
 */
function adaptTransactions(rawTransactions, mapping = DEFAULT_ADAPTER_MAPPING, { safetClaims = [] } = {}) {
    const problems = adapterMappingProblems(mapping);
    if (problems.length) throw new Error(`Adapter mapping refused: ${problems.join("; ")}.`);
    const financialEvents = { ShipmentEventList: [], RefundEventList: [], ServiceFeeEventList: [], ProductAdsPaymentEventList: [],
        AdjustmentEventList: [], SAFETReimbursementEventList: [] };
    const deferred = [];
    const unresolved = [];
    const stats = { transactions: rawTransactions.length, used: 0, deferred: 0, unresolved: 0, duplicatesCollapsed: 0, safetClaims: 0, safetDuplicatesCollapsed: 0 };
    const describe = (tx, reason) => ({ transactionId: tx.transactionId, orderId: tx.orderId, transactionType: tx.transactionType,
        transactionStatus: tx.transactionStatus, totalAmount: tx.totalAmount, currencyCode: tx.currencyCode, reason });
    const reject = (tx, reason) => { stats.unresolved++; unresolved.push(describe(tx, reason)); };

    // 1. One record per transaction ID.
    const groups = new Map();
    const list = [];
    for (const raw of rawTransactions) {
        const tx = { ...normalizeTransaction(raw), rawPostedDate: raw?.postedDate ?? null };
        if (!tx.transactionId) { list.push(tx); continue; }
        if (!groups.has(tx.transactionId)) { groups.set(tx.transactionId, []); list.push(tx); }
        groups.get(tx.transactionId).push(tx);
    }
    const rank = (status) => (status === "RELEASED" || status === "DEFERRED_RELEASED" ? 1 : 0);
    const chosen = [];
    for (const tx of list) {
        const group = tx.transactionId ? groups.get(tx.transactionId) : [tx];
        if (group.length === 1) { chosen.push(tx); continue; }
        const same = group.every((t) => t.totalAmount !== null && t.currencyCode === group[0].currencyCode && cents(t.totalAmount) === cents(group[0].totalAmount));
        if (!same) { group.forEach((t) => reject(t, "transaction ID repeated with a different amount or currency")); continue; }
        stats.duplicatesCollapsed += group.length - 1;
        chosen.push(group.reduce((best, t) => (rank(t.transactionStatus) > rank(best.transactionStatus) ? t : best)));
    }

    // 2. Linked deferral pairs present together.
    // Either side may name the other, so both ends of a link are marked.
    const present = new Set(chosen.map((tx) => tx.transactionId).filter(Boolean));
    const linkedIds = new Set();
    for (const tx of chosen) {
        for (const id of [...tx.deferredTransactionIds, ...tx.releaseTransactionIds]) {
            if (id !== tx.transactionId && present.has(id)) { linkedIds.add(id); linkedIds.add(tx.transactionId); }
        }
    }
    for (const tx of chosen) {
        if (tx.transactionId && linkedIds.has(tx.transactionId)) { reject(tx, "release and its deferred original are both present; whether both carry the money is not documented"); continue; }
        if (tx.amountProblem || tx.currencyProblem) { reject(tx, "no usable totalAmount"); continue; }
        if (tx.transactionStatus === "DEFERRED") {
            stats.deferred++;
            deferred.push({ ...describe(tx, null), deferralReason: tx.deferral?.reason || null,
                maturityDate: tx.deferral?.maturityDate ? tx.deferral.maturityDate.toISOString() : null });
            continue;
        }
        if (!["RELEASED", "DEFERRED_RELEASED"].includes(tx.transactionStatus)) { reject(tx, `unknown transaction status ${tx.transactionStatus}`); continue; }

        const orderKind = mapping.orderTypes?.[tx.transactionType];
        const nonOrderKind = mapping.nonOrderTypes?.[tx.transactionType];
        if (orderKind) {
            if (!tx.orderId || (tx.relatedIds.ORDER_ID || []).length !== 1) { reject(tx, `${orderKind} transaction without exactly one ORDER_ID`); continue; }
            if (orderKind === "serviceFee") {
                const leaves = tx.breakdowns.filter((b) => b.leaf);
                const built = itemLists(leaves, mapping, tx.currencyCode);
                if (built.reason) { reject(tx, built.reason); continue; }
                if (!leaves.length || built.lists.charge.length || built.lists.promotion.length || built.lists.withheld.length) { reject(tx, "a service fee needs fee breakdowns only"); continue; }
                if (sumCents(leaves.map((leaf) => leaf.amount)) !== cents(tx.totalAmount)) { reject(tx, "fee breakdowns do not add up to the transaction total"); continue; }
                financialEvents.ServiceFeeEventList.push({ AmazonOrderId: tx.orderId,
                    FeeList: built.lists.fee.map((f) => ({ FeeType: f.type, FeeAmount: f.money })) });
                stats.used++;
                continue;
            }
            if (!tx.items.length) { reject(tx, `${orderKind} transaction without items`); continue; }
            const items = tx.items.map((item) => adaptItem(item, orderKind, mapping, tx.currencyCode));
            const failed = items.find((result) => result.reason);
            if (failed) { reject(tx, failed.reason); continue; }
            // The writer persists item-level money only, so money the items do not carry would vanish.
            if (sumCents(tx.items.map((item) => item.totalAmount)) !== cents(tx.totalAmount)) { reject(tx, "money outside the items (order-level charges or fees) is not itemized"); continue; }
            const event = { AmazonOrderId: tx.orderId, PostedDate: tx.rawPostedDate, MarketplaceName: tx.marketplaceName };
            if (orderKind === "shipment") financialEvents.ShipmentEventList.push({ ...event, ShipmentItemList: items.map((r) => r.item) });
            else financialEvents.RefundEventList.push({ ...event, ShipmentItemAdjustmentList: items.map((r) => r.item) });
            stats.used++;
            continue;
        }
        if (nonOrderKind === "advertising") {
            if (tx.orderId) { reject(tx, "advertising transaction carries an ORDER_ID"); continue; }
            const invoices = tx.relatedIds.INVOICE_ID || [];
            if (invoices.length !== 1) { reject(tx, "advertising transaction without exactly one INVOICE_ID (the writer keys ads rows by invoice)"); continue; }
            const base = tx.breakdowns.find((b) => b.path === mapping.adsBreakdowns.base);
            const tax = tx.breakdowns.find((b) => b.path === mapping.adsBreakdowns.tax);
            if (!base || !tax || base.amount === null || tax.amount === null || base.currencyCode !== tx.currencyCode || tax.currencyCode !== tx.currencyCode) { reject(tx, "advertising transaction without usable base and tax breakdowns"); continue; }
            if (cents(base.amount) + cents(tax.amount) !== cents(tx.totalAmount)) { reject(tx, "advertising base + tax does not equal the total"); continue; }
            financialEvents.ProductAdsPaymentEventList.push({ postedDate: tx.rawPostedDate, invoiceId: invoices[0],
                baseValue: v0Money(base.amount, tx.currencyCode), taxValue: v0Money(tax.amount, tx.currencyCode),
                transactionValue: v0Money(tx.totalAmount, tx.currencyCode) });
            stats.used++;
            continue;
        }
        reject(tx, `no reviewed mapping for transaction type ${tx.transactionType}`);
    }

    // 3. SAFE-T from the claim source, one event per claim ID.
    const claims = new Map();
    for (const claim of safetClaims) {
        stats.safetClaims++;
        const built = adaptSafetClaim(claim);
        if (built.reason) { unresolved.push({ safetClaimId: claim?.claimId ?? null, reason: `SAFE-T claim: ${built.reason}` }); continue; }
        const prior = claims.get(built.event.SAFETClaimId);
        if (!prior) { claims.set(built.event.SAFETClaimId, built.event); continue; }
        if (prior.conflict) continue;
        const same = prior.ReimbursedAmount.CurrencyCode === built.event.ReimbursedAmount.CurrencyCode
            && cents(prior.ReimbursedAmount.CurrencyAmount) === cents(built.event.ReimbursedAmount.CurrencyAmount);
        if (same) { stats.safetDuplicatesCollapsed++; continue; }
        claims.set(built.event.SAFETClaimId, { conflict: true });
        unresolved.push({ safetClaimId: built.event.SAFETClaimId, reason: "SAFE-T claim given twice with different amounts" });
    }
    for (const event of claims.values()) if (!event.conflict) financialEvents.SAFETReimbursementEventList.push(event);

    return { financialEvents, deferred, unresolved, stats };
}

// ---------------------------------------------------------------- practice by-order callers

const ORDER_ID_TEXT = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/**
 * The replacement for GET /finances/v0/orders/{orderId}/financialEvents (practice by-order calls).
 * Calls listTransactions with the documented related-identifier filter (relatedIdentifierName=ORDER_ID), with no
 * posted dates (not required with a related identifier) and no marketplaceId (Amazon: leave it out for US MFN
 * orders). Returns the same FinancialEvents shape the v0 call returned, plus `deferred` and `unresolved`.
 * Refuses a response holding a transaction of another order (the filter was not applied).
 */
async function fetchOrderFinancialEvents({ request, endpoint, accessToken, meta, orderId, mapping = DEFAULT_ADAPTER_MAPPING, safetClaims = [] }) {
    if (typeof orderId !== "string" || !ORDER_ID_TEXT.test(orderId)) throw new Error("fetchOrderFinancialEvents needs an Amazon order ID");
    const transactions = await fetchTransactions({ request, endpoint, accessToken, meta, relatedIdentifier: { name: "ORDER_ID", value: orderId } });
    for (const raw of transactions) {
        const ids = (raw?.relatedIdentifiers || []).filter((r) => r?.relatedIdentifierName === "ORDER_ID").map((r) => String(r.relatedIdentifierValue));
        if (!ids.includes(orderId) || ids.some((id) => id !== orderId)) throw new Error("listTransactions returned a transaction for another order; the ORDER_ID filter was not applied");
    }
    const adapted = adaptTransactions(transactions, mapping, { safetClaims });
    return { FinancialEvents: adapted.financialEvents, deferred: adapted.deferred, unresolved: adapted.unresolved, stats: adapted.stats };
}

// ---------------------------------------------------------------- Profit Analysis totals

const keyOf = (filter) => JSON.stringify(Object.keys(filter).sort().map((k) => [k, filter[k] instanceof Date ? filter[k].toISOString() : filter[k]]));
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const round2 = (value) => Math.round(value * 100) / 100;
const PAYMENT_TYPES = ["Order Payment", "Refund"];
const EASY_SHIP = "Amazon Easy Ship Charges";

/**
 * The rows the writer's bulk upserts leave behind (same filter = same row, last $set wins), then the amounts
 * Profit Analysis and its siblings read from the transactions collection, per order and per order + SKU:
 *   per order (profitAnalysis summary/monthly): refunded (Refund totalProductCharges), amazonFees (totalAmazonFees
 *     of Order Payment and Refund rows), shippingFees (Easy Ship totalAmazonFees), otherCost (itemTDS +
 *     mfnPostageFee + tcsIGST), principal (Order Payment principal, read by campaign hourly sales);
 *   per order + SKU (profitAnalysis SKU view): commission, fbaPickPack, fbaWeight, closingFees, easyShipFees,
 *     techFees and amazonFees as absolute values, otherCost (itemTDS + non-Easy-Ship mfnPostageFee + tcsIGST).
 * Rows without an order (ads, adjustments, SAFE-T, non-order service fees) are not read by Profit Analysis; they
 * are counted in `notReadByProfitAnalysis` so they are not lost from view.
 */
function profitAnalysisTotals(bulkOps) {
    const rows = new Map();
    for (const op of bulkOps) {
        const { filter, update } = op.updateOne;
        const key = keyOf(filter);
        rows.set(key, { ...(rows.get(key) || {}), ...update.$set });
    }
    const orders = {};
    const skus = {};
    const notReadByProfitAnalysis = {};
    for (const row of rows.values()) {
        if (!row.amazonOrderId) {
            const entry = notReadByProfitAnalysis[row.transactionType] ||= { rows: 0, total: 0 };
            entry.rows++;
            entry.total += num(row.total);
            continue;
        }
        const o = orders[row.amazonOrderId] ||= { refunded: 0, amazonFees: 0, shippingFees: 0, otherCost: 0, principal: 0, refundRows: 0 };
        if (row.transactionType === "Refund") { o.refunded += num(row.totalProductCharges); o.refundRows++; }
        if (PAYMENT_TYPES.includes(row.transactionType)) o.amazonFees += num(row.totalAmazonFees);
        if (row.transactionType === EASY_SHIP) o.shippingFees += num(row.totalAmazonFees);
        if (row.transactionType === "Order Payment") o.principal += num(row.principal);
        o.otherCost += num(row.itemTDS) + num(row.mfnPostageFee) + num(row.tcsIGST);
        if (!row.sellerSKU) continue;
        const s = skus[`${row.amazonOrderId}|${row.sellerSKU}`] ||= { commission: 0, fbaPickPack: 0, fbaWeight: 0, closingFees: 0, easyShipFees: 0, techFees: 0, amazonFees: 0, otherCost: 0 };
        s.commission += Math.abs(num(row.commission));
        s.fbaPickPack += Math.abs(num(row.fbaPerUnitFulfillmentFee));
        s.fbaWeight += Math.abs(num(row.fbaWeightBasedFee));
        s.closingFees += Math.abs(num(row.fixedClosingFee)) + Math.abs(num(row.variableClosingFee));
        s.easyShipFees += Math.abs(num(row.mfnPostageFee));
        s.techFees += Math.abs(num(row.technologyFee));
        if (PAYMENT_TYPES.includes(row.transactionType)) s.amazonFees += Math.abs(num(row.totalAmazonFees));
        s.otherCost += num(row.itemTDS) + (row.transactionType !== EASY_SHIP ? num(row.mfnPostageFee) : 0) + num(row.tcsIGST);
    }
    const rounded = (map) => Object.fromEntries(Object.keys(map).sort().map((k) => [k, Object.fromEntries(Object.entries(map[k]).map(([f, v]) => [f, round2(v)]))]));
    return { rows: rows.size, orders: rounded(orders), skus: rounded(skus), notReadByProfitAnalysis: rounded(notReadByProfitAnalysis) };
}

/** Field by field, to the cent; a key present on one side only is a difference. */
function compareProfitTotals(a, b) {
    const differences = [];
    for (const section of ["orders", "skus", "notReadByProfitAnalysis"]) {
        for (const key of new Set([...Object.keys(a[section]), ...Object.keys(b[section])])) {
            const x = a[section][key];
            const y = b[section][key];
            if (!x || !y) { differences.push({ section, key, field: "*", a: x ? "present" : "absent", b: y ? "present" : "absent" }); continue; }
            for (const field of new Set([...Object.keys(x), ...Object.keys(y)])) {
                if (cents(x[field] ?? 0) !== cents(y[field] ?? 0)) differences.push({ section, key, field, a: x[field], b: y[field] });
            }
        }
    }
    return { match: differences.length === 0, differences };
}

// ---------------------------------------------------------------- cutover gate

const REQUIRED_EVIDENCE_WINDOWS = ["US", "IN", "SAFE-T"];

/**
 * Which Finance source the writer may use. Default and fallback: "v0". "v2024" only when the setting asks for it
 * AND the recorded reviewer evidence covers TEST_RUNS.md 4.3: a reviewer, a review date, and one window per label
 * (US, IN, SAFE-T), each with the comparison passed, Profit Analysis totals matched and no unresolved adapter output.
 * Anything else stays on v0 and says why. The writer does not call this yet: wiring it in is the reviewed
 * cutover change, made only after this returns "v2024" for the recorded evidence.
 */
function resolveWriterSource({ setting = process.env.FINANCE_WRITER_SOURCE, evidence = null } = {}) {
    const requested = setting === undefined || setting === null || setting === "" ? "v0" : setting;
    if (requested === "v0") return { source: "v0", refused: null };
    if (requested !== "v2024") return { source: "v0", refused: `unknown FINANCE_WRITER_SOURCE "${requested}"` };
    if (!evidence || typeof evidence !== "object") return { source: "v0", refused: "no reviewer evidence recorded" };
    if (!cited(evidence.reviewer)) return { source: "v0", refused: "evidence names no reviewer" };
    if (!evidence.reviewedAt || Number.isNaN(Date.parse(evidence.reviewedAt))) return { source: "v0", refused: "evidence has no review date" };
    const windows = Array.isArray(evidence.windows) ? evidence.windows : [];
    for (const label of REQUIRED_EVIDENCE_WINDOWS) {
        const window = windows.find((w) => w?.label === label);
        if (!window) return { source: "v0", refused: `evidence has no ${label} window` };
        if (window.comparisonPassed !== true) return { source: "v0", refused: `${label} window: comparison did not pass` };
        if (window.profitAnalysisMatched !== true) return { source: "v0", refused: `${label} window: Profit Analysis totals did not match` };
        if (window.adapterUnresolved !== 0) return { source: "v0", refused: `${label} window: adapter output has unresolved transactions` };
    }
    return { source: "v2024", refused: null };
}

module.exports = {
    DEFAULT_ADAPTER_MAPPING, adapterMappingProblems, adaptTransactions, fetchOrderFinancialEvents,
    profitAnalysisTotals, compareProfitTotals, resolveWriterSource, REQUIRED_EVIDENCE_WINDOWS,
};
