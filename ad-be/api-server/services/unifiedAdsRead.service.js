/**
 * Unified Amazon Ads API (v1) read adapter for ADS-05/06/07.
 *
 * Reads portfolios, campaigns, ad groups, ads and SP/SD product targets through
 * POST /adsApi/v1/query/{entity} and returns each record in the shape the legacy
 * endpoint returned, so the existing per-controller mappers can run unchanged:
 *
 *   portfolios        <- POST /portfolios/list            (application/vnd.spPortfolio.v3+json)
 *   SP campaigns      <- POST /sp/campaigns/list          (v3)
 *   SB campaigns      <- POST /sb/v4/campaigns/list
 *   SD campaigns      <- GET  /sd/campaigns
 *   SP/SB/SD ad groups, SP/SD product ads, SB ads
 *   SP targets        <- POST /sp/targets/list            (product, category and auto clauses)
 *   SD targets        <- GET  /sd/targets                 (product and category clauses only)
 *
 * Nothing in production calls this module yet. Every slice stays on its legacy endpoint until the
 * read-only parity script (scripts/unified-ads-read-parity.js) passes for it.
 *
 * Contract source: Amazon Ads API v1 merged OpenAPI specs (ALL, SP, SB, SD), checked 2026-12-07.
 *   - Headers: Amazon-Ads-ClientId (required), Amazon-Advertising-API-Scope (profile), Authorization.
 *   - adProductFilter is required on campaigns, ad groups, ads and targets and takes ONE product.
 *   - stateFilter takes at most 3 states (1 for portfolios). The adapter always asks for
 *     ENABLED, PAUSED and ARCHIVED explicitly so archived records are not lost to a default.
 *   - maxResults is limited per ad product (MAX_RESULTS below). Paging by nextToken until it is absent.
 *
 * Mappings marked "inferred" come from enum names, not from a published legacy-to-Unified mapping
 * table (none was reachable). Parity decides whether they hold.
 */

const QUERY_PATH = {
    portfolios: "/adsApi/v1/query/portfolios",
    campaigns: "/adsApi/v1/query/campaigns",
    adGroups: "/adsApi/v1/query/adGroups",
    ads: "/adsApi/v1/query/ads",
    targets: "/adsApi/v1/query/targets",
};

const AD_PRODUCT = { SP: "SPONSORED_PRODUCTS", SB: "SPONSORED_BRANDS", SD: "SPONSORED_DISPLAY" };
const LEGACY_STATES = ["ENABLED", "PAUSED", "ARCHIVED"];
const MAX_PAGES = 10_000;

/**
 * Largest maxResults each query accepts, per ad product. The ALL spec allows 1000 (targets 5000), but each
 * ad product's own spec is narrower: AmazonAdsAPI{SP,SB,SD}Merged_prod_3p.json, {SP,SB,SD}Query{Campaign,
 * AdGroup,Ad,Target}Request.maxResults.maximum. Sponsored Brands and Sponsored Display take at most 100
 * campaigns, ad groups or ads per page; Sponsored Products takes 1000 of everything, targets included.
 */
const MAX_RESULTS = Object.freeze({
    SPONSORED_PRODUCTS: Object.freeze({ campaigns: 1000, adGroups: 1000, ads: 1000, targets: 1000 }),
    SPONSORED_BRANDS: Object.freeze({ campaigns: 100, adGroups: 100, ads: 100, targets: 5000 }),
    SPONSORED_DISPLAY: Object.freeze({ campaigns: 100, adGroups: 100, ads: 100, targets: 5000 }),
    portfolios: 1000, // QueryPortfolioRequest.maxResults.maximum (ALL spec)
});

function maxResultsFor(entity, adProduct) {
    const limit = entity === "portfolios" ? MAX_RESULTS.portfolios : MAX_RESULTS[adProduct]?.[entity];
    if (!limit) throw new Error(`No maxResults limit known for ${adProduct || ""} ${entity}`);
    return limit;
}

const str = (value) => (value === undefined || value === null || value === "" ? undefined : String(value));
const num = (value) => (value === undefined || value === null || value === "" || !Number.isFinite(Number(value)) ? undefined : Number(value));

