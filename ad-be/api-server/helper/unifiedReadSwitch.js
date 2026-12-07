/**
 * Legacy-default switch for Unified Ads API reads (ADS-05/06/07).
 *
 * Setting: UNIFIED_ADS_READS, a comma-separated list of slice names, e.g. "SP.campaigns,SP.adGroups".
 * Unset or empty means every consumer keeps its legacy endpoint. A listed slice changes only the consumers
 * registered as eligible below; every other consumer of that slice stays on legacy.
 *
 * A consumer is eligible only when every field it reads from the legacy item is produced by the Unified adapter
 * (unifiedAdsRead.service.js) and compared by the parity slice (unifiedAdsParity.service.js SLICES). Enabling a
 * slice in production still requires the parity script to pass for it on the reviewer's accounts.
 */
const unified = require("../services/unifiedAdsRead.service");
const { LEGACY_ONLY_CONSUMERS } = require("../services/unifiedAdsParity.service");

const SLICE = {
    "SP.campaigns": { entity: "campaigns", product: "SP", list: "campaigns", key: "campaignId", required: ["campaignId", "state"] },
    "SP.adGroups": { entity: "adGroups", product: "SP", list: "adGroups", key: "adGroupId", required: ["adGroupId", "campaignId", "state"] },
    "SB.adGroups": { entity: "adGroups", product: "SB", list: "adGroups", key: "adGroupId", required: ["adGroupId", "campaignId", "state"] },
    "SP.ads": { entity: "ads", product: "SP", list: "productAds", key: "adId", required: ["adId", "adGroupId", "campaignId", "state"] },
    "SD.ads": { entity: "ads", product: "SD", list: "productAds", key: "adId", required: ["adId", "adGroupId", "campaignId", "state"] },
};

/** Consumers that may read through Unified when their slice is enabled. */
const ELIGIBLE = Object.freeze({
    "SP.campaigns": ["campaign.controller fetchSPCampaignPage"],
    "SP.adGroups": ["adGroups.controller fetchSPAdGroupsPage"],
    "SB.adGroups": ["adGroups.controller fetchSBAdGroupsPage"],
    "SP.ads": ["productAds.controller fetchSPProductAdsPage"],
});

/** Consumers that stay on legacy whatever the setting says, and why. Kept here so the handoff can list them. */
const NOT_ELIGIBLE = Object.freeze({
    portfolios: [
        { consumer: "adBlackoutDiagnostics (fetchPortfolios)", reason: "reads inBudget and extendedData.servingStatus; Unified portfolios have no inBudget and a different status block" },
        { consumer: "campaign.controller getPortfolios", reason: "passes the caller's body (filters, nextToken) straight to /portfolios/list and returns the raw page; no in-repo consumer defines the fields it needs" },
    ],
    "SB.campaigns": [{ consumer: "campaign.controller fetchSBCampaignPage", reason: "reads productLocation and bidding.bidOptimization/bidOptimizationStrategy; no Unified field found" }],
    "SD.campaigns": [{ consumer: "campaign.controller fetchSDCampaignPage", reason: "reads tactic and deliveryProfile; no Unified campaign field found" }],
    "SD.adGroups": [{ consumer: "adGroups.controller fetchSDAdGroupsPage", reason: "reads bidOptimization; no confirmed Unified equivalent" }],
    // The fetcher is wired to the pager below; moving it back to ELIGIBLE is the only change needed once the
    // reviewer's live parity passes for the COMPONENT mapping in unifiedAdsRead.service productAdIdentity.
    "SD.ads": [{ consumer: "productAds.controller fetchSDProductAdsPage",
        reason: "SKU and ASIN come from the documented COMPONENT creative (responsiveEcommerceSettings/productVideoSettings products), "
            + "with a scoped listing lookup for seller SKUs and then a scoped legacy /sd/productAds fallback; live identity coverage "
            + "must pass before enabling, and an ad resolved by the fallback still depends on the legacy read" }],
    "SB.ads": (LEGACY_ONLY_CONSUMERS["SB.ads"] || []).map((c) => ({ consumer: c.consumer, reason: c.reason })),
    "SP.productTargets": [{ consumer: "targeting.controller fetchSPTargetsPage", reason: "also syncs KEYWORD_GROUP_SAME_AS clauses, which the Unified product-target mapping does not produce; a Unified read would leave them un-synced" }],
    "SD.productTargets": [{ consumer: "targeting.controller fetchSDTargetsPage", reason: "also syncs audience targets (views/purchases/audience), which the Unified mapping leaves out" }],
});

