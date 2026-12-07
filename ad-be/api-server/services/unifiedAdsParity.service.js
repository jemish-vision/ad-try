/**
 * Read-only parity between the legacy Ads list endpoints and the Unified read adapter
 * (ADS-05/06/07). Compares the fields the existing consumers read, record by record, keyed by
 * the exact ID string. A slice passes only when both sides have records, every legacy record has
 * a Unified twin with the same ID, nothing extra comes back, and every consumer field agrees.
 */
const crypto = require("node:crypto");

const blank = (v) => v === undefined || v === null || v === "";
const up = (v) => (blank(v) ? undefined : String(v).toUpperCase());
const id = (v) => (blank(v) ? undefined : String(v));
const placements = (list) => (Array.isArray(list) && list.length
    ? list.map((p) => `${p.placement}:${Number(p.percentage)}`).sort().join("|")
    : undefined);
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

// Fields each consumer reads from the legacy item. Key = slice name.
const SLICES = {
    portfolios: { key: "portfolioId", fields: {
        name: (i) => i.name, state: (i) => up(i.state),
        budgetAmount: (i) => i.budget?.amount, budgetCurrency: (i) => i.budget?.currencyCode, budgetPolicy: (i) => i.budget?.policy,
        budgetStartDate: (i) => i.budget?.startDate, budgetEndDate: (i) => i.budget?.endDate } },
    "SP.campaigns": { key: "campaignId", fields: {
        name: (i) => i.name, state: (i) => up(i.state), startDate: (i) => i.startDate, endDate: (i) => i.endDate,
        budget: (i) => i.budget?.budget, budgetType: (i) => up(i.budget?.budgetType), targetingType: (i) => up(i.targetingType),
        bidStrategy: (i) => i.dynamicBidding?.strategy, placementBidding: (i) => placements(i.dynamicBidding?.placementBidding),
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
        campaignId: (i) => id(i.campaignId), name: (i) => i.name, state: (i) => up(i.state), defaultBid: (i) => i.defaultBid } },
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

function compareSlice(slice, legacyItems, unifiedItems, { examples = 5 } = {}) {
    const spec = SLICES[slice];
    if (!spec) throw new Error(`Unknown slice: ${slice}`);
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
        for (const [field, read] of Object.entries(spec.fields)) {
            const a = read(item);
            const b = read(twin);
            if (!same(a, b)) {
                clean = false;
                fieldDiffs[field] = (fieldDiffs[field] || 0) + 1;
                if (diffExamples.length < examples) diffExamples.push({ id: key, field, legacy: a, unified: b });
            }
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
    const empty = legacy.map.size === 0 && unified.map.size === 0;
    const passed = !empty && legacyOnly.length === 0 && unifiedOnly.length === 0 && Object.keys(fieldDiffs).length === 0
        && legacy.missingId === 0 && unified.missingId === 0 && legacy.duplicates === 0 && unified.duplicates === 0;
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
        examples: diffExamples,
        legacyOnlyIds: legacyOnly.slice(0, examples),
        unifiedOnlyIds: unifiedOnly.slice(0, examples),
    };
}

/** Replace IDs and names in a slice result with salted short hashes. Field values that are not identifiers are kept. */
function redactSlice(result, salt) {
    const h = (v) => (blank(v) ? v : `#${crypto.createHash("sha256").update(`${salt}:${v}`).digest("hex").slice(0, 10)}`);
    const sensitive = new Set(["name", "campaignId", "adGroupId", "portfolioId", "sku", "asin", "asins", "expression"]);
    return {
        ...result,
        examples: result.examples.map((e) => ({ id: h(e.id), field: e.field,
            legacy: sensitive.has(e.field) ? h(e.legacy) : e.legacy, unified: sensitive.has(e.field) ? h(e.unified) : e.unified })),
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

module.exports = { SLICES, LEGACY_ONLY_CONSUMERS, compareSlice, redactSlice, inProductTargetSlice, createReadOnlyAdsReader };
