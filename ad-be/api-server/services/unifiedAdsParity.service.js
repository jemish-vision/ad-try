/**
 * Read-only parity between the legacy Ads list endpoints and the Unified read adapter
 * (ADS-05/06/07). Compares the fields the existing consumers read, record by record, keyed by
 * the exact ID string. A slice passes only when both sides have records, every legacy record has
 * a Unified twin with the same ID, nothing extra comes back, no Unified record was left unmapped,
 * and every consumer field agrees.
 *
 * A field is either a reader (exact comparison) or { read, equivalent, diagnose }. `equivalent` names a
 * difference the consumers cannot see (it does not fail the slice but is counted in `normalized`, so it stays
 * visible); `diagnose` adds evidence to a real difference without changing the result.
 */
const crypto = require("node:crypto");
const readAdapter = require("./unifiedAdsRead.service");

const blank = (v) => v === undefined || v === null || v === "";
const up = (v) => (blank(v) ? undefined : String(v).toUpperCase());
const id = (v) => (blank(v) ? undefined : String(v));
const placements = (list) => (Array.isArray(list) && list.length
    ? list.map((p) => `${p.placement}:${Number(p.percentage)}`).sort().join("|")
    : undefined);
// Audience adjustments as a set: type, exact audience ID string and percentage. audienceSegmentType is deliberately
// not compared: SP v3 marks it deprecated, Unified has no such field, and no consumer reads it.
const cohorts = (list) => (Array.isArray(list) && list.length
    ? list.map((p) => `${p.shopperCohortType}:${(p.audienceSegments || []).map((a) => (a?.audienceId === undefined ? "?" : String(a.audienceId))).join("+")}`
        + `:${Number(p.percentage)}`).sort().join("|")
    : undefined);
// The Audience Segment modifier processSPCampaigns stores: the first AUDIENCE_SEGMENT placement entry, else the first
// AUDIENCE_SEGMENT shopper cohort entry, else 0 (`getPlacement(...) || getPlacement(...) || 0`). Order-sensitive.
const audienceSegmentModifier = (i) => {
    const pick = (list, key) => (Array.isArray(list) ? list.find((x) => x?.[key] === "AUDIENCE_SEGMENT")?.percentage ?? 0 : 0);
    return pick(i?.dynamicBidding?.placementBidding, "placement") || pick(i?.dynamicBidding?.shopperCohortBidding, "shopperCohortType") || 0;
};
const predicates = (list) => (Array.isArray(list) && list.length
    ? list.map((e) => `${e.type}${blank(e.value) ? "" : `=${typeof e.value === "object" ? JSON.stringify(e.value) : e.value}`}`).join("|")
    : undefined);

const sortedList = (list) => (Array.isArray(list) && list.length ? list.map((x) => String(x).trim()).sort().join("|") : undefined);
// A non-string status (an object such as a Unified { deliveryStatus } block) is never equal to a legacy enum string.
const scalar = (v) => (blank(v) ? undefined : typeof v === "object" ? `<${Array.isArray(v) ? "array" : "object"}>` : String(v));
// The v4 SB spec types servingStatusDetails as string[]; the diagnostics consumer reads `[0].name`. Accept both.
const detailNames = (list) => (Array.isArray(list) && list.length
    ? list.map((d) => (typeof d === "string" ? d : d?.name || d?.reason || d?.code || "")).join("|")
    : undefined);

/**
 * Consumers that must stay on the legacy read even when a slice's IDs and state agree, because Amazon's Unified
 * response has no published equivalent for a field they read. Wiring code must check this before switching.
 */
const LEGACY_ONLY_CONSUMERS = Object.freeze({
    "SB.ads": Object.freeze([
        Object.freeze({ consumer: "adBlackoutDiagnostics", fields: ["servingStatus", "servingStatusDetails", "moderationStatus"],
            reason: "Unified SB ads expose status.deliveryStatus/deliveryReasons and creative moderationStatus (SBModerationStatus); "
                + "Amazon publishes no mapping to v4 extendedData.servingStatus/servingStatusDetails, which the diagnostics rules match on." }),
    ]),
});

// A 0 % adjustment and a missing one give the sync the same placementModifier (see withoutZeroAdjustments).
const sameWithoutZeroAdjustments = (format, pick) => (a, b, { legacy, unified: twin }) =>
    same(format(readAdapter.withoutZeroAdjustments(pick(legacy))), format(readAdapter.withoutZeroAdjustments(pick(twin))));

