/**
 * Sponsored Brands Manual Collection ads (ADS-01): POST /sb/v4/ads/manualCollection.
 *
 * Contract source: Amazon Ads "Sponsored Brands" OpenAPI (SponsoredBrands_prod_3p.json, info.version 3.0,
 * operation CreateSponsoredBrandsManualCollectionAds), downloaded from Amazon's OpenAPI distribution and
 * checked 2026-12-07.
 *   Headers:  Amazon-Advertising-API-ClientId, Amazon-Advertising-API-Scope (both required), Bearer token.
 *   Media:    request and response application/vnd.sbadresource.v4+json
 *   Request:  { ads: [1..10] of { adGroupId, name (1..255), state (ENABLED|PAUSED|PROPOSED),
 *               creative: { asins [3..10] (required), brandName (1..30, required), brandLogoAssetID?,
 *                           brandLogoCrop? {top,left,width,height}, title?, landingPage? { pageType: PRODUCT_LIST|STORE, url? } } } }
 *             There is no campaignId on the ad: the ad group carries the campaign association.
 *   Response: 207 { ads: { success: [{ index, adId, ad }], error: [{ index, errors: [{ errorType, errorValue: { otherError | rangeError: { message, reason, cause: { location, trigger } } } }] }] } }
 *             400/401/403/429/500 { code, details }
 *
 * The 32-character title limit is the product requirement for this task; the v4 spec declares `title`
 * as a plain string without a length limit. Manual Collection has no custom image and no headline field.
 */

const { idString } = require("./amazonId.helper");
const MEDIA_TYPE = "application/vnd.sbadresource.v4+json";
const PATH = "/sb/v4/ads/manualCollection";
const MIN_ASINS = 3;
const MAX_ASINS = 10;
const MAX_TITLE = 32;
const MAX_BRAND_NAME = 30;
const MAX_AD_NAME = 255;
const ASIN = /^[A-Z0-9]{10}$/;

const isManualCollection = (adFormat) => adFormat === "manualCollection" || adFormat === "productCollection";

/** "store" -> STORE, anything naming a product list (or nothing, as before) -> PRODUCT_LIST. */
function landingPageKind(landingPageType) {
    if (landingPageType === undefined || landingPageType === null || landingPageType === "") return "PRODUCT_LIST";
    const value = String(landingPageType).trim().toLowerCase().replace(/[\s_-]/g, "");
    if (value === "store") return "STORE";
    if (value === "productlist" || value === "asins" || value === "asinlist") return "PRODUCT_LIST";
    return null;
}

function validStoreUrl(url) {
    try {
        const parsed = new URL(String(url));
        return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
        return false;
    }
}

/**
 * Check the request before anything is created at Amazon. Returns a list of { field, message }.
 * Nothing is trimmed, truncated, de-duplicated or substituted: the seller fixes the input.
 */
function validateManualCollectionInput(body = {}) {
    const errors = [];
    const creative = body.creative || {};
    const asins = creative.asins;

    if (!Array.isArray(asins)) {
        errors.push({ field: "creative.asins", message: `Select ${MIN_ASINS} to ${MAX_ASINS} products (ASINs) for the collection.` });
    } else {
        if (asins.length < MIN_ASINS || asins.length > MAX_ASINS) {
            errors.push({ field: "creative.asins", message: `A Manual Collection needs ${MIN_ASINS} to ${MAX_ASINS} products; ${asins.length} selected.` });
        }
        const bad = asins.filter((a) => typeof a !== "string" || !ASIN.test(a));
        if (bad.length) errors.push({ field: "creative.asins", message: `These are not valid ASINs (10 capital letters or digits): ${bad.map(String).join(", ")}.` });
        const seen = new Set();
        const dupes = asins.filter((a) => (seen.has(a) ? true : (seen.add(a), false)));
        if (dupes.length) errors.push({ field: "creative.asins", message: `Each product can appear once; repeated: ${[...new Set(dupes)].join(", ")}.` });
    }

    if (creative.title !== undefined && creative.title !== null) {
        if (typeof creative.title !== "string" || !creative.title.trim()) {
            errors.push({ field: "creative.title", message: "Enter a title, or leave it out to let Amazon generate one." });
        } else if (creative.title.length > MAX_TITLE) {
            errors.push({ field: "creative.title", message: `The title is ${creative.title.length} characters; the limit is ${MAX_TITLE}. Shorten it.` });
        }
    }
    if (creative.headline !== undefined && creative.headline !== null && creative.headline !== "" && (creative.title === undefined || creative.title === null)) {
        errors.push({ field: "creative.headline", message: `Manual Collection ads have no headline. Send the text as creative.title (up to ${MAX_TITLE} characters) or leave it out.` });
    }

    if (typeof creative.brandName !== "string" || !creative.brandName.trim()) {
        errors.push({ field: "creative.brandName", message: "Enter the brand name." });
    } else if (creative.brandName.length > MAX_BRAND_NAME) {
        errors.push({ field: "creative.brandName", message: `The brand name is ${creative.brandName.length} characters; the limit is ${MAX_BRAND_NAME}.` });
    }

    if (typeof creative.name !== "string" || !creative.name.trim()) {
        errors.push({ field: "creative.name", message: "Enter an ad name." });
    } else if (creative.name.length > MAX_AD_NAME) {
        errors.push({ field: "creative.name", message: `The ad name is ${creative.name.length} characters; the limit is ${MAX_AD_NAME}.` });
    }

    if (creative.customImageAssetId || creative.customImage) {
        errors.push({ field: "creative.customImageAssetId", message: "Manual Collection ads do not show a custom image. Remove it or choose another ad format." });
    }

    const kind = landingPageKind(body.landingPageType);
    if (!kind) {
        errors.push({ field: "landingPageType", message: `Unknown landing page type "${body.landingPageType}". Use "store" or "productList".` });
    } else if (kind === "STORE" && !validStoreUrl(body.storePageUrl)) {
        errors.push({ field: "storePageUrl", message: "Choose the Store page to link to (a full https URL)." });
    }
    return errors;
}