function buildHeaders({ clientId, accessToken, profileId, accountId }) {
    if (!clientId) throw new Error("Amazon-Ads-ClientId is required");
    return {
        "Amazon-Ads-ClientId": clientId,
        ...(profileId ? { "Amazon-Advertising-API-Scope": String(profileId) } : {}),
        ...(accountId ? { "Amazon-Ads-AccountId": String(accountId) } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        "Content-Type": "application/json",
        Accept: "application/json",
    };
}

/**
 * Query one entity for one ad product (or portfolios) and collect every page.
 * `request` is an axios-like function: ({ method, url, headers, data }) => { status, data }.
 */
async function queryAll({ request, baseUrl, headers, entity, adProduct, filters = {}, states = LEGACY_STATES, maxResults, maxPages = MAX_PAGES }) {
    const path = QUERY_PATH[entity];
    if (!path) throw new Error(`Unknown Unified entity: ${entity}`);
    if (entity !== "portfolios" && !Object.values(AD_PRODUCT).includes(adProduct)) throw new Error(`Unknown ad product: ${adProduct}`);
    const limit = maxResultsFor(entity, adProduct);
    const pageSize = Math.min(Math.max(1, Number(maxResults) || limit), limit);

    // Portfolios accept one state per query; everything else accepts up to three.
    const stateGroups = entity === "portfolios" ? states.map((state) => [state]) : [states];
    const records = [];
    for (const group of stateGroups) {
        const seen = new Set();
        let nextToken;
        let pages = 0;
        do {
            const data = {
                ...(entity !== "portfolios" ? { adProductFilter: { include: [adProduct] } } : {}),
                stateFilter: { include: group },
                ...filters,
                maxResults: pageSize,
                ...(nextToken ? { nextToken } : {}),
            };
            const response = await request({ method: "POST", url: `${baseUrl}${path}`, headers, data });
            const body = response?.data;
            const page = body?.[entity];
            if (!Array.isArray(page)) throw new Error(`${path} returned no ${entity} array`);
            records.push(...page);
            nextToken = body.nextToken || undefined;
            if (nextToken && seen.has(nextToken)) throw new Error(`${path} returned a repeated nextToken`);
            if (nextToken) seen.add(nextToken);
            if (++pages >= maxPages && nextToken) throw new Error(`${path} exceeded ${maxPages} pages`);
        } while (nextToken);
    }
    return records;
}

// ---- shared field helpers ---------------------------------------------------------------

/** First monetary budget with the given recurrence (or any, when none is given). */
function monetaryBudget(budgets, recurrence) {
    const list = Array.isArray(budgets) ? budgets : budgets ? [budgets] : [];
    const budget = list.find((b) => !recurrence || b?.recurrenceTimePeriod === recurrence) || (recurrence ? undefined : list[0]);
    const money = budget?.budgetValue?.monetaryBudgetValue?.monetaryBudget;
    return budget ? { value: num(money?.value), currencyCode: money?.currencyCode, recurrence: budget.recurrenceTimePeriod } : undefined;
}

/** Calendar date as written in the timestamp (the offset Amazon sends is kept, not converted). */
function datePart(dateTime, compact = false) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateTime || ""));
    if (!match) return undefined;
    return compact ? `${match[1]}${match[2]}${match[3]}` : `${match[1]}-${match[2]}-${match[3]}`;
}

const lower = (value) => (value === undefined || value === null ? value : String(value).toLowerCase());

/**
 * Placement adjustments that change no bid. The SP sync reads a placement as
 * `placementBidding.find((p) => p.placement === key)?.percentage ?? 0` (campaign.controller processSPCampaigs) and
 * placement.controller falls back to 0 the same way, so a 0 % entry and a missing entry give the same
 * placementModifier. Unified lists such 0 % defaults where SP v3 leaves them out; they are dropped from the mapped
 * record, and parity treats a 0 % entry on either side as absent (unifiedAdsParity.service.js).
 */
function withoutZeroAdjustments(list) {
    return (Array.isArray(list) ? list : []).filter((p) => !(p && Number(p.percentage) === 0));
}

/**
 * The one bid precision rule (SP ad group defaultBid). Neither contract documents a precision: SP v3
 * SponsoredProductsAdGroup.defaultBid and Unified SPAdGroupBid.defaultBid are both plain doubles. What the evidence
 * supports is the currency's ISO 4217 minor unit: the live parity differences (26.86 vs 26.864, 5.14 vs 5.13999) agree
 * at cents, and the ad group list consumer already shows $round(defaultBid, 2). So a bid is rounded half-up
 * to the minor unit of the currency the Unified record states (SPAdGroupBid.currencyCode, required). With no currency
 * or one not listed here the value is kept as sent, so any difference stays visible in parity.
 * Listed: SPCurrencyCode enum, minus MXP (withdrawn peso; no current minor unit to rely on).
 */
const MINOR_UNITS = Object.freeze({ AED: 2, AUD: 2, BRL: 2, CAD: 2, CHF: 2, CNY: 2, DKK: 2, EGP: 2, EUR: 2, GBP: 2, INR: 2, JPY: 0,
    MXN: 2, NGN: 2, NOK: 2, NZD: 2, PLN: 2, SAR: 2, SEK: 2, SGD: 2, TRY: 2, USD: 2, ZAR: 2 });

function bidAtMinorUnit(value, currencyCode) {
    const n = num(value);
    if (n === undefined) return undefined;
    const digits = MINOR_UNITS[String(currencyCode || "").toUpperCase()];
    if (digits === undefined) return n;
    // Shift by the decimal exponent, not by multiplying, so 1.005 rounds to 1.01 and not to 1.
    const [mantissa, exponent] = n.toExponential(14).split("e");
    return Number(`${Math.round(Number(`${mantissa}e${Number(exponent) + digits}`))}e-${digits}`);
}

