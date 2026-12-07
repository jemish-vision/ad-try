/**
 * createSBCampaigns request: validation and normalization, done before any Amazon write.
 *
 * Contracts (Amazon Ads OpenAPI):
 *  - SB v4 (SponsoredBrands_prod_3p.json): CreateCampaign name 1–128, budget number, budgetType DAILY|LIFETIME,
 *    startDate/endDate pattern YYYY-MM-DD (endDate needs startDate), siteRestrictions only [AMAZON_BUSINESS];
 *    ad group name 1–255; ads name 1–255; storeSpotlight creative brandName 1–30, headline 1–50, subpages exactly 3,
 *    landingPage required; video creative asins 0–1, videoAssetIds exactly 1, headline 1–50.
 *  - SB v3 (sponsored-brands/3-0): keyword matchType broad|exact|phrase, negative keyword negativeExact|negativePhrase,
 *    product targets asinSameAs, at most 100 items per create request (sent in batches).
 *
 * Returns { errors: [{ field, message }], request } where `request` holds the normalized values the
 * workflow sends, and `hashes` binds each step to the inputs that produce it.
 */
const crypto = require("crypto");
const mc = require("./sbManualCollection.helper");
const recovery = require("./sbCreationRecovery.helper");

const FORMATS = Object.freeze({ manualCollection: "manualCollection", productCollection: "manualCollection", storeSpotlight: "storeSpotlight", video: "video" });
const ASIN = /^[A-Z0-9]{10}$/;
const PLACEMENT_MIN = -99; // BidAdjustmentByPlacement.percentage, SB v4
const PLACEMENT_MAX = 900;
const DATE = /^20[1-9][0-9]-(0[1-9]|1[012])-(0[1-9]|[12][0-9]|3[01])$/;
const KEYWORD_MATCH = { broad: "broad", exact: "exact", phrase: "phrase" };
const NEGATIVE_MATCH = { negative_exact: "negativeExact", negativeexact: "negativeExact", negative_phrase: "negativePhrase", negativephrase: "negativePhrase" };
/** Allowlist lookup: only a string that is an own key of the map. Plain `map[value]` also accepts inherited names
 *  ("constructor", "__proto__", "toString"), which let an invalid adFormat reach Amazon. */
const allowed = (map, value) => (typeof value === "string" && Object.prototype.hasOwnProperty.call(map, value) ? map[value] : undefined);

const str = (v) => (typeof v === "string" ? v.trim() : "");
const positiveNumber = (v) => {
    if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
    if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) { const n = Number(v); return n > 0 ? n : null; }
    return null;
};
const optionalNumber = (v) => {
    if (v === undefined || v === null || v === "") return { ok: true, value: undefined };
    if (typeof v === "number" && Number.isFinite(v)) return { ok: true, value: v };
    if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return { ok: true, value: Number(v) };
    return { ok: false };
};
/** YYYYMMDD (what callers sent before) or YYYY-MM-DD, normalized to the v4 pattern. */
function normalizeDate(v) {
    const s = str(String(v ?? ""));
    const iso = /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s;
    return DATE.test(iso) ? iso : null;
}
const httpUrl = (v) => { try { const u = new URL(String(v)); return u.protocol === "https:" || u.protocol === "http:"; } catch { return false; } };
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("base64url");

