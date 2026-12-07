const { test } = require("node:test");
const assert = require("node:assert/strict");
const u = require("../../api-server/services/unifiedAdsRead.service");
const { compareSlice, redactSlice, inProductTargetSlice, createReadOnlyAdsReader } = require("../../api-server/services/unifiedAdsParity.service");

const money = (value, recurrence = "DAILY", currencyCode = "USD") => ({
    budgetType: "MONETARY", recurrenceTimePeriod: recurrence,
    budgetValue: { monetaryBudgetValue: { monetaryBudget: { value, currencyCode } } },
});
const BIG_ID = "144115188075855873"; // above 2^53: must survive as an exact string

function fakeRequest(pages) {
    const calls = [];
    const request = async (options) => {
        calls.push(JSON.parse(JSON.stringify(options)));
        const next = pages.shift();
        if (next instanceof Error) throw next;
        return { status: 200, data: next };
    };
    return { request, calls };
}

test("queryAll asks for one ad product and ENABLED, PAUSED, ARCHIVED, and follows nextToken", async () => {
    const { request, calls } = fakeRequest([{ campaigns: [{ campaignId: "1" }], nextToken: "t1" }, { campaigns: [{ campaignId: "2" }] }]);
    const headers = u.buildHeaders({ clientId: "cid", profileId: 42, accessToken: "tok" });
    const rows = await u.queryAll({ request, baseUrl: "https://ads.example", headers, entity: "campaigns", adProduct: "SPONSORED_PRODUCTS", maxResults: 5000 });
    assert.deepEqual(rows.map((r) => r.campaignId), ["1", "2"]);
    assert.equal(calls[0].url, "https://ads.example/adsApi/v1/query/campaigns");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].data.adProductFilter, { include: ["SPONSORED_PRODUCTS"] });
    assert.deepEqual(calls[0].data.stateFilter, { include: ["ENABLED", "PAUSED", "ARCHIVED"] });
    assert.equal(calls[0].data.maxResults, 1000, "clamped to the documented maximum");
    assert.equal(calls[0].data.nextToken, undefined);
    assert.equal(calls[1].data.nextToken, "t1");
    assert.equal(calls[0].headers["Amazon-Ads-ClientId"], "cid");
    assert.equal(calls[0].headers["Amazon-Advertising-API-Scope"], "42");
    assert.equal(calls[0].headers.Authorization, "Bearer tok");
});

test("portfolios are queried one state at a time and without an ad product filter", async () => {
    const { request, calls } = fakeRequest([{ portfolios: [{ portfolioId: "p1", state: "ENABLED" }] }, { portfolios: [] }, { portfolios: [{ portfolioId: "p3", state: "ARCHIVED" }] }]);
    const rows = await u.queryAll({ request, baseUrl: "https://ads.example", headers: {}, entity: "portfolios" });
    assert.deepEqual(rows.map((r) => r.portfolioId), ["p1", "p3"]);
    assert.deepEqual(calls.map((c) => c.data.stateFilter.include), [["ENABLED"], ["PAUSED"], ["ARCHIVED"]]);
    assert.ok(calls.every((c) => !("adProductFilter" in c.data)));
});

test("queryAll fails on a repeated nextToken, a missing array, or an unknown product", async () => {
    const repeat = fakeRequest([{ adGroups: [], nextToken: "x" }, { adGroups: [], nextToken: "x" }]);
    await assert.rejects(u.queryAll({ request: repeat.request, baseUrl: "", headers: {}, entity: "adGroups", adProduct: "SPONSORED_BRANDS" }), /repeated nextToken/);
    const missing = fakeRequest([{ message: "oops" }]);
    await assert.rejects(u.queryAll({ request: missing.request, baseUrl: "", headers: {}, entity: "ads", adProduct: "SPONSORED_DISPLAY" }), /no ads array/);
    await assert.rejects(u.queryAll({ request: async () => ({}), baseUrl: "", headers: {}, entity: "ads", adProduct: "SP" }), /Unknown ad product/);
    assert.throws(() => u.buildHeaders({}), /ClientId/);
});