// inferred: Unified bid strategy -> SP v3 dynamicBidding.strategy
const SP_BID_STRATEGY = { SALES_DOWN_ONLY: "LEGACY_FOR_SALES", SALES_UP_AND_DOWN: "AUTO_FOR_SALES", MANUAL: "MANUAL", RULE_BASED: "RULE_BASED" };
// inferred: Unified placement -> SP v3 placementBidding.placement
const SP_PLACEMENT = { TOP_OF_SEARCH: "PLACEMENT_TOP", PRODUCT_PAGE: "PLACEMENT_PRODUCT_PAGE", REST_OF_SEARCH: "PLACEMENT_REST_OF_SEARCH", SITE_AMAZON_BUSINESS: "SITE_AMAZON_BUSINESS" };

// ---- portfolios -------------------------------------------------------------------------

function toLegacyPortfolio(p) {
    const budget = monetaryBudget(p.budget);
    let legacyBudget;
    if (budget) {
        // inferred: MONTHLY -> monthlyRecurring, LIFETIME -> dateRange (dates live on the portfolio)
        const policy = budget.recurrence === "MONTHLY" ? "monthlyRecurring" : budget.recurrence === "LIFETIME" ? "dateRange" : budget.recurrence;
        legacyBudget = {
            amount: budget.value,
            currencyCode: budget.currencyCode,
            policy,
            ...(datePart(p.startDateTime) ? { startDate: datePart(p.startDateTime) } : {}),
            ...(datePart(p.endDateTime) ? { endDate: datePart(p.endDateTime) } : {}),
        };
    }
    return {
        portfolioId: str(p.portfolioId),
        name: p.name,
        state: p.state,
        ...(legacyBudget ? { budget: legacyBudget } : {}),
        // No Unified field carries the v3 inBudget flag; serving diagnostics are kept as given.
        servingStatus: p.status,
    };
}

/** Calendar date of an instant in an IANA time zone, or a reason it cannot be worked out. */
function dateInTimeZone(dateTime, timeZone) {
    if (!dateTime) return { kind: "NO_UNIFIED_VALUE" };
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(String(dateTime))) return { kind: "NO_OFFSET_IN_VALUE" };
    if (!timeZone) return { kind: "NO_PROFILE_TIMEZONE" };
    const instant = new Date(String(dateTime));
    if (Number.isNaN(instant.getTime())) return { kind: "UNPARSEABLE_VALUE" };
    try {
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
            .formatToParts(instant).map((x) => [x.type, x.value]));
        return { date: `${parts.year}-${parts.month}-${parts.day}` };
    } catch {
        return { kind: "INVALID_PROFILE_TIMEZONE" };
    }
}

// ---- campaigns --------------------------------------------------------------------------

/**
 * Unified SP audienceBidAdjustments[] -> SP v3 dynamicBidding.shopperCohortBidding[].
 *
 *   shopperCohortType      "AUDIENCE_SEGMENT": the only SponsoredProductsShopperCohortType value ("the only supported
 *                          type currently"); every Unified audience adjustment is an audience-segment adjustment.
 *   audienceSegments       [{ audienceId }] from AudienceBidAdjustment.audienceId, kept as the exact string
 *                          (SponsoredProductsAudienceSegment.audienceId is a string, maxItems 1).
 *   percentage             from AudienceBidAdjustment.percentage (int32; SP v3 0..900).
 *   audienceSegmentType    not produced. Unified has no such field, and the SP v3 spec marks it DEPRECATED ("no longer
 *                          used and any provided value will be ignored"). No consumer reads it, and the campaign
 *                          model has no dynamicBidding path, so the strict schema never stores it.
 *
 * Verification: a reviewer live check matched all 22 nonzero entries on two profiles by campaign ID, audience ID
 * and percentage. Order is kept as Unified sends it, and 0 % entries are kept: processSPCampaigns takes the FIRST
 * AUDIENCE_SEGMENT entry's percentage, so dropping or reordering entries could change what it stores. Parity
 * compares that first-entry value separately.
 *
 * An entry with no exact audience ID (see audienceIdText), a percentage outside 0..900, or an audience ID listed twice cannot be mapped
 * faithfully. It is left out and counted in `rejected`. The sync pager refuses the whole batch, and parity reports it.
 */
/**
 * An audience ID exactly as Amazon sent it. The spec types it as a string, which is kept as is (no trimming or
 * reformatting). A number is accepted only as a safe positive integer: above 2^53-1, JSON.parse has already rounded
 * it, and String() of that number is a different ID. Anything else (unsafe or fractional numbers, blanks,
 * surrounding whitespace, booleans, objects) is not an ID.
 */
function audienceIdText(value) {
    if (typeof value === "string") return value !== "" && value === value.trim() ? value : undefined;
    if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
    return undefined;
}

