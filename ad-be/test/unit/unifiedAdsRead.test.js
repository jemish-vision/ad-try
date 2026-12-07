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
        { adGroupId: "9", campaignId: BIG_ID, name: "g", servingStatus: undefined, state: "ENABLED", defaultBid: 0.75, unifiedBidCurrencyCode: undefined });
    const sd = u.toLegacyAdGroup("SD", { adGroupId: "9", campaignId: "1", name: "g", state: "PAUSED", bid: { defaultBid: 1 }, creativeType: "IMAGE" });
    assert.deepEqual([sd.state, sd.defaultBid, sd.creativeType], ["paused", 1, "IMAGE"]);
    const ad = u.toLegacyAd("SP", { adId: "3", adGroupId: "9", campaignId: "1", state: "ENABLED", adType: "PRODUCT_AD",
        creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "SKU", productId: "SKU-1", resolvedProductIdType: "ASIN", resolvedProductId: "B000TEST01" } } } } });
    assert.deepEqual([ad.sku, ad.asin], ["SKU-1", "B000TEST01"]);
    const sdAd = u.toLegacyAd("SD", { adId: "4", state: "ARCHIVED", adType: "COMPONENT",
        creative: { componentCreative: { responsiveEcommerceSettings: { products: [{ productIdType: "ASIN", productId: "B000TEST02" }] } } } });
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

// ---- round 11: per-product page size, placements, dates, bids, SD product ads ---------------

const { unifiedSliceItems, dateInTimeZone } = require("../../api-server/services/unifiedAdsParity.service");

// Serves `records` in pages of whatever maxResults the caller asks for (never more than `cap`), like Amazon.
function pagedAmazon(entity, records, cap) {
    const calls = [];
    const request = async ({ url, data }) => {
        calls.push({ url, data: JSON.parse(JSON.stringify(data)) });
        if (data.maxResults > cap) return Promise.reject(Object.assign(new Error("400"), { response: { status: 400 } }));
        const start = data.nextToken ? Number(data.nextToken.slice(1)) : 0;
        const end = start + data.maxResults;
        return { status: 200, data: { [entity]: records.slice(start, end), ...(end < records.length ? { nextToken: `n${end}` } : {}) } };
    };
    return { request, calls };
}
const sbGroups = (n) => Array.from({ length: n }, (_, i) => ({ adGroupId: `61${String(i).padStart(4, "0")}`, campaignId: "51", name: `g${i}`, state: i % 3 ? "ENABLED" : "ARCHIVED" }));

test("page size follows each ad product's own limit: SB and SD 100, SP 1000, targets per product", async () => {
    assert.equal(u.maxResultsFor("adGroups", "SPONSORED_BRANDS"), 100);
    assert.equal(u.maxResultsFor("campaigns", "SPONSORED_BRANDS"), 100);
    assert.equal(u.maxResultsFor("ads", "SPONSORED_BRANDS"), 100);
    assert.equal(u.maxResultsFor("ads", "SPONSORED_DISPLAY"), 100);
    assert.equal(u.maxResultsFor("adGroups", "SPONSORED_PRODUCTS"), 1000);
    assert.equal(u.maxResultsFor("targets", "SPONSORED_PRODUCTS"), 1000);
    assert.equal(u.maxResultsFor("targets", "SPONSORED_BRANDS"), 5000);
    assert.equal(u.maxResultsFor("portfolios"), 1000);
    assert.throws(() => u.maxResultsFor("keywords", "SPONSORED_PRODUCTS"), /No maxResults limit/);
    // An explicit larger request is clamped, a smaller one kept.
    const big = pagedAmazon("adGroups", sbGroups(3), 100);
    await u.queryAll({ request: big.request, baseUrl: "", headers: {}, entity: "adGroups", adProduct: "SPONSORED_BRANDS", maxResults: 1000 });
    assert.equal(big.calls[0].data.maxResults, 100);
    const small = pagedAmazon("adGroups", sbGroups(3), 100);
    await u.queryAll({ request: small.request, baseUrl: "", headers: {}, entity: "adGroups", adProduct: "SPONSORED_BRANDS", maxResults: 2 });
    assert.deepEqual(small.calls.map((c) => c.data.maxResults), [2, 2]);
});