test("SP campaign keeps the ID string, budget, dates, archived state, targeting and bidding", () => {
    const c = u.toLegacyCampaign("SP", {
        campaignId: BIG_ID, name: "Brand - Exact", state: "ARCHIVED", portfolioId: "77",
        startDateTime: "2026-03-01T00:00:00-08:00", endDateTime: null,
        budgets: [money(25.5)], autoCreationSettings: { autoCreateTargets: true },
        optimizations: { bidSettings: { bidStrategy: "SALES_DOWN_ONLY", bidAdjustments: { placementBidAdjustments: [{ placement: "TOP_OF_SEARCH", percentage: 50 }] } } },
        status: { deliveryStatus: "NOT_DELIVERING", deliveryReasons: ["CAMPAIGN_ARCHIVED"] },
    });
    assert.equal(c.campaignId, BIG_ID);
    assert.equal(c.state, "ARCHIVED");
    assert.equal(c.startDate, "2026-03-01", "the date as written, not shifted to UTC");
    assert.equal(c.endDate, undefined);
    assert.deepEqual(c.budget, { budget: 25.5, budgetType: "DAILY" });
    assert.equal(c.targetingType, "AUTO");
    assert.deepEqual(c.dynamicBidding, { strategy: "LEGACY_FOR_SALES", placementBidding: [{ placement: "PLACEMENT_TOP", percentage: 50 }] });
    assert.equal(c.portfolioId, "77");
    assert.deepEqual(c.servingStatus.deliveryReasons, ["CAMPAIGN_ARCHIVED"], "serving diagnostics are kept");
});

test("SB and SD campaigns use their legacy casing and date formats", () => {
    const sb = u.toLegacyCampaign("SB", { campaignId: "5", name: "SB", state: "PAUSED", costType: "VCPM", budgets: [money(300, "LIFETIME")], isMultiAdGroupsEnabled: true, startDateTime: "2026-02-03T00:00:00Z" });
    assert.deepEqual([sb.state, sb.costType, sb.budget, sb.budgetType, sb.isMultiAdGroupsEnabled, sb.startDate], ["PAUSED", "VCPM", 300, "LIFETIME", true, "2026-02-03"]);
    const sd = u.toLegacyCampaign("SD", { campaignId: "6", name: "SD", state: "ENABLED", costType: "CPC", budgets: [money(10)], startDateTime: "2026-02-03T00:00:00Z" });
    assert.deepEqual([sd.state, sd.costType, sd.budget, sd.budgetType, sd.startDate], ["enabled", "cpc", 10, "daily", "20260203"]);
    assert.equal(sd.tactic, undefined, "no Unified campaign field for tactic");
});

test("ad groups and ads keep bids, IDs and advertised products", () => {
    assert.deepEqual(u.toLegacyAdGroup("SP", { adGroupId: "9", campaignId: BIG_ID, name: "g", state: "ENABLED", bid: { defaultBid: 0.75 } }),
        { adGroupId: "9", campaignId: BIG_ID, name: "g", servingStatus: undefined, state: "ENABLED", defaultBid: 0.75 });
    const sd = u.toLegacyAdGroup("SD", { adGroupId: "9", campaignId: "1", name: "g", state: "PAUSED", bid: { defaultBid: 1 }, creativeType: "IMAGE" });
    assert.deepEqual([sd.state, sd.defaultBid, sd.creativeType], ["paused", 1, "IMAGE"]);
    const ad = u.toLegacyAd("SP", { adId: "3", adGroupId: "9", campaignId: "1", state: "ENABLED", adType: "PRODUCT_AD",
        creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "SKU", productId: "SKU-1", resolvedProductIdType: "ASIN", resolvedProductId: "B000TEST01" } } } } });
    assert.deepEqual([ad.sku, ad.asin], ["SKU-1", "B000TEST01"]);
    const sdAd = u.toLegacyAd("SD", { adId: "4", state: "ARCHIVED", creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "ASIN", productId: "B000TEST02" } } } } });
    assert.deepEqual([sdAd.state, sdAd.sku, sdAd.asin], ["archived", undefined, "B000TEST02"]);
});