function toShopperCohortBidding(list) {
    const cohorts = [];
    let rejected = 0;
    const seen = new Set();
    for (const entry of Array.isArray(list) ? list : []) {
        const audienceId = audienceIdText(entry?.audienceId);
        const percentage = entry?.percentage;
        if (!audienceId || seen.has(audienceId) || !Number.isInteger(percentage) || percentage < 0 || percentage > 900) {
            rejected++;
            continue;
        }
        seen.add(audienceId);
        cohorts.push({ shopperCohortType: "AUDIENCE_SEGMENT", percentage, audienceSegments: [{ audienceId }] });
    }
    return { cohorts, rejected };
}

function toLegacyCampaign(product, c, { timezone } = {}) {
    const base = { campaignId: str(c.campaignId), name: c.name, portfolioId: str(c.portfolioId), servingStatus: c.status };
    if (product === "SP") {
        const daily = monetaryBudget(c.budgets, "DAILY");
        const bidSettings = c.optimizations?.bidSettings;
        const placements = bidSettings?.bidAdjustments?.placementBidAdjustments || [];
        const audience = toShopperCohortBidding(bidSettings?.bidAdjustments?.audienceBidAdjustments);
        return {
            ...base,
            state: c.state,
            // Legacy SP dates are marketplace calendar dates. Use the profile timezone for a timestamp
            // with an explicit offset, and retain the written date when an instant cannot be determined.
            startDate: dateInTimeZone(c.startDateTime, timezone).date ?? datePart(c.startDateTime),
            endDate: dateInTimeZone(c.endDateTime, timezone).date ?? datePart(c.endDateTime),
            unifiedStartDateTime: c.startDateTime ?? undefined,
            unifiedEndDateTime: c.endDateTime ?? undefined,
            budget: daily ? { budget: daily.value, budgetType: "DAILY" } : undefined,
            // inferred: auto-created targets are what made a v3 campaign AUTO
            targetingType: c.autoCreationSettings?.autoCreateTargets === true ? "AUTO" : "MANUAL",
            dynamicBidding: bidSettings
                ? {
                    strategy: SP_BID_STRATEGY[bidSettings.bidStrategy] || bidSettings.bidStrategy,
                    placementBidding: withoutZeroAdjustments(placements)
                        .map((p) => ({ placement: SP_PLACEMENT[p.placement] || p.placement, percentage: p.percentage })),
                    ...(audience.cohorts.length ? { shopperCohortBidding: audience.cohorts } : {}),
                }
                : undefined,
            // Parity-only and pager guard; the fetcher maps fields explicitly, so this is never stored.
            ...(audience.rejected ? { unifiedAudienceAdjustmentsRejected: audience.rejected } : {}),
        };
    }
    if (product === "SB") {
        const budget = monetaryBudget(c.budgets);
        return {
            ...base,
            state: c.state,
            startDate: datePart(c.startDateTime),
            endDate: datePart(c.endDateTime),
            costType: c.costType,
            budget: budget?.value,
            budgetType: budget?.recurrence,
            isMultiAdGroupsEnabled: c.isMultiAdGroupsEnabled,
            // productLocation and bidding.{bidOptimization,bidOptimizationStrategy}: no Unified field found.
        };
    }
    if (product === "SD") {
        const budget = monetaryBudget(c.budgets);
        return {
            ...base,
            state: lower(c.state),
            startDate: datePart(c.startDateTime, true),
            endDate: datePart(c.endDateTime, true),
            costType: lower(c.costType),
            budget: budget?.value,
            budgetType: lower(budget?.recurrence),
            // tactic and deliveryProfile: no Unified campaign field found.
        };
    }
    throw new Error(`Unknown ad product: ${product}`);
}

// ---- ad groups --------------------------------------------------------------------------

function toLegacyAdGroup(product, g) {
    const base = { adGroupId: str(g.adGroupId), campaignId: str(g.campaignId), name: g.name, servingStatus: g.status };
    if (product === "SP") {
        return { ...base, state: g.state, defaultBid: bidAtMinorUnit(g.bid?.defaultBid, g.bid?.currencyCode),
            unifiedBidCurrencyCode: g.bid?.currencyCode };
    }
    if (product === "SB") return { ...base, state: g.state };
    if (product === "SD") {
        return {
            ...base,
            state: lower(g.state),
            defaultBid: num(g.bid?.defaultBid),
            creativeType: g.creativeType,
            // bidOptimization (clicks/conversions/reach): no confirmed Unified equivalent.
        };
    }
    throw new Error(`Unknown ad product: ${product}`);
}

// ---- ads --------------------------------------------------------------------------------

function advertisedProduct(ad) {
    const settings = ad?.creative?.productCreative?.productCreativeSettings;
    const product = Array.isArray(settings?.advertisedProduct) ? settings.advertisedProduct[0] : settings?.advertisedProduct;
    return product || {};
}

