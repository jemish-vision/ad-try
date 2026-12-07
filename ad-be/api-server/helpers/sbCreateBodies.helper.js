/**
 * Sponsored Brands create: the exact request bodies, and the check that a resource Amazon returns is the one such a
 * body creates.
 *
 * The controller sends what these builders return, and recovery compares a lookup candidate against the same
 * objects. So "every field this request sent" is literally the body that was (or would be) sent, logo and crop
 * included, not a hand-picked list. Pure functions: no Amazon calls.
 */
const mc = require("./sbManualCollection.helper");
const { idString } = require("./amazonId.helper");

/** Entity ID fields: compared as exact validated ID text, never as numbers. */
const ID_FIELDS = new Set(["campaignId", "adGroupId", "adId", "portfolioId", "keywordId", "targetId"]);
const DECIMAL = /^-?[0-9]+(\.[0-9]+)?$/;
/** A number, or decimal text, as a number only while it is exact; null otherwise (then values compare as text). */
function exactNumber(v) {
    const n = typeof v === "number" ? v : (typeof v === "string" && DECIMAL.test(v) ? Number(v) : NaN);
    if (!Number.isFinite(n)) return null;
    if (Number.isInteger(n) && !Number.isSafeInteger(n)) return null;
    return n;
}

/** POST /sb/v4/campaigns item, from the normalized campaign (sbCreateRequest.helper.js). */
function buildCampaignBody(campaign) {
    // bidOptimization false needs at least one placement adjustment: Amazon refuses the campaign otherwise.
    // validateSBCreateRequest refuses a request without one before anything is sent.
    return {
        name: campaign.name,
        budget: campaign.budget,
        budgetType: campaign.budgetType,
        ...(campaign.startDate && { startDate: campaign.startDate }), // YYYY-MM-DD
        ...(campaign.endDate && { endDate: campaign.endDate }),
        state: "ENABLED",
        bidding: {
            bidOptimization: false,
            bidAdjustmentsByPlacement: campaign.bidAdjustmentsByPlacement,
        },
        ...(campaign.siteRestrictions && { siteRestrictions: campaign.siteRestrictions }),
        ...(campaign.brandEntityId && { brandEntityId: campaign.brandEntityId }),
        ...(campaign.portfolioId && { portfolioId: campaign.portfolioId }),
    };
}

/** POST /sb/v4/adGroups item. */
function buildAdGroupBody({ campaignId, name }) {
    return { campaignId, name, state: "ENABLED" };
}

const AD_PATH = Object.freeze({ manualCollection: mc.PATH, storeSpotlight: "/sb/v4/ads/storeSpotlight", video: "/sb/v4/ads/video" });

/** POST /sb/v4/ads/{format} item, from the validated request body. Returns { path, ad }. */
function buildAdBody({ format, adGroupId, creative = {}, landingPageType, storePageUrl }) {
    if (format === "manualCollection") {
        return { path: AD_PATH.manualCollection, ad: mc.buildManualCollectionBody({ adGroupId, creative, landingPageType, storePageUrl }).ads[0] };
    }
    if (format === "storeSpotlight") {
        return { path: AD_PATH.storeSpotlight, ad: {
            adGroupId,
            name: creative.name,
            state: "ENABLED",
            creative: {
                brandName: creative.brandName,
                brandLogoAssetID: creative.brandLogoAssetID,
                headline: creative.headline,
                subpages: creative.asins.map((asin) => ({ pageTitle: creative.name, asin, url: storePageUrl })),
            },
            landingPage: landingPageType === "store"
                ? { pageType: "STORE", url: storePageUrl }
                : { pageType: "PRODUCT_LIST", asins: creative.asins },
        } };
    }
    if (format === "video") {
        return { path: AD_PATH.video, ad: {
            adGroupId,
            name: creative.name,
            state: "ENABLED",
            creative: {
                ...(creative.brandName && { brandName: creative.brandName }),
                ...(creative.brandLogoAssetID && { brandLogoAssetID: creative.brandLogoAssetID }),
                ...(creative.headline && { headline: creative.headline }),
                videoAssetIds: Array.isArray(creative.videoAssetIds) ? creative.videoAssetIds : [creative.videoAssetId],
                ...(Array.isArray(creative.asins) && creative.asins.length && { asins: creative.asins }),
            },
        } };
    }
    throw new Error(`Unsupported SB ad format: ${format}`); // validation refuses it earlier
}