test("SB ad groups: the parity script's Unified read asks for 100 per page and collects every page", async () => {
    const records = sbGroups(250);
    const amazon = pagedAmazon("adGroups", records, 100);
    const { items, outOfSlice, unmapped } = await unifiedSliceItems({ request: amazon.request, baseUrl: "https://ads.example", headers: {}, slice: "SB.adGroups" });
    assert.equal(amazon.calls.length, 3);
    assert.deepEqual(amazon.calls.map((c) => c.data.maxResults), [100, 100, 100]);
    assert.deepEqual(amazon.calls.map((c) => c.data.nextToken), [undefined, "n100", "n200"]);
    assert.ok(amazon.calls.every((c) => c.url === "https://ads.example/adsApi/v1/query/adGroups"));
    assert.deepEqual(items.map((g) => g.adGroupId), records.map((g) => g.adGroupId));
    assert.equal(items.filter((g) => g.state === "ARCHIVED").length, 84);
    assert.deepEqual([outOfSlice, unmapped], [0, {}]);
    const result = compareSlice("SB.adGroups", records, items);
    assert.equal(result.status, "pass", JSON.stringify(result.fieldDiffs));
});

const spCampaign = (over = {}) => ({ campaignId: "41", name: "c", state: "ENABLED", startDateTime: "2026-03-01T00:00:00Z", budgets: [money(10)], ...over });
const bidSettings = (list, extra = {}) => ({ optimizations: { bidSettings: { bidStrategy: "MANUAL", bidAdjustments: { placementBidAdjustments: list, ...extra } } } });
const legacySpCampaign = (placementBidding, over = {}) => ({ campaignId: "41", name: "c", state: "ENABLED", startDate: "2026-03-01",
    budget: { budget: 10, budgetType: "DAILY" }, targetingType: "MANUAL", dynamicBidding: { strategy: "MANUAL", placementBidding }, ...over });

test("SP campaigns: 0 % placement defaults are dropped from the mapped record; other placements are kept", () => {
    const c = u.toLegacyCampaign("SP", spCampaign(bidSettings([{ placement: "TOP_OF_SEARCH", percentage: 35 }, { placement: "PRODUCT_PAGE", percentage: 0 },
        { placement: "REST_OF_SEARCH", percentage: 0 }, { placement: "SITE_AMAZON_BUSINESS", percentage: 0 }])));
    assert.deepEqual(c.dynamicBidding.placementBidding, [{ placement: "PLACEMENT_TOP", percentage: 35 }]);
    assert.equal(compareSlice("SP.campaigns", [legacySpCampaign([{ placement: "PLACEMENT_TOP", percentage: 35 }])], [c]).status, "pass");
    const allZero = u.toLegacyCampaign("SP", spCampaign(bidSettings([{ placement: "TOP_OF_SEARCH", percentage: 0 }])));
    assert.deepEqual(allZero.dynamicBidding.placementBidding, []);
});

test("SP campaigns parity: 0 % entries on either side are equivalent but counted; a real placement difference fails", () => {
    const twin = u.toLegacyCampaign("SP", spCampaign(bidSettings([{ placement: "TOP_OF_SEARCH", percentage: 35 }])));
    // Legacy lists explicit 0 % entries the Unified record does not have: same placementModifier for every placement.
    const zeros = compareSlice("SP.campaigns", [legacySpCampaign([{ placement: "PLACEMENT_TOP", percentage: 35 }, { placement: "PLACEMENT_PRODUCT_PAGE", percentage: 0 }])], [twin]);
    assert.equal(zeros.status, "pass", JSON.stringify(zeros));
    assert.deepEqual(zeros.normalized, { placementBidding: 1 });
    assert.equal(zeros.normalizedExamples[0].field, "placementBidding");
    // A non-zero difference is material and stays a failure.
    const other = compareSlice("SP.campaigns", [legacySpCampaign([{ placement: "PLACEMENT_TOP", percentage: 40 }])], [twin]);
    assert.deepEqual([other.status, other.fieldDiffs], ["fail", { placementBidding: 1 }]);
    const missing = compareSlice("SP.campaigns", [legacySpCampaign([{ placement: "PLACEMENT_TOP", percentage: 35 }, { placement: "PLACEMENT_PRODUCT_PAGE", percentage: 10 }])], [twin]);
    assert.deepEqual(missing.fieldDiffs, { placementBidding: 1 });
});