test("product targets map to legacy expressions; keywords, audiences and negatives are left out", () => {
    const base = { targetId: "11", adGroupId: "9", campaignId: "1", state: "ENABLED", negative: false, bid: { bid: 0.4 } };
    const exact = u.toLegacyProductTarget("SP", { ...base, targetType: "PRODUCT", targetDetails: { productTarget: { matchType: "PRODUCT_EXACT", product: { productId: "B000TEST03" }, productIdType: "ASIN" } } });
    assert.deepEqual([exact.expressionType, exact.expression, exact.resolvedExpression, exact.bid], ["MANUAL", [{ type: "ASIN_SAME_AS", value: "B000TEST03" }], [{ type: "ASIN_SAME_AS", value: "B000TEST03" }], 0.4]);
    const category = u.toLegacyProductTarget("SP", { ...base, targetType: "PRODUCT_CATEGORY", targetDetails: { productCategoryTarget: { productCategoryRefinement: { productCategoryRefinement: { productCategoryId: "123", productCategoryIdResolved: "Kitchen", productPriceGreaterThan: 20 } } } } });
    assert.deepEqual(category.expression, [{ type: "ASIN_CATEGORY_SAME_AS", value: "Kitchen" }, { type: "ASIN_PRICE_GREATER_THAN", value: "20" }]);
    const auto = u.toLegacyProductTarget("SP", { ...base, targetType: "THEME", targetDetails: { themeTarget: { matchType: "KEYWORDS_CLOSE_MATCH" } } });
    assert.deepEqual([auto.expressionType, auto.expression], ["AUTO", [{ type: "QUERY_HIGH_REL_MATCHES" }]]);
    const sd = u.toLegacyProductTarget("SD", { ...base, state: "PAUSED", targetType: "PRODUCT", targetDetails: { productTarget: { matchType: "PRODUCT_SIMILAR", product: { productId: "B000TEST04" } } } });
    assert.deepEqual([sd.state, sd.expressionType, sd.expression], ["paused", "manual", [{ type: "similarProduct", value: "B000TEST04" }]]);
    assert.equal(u.toLegacyProductTarget("SP", { ...base, targetType: "KEYWORD", targetDetails: { keywordTarget: { keyword: "x", matchType: "EXACT" } } }), null);
    assert.equal(u.toLegacyProductTarget("SD", { ...base, targetType: "AUDIENCE", targetDetails: { audienceTarget: { audienceId: { defaultValue: "1" } } } }), null);
    assert.equal(u.toLegacyProductTarget("SP", { ...base, negative: true, targetType: "PRODUCT", targetDetails: { productTarget: { matchType: "PRODUCT_EXACT", product: { productId: "B1" } } } }), null);
    assert.equal(inProductTargetSlice("SD", { expression: [{ type: "views" }] }), false);
    assert.equal(inProductTargetSlice("SP", { expression: [{ type: "KEYWORD_GROUP_SAME_AS" }] }), false);
    assert.equal(inProductTargetSlice("SP", { expression: [{ type: "ASIN_SAME_AS" }] }), true);
});

test("parity passes when a legacy SP campaign and its Unified twin agree on every consumer field", () => {
    const legacy = [{ campaignId: BIG_ID, name: "A", state: "ENABLED", startDate: "2026-03-01", budget: { budget: 25.5, budgetType: "DAILY" },
        targetingType: "MANUAL", dynamicBidding: { strategy: "AUTO_FOR_SALES", placementBidding: [{ placement: "PLACEMENT_TOP", percentage: 10 }] } }];
    const twin = u.toLegacyCampaign("SP", { campaignId: BIG_ID, name: "A", state: "ENABLED", startDateTime: "2026-03-01T00:00:00Z", budgets: [money(25.5)],
        optimizations: { bidSettings: { bidStrategy: "SALES_UP_AND_DOWN", bidAdjustments: { placementBidAdjustments: [{ placement: "TOP_OF_SEARCH", percentage: 10 }] } } } });
    const result = compareSlice("SP.campaigns", legacy, [twin]);
    assert.equal(result.status, "pass", JSON.stringify(result));
    assert.equal(result.matched, 1);
});

test("parity fails on ID, field and archived-record differences and never matches IDs loosely", () => {
    const legacy = [{ campaignId: "123", name: "A", state: "ENABLED" }, { campaignId: "200", name: "B", state: "ARCHIVED" }];
    const unifiedRows = [{ campaignId: "1230", name: "A", state: "ENABLED" }, { campaignId: "200", name: "B2", state: "ARCHIVED" }];
    const result = compareSlice("SB.campaigns", legacy, unifiedRows);
    assert.equal(result.status, "fail");
    assert.equal(result.legacyOnly, 1, "123 is not 1230");
    assert.equal(result.unifiedOnly, 1);
    assert.deepEqual(result.fieldDiffs, { name: 1 });
    assert.deepEqual(result.onlyByState, { legacy: { ENABLED: 1 }, unified: { ENABLED: 1 } });
    // Numeric legacy IDs (SD) and string Unified IDs are the same ID.
    assert.equal(compareSlice("SD.adGroups", [{ adGroupId: 77, campaignId: 1, name: "g", state: "enabled" }], [{ adGroupId: "77", campaignId: "1", name: "g", state: "enabled" }]).status, "pass");
    // A legacy field with no Unified source fails the slice (SD tactic).
    const sd = compareSlice("SD.campaigns", [{ campaignId: 6, name: "SD", state: "enabled", tactic: "T00020" }], [u.toLegacyCampaign("SD", { campaignId: "6", name: "SD", state: "ENABLED" })]);
    assert.deepEqual([sd.status, sd.fieldDiffs], ["fail", { tactic: 1 }]);
});