// Bids equal at the minor unit of the currency the Unified record states (bidAtMinorUnit). No currency: no rule.
function sameBidAtMinorUnit(a, b, { unified: twin }) {
    const currency = twin?.unifiedBidCurrencyCode;
    if (readAdapter.MINOR_UNITS[String(currency || "").toUpperCase()] === undefined) return false;
    return same(readAdapter.bidAtMinorUnit(a, currency), readAdapter.bidAtMinorUnit(b, currency));
}

const { dateInTimeZone } = readAdapter;

/**
 * Evidence for any remaining SP date difference after profile-timezone normalization.
 */
const dateEvidence = (rawField) => (a, b, { unified: twin, timezone }) => {
    const raw = twin?.[rawField];
    const local = dateInTimeZone(raw, timezone);
    const kind = local.kind || (local.date === a ? "MATCHES_DATE_IN_PROFILE_TIMEZONE" : "DIFFERS_IN_PROFILE_TIMEZONE");
    return { kind, unifiedDateTime: raw ?? null, profileTimezone: timezone || null, dateInProfileTimezone: local.date || null };
};

// Fields each consumer reads from the legacy item. Key = slice name.
const SLICES = {
    portfolios: { key: "portfolioId", fields: {
        name: (i) => i.name, state: (i) => up(i.state),
        budgetAmount: (i) => i.budget?.amount, budgetCurrency: (i) => i.budget?.currencyCode, budgetPolicy: (i) => i.budget?.policy,
        budgetStartDate: (i) => i.budget?.startDate, budgetEndDate: (i) => i.budget?.endDate } },
    // campaign.controller fetchSPCampaignPage passes startDate/endDate (YYYY-MM-DD) and dynamicBidding on;
    // processSPCampaigs reads strategy, placementBidding and shopperCohortBidding from it for the placement rows.
    "SP.campaigns": { key: "campaignId", fields: {
        name: (i) => i.name, state: (i) => up(i.state),
        startDate: { read: (i) => i.startDate, diagnose: dateEvidence("unifiedStartDateTime") },
        endDate: { read: (i) => i.endDate, diagnose: dateEvidence("unifiedEndDateTime") },
        budget: (i) => i.budget?.budget, budgetType: (i) => up(i.budget?.budgetType), targetingType: (i) => up(i.targetingType),
        bidStrategy: (i) => i.dynamicBidding?.strategy,
        placementBidding: { read: (i) => placements(i.dynamicBidding?.placementBidding),
            equivalent: sameWithoutZeroAdjustments(placements, (i) => i?.dynamicBidding?.placementBidding) },
        // Set of audience ID + percentage. Order is ignored and 0 % entries are counted as `normalized`, not hidden;
        // audienceSegmentModifier then checks strictly what the sync derives (first entry wins, so order and 0 % matter).
        shopperCohortBidding: { read: (i) => cohorts(i.dynamicBidding?.shopperCohortBidding),
            equivalent: sameWithoutZeroAdjustments(cohorts, (i) => i?.dynamicBidding?.shopperCohortBidding) },
        audienceSegmentModifier,
        unmappedAudienceAdjustments: (i) => i.unifiedAudienceAdjustmentsRejected,
        portfolioId: (i) => id(i.portfolioId) } },
    "SB.campaigns": { key: "campaignId", fields: {
        name: (i) => i.name, state: (i) => up(i.state), startDate: (i) => i.startDate, endDate: (i) => i.endDate,
        costType: (i) => up(i.costType), budget: (i) => i.budget, budgetType: (i) => up(i.budgetType),
        isMultiAdGroupsEnabled: (i) => i.isMultiAdGroupsEnabled, productLocation: (i) => i.productLocation,
        bidOptimization: (i) => i.bidding?.bidOptimization, bidOptimizationStrategy: (i) => i.bidding?.bidOptimizationStrategy,
        portfolioId: (i) => id(i.portfolioId) } },
    "SD.campaigns": { key: "campaignId", fields: {
        name: (i) => i.name, state: (i) => up(i.state), startDate: (i) => i.startDate, endDate: (i) => i.endDate,
        costType: (i) => up(i.costType), budget: (i) => i.budget, budgetType: (i) => up(i.budgetType),
        tactic: (i) => i.tactic, deliveryProfile: (i) => i.deliveryProfile, portfolioId: (i) => id(i.portfolioId) } },
    "SP.adGroups": { key: "adGroupId", fields: {
        campaignId: (i) => id(i.campaignId), name: (i) => i.name, state: (i) => up(i.state),
        defaultBid: { read: (i) => i.defaultBid, equivalent: sameBidAtMinorUnit } } },
    "SB.adGroups": { key: "adGroupId", fields: {
        campaignId: (i) => id(i.campaignId), name: (i) => i.name, state: (i) => up(i.state) } },
    "SD.adGroups": { key: "adGroupId", fields: {
        campaignId: (i) => id(i.campaignId), name: (i) => i.name, state: (i) => up(i.state), defaultBid: (i) => i.defaultBid,
        bidOptimization: (i) => i.bidOptimization, creativeType: (i) => up(i.creativeType) } },
    "SP.ads": { key: "adId", fields: {
        adGroupId: (i) => id(i.adGroupId), campaignId: (i) => id(i.campaignId), state: (i) => up(i.state), sku: (i) => i.sku, asin: (i) => i.asin } },
    "SD.ads": { key: "adId", fields: {
        adGroupId: (i) => id(i.adGroupId), campaignId: (i) => id(i.campaignId), state: (i) => up(i.state), sku: (i) => i.sku, asin: (i) => i.asin } },
    // Ad Blackout Diagnostics (adBlackoutDiagnostics.service.js) reads creative ASINs, serving status, serving status
    // details (rejection reason) and moderation status from each SB ad. All of them are compared here, so a Unified
    // response that drops them cannot pass.
    "SB.ads": { key: "adId", consumers: ["adBlackoutDiagnostics", "campaign.controller fetchFirstSBAd"], fields: {
        adGroupId: (i) => id(i.adGroupId), campaignId: (i) => id(i.campaignId), name: (i) => i.name, state: (i) => up(i.state),
        asins: (i) => sortedList(i.creative?.asins),
        servingStatus: (i) => scalar(i.extendedData?.servingStatus ?? i.servingStatus),
        servingStatusDetails: (i) => detailNames(i.extendedData?.servingStatusDetails ?? i.servingStatusDetails),
        moderationStatus: (i) => scalar(i.extendedData?.moderationStatus ?? i.moderationStatus),
        moderationReasons: (i) => detailNames(i.extendedData?.moderationReasons ?? i.moderationReasons) } },
    "SP.productTargets": { key: "targetId", fields: {
        adGroupId: (i) => id(i.adGroupId), campaignId: (i) => id(i.campaignId), state: (i) => up(i.state), bid: (i) => i.bid,
        expressionType: (i) => up(i.expressionType), expression: (i) => predicates(i.resolvedExpression?.length ? i.resolvedExpression : i.expression) } },
    "SD.productTargets": { key: "targetId", fields: {
        adGroupId: (i) => id(i.adGroupId), campaignId: (i) => id(i.campaignId), state: (i) => up(i.state), bid: (i) => i.bid,
        expressionType: (i) => up(i.expressionType), expression: (i) => predicates(i.resolvedExpression?.length ? i.resolvedExpression : i.expression) } },
};