function skuAndAsin(p) {
    const sku = p.productIdType === "SKU" ? p.productId : p.resolvedProductIdType === "SKU" ? p.resolvedProductId : undefined;
    const asin = p.productIdType === "ASIN" ? p.productId : p.resolvedProductIdType === "ASIN" ? p.resolvedProductId : undefined;
    return { sku: str(sku), asin: str(asin) };
}

// SD component settings that carry the advertised product (SDComponentCreative; products is SDAdvertisedProducts[]).
const SD_PRODUCT_SETTINGS = ["responsiveEcommerceSettings", "productVideoSettings"];

/**
 * Whether a Unified ad stands in for a legacy SP or SD product ad, and the SKU and ASIN that record carries.
 * The one rule for the sync pager (helper/unifiedReadSwitch.js) and for parity, so both keep the same records.
 *
 * SP: adType PRODUCT_AD with creative.productCreative.productCreativeSettings.advertisedProduct. SPAdType also has
 *     COMPONENT, which /sp/productAds/list does not return, so those are out of slice. Unchanged from the mapping
 *     that passed live parity.
 * SD: SDAdType has only COMPONENT, and SDCreative is { componentCreative } whose responsiveEcommerceSettings or
 *     productVideoSettings list products (SDAdvertisedProducts, at most 1: { productId, productIdType ASIN|SKU }).
 *     Legacy GET /sd/productAds returns asin for sellers and vendors and sku for sellers (SD v3 ProductAd), so a
 *     record is kept only with exactly one advertised product and an ASIN: the product itself, or the
 *     resolvedProductId Amazon adds for a SKU (AdvertisedProducts in the ALL spec). A SKU with no ASIN, an
 *     asset-based (landing page) creative with no product, or any other ad type is not mapped.
 *
 * An SD SKU with no ASIN in the creative is resolved, in this order, by:
 *   1. `asinBySku`: the caller's scoped product-listing lookup (resolveLegacyAds), then
 *   2. `fallbackByAdId`: the scoped legacy SD product-ad read for that exact ad (matchLegacyFallback).
 * A miss in both leaves the ad unmapped, with the fallback's reason when it ran.
 *
 * Returns { ok: true, sku, asin, source } or { ok: false, reason, outOfSlice }. `source` is "unified", "listing" or
 * "legacyFallback". Records that are not ok are never persisted.
 */
function productAdIdentity(product, ad, asinBySku, fallbackByAdId) {
    if (product === "SP") {
        if (ad?.adType !== "PRODUCT_AD") return { ok: false, outOfSlice: true, reason: `AD_TYPE_${ad?.adType || "MISSING"}` };
        return { ok: true, ...skuAndAsin(advertisedProduct(ad)), source: "unified" };
    }
    if (product === "SD") {
        if (ad?.adType !== "COMPONENT") return { ok: false, reason: `AD_TYPE_${ad?.adType || "MISSING"}` };
        const component = ad.creative?.componentCreative;
        const settings = SD_PRODUCT_SETTINGS.map((key) => component?.[key]).filter((v) => v && typeof v === "object");
        const products = settings.flatMap((v) => (Array.isArray(v.products) ? v.products : []));
        if (!products.length) return { ok: false, reason: "NO_ADVERTISED_PRODUCT" };
        if (products.length > 1) return { ok: false, reason: "MULTIPLE_ADVERTISED_PRODUCTS" };
        const p = products[0] || {};
        if (!str(p.productId) || !["ASIN", "SKU"].includes(p.productIdType)) return { ok: false, reason: "UNKNOWN_PRODUCT_ID" };
        const { sku, asin } = skuAndAsin(p);
        if (asin) return { ok: true, sku, asin, source: "unified" };
        const listed = sku ? asinBySku?.get(sku) : undefined;
        if (listed) return { ok: true, sku, asin: listed, source: "listing" };
        const fallback = sku ? fallbackByAdId?.get(str(ad.adId)) : undefined;
        if (fallback?.asin) return { ok: true, sku, asin: fallback.asin, source: "legacyFallback" };
        return { ok: false, reason: fallback?.reason || "ASIN_NOT_DERIVABLE" };
    }
    throw new Error(`No product ad rule for ${product}`);
}

/**
 * Map a page of Unified ads to legacy list items, keeping only what productAdIdentity accepts (SB: every ad).
 * `unmapped` counts by reason the records that look like product ads but cannot be mapped; they are flagged, not stored.
 */
function selectLegacyAds(product, ads, asinBySku, fallbackByAdId) {
    const items = [];
    const unmapped = {};
    const unmappedIds = [];
    const resolvedBy = { unified: 0, listing: 0, legacyFallback: 0 };
    let outOfSlice = 0;
    for (const ad of ads || []) {
        if (product === "SB") { items.push(toLegacyAd(product, ad)); continue; }
        const identity = productAdIdentity(product, ad, asinBySku, fallbackByAdId);
        if (identity.ok) {
            items.push(toLegacyAd(product, ad, identity));
            resolvedBy[identity.source]++;
        } else if (identity.outOfSlice) outOfSlice++;
        else {
            unmapped[identity.reason] = (unmapped[identity.reason] || 0) + 1;
            unmappedIds.push(str(ad?.adId));
        }
    }
    return { items, outOfSlice, unmapped, unmappedIds, resolvedBy };
}