test("parity reports no data and duplicate IDs as not passed", () => {
    assert.deepEqual([compareSlice("portfolios", [], []).status, compareSlice("portfolios", [], []).passed], ["no-data", false]);
    const dup = compareSlice("SP.adGroups", [{ adGroupId: "1" }, { adGroupId: "1" }], [{ adGroupId: "1" }]);
    assert.equal(dup.passed, false);
    assert.equal(dup.duplicateIds.legacy, 1);
});

test("redacted parity evidence hides IDs and names but keeps non-identifying values", () => {
    const result = compareSlice("SP.campaigns", [{ campaignId: "9001", name: "Secret brand", state: "ENABLED", budget: { budget: 5 } }],
        [{ campaignId: "9001", name: "Other", state: "PAUSED", budget: { budget: 5 } }]);
    const text = JSON.stringify(redactSlice(result, "salt"));
    assert.ok(!text.includes("9001") && !text.includes("Secret brand") && !text.includes("Other"));
    assert.ok(text.includes("PAUSED"), "state values are kept");
});

test("the read-only Ads reader keeps the token in memory, honours Retry-After and re-exchanges once on 401", async () => {
    const calls = [];
    const sleeps = [];
    let exchanges = 0;
    const responses = [{ status: 429, headers: { "retry-after": "2" } }, { status: 401 }, null];
    const http = async (options) => {
        if (options.url.includes("/auth/o2/token")) { exchanges++; return { data: { access_token: `tok${exchanges}`, expires_in: 3600 } }; }
        calls.push(options.headers.Authorization);
        const next = responses.shift();
        if (next) { const e = new Error("http"); e.response = next; throw e; }
        return { status: 200, data: { ok: true } };
    };
    let now = 0;
    const request = createReadOnlyAdsReader({ http, credentials: { clientId: "c", clientSecret: "s", refreshToken: "r" }, sleep: async (ms) => { sleeps.push(ms); now += ms; }, clock: () => now });
    const response = await request({ method: "POST", url: "https://ads.example/adsApi/v1/query/campaigns", headers: {} });
    assert.deepEqual(response.data, { ok: true });
    assert.equal(exchanges, 2);
    assert.deepEqual(calls, ["Bearer tok1", "Bearer tok1", "Bearer tok2"]);
    assert.ok(sleeps.includes(2000), "Retry-After seconds are honoured");
});

// ---- SB ads: fields Ad Blackout Diagnostics reads ---------------------------------------------

const { LEGACY_ONLY_CONSUMERS } = require("../../api-server/services/unifiedAdsParity.service");

const legacySbAd = (over = {}) => ({
    adId: "900000000000000001", adGroupId: "800000000000000001", campaignId: "700000000000000001", name: "Collection A", state: "ENABLED",
    creative: { asins: ["B000TEST01", "B000TEST02", "B000TEST03"], brandName: "Brand" },
    extendedData: { servingStatus: "AD_POLICING_SUSPENDED", servingStatusDetails: ["AD_POLICING_SUSPENDED"] },
    ...over,
});
const unifiedSbAd = (over = {}) => ({
    adId: "900000000000000001", adGroupId: "800000000000000001", campaignId: "700000000000000001", name: "Collection A", state: "ENABLED",
    adType: "COMPONENT",
    status: { deliveryStatus: "NOT_DELIVERING", deliveryReasons: ["AD_POLICING_SUSPENDED"] },
    creative: { componentCreative: { manualCollectionSettings: {
        productInclusions: [{ productId: "B000TEST01", productIdType: "ASIN" }, { productId: "B000TEST02", productIdType: "ASIN" }, { productId: "B000TEST03", productIdType: "ASIN" }],
        sharedSettings: { brand: "Brand", moderationStatus: { moderationStatus: "REJECTED_BY_MODERATION" } },
        landingPage: { landingPageType: "ASIN_LIST" } } } },
    ...over,
});

