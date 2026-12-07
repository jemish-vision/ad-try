"use strict";

/**
 * Batch fee estimates (Product Fees v0 getMyFeesEstimates, POST /products/fees/v0/feesEstimate).
 * One request replaces one getMyFeesEstimateForASIN call per item. Amazon returns one
 * FeesEstimateResult per request, each with its own Status; results are matched back to the
 * input by the caller-supplied Identifier, never by position.
 */
const MAX_BATCH_ITEMS = 20; // Amazon's limit per getMyFeesEstimates request

/** @param entries [{ key, asin, price, shipping, isFba }] — `key` must be unique in the batch */
function buildFeesBatch(entries, { marketplaceId, currency }) {
    if (entries.length > MAX_BATCH_ITEMS) throw new Error(`A fee estimate batch holds at most ${MAX_BATCH_ITEMS} items`);
    return entries.map((entry) => ({
        IdType: "ASIN",
        IdValue: entry.asin,
        FeesEstimateRequest: {
            MarketplaceId: marketplaceId,
            IsAmazonFulfilled: entry.isFba,
            Identifier: entry.key,
            PriceToEstimateFees: {
                ListingPrice: { CurrencyCode: currency, Amount: entry.price },
                Shipping: { CurrencyCode: currency, Amount: entry.shipping },
            },
        },
    }));
}

const errorText = (error) => error?.Message || error?.Code || error?.Detail || null;

/**
 * @returns Map key -> { result } | { error }. An entry Amazon did not answer gets an error,
 *          so a partial response is never mistaken for a complete one.
 */
function matchFeesResults(entries, response) {
    const results = Array.isArray(response) ? response : Array.isArray(response?.payload) ? response.payload : null;
    const byKey = new Map();
    if (!results) {
        for (const entry of entries) byKey.set(entry.key, { error: "Amazon returned no fee estimates" });
        return byKey;
    }
    const expected = new Set(entries.map((entry) => entry.key));
    for (const result of results) {
        const key = result?.FeesEstimateIdentifier?.SellerInputIdentifier;
        if (!expected.has(key) || byKey.has(key)) continue;
        if (result.Status === "Success" && result.FeesEstimate) byKey.set(key, { result });
        else byKey.set(key, { error: errorText(result.Error) || `Fee estimate status ${result.Status || "unknown"}` });
    }
    for (const entry of entries) {
        if (!byKey.has(entry.key)) byKey.set(entry.key, { error: "Amazon returned no fee estimate for this item" });
    }
    return byKey;
}

module.exports = { buildFeesBatch, matchFeesResults, MAX_BATCH_ITEMS };