function validateCampaign(body, errors) {
    const name = str(body.campaignName);
    if (!name || name.length > 128) errors.push({ field: "campaignName", message: "campaignName is required (1–128 characters)." });
    const budget = positiveNumber(body.dailyBudget);
    if (budget === null) errors.push({ field: "dailyBudget", message: "dailyBudget must be a number greater than 0." });
    let startDate;
    let endDate;
    if (body.startDate !== undefined && body.startDate !== null && body.startDate !== "") {
        startDate = normalizeDate(body.startDate);
        if (!startDate) errors.push({ field: "startDate", message: "startDate must be YYYY-MM-DD (or YYYYMMDD)." });
    }
    if (body.endDate !== undefined && body.endDate !== null && body.endDate !== "") {
        endDate = normalizeDate(body.endDate);
        if (!endDate) errors.push({ field: "endDate", message: "endDate must be YYYY-MM-DD (or YYYYMMDD)." });
        else if (!startDate) errors.push({ field: "endDate", message: "endDate needs startDate." });
        else if (endDate < startDate) errors.push({ field: "endDate", message: "endDate is before startDate." });
    }
    const siteType = body.siteType ?? "";
    let siteRestrictions;
    if (siteType === "AMAZON_BUSINESS") siteRestrictions = ["AMAZON_BUSINESS"];
    else if (!["", "AMAZON", "AMAZON_HAUL"].includes(siteType)) errors.push({ field: "siteType", message: "siteType must be AMAZON, AMAZON_BUSINESS or AMAZON_HAUL." });
    // The campaign is sent with bidding.bidOptimization false (manual placement bidding, as before the migration).
    // Amazon refuses that without a placement adjustment (live, ASG Mart test: nothing was created), although
    // the v4 schema allows an empty list. So at least one is required here, within the schema's -99..900 range.
    const adjustments = [];
    if (body.placements !== undefined && body.placements !== null && (typeof body.placements !== "object" || Array.isArray(body.placements))) {
        errors.push({ field: "placements", message: "placements must be an object: { topOfSearch, restOfSearch }." });
    } else {
        let invalid = false;
        for (const [key, placement] of [["topOfSearch", "TOP_OF_SEARCH"], ["restOfSearch", "OTHER"]]) {
            const n = optionalNumber(body.placements?.[key]);
            if (!n.ok) { invalid = true; errors.push({ field: `placements.${key}`, message: `placements.${key} must be a number.` }); }
            else if (n.value !== undefined && (n.value < PLACEMENT_MIN || n.value > PLACEMENT_MAX)) {
                invalid = true;
                errors.push({ field: `placements.${key}`, message: `placements.${key} must be between ${PLACEMENT_MIN} and ${PLACEMENT_MAX} (percent).` });
            } else if (n.value !== undefined) adjustments.push({ percentage: n.value, placement });
        }
        if (!invalid && !adjustments.length) {
            errors.push({ field: "placements", message: "Set placements.topOfSearch or placements.restOfSearch (a bid adjustment in percent, 0 for none): Amazon refuses a campaign with manual placement bidding and no placement adjustment." });
        }
    }
    for (const key of ["brandEntityId", "portfolioId"]) {
        if (body[key] !== undefined && body[key] !== null && body[key] !== "" && typeof body[key] !== "string" && typeof body[key] !== "number") {
            errors.push({ field: key, message: `${key} must be a string.` });
        }
    }
    return {
        name, budget, budgetType: "DAILY", startDate, endDate, siteRestrictions,
        bidAdjustmentsByPlacement: adjustments,
        brandEntityId: body.brandEntityId ? String(body.brandEntityId) : undefined,
        portfolioId: body.portfolioId ? String(body.portfolioId) : undefined,
    };
}

function validateCreative(format, body, errors) {
    const creative = body.creative && typeof body.creative === "object" ? body.creative : {};
    if (format === "manualCollection") {
        errors.push(...mc.validateManualCollectionInput(body));
        return { name: creative.name };
    }
    const name = str(creative.name);
    if (!name || name.length > 255) errors.push({ field: "creative.name", message: "creative.name is required (1–255 characters)." });
    const brandName = creative.brandName;
    if (brandName !== undefined && (str(brandName).length < 1 || str(brandName).length > 30)) errors.push({ field: "creative.brandName", message: "creative.brandName must be 1–30 characters." });
    const headline = creative.headline;
    const asins = creative.asins;
    if (format === "storeSpotlight") {
        if (str(headline).length < 1 || str(headline).length > 50) errors.push({ field: "creative.headline", message: "creative.headline is required for Store Spotlight (1–50 characters)." });
        if (!Array.isArray(asins) || asins.length !== 3 || new Set(asins).size !== 3 || !asins.every((a) => ASIN.test(a))) {
            errors.push({ field: "creative.asins", message: "Store Spotlight needs exactly 3 different ASINs (one per subpage)." });
        }
        if (!httpUrl(body.storePageUrl)) errors.push({ field: "storePageUrl", message: "Store Spotlight needs an http(s) storePageUrl." });
        if (!["store", "productList", "asins", "asinList", undefined, null, ""].includes(body.landingPageType)) {
            errors.push({ field: "landingPageType", message: "landingPageType must be store or productList." });
        }
    } else if (format === "video") {
        if (headline !== undefined && (str(headline).length < 1 || str(headline).length > 50)) errors.push({ field: "creative.headline", message: "creative.headline must be 1–50 characters." });
        const videoAssetIds = Array.isArray(creative.videoAssetIds) ? creative.videoAssetIds : (creative.videoAssetId ? [creative.videoAssetId] : []);
        if (videoAssetIds.length !== 1 || !str(videoAssetIds[0])) errors.push({ field: "creative.videoAssetId", message: "Video needs exactly one creative.videoAssetId." });
        if (asins !== undefined && (!Array.isArray(asins) || asins.length > 1 || !asins.every((a) => ASIN.test(a)))) {
            errors.push({ field: "creative.asins", message: "Video takes at most one ASIN." });
        }
    }
    return { name };
}