// Legacy targets that belong to the product-target slice; the rest stay on their legacy reads.
const SP_PRODUCT_TYPES = new Set(["ASIN_SAME_AS", "ASIN_EXPANDED_FROM", "ASIN_CATEGORY_SAME_AS", "ASIN_BRAND_SAME_AS",
    "QUERY_HIGH_REL_MATCHES", "QUERY_BROAD_REL_MATCHES", "ASIN_SUBSTITUTE_RELATED", "ASIN_ACCESSORY_RELATED"]);
const SD_PRODUCT_TYPES = new Set(["asinSameAs", "asinCategorySameAs", "asinBrandSameAs", "similarProduct"]);
function inProductTargetSlice(product, item) {
    const first = item?.expression?.[0]?.type;
    return product === "SP" ? SP_PRODUCT_TYPES.has(first) : SD_PRODUCT_TYPES.has(first);
}

function same(a, b) {
    if (blank(a) && blank(b)) return true; // consumers write `value || ""`
    if (typeof a === "number" || typeof b === "number") {
        const x = Number(a);
        const y = Number(b);
        return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 1e-6;
    }
    return a === b;
}

/**
 * `timezone` (the profile's IANA zone) only feeds date evidence. `unmapped` is the reason count of Unified records
 * the adapter could not map (selectLegacyAds); any of them fails the slice.
 */
