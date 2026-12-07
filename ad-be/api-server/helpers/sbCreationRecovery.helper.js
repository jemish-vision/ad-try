/**
 * Sponsored Brands create: Amazon contracts and parsing used by the create workflow (helpers/sbCreateWorkflow.helper.js).
 *
 *  - classifyError: a thrown request is "rejected" (Amazon refused: nothing created) or "ambiguous" (no answer:
 *    it may have been applied).
 *  - LIST / listBody: SB v4 list operations (SponsoredBrands_prod_3p.json: POST /sb/v4/campaigns/list,
 *    /sb/v4/adGroups/list, /sb/v4/ads/list with campaignIdFilter / adGroupIdFilter / adIdFilter and
 *    nameFilter {queryTermMatchType: "EXACT_MATCH"}), used to verify IDs and reconcile unclear creates.
 *  - confirmedId: the v4 207 create response; only a listed success with an ID counts.
 *  - targetingPlan / itemRequest / parseItemResults: SB v3 keyword and target creates, per item.
 */

const STEPS = Object.freeze(["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"]);
const ACTIVE_STATES = Object.freeze(["ENABLED", "PAUSED"]);

const LIST = Object.freeze({
    campaigns: { path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json", key: "campaigns" },
    adGroups: { path: "/sb/v4/adGroups/list", media: "application/vnd.sbadgroupresource.v4+json", key: "adGroups" },
    ads: { path: "/sb/v4/ads/list", media: "application/vnd.sbadresource.v4+json", key: "ads" },
});

// IDs are exact text: positive decimal strings, or safe positive integers (amazonId.helper.js).
const { idString, isId, sameId, parseJsonExact } = require("./amazonId.helper");

/**
 * How a thrown request failed. A 4xx other than 408/429 means Amazon refused it: nothing was created.
 * 429 means it was throttled before processing: nothing was created, retry later. Anything without a
 * response (timeout, reset), a 408, or a 5xx means the outcome is unknown: Amazon may have created it.
 */
function classifyError(error) {
    const status = error?.response?.status;
    const amazonMessage = error?.response?.data?.message || error?.response?.data?.details || error?.response?.data?.code;
    if (status === 429) return { outcome: "rejected", retryable: true, httpStatus: status, message: `Amazon throttled the request (429). Nothing was created; retry later.` };
    if (status && status >= 400 && status < 500 && status !== 408) {
        return { outcome: "rejected", retryable: false, httpStatus: status, message: `Amazon refused the request (${status})${amazonMessage ? `: ${amazonMessage}` : "."}` };
    }
    return { outcome: "ambiguous", retryable: true, httpStatus: status || null,
        message: `No confirmed answer from Amazon (${status ? `HTTP ${status}` : error?.code || error?.message || "no response"}). The request may have been applied.` };
}

/** v4 list body that finds one entity by ID or exact name, inside its parent. */
function listBody(kind, { id, name, campaignId, adGroupId }) {
    const stateFilter = { include: [...ACTIVE_STATES] };
    const nameFilter = name ? { nameFilter: { queryTermMatchType: "EXACT_MATCH", include: [String(name)] } } : {};
    if (kind === "campaigns") return { stateFilter, maxResults: 10, ...(id ? { campaignIdFilter: { include: [String(id)] } } : nameFilter) };
    if (kind === "adGroups") return { stateFilter, maxResults: 10, campaignIdFilter: { include: [String(campaignId)] },
        ...(id ? { adGroupIdFilter: { include: [String(id)] } } : nameFilter) };
    if (kind === "ads") return { stateFilter, maxResults: 10, adGroupIdFilter: { include: [String(adGroupId)] },
        ...(id ? { adIdFilter: { include: [String(id)] } } : nameFilter) };
    throw new Error(`Unknown SB list kind: ${kind}`);
}

/** The v4 create responses are 207 multi-status: { <key>: { success: [{ index, <idKey> }], error: [...] } }. */
function confirmedId(data, key, idKey) {
    const block = data?.[key];
    const failure = block?.error?.[0];
    if (failure) {
        const messages = (failure.errors || []).map((e) => {
            const value = e?.errorValue && Object.values(e.errorValue)[0];
            return value?.message || e?.errorType || "Amazon rejected the request";
        });
        return { ok: false, outcome: "rejected", message: messages.join(" ") || "Amazon rejected the request." };
    }
    const raw = block?.success?.[0]?.[idKey];
    if (raw === undefined || raw === null || raw === "") {
        return { ok: false, outcome: "ambiguous", message: `Amazon did not return a ${idKey}; the result is unconfirmed.` };
    }
    const id = idString(raw);
    if (!id) return { ok: false, outcome: "ambiguous", message: `Amazon returned ${idKey} ${JSON.stringify(raw)}, which is not a valid ID; the result is unconfirmed.` };
    return { ok: true, id };
}

// ---- Targeting and negative targeting, per item ---------------------------------------------
//
// Contract: Amazon Ads API - Sponsored Brands v3 (sponsored-brands/3-0/openapi.yaml, info.version 3.0).
//   POST /sb/keywords          body: array (max 100)               207 application/vnd.sbkeywordresponse.v3+json:
//                              one result per request item, in request order: { keywordId, code, errors[] }
//   POST /sb/negativeKeywords  body: array (max 100)               207 same keyword response, an array
//   POST /sb/targets           body: { targets: [...] } (max 100)  { createTargetSuccessResults: [{ targetRequestIndex, targetId }],
//                                                                    createTargetErrorResults: [{ targetRequestIndex, code, details }] }
//   POST /sb/negativeTargets   body: { negativeTargets: [...] }     same two lists
// An item counts as created only when Amazon returns its ID with no error. An item Amazon rejects is "failed"
// (safe to correct and send again); an item with no result is "unconfirmed" (Amazon may have created it).

const ITEM_STEPS = Object.freeze(["targeting", "negativeKeywords", "negativeTargets"]);
const ITEM_BATCH = 100;

const ITEM_KIND = Object.freeze({
    keywords: { path: "/sb/keywords", shape: "keywordList", wrap: null, accept: null },
    targets: { path: "/sb/targets", shape: "targetLists", wrap: "targets", accept: null },
    negativeKeywords: { path: "/sb/negativeKeywords", shape: "keywordList", wrap: null, accept: "application/vnd.sbkeywordresponse.v3+json" },
    negativeTargets: { path: "/sb/negativeTargets", shape: "targetLists", wrap: "negativeTargets", accept: "application/vnd.sbcreatenegativetargetsrequest.v3+json" },
});

/**
 * The items one step sends, each with a stable identity (so a retry skips what Amazon already confirmed, even
 * if bids or order change) and a builder for the request item. Bodies are unchanged from the earlier
 * AddSBTargeting / AddSBNegativeTargeting. Duplicate identities in one step are refused before any call.
 */
function targetingPlan(step, body = {}) {
    let kind = null;
    let items = [];
    if (step === "targeting" && body.sbTargetType === "keyword" && body.sbKeywordTargeting?.length) {
        kind = "keywords";
        items = body.sbKeywordTargeting.map((k, index) => {
            const keywordText = `${k?.keyword}`;
            const matchType = `${k?.matchType}`.toLowerCase();
            return { index, field: `sbKeywordTargeting[${index}]`, identity: `kw|${matchType}|${keywordText}`, label: { keywordText, matchType },
                build: (ids) => ({ ...ids, keywordText, matchType, bid: parseFloat(k?.bid) }) };
        });
    } else if (step === "targeting" && body.sbTargetType === "product" && body.sbProductTargeting?.length) {
        kind = "targets";
        items = body.sbProductTargeting.map((t, index) => ({ index, field: `sbProductTargeting[${index}]`, identity: `asin|${t?.asin}`, label: { asin: t?.asin },
            build: (ids) => ({ ...ids, bid: parseFloat(t?.bid), expressions: [{ type: "asinSameAs", value: t?.asin }] }) }));
    } else if (step === "negativeKeywords" && body.negativeKeywords?.length) {
        kind = "negativeKeywords";
        items = body.negativeKeywords.map((k, index) => {
            const keywordText = `${k?.keyword}`;
            const matchType = k?.matchType?.toUpperCase() === "NEGATIVE_EXACT" ? "negativeExact" : "negativePhrase";
            return { index, field: `negativeKeywords[${index}]`, identity: `nkw|${matchType}|${keywordText}`, label: { keywordText, matchType },
                build: (ids) => ({ ...ids, keywordText, matchType }) };
        });
    } else if (step === "negativeTargets" && body.negativeProducts?.length) {
        kind = "negativeTargets";
        items = body.negativeProducts.map((p, index) => ({ index, field: `negativeProducts[${index}]`, identity: `nasin|${p?.product?.asin}`, label: { asin: p?.product?.asin },
            build: (ids) => ({ ...ids, expressions: [{ type: "asinSameAs", value: p?.product?.asin }] }) }));
    }
    const errors = [];
    const seen = new Map();
    for (const item of items) {
        if (seen.has(item.identity)) errors.push({ field: item.field, message: `${item.field} repeats ${item.field.split("[")[0]}[${seen.get(item.identity)}]; each item may appear once.` });
        else seen.set(item.identity, item.index);
    }
    return { step, kind, items, errors };
}

/** Request path, body and Accept header for one batch of items. */
function itemRequest(kind, payloads) {
    const k = ITEM_KIND[kind];
    return { path: k.path, data: k.wrap ? { [k.wrap]: payloads } : payloads, accept: k.accept };
}

const keywordErrorMessage = (r) => {
    const e = (r?.errors || [])[0];
    const detail = e?.KeywordError || e;
    return detail?.message || detail?.reason || r?.details || r?.code || "Amazon rejected the item.";
};

/**
 * Per-item results for a batch of `count` items, in request order: { status: succeeded | failed | unconfirmed, id?, message? }.
 * Anything that does not match the documented shape leaves the item unconfirmed, never succeeded.
 */
function parseItemResults(kind, data, count) {
    const out = Array.from({ length: count }, () => ({ status: "unconfirmed", message: "Amazon returned no result for this item." }));
    if (ITEM_KIND[kind].shape === "keywordList") {
        const list = Array.isArray(data) ? data : (count === 1 && data && typeof data === "object" ? [data] : null);
        if (!list) return out;
        for (let i = 0; i < count; i++) {
            const r = list[i];
            if (!r || typeof r !== "object") continue;
            const failed = (Array.isArray(r.errors) && r.errors.length > 0) || (r.code !== undefined && r.code !== "SUCCESS");
            if (failed) out[i] = { status: "failed", code: r.code, message: keywordErrorMessage(r) };
            else if (isId(r.keywordId)) out[i] = { status: "succeeded", id: idString(r.keywordId) };
        }
        return out;
    }
    const success = Array.isArray(data?.createTargetSuccessResults) ? data.createTargetSuccessResults : [];
    const failure = Array.isArray(data?.createTargetErrorResults) ? data.createTargetErrorResults : [];
    for (const r of failure) {
        const i = Number(r?.targetRequestIndex);
        if (Number.isInteger(i) && i >= 0 && i < count) out[i] = { status: "failed", code: r.code, message: r.details || r.code || "Amazon rejected the item." };
    }
    for (const r of success) {
        const i = Number(r?.targetRequestIndex);
        if (!Number.isInteger(i) || i < 0 || i >= count || out[i].status === "failed") continue;
        if (isId(r.targetId)) out[i] = { status: "succeeded", id: idString(r.targetId) };
    }
    return out;
}

module.exports = {
    STEPS, LIST, ITEM_STEPS, ITEM_BATCH, isId, idString, sameId, parseJsonExact, classifyError, listBody, confirmedId, targetingPlan, itemRequest, parseItemResults,
};