test("SP campaigns parity: audience (shopper cohort) adjustments the sync reads cannot pass unmapped; 0 % ones are equivalent", () => {
    const twin = u.toLegacyCampaign("SP", spCampaign(bidSettings([], { audienceBidAdjustments: [{ audienceId: "aud-1", percentage: 30 }] })));
    const cohort = (percentage) => legacySpCampaign([], { dynamicBidding: { strategy: "MANUAL", placementBidding: [],
        shopperCohortBidding: [{ shopperCohortType: "AUDIENCE_SEGMENT", percentage, audienceSegments: [{ audienceId: "aud-1", audienceSegmentType: "SPONSORED_ADS_AMC" }] }] } });
    assert.deepEqual(compareSlice("SP.campaigns", [cohort(30)], [twin]).fieldDiffs, { shopperCohortBidding: 1 });
    const zero = compareSlice("SP.campaigns", [cohort(0)], [twin]);
    assert.deepEqual([zero.status, zero.normalized], ["pass", { shopperCohortBidding: 1 }]);
});

test("SP campaigns: start dates keep the date as written; a difference fails and carries time-zone evidence", () => {
    // 2026-03-02 00:00 in Tokyo is 2026-03-01T15:00Z. The adapter does not convert (no documented time zone).
    const tokyo = u.toLegacyCampaign("SP", spCampaign({ startDateTime: "2026-03-01T15:00:00Z" }));
    assert.equal(tokyo.startDate, "2026-03-01");
    assert.equal(tokyo.unifiedStartDateTime, "2026-03-01T15:00:00Z");
    const legacy = legacySpCampaign([], { startDate: "2026-03-02", dynamicBidding: { strategy: "MANUAL", placementBidding: [] } });
    const twin = { ...tokyo, dynamicBidding: { ...tokyo.dynamicBidding, strategy: "MANUAL" } };
    const result = compareSlice("SP.campaigns", [legacy], [twin], { timezone: "Asia/Tokyo" });
    assert.deepEqual([result.status, result.fieldDiffs], ["fail", { startDate: 1 }], "evidence never turns a difference into a pass");
    assert.deepEqual(result.diagnostics, { startDate: { MATCHES_DATE_IN_PROFILE_TIMEZONE: 1 } });
    assert.deepEqual(result.examples[0].detail, { kind: "MATCHES_DATE_IN_PROFILE_TIMEZONE", unifiedDateTime: "2026-03-01T15:00:00Z",
        profileTimezone: "Asia/Tokyo", dateInProfileTimezone: "2026-03-02" });
    assert.deepEqual(compareSlice("SP.campaigns", [legacy], [twin], { timezone: "America/Los_Angeles" }).diagnostics,
        { startDate: { DIFFERS_IN_PROFILE_TIMEZONE: 1 } });
    assert.deepEqual(compareSlice("SP.campaigns", [legacy], [twin]).diagnostics, { startDate: { NO_PROFILE_TIMEZONE: 1 } });
    assert.equal(dateInTimeZone("2026-03-01T00:00:00", "UTC").kind, "NO_OFFSET_IN_VALUE");
    assert.equal(dateInTimeZone("2026-03-01T23:30:00-08:00", "America/Los_Angeles").date, "2026-03-01");
    assert.equal(dateInTimeZone("2026-03-01T00:00:00Z", "Not/AZone").kind, "INVALID_PROFILE_TIMEZONE");
    // Same date on both sides: no evidence needed, pass.
    const same = compareSlice("SP.campaigns", [legacySpCampaign([])], [u.toLegacyCampaign("SP", spCampaign(bidSettings([])))]);
    assert.equal(same.status, "pass", JSON.stringify(same));
});