const ASIN_PATTERN = /^[A-Z0-9]{10}$/;

// An ID read from legacy JSON is exact only as a string or a safe integer; a larger number has already been rounded.
function exactId(value) {
    if (typeof value === "string") return value || undefined;
    if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : undefined;
    return undefined;
}

/**
 * Decide whether the legacy SD product-ad read supplies the ASIN for one unresolved Unified ad. `rows` are the
 * legacy records the scoped read returned for that ad ID; anything else it returned is ignored. Accepted only when:
 * every row has the exact ad ID, campaign ID and ad group ID of the Unified ad, the same SKU, and one valid ASIN.
 * Otherwise returns the reason it was refused, and the ad stays unmapped.
 */
function matchLegacyFallback(ad, sku, rows) {
    const adId = str(ad?.adId);
    const own = (rows || []).filter((r) => exactId(r?.adId) === adId);
    if (!own.length) {
        return { reason: (rows || []).some((r) => r?.adId !== undefined && exactId(r.adId) === undefined)
            ? "LEGACY_FALLBACK_ID_NOT_EXACT" : "LEGACY_FALLBACK_MISSING" };
    }
    if (own.some((r) => exactId(r.campaignId) !== str(ad.campaignId) || exactId(r.adGroupId) !== str(ad.adGroupId))) {
        return { reason: "LEGACY_FALLBACK_STALE" };
    }
    if (own.some((r) => r.sku !== sku)) return { reason: "LEGACY_FALLBACK_SKU_MISMATCH" };
    const asins = new Set(own.map((r) => r.asin));
    if (asins.size > 1) return { reason: "LEGACY_FALLBACK_CONFLICT" };
    const [asin] = asins;
    if (typeof asin !== "string" || !ASIN_PATTERN.test(asin)) return { reason: "LEGACY_FALLBACK_INVALID_ASIN" };
    return { asin };
}

/** SKU of an SD ad that is mapped except for its ASIN, or undefined. */
function unresolvedSku(product, ad, asinBySku) {
    if (productAdIdentity(product, ad, asinBySku).reason !== "ASIN_NOT_DERIVABLE") return undefined;
    for (const key of SD_PRODUCT_SETTINGS) {
        const sku = ad.creative.componentCreative[key]?.products?.[0]?.productId;
        if (typeof sku === "string" && sku) return sku;
    }
    return undefined;
}

/**
 * Map Unified ads with the SD identity sources, in order. Used by the sync pager and by parity, so both resolve
 * the same records the same way.
 *
 *   findListings(skus) -> [{ sku, asin }]   product listings of the caller's account and marketplace (first source).
 *   legacyFallback = { profileId, marketplaceId, find(adIds) -> legacy SD product ads }
 *                                           the legacy GET /sd/productAds read for the same profile (second source,
 *                                           only for ads the listings left unresolved).
 *   scope = { profileId, marketplaceId }    the profile the Unified ads were read for. The fallback must name the same
 *                                           profile and marketplace, or resolution stops with an error.
 *
 * LEGACY DEPENDENCY: an ad resolved by the fallback (resolvedBy.legacyFallback) still needs the legacy SD read. A slice
 * that passes with legacyFallback > 0 is not a complete legacy retirement.
 */
async function resolveLegacyAds(product, ads, findListings, { legacyFallback, scope } = {}) {
    if (product !== "SD") return selectLegacyAds(product, ads);
    let asinBySku;
    if (findListings) {
        const skus = new Set(ads.map((ad) => unresolvedSku(product, ad)).filter(Boolean));
        if (skus.size) {
            asinBySku = new Map();
            const ambiguous = new Set();
            const requested = [...skus];
            for (let offset = 0; offset < requested.length; offset += 500) {
                const batch = requested.slice(offset, offset + 500);
                const rows = await findListings(batch);
                for (const { sku, asin } of rows) {
                    if (!skus.has(sku) || typeof asin !== "string" || !ASIN_PATTERN.test(asin)) continue;
                    if (asinBySku.has(sku) && asinBySku.get(sku) !== asin) ambiguous.add(sku);
                    asinBySku.set(sku, asin);
                }
            }
            for (const sku of ambiguous) asinBySku.delete(sku);
        }
    }
    let fallbackByAdId;
    if (legacyFallback) {
        const same = (a, b) => a !== undefined && a !== null && a !== "" && String(a) === String(b);
        if (!same(legacyFallback.profileId, scope?.profileId) || !same(legacyFallback.marketplaceId, scope?.marketplaceId)) {
            throw new Error("SD legacy fallback is not scoped to the same profile and marketplace as the Unified read");
        }
        const pending = ads.map((ad) => [ad, unresolvedSku(product, ad, asinBySku)]).filter(([, sku]) => sku);
        if (pending.length) {
            fallbackByAdId = new Map();
            const rows = [];
            for (let offset = 0; offset < pending.length; offset += 100) {
                rows.push(...(await legacyFallback.find(pending.slice(offset, offset + 100).map(([ad]) => str(ad.adId)))));
            }
            for (const [ad, sku] of pending) fallbackByAdId.set(str(ad.adId), matchLegacyFallback(ad, sku, rows));
        }
    }
    return selectLegacyAds(product, ads, asinBySku, fallbackByAdId);
}