function compareSlice(slice, legacyItems, unifiedItems, { examples = 5, timezone, unmapped = {}, identitySources } = {}) {
    const spec = SLICES[slice];
    if (!spec) throw new Error(`Unknown slice: ${slice}`);
    const fields = Object.entries(spec.fields).map(([name, f]) => (typeof f === "function" ? [name, { read: f }] : [name, f]));
    const index = (items, side) => {
        const map = new Map();
        let missingId = 0;
        let duplicates = 0;
        for (const item of items || []) {
            const key = id(item?.[spec.key]);
            if (!key) { missingId++; continue; }
            if (map.has(key)) duplicates++;
            map.set(key, item);
        }
        return { map, missingId, duplicates, side };
    };
    const legacy = index(legacyItems, "legacy");
    const unified = index(unifiedItems, "unified");
    const fieldDiffs = {};
    const diffExamples = [];
    const normalized = {};
    const normalizedExamples = [];
    const diagnostics = {};
    let matched = 0;
    const legacyOnly = [];
    const unifiedOnly = [];
    const onlyByState = { legacy: {}, unified: {} };
    for (const [key, item] of legacy.map) {
        const twin = unified.map.get(key);
        if (!twin) {
            legacyOnly.push(key);
            const s = up(item.state) || "UNKNOWN";
            onlyByState.legacy[s] = (onlyByState.legacy[s] || 0) + 1;
            continue;
        }
        let clean = true;
        const pair = { legacy: item, unified: twin, timezone };
        for (const [field, { read, equivalent, diagnose }] of fields) {
            const a = read(item);
            const b = read(twin);
            if (same(a, b)) continue;
            if (equivalent && equivalent(a, b, pair)) {
                normalized[field] = (normalized[field] || 0) + 1;
                if (normalizedExamples.length < examples) normalizedExamples.push({ id: key, field, legacy: a, unified: b });
                continue;
            }
            clean = false;
            fieldDiffs[field] = (fieldDiffs[field] || 0) + 1;
            const detail = diagnose ? diagnose(a, b, pair) : undefined;
            if (detail) {
                diagnostics[field] = diagnostics[field] || {};
                diagnostics[field][detail.kind] = (diagnostics[field][detail.kind] || 0) + 1;
            }
            if (diffExamples.length < examples) diffExamples.push({ id: key, field, legacy: a, unified: b, ...(detail ? { detail } : {}) });
        }
        if (clean) matched++;
    }
    for (const [key, item] of unified.map) {
        if (!legacy.map.has(key)) {
            unifiedOnly.push(key);
            const s = up(item.state) || "UNKNOWN";
            onlyByState.unified[s] = (onlyByState.unified[s] || 0) + 1;
        }
    }
    const unmappedCount = Object.values(unmapped || {}).reduce((n, x) => n + x, 0);
    const empty = legacy.map.size === 0 && unified.map.size === 0 && unmappedCount === 0;
    const passed = !empty && legacyOnly.length === 0 && unifiedOnly.length === 0 && Object.keys(fieldDiffs).length === 0
        && legacy.missingId === 0 && unified.missingId === 0 && legacy.duplicates === 0 && unified.duplicates === 0
        && unmappedCount === 0;
    return {
        slice,
        status: empty ? "no-data" : passed ? "pass" : "fail",
        passed,
        legacyCount: legacy.map.size,
        unifiedCount: unified.map.size,
        matched,
        legacyOnly: legacyOnly.length,
        unifiedOnly: unifiedOnly.length,
        onlyByState,
        missingIds: { legacy: legacy.missingId, unified: unified.missingId },
        duplicateIds: { legacy: legacy.duplicates, unified: unified.duplicates },
        fieldDiffs,
        unmapped: { ...(unmapped || {}) },
        // Which source gave each mapped ad its identity. legacyFallback > 0: the slice still depends on the legacy read.
        ...(identitySources ? { identitySources: { ...identitySources }, legacyDependency: identitySources.legacyFallback > 0 } : {}),
        normalized,
        diagnostics,
        examples: diffExamples,
        normalizedExamples,
        legacyOnlyIds: legacyOnly.slice(0, examples),
        unifiedOnlyIds: unifiedOnly.slice(0, examples),
    };
}