test("SP ad groups: defaultBid is rounded to the currency's minor unit; anything beyond it stays a difference", () => {
    const group = (defaultBid, currencyCode = "USD") => u.toLegacyAdGroup("SP", { adGroupId: "71", campaignId: "41", name: "g", state: "ENABLED", bid: { defaultBid, currencyCode } });
    assert.equal(group(26.864).defaultBid, 26.86);
    assert.equal(group(5.13999).defaultBid, 5.14);
    assert.equal(group(1.005).defaultBid, 1.01, "decimal half-up, not binary");
    assert.equal(group(0.02).defaultBid, 0.02);
    assert.equal(group(120.4, "JPY").defaultBid, 120);
    assert.equal(group(26.864, null).defaultBid, 26.864, "no currency: kept as sent");
    assert.equal(group(26.864, "MXP").defaultBid, 26.864, "currency without a listed minor unit: kept as sent");
    const legacy = (defaultBid) => [{ adGroupId: "71", campaignId: "41", name: "g", state: "ENABLED", defaultBid }];
    assert.equal(compareSlice("SP.adGroups", legacy(26.86), [group(26.864)]).status, "pass");
    assert.equal(compareSlice("SP.adGroups", legacy(5.14), [group(5.13999)]).status, "pass");
    // Legacy carrying the float noise is equivalent under the same rule, and counted.
    const noisy = compareSlice("SP.adGroups", legacy(5.13999), [group(5.14)]);
    assert.deepEqual([noisy.status, noisy.normalized], ["pass", { defaultBid: 1 }]);
    // Material: a cent apart, or no currency to apply the rule with.
    assert.deepEqual(compareSlice("SP.adGroups", legacy(26.86), [group(26.87)]).fieldDiffs, { defaultBid: 1 });
    assert.deepEqual(compareSlice("SP.adGroups", legacy(26.86), [group(26.866)]).fieldDiffs, { defaultBid: 1 });
    assert.deepEqual(compareSlice("SP.adGroups", legacy(26.86), [group(26.864, null)]).fieldDiffs, { defaultBid: 1 });
    assert.deepEqual(compareSlice("SP.adGroups", legacy(26.864), [group(26.864)]).normalized, { defaultBid: 1 });
});

const sdComponentAd = (adId, settings, over = {}) => ({ adId, adGroupId: "81", campaignId: "91", state: "ENABLED", adType: "COMPONENT",
    creative: { componentCreative: settings }, ...over });
const rec = (products) => ({ responsiveEcommerceSettings: { headlines: "h", products } });

test("SD product ads: one eligibility rule derives SKU and ASIN from the documented COMPONENT creative", () => {
    const id = (ad) => u.productAdIdentity("SD", ad);
    assert.deepEqual(id(sdComponentAd("1", rec([{ productId: "B000TEST11", productIdType: "ASIN" }]))), { ok: true, sku: undefined, asin: "B000TEST11" });
    assert.deepEqual(id(sdComponentAd("2", rec([{ productId: "SKU-12", productIdType: "SKU", resolvedProductId: "B000TEST12", resolvedProductIdType: "ASIN" }]))),
        { ok: true, sku: "SKU-12", asin: "B000TEST12" });
    assert.deepEqual(id(sdComponentAd("3", { productVideoSettings: { videos: [{}], untranslatedVideos: [{}], products: [{ productId: "B000TEST13", productIdType: "ASIN" }] } })),
        { ok: true, sku: undefined, asin: "B000TEST13" });
    assert.deepEqual(id(sdComponentAd("4", rec([{ productId: "SKU-14", productIdType: "SKU" }]))), { ok: false, reason: "ASIN_NOT_DERIVABLE" });
    assert.deepEqual(id(sdComponentAd("5", { assetBasedCreativeSettings: { headlines: ["h"], landingPage: {} } })), { ok: false, reason: "NO_ADVERTISED_PRODUCT" });
    assert.deepEqual(id(sdComponentAd("6", rec([]))), { ok: false, reason: "NO_ADVERTISED_PRODUCT" });
    assert.deepEqual(id(sdComponentAd("7", rec([{ productId: "B000TEST17", productIdType: "ASIN" }, { productId: "B000TEST18", productIdType: "ASIN" }]))),
        { ok: false, reason: "MULTIPLE_ADVERTISED_PRODUCTS" });
    assert.deepEqual(id(sdComponentAd("8", { ...rec([{ productId: "B000TEST19", productIdType: "ASIN" }]), productVideoSettings: { products: [{ productId: "B000TEST19", productIdType: "ASIN" }] } })),
        { ok: false, reason: "MULTIPLE_ADVERTISED_PRODUCTS" });
    assert.deepEqual(id(sdComponentAd("9", rec([{ productId: "X", productIdType: "GTIN" }]))), { ok: false, reason: "UNKNOWN_PRODUCT_ID" });
    // PRODUCT_AD is not an SD ad type (SDAdType: COMPONENT only): flagged, not mapped.
    assert.deepEqual(id({ adId: "10", adType: "PRODUCT_AD", creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "ASIN", productId: "B000TEST20" } } } } }),
        { ok: false, reason: "AD_TYPE_PRODUCT_AD" });
    // A mapped record that is not eligible never carries a half identity.
    const sku = u.toLegacyAd("SD", sdComponentAd("4", rec([{ productId: "SKU-14", productIdType: "SKU" }])));
    assert.deepEqual([sku.sku, sku.asin], [undefined, undefined]);
});