/** Request body for one ad, from already-validated input. */
function buildManualCollectionBody({ adGroupId, creative, landingPageType, storePageUrl, state = "ENABLED" }) {
    const kind = landingPageKind(landingPageType);
    return {
        ads: [{
            adGroupId: String(adGroupId),
            name: creative.name,
            state,
            creative: {
                asins: [...creative.asins],
                brandName: creative.brandName,
                ...(creative.brandLogoAssetID ? { brandLogoAssetID: creative.brandLogoAssetID } : {}),
                ...(creative.brandLogoCrop ? { brandLogoCrop: creative.brandLogoCrop } : {}),
                ...(creative.title !== undefined && creative.title !== null ? { title: creative.title } : {}),
                // PRODUCT_LIST without url: Amazon builds the list page from the creative ASINs.
                landingPage: kind === "STORE" ? { pageType: "STORE", url: storePageUrl } : { pageType: "PRODUCT_LIST" },
            },
        }],
    };
}

function describeMutationError(error) {
    const value = error?.errorValue || {};
    const detail = value.rangeError || value.otherError || Object.values(value)[0] || {};
    const where = detail.cause?.location ? ` (${detail.cause.location}${detail.cause.trigger ? `: ${detail.cause.trigger}` : ""})` : "";
    const range = value.rangeError && (detail.lowerLimit || detail.upperLimit) ? ` [allowed ${detail.lowerLimit ?? ""}..${detail.upperLimit ?? ""}]` : "";
    return `${detail.message || error?.errorType || "Amazon rejected the ad"}${where}${range}`;
}

/**
 * Read the 207 multi-status body. An HTTP success is a creation only if every requested ad is in
 * `success` with an adId and nothing is in `error`.
 */
function parseManualCollectionResponse(data, requestedCount = 1) {
    const ads = data?.ads || {};
    const success = Array.isArray(ads.success) ? ads.success : [];
    const failed = Array.isArray(ads.error) ? ads.error : [];
    // Only a valid ID counts as created ("0", 0, an unsafe number or any other value leaves the ad unconfirmed).
    const created = success.map((s) => ({ s, adId: idString(s?.adId ?? s?.ad?.adId) })).filter((x) => x.adId)
        .map(({ s, adId }) => ({ index: Number(s.index), adId, ad: s.ad }));
    const errors = failed.map((f) => ({ index: Number(f.index), messages: (f.errors || []).map(describeMutationError) }));
    const missing = [];
    for (let i = 0; i < requestedCount; i++) {
        if (!created.some((c) => c.index === i) && !errors.some((e) => e.index === i)) missing.push(i);
    }
    return { ok: errors.length === 0 && missing.length === 0 && created.length === requestedCount, created, errors, missing };
}

module.exports = {
    MEDIA_TYPE, PATH, MIN_ASINS, MAX_ASINS, MAX_TITLE,
    isManualCollection, landingPageKind, validateManualCollectionInput, buildManualCollectionBody, parseManualCollectionResponse, describeMutationError,
};