/**
 * The legacy read the SD fallback uses: GET /sd/productAds filtered to the requested ad IDs, with the same profile
 * scope header the legacy sync sends. `request` is the caller's Ads request function; nothing is written.
 */
function legacySdProductAdFinder({ request, baseUrl, headers, profileId, marketplaceId, pageSize = 100 }) {
    return {
        profileId,
        marketplaceId,
        async find(adIds) {
            const rows = [];
            for (let startIndex = 0; ; startIndex += pageSize) {
                const url = `${baseUrl}/sd/productAds?startIndex=${startIndex}&count=${pageSize}&adIdFilter=${adIds.map(encodeURIComponent).join(",")}`;
                const response = await request({ method: "GET", url, headers: { ...headers, "Amazon-Advertising-API-Scope": String(profileId) } });
                if (!Array.isArray(response?.data)) throw new Error("/sd/productAds returned no array");
                rows.push(...response.data);
                if (response.data.length < pageSize) return rows;
            }
        },
    };
}

function toLegacyAd(product, a, knownIdentity) {
    const base = { adId: str(a.adId), adGroupId: str(a.adGroupId), campaignId: str(a.campaignId), servingStatus: a.status };
    if (product === "SP" || product === "SD") {
        const identity = knownIdentity || productAdIdentity(product, a);
        return { ...base, state: product === "SD" ? lower(a.state) : a.state,
            sku: identity.ok ? identity.sku : undefined, asin: identity.ok ? identity.asin : undefined };
    }
    if (product === "SB") {
        const settings = sbCreativeSettings(a.creative);
        return {
            ...base,
            // Unified status is { deliveryStatus, deliveryReasons }. Amazon publishes no mapping from those enums to the
            // v4 extendedData.servingStatus / servingStatusDetails values, so nothing is put in the legacy fields.
            servingStatus: undefined,
            deliveryStatus: a.status?.deliveryStatus,
            deliveryReasons: Array.isArray(a.status?.deliveryReasons) ? a.status.deliveryReasons : undefined,
            // Unified creative moderation (SBModerationStatus). v4 ads carry no moderation field to compare against.
            unifiedModerationStatus: settings?.moderationStatus?.moderationStatus
                || settings?.sharedSettings?.moderationStatus?.moderationStatus,
            name: a.name,
            state: a.state,
            adType: a.adType,
            creative: { ...(a.creative || {}), asins: sbCreativeAsins(settings) },
        };
    }
    throw new Error(`Unknown ad product: ${product}`);
}

// Unified SBCreative is { componentCreative: { <type>Settings } } with exactly one settings object.
function sbCreativeSettings(creative) {
    const component = creative?.componentCreative;
    if (!component || typeof component !== "object") return undefined;
    return Object.values(component).find((v) => v && typeof v === "object");
}

// ASINs from manualCollection.productInclusions or productCollection/productVideo.products (SBAdvertisedProducts).
// Auto Collection, Brand Gallery and Store Spotlight list no ASINs, so the result is undefined, never [].
function sbCreativeAsins(settings) {
    const list = settings?.productInclusions || settings?.products;
    if (!Array.isArray(list)) return undefined;
    const asins = list.filter((p) => !p.productIdType || p.productIdType === "ASIN").map((p) => p.productId).filter((x) => x);
    return asins.length ? asins.map(String) : undefined;
}

// ---- targets ----------------------------------------------------------------------------

// inferred: SP auto-targeting themes -> v3 expression types
const SP_AUTO_THEME = {
    KEYWORDS_CLOSE_MATCH: "QUERY_HIGH_REL_MATCHES",
    KEYWORDS_LOOSE_MATCH: "QUERY_BROAD_REL_MATCHES",
    PRODUCT_SUBSTITUTES: "ASIN_SUBSTITUTE_RELATED",
    PRODUCT_COMPLEMENTS: "ASIN_ACCESSORY_RELATED",
};