function validateTargeting(body, errors) {
    const list = (field) => {
        const v = body[field];
        if (v === undefined || v === null) return [];
        if (!Array.isArray(v)) { errors.push({ field, message: `${field} must be a list.` }); return null; }
        return v;
    };
    const type = body.sbTargetType;
    if (![undefined, null, "", "keyword", "product"].includes(type)) errors.push({ field: "sbTargetType", message: "sbTargetType must be keyword or product." });
    if (type === "keyword") {
        (list("sbKeywordTargeting") || []).forEach((k, i) => {
            const f = `sbKeywordTargeting[${i}]`;
            if (!k || typeof k !== "object") return errors.push({ field: f, message: `${f} must be an object.` });
            if (!str(k.keyword)) errors.push({ field: `${f}.keyword`, message: `${f}.keyword is required.` });
            if (!allowed(KEYWORD_MATCH, str(String(k.matchType ?? "")).toLowerCase())) errors.push({ field: `${f}.matchType`, message: `${f}.matchType must be BROAD, EXACT or PHRASE.` });
            if (positiveNumber(k.bid) === null) errors.push({ field: `${f}.bid`, message: `${f}.bid must be a number greater than 0.` });
        });
    }
    if (type === "product") {
        (list("sbProductTargeting") || []).forEach((t, i) => {
            const f = `sbProductTargeting[${i}]`;
            if (!t || typeof t !== "object") return errors.push({ field: f, message: `${f} must be an object.` });
            if (!ASIN.test(String(t.asin ?? ""))) errors.push({ field: `${f}.asin`, message: `${f}.asin must be a 10-character ASIN.` });
            if (positiveNumber(t.bid) === null) errors.push({ field: `${f}.bid`, message: `${f}.bid must be a number greater than 0.` });
        });
    }
    (list("negativeKeywords") || []).forEach((k, i) => {
        const f = `negativeKeywords[${i}]`;
        if (!k || typeof k !== "object") return errors.push({ field: f, message: `${f} must be an object.` });
        if (!str(k.keyword)) errors.push({ field: `${f}.keyword`, message: `${f}.keyword is required.` });
        if (!allowed(NEGATIVE_MATCH, str(String(k.matchType ?? "")).toLowerCase())) errors.push({ field: `${f}.matchType`, message: `${f}.matchType must be NEGATIVE_EXACT or NEGATIVE_PHRASE.` });
    });
    (list("negativeProducts") || []).forEach((p, i) => {
        const f = `negativeProducts[${i}]`;
        if (!ASIN.test(String(p?.product?.asin ?? ""))) errors.push({ field: `${f}.product.asin`, message: `${f}.product.asin must be a 10-character ASIN.` });
    });
}

/** Validate and normalize. Nothing here calls Amazon. */
function validateSBCreateRequest(body = {}) {
    const errors = [];
    if (!body || typeof body !== "object") return { errors: [{ field: "body", message: "Request body is required." }] };
    const format = allowed(FORMATS, body.adFormat);
    if (!format) errors.push({ field: "adFormat", message: `adFormat must be one of: ${Object.keys(FORMATS).join(", ")}.` });
    const campaign = validateCampaign(body, errors);
    const adGroupName = body.adGroupName === undefined || body.adGroupName === null || body.adGroupName === "" ? campaign.name : str(body.adGroupName);
    if (!adGroupName || adGroupName.length > 255) errors.push({ field: "adGroupName", message: "adGroupName must be 1–255 characters." });
    const ad = format ? validateCreative(format, body, errors) : { name: undefined };
    validateTargeting(body, errors);
    const plans = errors.length ? [] : recovery.ITEM_STEPS.map((step) => recovery.targetingPlan(step, normalizeMatchTypes(body)));
    for (const p of plans) errors.push(...p.errors);
    if (errors.length) return { errors };

    const adInput = { format, creative: body.creative, landingPageType: body.landingPageType ?? null, storePageUrl: body.storePageUrl ?? null };
    return {
        errors: [],
        request: { campaign, adGroupName, format, ad: { ...adInput, name: ad.name }, plans, body },
        hashes: {
            campaign: hash(campaign),
            adGroup: hash({ name: adGroupName }),
            ad: hash(adInput),
            items: Object.fromEntries(plans.map((p) => [p.step, Object.fromEntries(p.items.map((i) => [i.identity, hash(i.build({}))]))])),
        },
    };
}

/** Negative keyword match types in the forms callers send (NEGATIVE_EXACT, negativeExact) to the one targetingPlan reads. */
function normalizeMatchTypes(body) {
    if (!Array.isArray(body.negativeKeywords)) return body;
    return { ...body, negativeKeywords: body.negativeKeywords.map((k) => ({ ...k,
        matchType: allowed(NEGATIVE_MATCH, String(k.matchType).toLowerCase()) === "negativeExact" ? "NEGATIVE_EXACT" : "NEGATIVE_PHRASE" })) };
}

module.exports = { FORMATS, allowed, validateSBCreateRequest, normalizeDate, hash };