function enabledSlices(env = process.env) {
    return String(env.UNIFIED_ADS_READS || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function useUnifiedRead(slice, consumer, env = process.env) {
    if (!enabledSlices(env).includes(slice)) return false;
    return Boolean(ELIGIBLE[slice]?.includes(consumer));
}

/** Reject a mapped record that lacks a field the legacy mappers dereference (they would crash or write blanks). */
function assertRequired(slice, items) {
    const { required } = SLICE[slice];
    items.forEach((item, index) => {
        const missing = required.filter((f) => item?.[f] === undefined || item?.[f] === null || item?.[f] === "");
        if (missing.length) throw new Error(`Unified ${slice} record ${index} is missing ${missing.join(", ")}`);
    });
}

/**
 * Page source for a legacy sync loop. The first call reads every Unified page for the slice (ENABLED, PAUSED and
 * ARCHIVED, string IDs, repeated nextToken rejected), maps each record to the legacy shape and checks required
 * fields. Calls then hand out chunks of `chunkSize`, so the caller's bulk writes stay the size they were.
 *
 * mode "token": getPage(nextToken) -> { items, nextToken } (nextToken null at the end) for the v3 POST list loops.
 * mode "index": getPage(pageIndex) -> { items } (empty past the end) for the SD startIndex loops.
 */
function createUnifiedPager({ slice, request, baseUrl, headers, chunkSize = 100, mode = "token", timezone, findListings,
    legacyFallback, scope, onUnmapped = () => {}, onIdentitySources = () => {} }) {
    const spec = SLICE[slice];
    if (!spec) throw new Error(`No Unified pager for slice ${slice}`);
    const size = Math.max(1, Number(chunkSize) || 100);
    let all = null;
    async function load() {
        if (all) return all;
        const raw = await unified.queryAll({ request, baseUrl, headers, entity: spec.entity, adProduct: unified.AD_PRODUCT[spec.product] });
        let mapped;
        if (spec.entity === "campaigns") {
            mapped = raw.map((r) => unified.toLegacyCampaign(spec.product, r, { timezone }));
            // An audience adjustment that could not be mapped would change the stored Audience Segment modifier.
            const rejected = mapped.filter((c) => c.unifiedAudienceAdjustmentsRejected);
            if (rejected.length) {
                throw new Error(`Unified ${slice} has ${rejected.length} campaign(s) with unmappable audience bid adjustments: `
                    + rejected.slice(0, 20).map((c) => c.campaignId).join(","));
            }
        }
        else if (spec.entity === "adGroups") mapped = raw.map((r) => unified.toLegacyAdGroup(spec.product, r));
        else {
            const selected = await unified.resolveLegacyAds(spec.product, raw, findListings, { legacyFallback, scope });
            onIdentitySources({ slice, resolvedBy: selected.resolvedBy });
            if (selected.unmappedIds.length) {
                onUnmapped({ slice, unmapped: selected.unmapped, adIds: selected.unmappedIds });
                throw new Error(`Unified ${slice} has ${selected.unmappedIds.length} unmapped product ad(s): ${JSON.stringify(selected.unmapped)}`);
            }
            mapped = selected.items;
        }
        assertRequired(slice, mapped);
        const seen = new Set();
        for (const item of mapped) {
            const id = String(item[spec.key]);
            if (seen.has(id)) throw new Error(`Unified ${slice} returned ${spec.key} ${id} twice`);
            seen.add(id);
        }
        all = mapped;
        return all;
    }
    return async function getPage(position) {
        const items = await load();
        if (mode === "index") {
            const start = Number(position || 0) * size;
            return { items: items.slice(start, start + size) };
        }
        let start = 0;
        if (position) {
            const match = /^unified:(\d+)$/.exec(String(position));
            if (!match) throw new Error(`Unified ${slice} pager got a token it did not issue`);
            start = Number(match[1]);
        }
        const end = start + size;
        return { items: items.slice(start, end), nextToken: end < items.length ? `unified:${end}` : null };
    };
}

/** Pager wired to the app's Amazon HTTP client, for use inside the legacy fetchers. */
function pagerForSync({ slice, amazonUrl, clientId, accessToken, profileId, configId, chunkSize, mode, timezone, marketplaceId,
    http = require("./amazonAxios"), retry = require("./retryHelper").retryWithBackoff,
    onUnmapped = ({ unmapped, adIds }) => console.warn(`Unified ${slice} profile ${profileId}: ${adIds.length} ad(s) not mapped and not stored`
        + ` ${JSON.stringify(unmapped)} adIds ${adIds.slice(0, 20).join(",")}`),
    // Keeps the legacy dependency visible in the sync log: any legacyFallback count means the legacy SD read was used.
    onIdentitySources = ({ resolvedBy }) => {
        if (resolvedBy.listing || resolvedBy.legacyFallback) console.info(`Unified ${slice} profile ${profileId}: SD identity sources ${JSON.stringify(resolvedBy)}`);
    } }) {
    const headers = unified.buildHeaders({ clientId, accessToken, profileId });
    const request = (options) => retry(() => http({ ...options, meta: { configId, tokenKey: "adsAccessToken", profileId } }));
    const scoped = slice === "SD.ads" && configId && profileId && marketplaceId;
    const findListings = scoped
        ? (skus) => require("../models/productListing.model")
            .find({ configId, profileId, marketplaceId, sku: { $in: skus } }, { sku: 1, asin: 1, _id: 0 }).lean()
        : undefined;
    // Second SD identity source: the legacy list the sync used before, for the same profile (and so the same
    // account and marketplace), filtered to the ad IDs the listings could not resolve. Read-only.
    const legacyFallback = scoped
        ? unified.legacySdProductAdFinder({ request, baseUrl: amazonUrl, profileId, marketplaceId, headers: {
            "Amazon-Advertising-API-ClientId": clientId, ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
            "Content-Type": "application/json" } })
        : undefined;
    return createUnifiedPager({ slice, request, baseUrl: amazonUrl, headers, chunkSize, mode, timezone, findListings,
        legacyFallback, scope: { profileId, marketplaceId }, onUnmapped, onIdentitySources });
}

/** Wrap a pager result in the axios-like response the legacy fetcher already handles. */
async function legacyResponse(getPage, position, list, mode = "token") {
    const page = await getPage(position);
    return { status: 200, data: mode === "index" ? page.items : { [list]: page.items, nextToken: page.nextToken } };
}

module.exports = { legacyResponse, ELIGIBLE, NOT_ELIGIBLE, SLICE, enabledSlices, useUnifiedRead, createUnifiedPager, pagerForSync };