test("SB ads parity fails when IDs and state match but the diagnostics fields are missing", () => {
    // Unified twin with identical IDs, name and state, but no creative ASINs and no serving or moderation detail.
    const bare = u.toLegacyAd("SB", { adId: "900000000000000001", adGroupId: "800000000000000001", campaignId: "700000000000000001",
        name: "Collection A", state: "ENABLED" });
    const result = compareSlice("SB.ads", [legacySbAd()], [bare]);
    assert.equal(result.passed, false);
    assert.equal(result.status, "fail");
    assert.deepEqual(Object.keys(result.fieldDiffs).sort(), ["asins", "servingStatus", "servingStatusDetails"]);
    assert.equal(result.matched, 0);
});

test("SB ads: Unified ASINs map from productInclusions, but serving status has no published equivalent", () => {
    const mapped = u.toLegacyAd("SB", unifiedSbAd());
    assert.deepEqual(mapped.creative.asins, ["B000TEST01", "B000TEST02", "B000TEST03"]);
    assert.equal(mapped.servingStatus, undefined, "a Unified status object must not land in the legacy servingStatus field");
    assert.equal(mapped.deliveryStatus, "NOT_DELIVERING");
    assert.equal(mapped.unifiedModerationStatus, "REJECTED_BY_MODERATION");
    // Even with every ASIN present, the slice stays closed on the serving fields the diagnostics rules match on.
    const result = compareSlice("SB.ads", [legacySbAd()], [mapped]);
    assert.equal(result.passed, false);
    assert.equal(result.fieldDiffs.asins, undefined);
    assert.deepEqual(Object.keys(result.fieldDiffs).sort(), ["servingStatus", "servingStatusDetails"]);
    // And the consumer is declared legacy-only for those fields.
    const pinned = LEGACY_ONLY_CONSUMERS["SB.ads"].map((c) => c.consumer);
    assert.deepEqual(pinned, ["adBlackoutDiagnostics"]);
});

test("SB ads: ASIN order is ignored, a missing or different ASIN is not; product video and auto collection map as published", () => {
    const reordered = u.toLegacyAd("SB", unifiedSbAd({ creative: { componentCreative: { manualCollectionSettings: {
        productInclusions: [{ productId: "B000TEST03", productIdType: "ASIN" }, { productId: "B000TEST01", productIdType: "ASIN" }, { productId: "B000TEST02", productIdType: "ASIN" }] } } } }));
    const legacyNoServing = legacySbAd({ extendedData: {} });
    assert.equal(compareSlice("SB.ads", [legacyNoServing], [reordered]).passed, true);
    const short = u.toLegacyAd("SB", unifiedSbAd({ creative: { componentCreative: { manualCollectionSettings: {
        productInclusions: [{ productId: "B000TEST01", productIdType: "ASIN" }, { productId: "B000TEST02", productIdType: "ASIN" }] } } } }));
    assert.equal(compareSlice("SB.ads", [legacyNoServing], [short]).fieldDiffs.asins, 1);
    const video = u.toLegacyAd("SB", unifiedSbAd({ creative: { componentCreative: { productVideoSettings: { products: [{ productId: "B000TEST09", productIdType: "ASIN" }] } } } }));
    assert.deepEqual(video.creative.asins, ["B000TEST09"]);
    const auto = u.toLegacyAd("SB", unifiedSbAd({ creative: { componentCreative: { autoCollectionSettings: { productExclusions: [] } } } }));
    assert.equal(auto.creative.asins, undefined, "auto collection lists no ASINs and must not be reported as an empty list");
});

test("SB ads: servingStatusDetails compare by name whether Amazon sends strings or objects", () => {
    const asString = legacySbAd();
    const asObject = legacySbAd({ extendedData: { servingStatus: "AD_POLICING_SUSPENDED", servingStatusDetails: [{ name: "AD_POLICING_SUSPENDED" }] } });
    assert.equal(compareSlice("SB.ads", [asString], [asObject]).passed, true);
    const other = legacySbAd({ extendedData: { servingStatus: "AD_POLICING_SUSPENDED", servingStatusDetails: [{ name: "AD_GROUP_POLICING_CREATIVE_REJECTED" }] } });
    assert.equal(compareSlice("SB.ads", [asString], [other]).fieldDiffs.servingStatusDetails, 1);
    const moderated = legacySbAd({ moderationStatus: "REJECTED" });
    assert.equal(compareSlice("SB.ads", [moderated], [legacySbAd()]).fieldDiffs.moderationStatus, 1);
});