/** Replace IDs and names in a slice result with salted short hashes. Field values that are not identifiers are kept. */
function redactSlice(result, salt) {
    const h = (v) => (blank(v) ? v : `#${crypto.createHash("sha256").update(`${salt}:${v}`).digest("hex").slice(0, 10)}`);
    const sensitive = new Set(["name", "campaignId", "adGroupId", "portfolioId", "sku", "asin", "asins", "expression"]);
    const example = (e) => ({ id: h(e.id), field: e.field,
        legacy: sensitive.has(e.field) ? h(e.legacy) : e.legacy, unified: sensitive.has(e.field) ? h(e.unified) : e.unified,
        ...(e.detail ? { detail: e.detail } : {}) });
    return {
        ...result,
        examples: result.examples.map(example),
        normalizedExamples: (result.normalizedExamples || []).map(example),
        legacyOnlyIds: result.legacyOnlyIds.map(h),
        unifiedOnlyIds: result.unifiedOnlyIds.map(h),
    };
}

/**
 * Ads API reader with an in-memory LWA token. Nothing is persisted: no Mongo, no Redis.
 * Spaces calls, retries 429/5xx with backoff (honouring Retry-After), re-exchanges once on 401.
 */
function createReadOnlyAdsReader({ http, credentials, authUrl = "https://api.amazon.com/auth/o2/token",
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)), minIntervalMs = 300, maxAttempts = 6, clock = () => Date.now() }) {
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
    return async function request({ method = "GET", url, headers = {}, data }) {
        let reexchanged = false;
        for (let attempt = 1; ; attempt++) {
            const wait = lastCall + minIntervalMs - clock();
            if (wait > 0) await sleep(wait);
            lastCall = clock();
            try {
                return await http({ method, url, data, headers: { ...headers, Authorization: `Bearer ${await accessToken()}` } });
            } catch (error) {
                const status = error?.response?.status;
                if (status === 401 && !reexchanged) { reexchanged = true; token = null; continue; }
                if ((status === 429 || status >= 500) && attempt < maxAttempts) {
                    const retryAfter = Number(error?.response?.headers?.["retry-after"]);
                    await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(1000 * 2 ** attempt, 30_000));
                    continue;
                }
                throw error;
            }
        }
    };
}

/**
 * Unified side of one slice, mapped to the legacy shape. The query (including the per-product page size) and the
 * ads eligibility rule are the ones the sync pager uses (unifiedAdsRead.service queryAll and selectLegacyAds).
 * Returns { items, outOfSlice, unmapped } where unmapped counts, by reason, records that were not mapped.
 */
async function unifiedSliceItems({ request, baseUrl, headers, slice, timezone, findListings, legacyFallback, scope }) {
    if (!SLICES[slice]) throw new Error(`Unknown slice: ${slice}`);
    const [product, entity] = slice === "portfolios" ? [null, "portfolios"] : slice.split(".");
    const query = (name) => readAdapter.queryAll({ request, baseUrl, headers, entity: name, adProduct: product && readAdapter.AD_PRODUCT[product] });
    if (entity === "portfolios") return { items: (await query("portfolios")).map(readAdapter.toLegacyPortfolio), outOfSlice: 0, unmapped: {} };
    if (entity === "campaigns") return { items: (await query("campaigns")).map((c) => readAdapter.toLegacyCampaign(product, c, { timezone })), outOfSlice: 0, unmapped: {} };
    if (entity === "adGroups") return { items: (await query("adGroups")).map((g) => readAdapter.toLegacyAdGroup(product, g)), outOfSlice: 0, unmapped: {} };
    if (entity === "ads") {
        const { items, outOfSlice, unmapped, resolvedBy } = await readAdapter.resolveLegacyAds(product, await query("ads"), findListings,
            { legacyFallback, scope });
        return { items, outOfSlice, unmapped, identitySources: resolvedBy };
    }
    if (entity === "productTargets") {
        const mapped = (await query("targets")).map((t) => readAdapter.toLegacyProductTarget(product, t));
        return { items: mapped.filter(Boolean), outOfSlice: mapped.filter((m) => !m).length, unmapped: {} };
    }
    throw new Error(`Unknown slice: ${slice}`);
}

module.exports = { SLICES, LEGACY_ONLY_CONSUMERS, compareSlice, redactSlice, inProductTargetSlice, createReadOnlyAdsReader,
    unifiedSliceItems, dateInTimeZone };