function categoryPredicates(refinement, style) {
    const r = refinement || {};
    const sp = style === "SP";
    const out = [];
    const category = r.productCategoryIdResolved || r.productCategoryId;
    if (category) out.push({ type: sp ? "ASIN_CATEGORY_SAME_AS" : "asinCategorySameAs", value: String(category) });
    const brand = r.productBrandIdResolved || r.productBrandId;
    if (brand) out.push({ type: sp ? "ASIN_BRAND_SAME_AS" : "asinBrandSameAs", value: String(brand) });
    const gt = r.productPriceGreaterThan;
    const lt = r.productPriceLessThan;
    if (gt !== undefined && lt !== undefined) out.push({ type: sp ? "ASIN_PRICE_BETWEEN" : "asinPriceBetween", value: `${gt}-${lt}` });
    else if (gt !== undefined) out.push({ type: sp ? "ASIN_PRICE_GREATER_THAN" : "asinPriceGreaterThan", value: String(gt) });
    else if (lt !== undefined) out.push({ type: sp ? "ASIN_PRICE_LESS_THAN" : "asinPriceLessThan", value: String(lt) });
    const rgt = r.productRatingGreaterThan;
    const rlt = r.productRatingLessThan;
    if (rgt !== undefined && rlt !== undefined) out.push({ type: sp ? "ASIN_REVIEW_RATING_BETWEEN" : "asinReviewRatingBetween", value: `${rgt}-${rlt}` });
    else if (rgt !== undefined) out.push({ type: sp ? "ASIN_REVIEW_RATING_GREATER_THAN" : "asinReviewRatingGreaterThan", value: String(rgt) });
    else if (rlt !== undefined) out.push({ type: sp ? "ASIN_REVIEW_RATING_LESS_THAN" : "asinReviewRatingLessThan", value: String(rlt) });
    if (r.productPrimeShippingEligible !== undefined) out.push({ type: sp ? "ASIN_IS_PRIME_SHIPPING_ELIGIBLE" : "asinIsPrimeShippingEligible", value: String(r.productPrimeShippingEligible) });
    const age = r.productAgeRangeIdResolved || r.productAgeRangeId;
    if (age) out.push({ type: sp ? "ASIN_AGE_RANGE_SAME_AS" : "asinAgeRangeSameAs", value: String(age) });
    const genre = r.productGenreIdResolved || r.productGenreId;
    if (genre) out.push({ type: sp ? "ASIN_GENRE_SAME_AS" : "asinGenreSameAs", value: String(genre) });
    return out;
}

/**
 * Product-target slice only. Returns null for anything outside it (keywords, audiences,
 * negatives, other target types) so the caller can count what was left out.
 */
function toLegacyProductTarget(product, t) {
    if (t.negative === true) return null;
    const details = t.targetDetails || {};
    const base = {
        targetId: str(t.targetId),
        adGroupId: str(t.adGroupId),
        campaignId: str(t.campaignId),
        bid: num(t.bid?.bid),
        servingStatus: t.status,
    };
    let expressionType;
    let expression;
    if (t.targetType === "PRODUCT" && details.productTarget) {
        const { matchType, product: value } = details.productTarget;
        const asin = value?.productId;
        if (product === "SP") {
            const type = matchType === "PRODUCT_EXACT" ? "ASIN_SAME_AS" : matchType === "PRODUCT_SIMILAR" ? "ASIN_EXPANDED_FROM" : null; // inferred
            if (!type) return null;
            expressionType = "MANUAL";
            expression = [{ type, value: asin }];
        } else {
            const type = matchType === "PRODUCT_EXACT" ? "asinSameAs" : matchType === "PRODUCT_SIMILAR" ? "similarProduct" : null; // inferred
            if (!type) return null;
            expressionType = "manual";
            expression = [{ type, value: asin }];
        }
    } else if (t.targetType === "PRODUCT_CATEGORY" && details.productCategoryTarget) {
        expression = categoryPredicates(details.productCategoryTarget.productCategoryRefinement?.productCategoryRefinement
            || details.productCategoryTarget.productCategoryRefinement, product);
        if (!expression.length) return null;
        expressionType = product === "SP" ? "MANUAL" : "manual";
    } else if (product === "SP" && t.targetType === "THEME" && SP_AUTO_THEME[details.themeTarget?.matchType]) {
        expressionType = "AUTO";
        expression = [{ type: SP_AUTO_THEME[details.themeTarget.matchType] }];
    } else {
        return null;
    }
    return {
        ...base,
        state: product === "SP" ? t.state : lower(t.state),
        expressionType,
        expression,
        // Unified returns resolved IDs alongside the input ones; the legacy mapper reads resolvedExpression.
        resolvedExpression: expression.map((e) => ({ ...e })),
    };
}

module.exports = {
    QUERY_PATH, AD_PRODUCT, LEGACY_STATES, MAX_RESULTS, MINOR_UNITS,
    buildHeaders, queryAll, maxResultsFor,
    monetaryBudget, datePart, dateInTimeZone, withoutZeroAdjustments, bidAtMinorUnit,
    audienceIdText, toLegacyPortfolio, toLegacyCampaign, toShopperCohortBidding, toLegacyAdGroup, toLegacyAd, toLegacyProductTarget,
    productAdIdentity, selectLegacyAds, resolveLegacyAds, matchLegacyFallback, legacySdProductAdFinder,
    sbCreativeAsins, sbCreativeSettings,
};