const absent = (v) => v === undefined || v === null || v === "";
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A field of `obj` by name; Amazon spells some names differently across schemas (brandLogoAssetID / brandLogoAssetId). */
function field(obj, key) {
    if (!isPlain(obj)) return undefined;
    if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
    const k = Object.keys(obj).find((x) => x.toLowerCase() === key.toLowerCase());
    return k === undefined ? undefined : obj[k];
}

/**
 * Compare what was sent with what Amazon returned. Every leaf that was sent must be present and equal: scalars by
 * value (numbers numerically), lists of scalars as sets, lists of objects element by element (order-free), objects
 * key by key. Fields Amazon adds are ignored. Returns { differs: [paths], missing: [paths] }.
 */
/**
 * Placement bid adjustments, matched by placement. Amazon returns every placement it supports, filling the ones
 * not sent with 0 (live: two sent, DETAIL_PAGE and HOME came back at 0). So: each sent placement must come back
 * once with the same percentage; any other placement may come back only at 0; a placement listed twice, a
 * changed or missing sent value, or an unrequested nonzero adjustment differs.
 */
function comparePlacements(sent, actual, path, out) {
    if (!Array.isArray(actual)) { out.differs.push(path); return; }
    const returned = new Map();
    for (const entry of actual) {
        const placement = isPlain(entry) && typeof entry.placement === "string" ? entry.placement : null;
        const percentage = isPlain(entry) ? exactNumber(entry.percentage) : null;
        if (placement === null || percentage === null || returned.has(placement)) { out.differs.push(path); return; }
        returned.set(placement, percentage);
    }
    const requested = new Set();
    for (const entry of sent) {
        requested.add(entry.placement);
        if (!returned.has(entry.placement)) out.differs.push(`${path}[${entry.placement}]`);
        else if (returned.get(entry.placement) !== exactNumber(entry.percentage)) out.differs.push(`${path}[${entry.placement}]`);
    }
    for (const [placement, percentage] of returned) {
        if (!requested.has(placement) && percentage !== 0) out.differs.push(`${path}[${placement}]`);
    }
}

function compareSent(sent, actual, path = "", out = { differs: [], missing: [] }) {
    if (absent(sent)) return out;
    if (absent(actual)) { out.missing.push(path); return out; }
    if (path.split(".").pop() === "bidAdjustmentsByPlacement" && Array.isArray(sent)) {
        comparePlacements(sent, actual, path, out);
        return out;
    }
    if (ID_FIELDS.has(path.split(".").pop())) {
        // A returned ID that is not a valid ID (0, "0", an unsafe number) is no evidence; a valid other ID differs.
        if (idString(actual) === null) out.missing.push(path);
        else if (idString(actual) !== idString(sent)) out.differs.push(path);
        return out;
    }
    if (Array.isArray(sent)) {
        if (!Array.isArray(actual)) { out.differs.push(path); return out; }
        if (sent.every((v) => !isPlain(v) && !Array.isArray(v))) {
            const a = new Set(actual.map(String));
            const s = new Set(sent.map(String));
            if (a.size !== s.size || [...s].some((v) => !a.has(v))) out.differs.push(path);
            return out;
        }
        if (sent.length !== actual.length) { out.differs.push(path); return out; }
        const used = new Set();
        sent.forEach((item, i) => {
            const results = actual.map((cand, j) => (used.has(j) ? null : compareSent(item, cand, `${path}[${i}]`)));
            const exact = results.findIndex((r) => r && !r.differs.length && !r.missing.length);
            if (exact > -1) { used.add(exact); return; }
            const partial = results.find((r) => r && !r.differs.length);
            if (partial) out.missing.push(...partial.missing);
            else out.differs.push(`${path}[${i}]`);
        });
        return out;
    }
    if (isPlain(sent)) {
        if (!isPlain(actual)) { out.differs.push(path); return out; }
        for (const [k, v] of Object.entries(sent)) compareSent(v, field(actual, k), path ? `${path}.${k}` : k, out);
        return out;
    }
    // Numbers compare numerically only while both are exact; otherwise as text, so 9007199254740993 never equals 9007199254740992.
    const a = exactNumber(sent);
    const b = exactNumber(actual);
    const numeric = (typeof sent === "number" || typeof actual === "number") && a !== null && b !== null;
    const equal = numeric ? a === b : String(sent) === String(actual);
    if (!equal) out.differs.push(path);
    return out;
}

module.exports = { AD_PATH, ID_FIELDS, buildCampaignBody, buildAdGroupBody, buildAdBody, compareSent, field };