test("SP product ads: PRODUCT_AD mapping unchanged; COMPONENT ads are out of slice, not unmapped", () => {
    const productAd = { adId: "1", adGroupId: "2", campaignId: "3", state: "PAUSED", adType: "PRODUCT_AD",
        creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "SKU", productId: "SKU-1", resolvedProductIdType: "ASIN", resolvedProductId: "B000TEST01" } } } } };
    const vendorAd = { ...productAd, adId: "4", creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "ASIN", productId: "B000TEST04" } } } } };
    const component = { adId: "5", adGroupId: "2", campaignId: "3", state: "ENABLED", adType: "COMPONENT", creative: { componentCreative: {} } };
    const selected = u.selectLegacyAds("SP", [productAd, component, vendorAd]);
    assert.deepEqual(selected.items.map((a) => [a.adId, a.state, a.sku, a.asin]), [["1", "PAUSED", "SKU-1", "B000TEST01"], ["4", "PAUSED", undefined, "B000TEST04"]]);
    assert.deepEqual([selected.outOfSlice, selected.unmapped, selected.unmappedIds], [1, {}, []]);
});

test("SD product ads parity uses the same rule as the sync pager; unmapped records fail the slice", async () => {
    const { createUnifiedPager } = require("../../api-server/helper/unifiedReadSwitch");
    const ads = [
        sdComponentAd("101", rec([{ productId: "B000TEST21", productIdType: "ASIN" }])),
        sdComponentAd("102", rec([{ productId: "SKU-22", productIdType: "SKU", resolvedProductId: "B000TEST22", resolvedProductIdType: "ASIN" }]), { state: "ARCHIVED" }),
        sdComponentAd("103", rec([{ productId: "SKU-23", productIdType: "SKU" }])),
        sdComponentAd("104", { assetBasedCreativeSettings: { headlines: ["h"], landingPage: {} } }),
    ];
    const parity = await unifiedSliceItems({ request: pagedAmazon("ads", ads, 100).request, baseUrl: "", headers: {}, slice: "SD.ads" });
    const flagged = [];
    const pager = createUnifiedPager({ slice: "SD.ads", mode: "index", request: pagedAmazon("ads", ads, 100).request, baseUrl: "", headers: {}, onUnmapped: (x) => flagged.push(x) });
    await assert.rejects(pager(0), /2 unmapped product ad/);
    assert.deepEqual(parity.items.map((a) => [a.adId, a.state, a.sku, a.asin]), [["101", "enabled", undefined, "B000TEST21"], ["102", "archived", "SKU-22", "B000TEST22"]]);
    assert.deepEqual(parity.unmapped, { ASIN_NOT_DERIVABLE: 1, NO_ADVERTISED_PRODUCT: 1 });
    assert.deepEqual(flagged, [{ slice: "SD.ads", unmapped: { ASIN_NOT_DERIVABLE: 1, NO_ADVERTISED_PRODUCT: 1 }, adIds: ["103", "104"] }]);
    const legacy = [
        { adId: 101, adGroupId: 81, campaignId: 91, state: "enabled", asin: "B000TEST21" },
        { adId: 102, adGroupId: 81, campaignId: 91, state: "archived", sku: "SKU-22", asin: "B000TEST22" },
    ];
    const result = compareSlice("SD.ads", legacy, parity.items, { unmapped: parity.unmapped });
    assert.deepEqual([result.status, result.matched, result.fieldDiffs], ["fail", 2, {}], "every mapped record agrees, but unmapped ones still fail");
    assert.equal(compareSlice("SD.ads", legacy, parity.items, { unmapped: {} }).status, "pass");
});

test("redaction also covers equivalent-difference examples and keeps date evidence", () => {
    const result = compareSlice("SP.adGroups", [{ adGroupId: "9001", campaignId: "1", name: "Secret", state: "ENABLED", defaultBid: 5.13999 }],
        [u.toLegacyAdGroup("SP", { adGroupId: "9001", campaignId: "1", name: "Secret", state: "ENABLED", bid: { defaultBid: 5.14, currencyCode: "USD" } })]);
    const text = JSON.stringify(redactSlice(result, "salt"));
    assert.ok(!text.includes("9001") && !text.includes("Secret"));
    assert.ok(text.includes("5.13999"), "bid values are not identifiers and are kept");
});

test("the parity script reads the Unified side only through the shared unifiedSliceItems (same page size and ads rule as the sync)", () => {
    const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../scripts/unified-ads-read-parity.js"), "utf8");
    assert.match(source, /unifiedSliceItems\(\{\s*request, baseUrl: profile\.amazonUrl, headers: unifiedHeaders, slice, timezone: profile\.timezone, findListings,\s*\}\)/);
    assert.doesNotMatch(source, /unified\.queryAll|maxResults: 1000|adType ===|toLegacyAd\(/, "no second Unified query or eligibility rule in the script");
    assert.match(source, /compareSlice\(slice, legacy, items, \{ timezone: profile\.timezone, unmapped \}\)/);
});

test("SP runtime and parity use the profile date for offset timestamps", async () => {
    const rows = [spCampaign({ startDateTime: "2026-11-06T20:00:00Z", endDateTime: "2026-11-09T18:50:00Z" })];
    const { createUnifiedPager } = require("../../api-server/helper/unifiedReadSwitch");
    const timezone = "Asia/Kolkata";
    const options = { baseUrl: "", headers: {}, slice: "SP.campaigns", timezone };
    const parity = await unifiedSliceItems({ ...options, request: pagedAmazon("campaigns", rows, 1000).request });
    const pager = createUnifiedPager({ ...options, request: pagedAmazon("campaigns", rows, 1000).request });
    assert.deepEqual((await pager()).items, parity.items);
    assert.deepEqual([parity.items[0].startDate, parity.items[0].endDate], ["2026-11-07", "2026-11-10"]);
});

test("SD SKU-only components resolve from scoped listings and refuse ambiguous products", async () => {
    const rows = [
        sdComponentAd("201", rec([{ productId: "SKU-1", productIdType: "SKU" }])),
        sdComponentAd("202", rec([{ productId: "SKU-2", productIdType: "SKU" }])),
        sdComponentAd("203", rec([{ productId: "SKU-3", productIdType: "SKU" }])),
    ];
    const lookup = async (skus) => {
        assert.deepEqual(skus, ["SKU-1", "SKU-2", "SKU-3"]);
        return [{ sku: "SKU-1", asin: "B000TEST01" }, { sku: "SKU-2", asin: "B000TEST02" },
            { sku: "SKU-2", asin: "B000TEST03" }];
    };
    const result = await u.resolveLegacyAds("SD", rows, lookup);
    assert.deepEqual(result.items.map(({ adId, sku, asin }) => [adId, sku, asin]), [["201", "SKU-1", "B000TEST01"]]);
    assert.deepEqual(result.unmappedIds, ["202", "203"]);
    const { createUnifiedPager } = require("../../api-server/helper/unifiedReadSwitch");
    const pager = createUnifiedPager({ slice: "SD.ads", mode: "index", baseUrl: "", headers: {},
        request: pagedAmazon("ads", rows, 100).request, findListings: lookup });
    await assert.rejects(pager(0), /2 unmapped product ad/);
    const good = createUnifiedPager({ slice: "SD.ads", mode: "index", baseUrl: "", headers: {},
        request: pagedAmazon("ads", rows.slice(0, 1), 100).request,
        findListings: async () => [{ sku: "SKU-1", asin: "B000TEST01" }] });
    assert.deepEqual((await good(0)).items, result.items);
});
