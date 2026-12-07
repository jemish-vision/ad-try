const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const sw = require("../../api-server/helper/unifiedReadSwitch");

const ON = (slices) => ({ UNIFIED_ADS_READS: slices });

// Unified query responses, keyed by entity. Each call returns the next page in the list.
function fakeAmazon(pagesByEntity) {
    const calls = [];
    const cursor = {};
    const request = async ({ url, data, headers }) => {
        calls.push({ url, data, headers });
        const entity = url.split("/").pop();
        const pages = pagesByEntity[entity] || [];
        const i = cursor[entity] = (cursor[entity] ?? -1) + 1;
        return { status: 200, data: pages[i] || { [entity]: [] } };
    };
    return { request, calls };
}

const spAdGroup = (id, state = "ENABLED", over = {}) => ({ adGroupId: id, campaignId: "700000000000000001", name: `g${id}`, state, bid: { defaultBid: 0.75 }, ...over });

test("default is legacy: nothing is read through Unified unless the slice is listed and the consumer is eligible", () => {
    assert.deepEqual(sw.enabledSlices({}), []);
    assert.equal(sw.useUnifiedRead("SP.campaigns", "campaign.controller fetchSPCampaignPage", {}), false);
    assert.equal(sw.useUnifiedRead("SP.campaigns", "campaign.controller fetchSPCampaignPage", ON("SP.campaigns")), true);
    assert.equal(sw.useUnifiedRead("SP.campaigns", "someone else", ON("SP.campaigns")), false);
    // Listed but not eligible: consumers whose fields Unified does not carry stay on legacy.
    assert.equal(sw.useUnifiedRead("SB.campaigns", "campaign.controller fetchSBCampaignPage", ON("SB.campaigns")), false);
    assert.equal(sw.useUnifiedRead("SD.adGroups", "adGroups.controller fetchSDAdGroupsPage", ON("SD.adGroups")), false);
    assert.equal(sw.useUnifiedRead("SB.ads", "adBlackoutDiagnostics", ON("SB.ads")), false);
    assert.equal(sw.useUnifiedRead("portfolios", "adBlackoutDiagnostics (fetchPortfolios)", ON("portfolios")), false);
    assert.ok(sw.NOT_ELIGIBLE["SB.ads"].some((c) => c.consumer === "adBlackoutDiagnostics"));
    assert.deepEqual(Object.keys(sw.ELIGIBLE).sort(), ["SB.adGroups", "SP.adGroups", "SP.ads", "SP.campaigns"]);
    // SD product ads stay on legacy even when listed, until live parity passes for the COMPONENT mapping.
    assert.equal(sw.useUnifiedRead("SD.ads", "productAds.controller fetchSDProductAdsPage", ON("SD.ads")), false);
    assert.ok(sw.NOT_ELIGIBLE["SD.ads"].some((c) => c.consumer === "productAds.controller fetchSDProductAdsPage"));
});

test("pager reads every page and state once, keeps string IDs and archived records, and chunks for the legacy loop", async () => {
    const big = "900719925474099312"; // above 2^53: must survive as a string
    const amazon = fakeAmazon({ adGroups: [
        { adGroups: [spAdGroup(big), spAdGroup("2", "PAUSED")], nextToken: "t1" },
        { adGroups: [spAdGroup("3", "ARCHIVED")] },
    ] });
    const getPage = sw.createUnifiedPager({ slice: "SP.adGroups", request: amazon.request, baseUrl: "https://ads.example", headers: {}, chunkSize: 2 });
    const first = await getPage(null);
    assert.deepEqual(first.items.map((g) => g.adGroupId), [big, "2"]);
    assert.equal(typeof first.items[0].adGroupId, "string");
    assert.equal(first.items[0].defaultBid, 0.75);
    assert.equal(first.nextToken, "unified:2");
    const second = await getPage(first.nextToken);
    assert.deepEqual(second.items.map((g) => [g.adGroupId, g.state]), [["3", "ARCHIVED"]]);
    assert.equal(second.nextToken, null);
    assert.equal(amazon.calls.length, 2, "Amazon is read once; later chunks come from memory");
    assert.deepEqual(amazon.calls[0].data.stateFilter.include, ["ENABLED", "PAUSED", "ARCHIVED"]);
    assert.deepEqual(amazon.calls[0].data.adProductFilter.include, ["SPONSORED_PRODUCTS"]);
    assert.equal(amazon.calls[1].data.nextToken, "t1");
    await assert.rejects(getPage("legacy-token"), /did not issue/);
});

test("pager: empty account, repeated token, missing required field and duplicate IDs", async () => {
    const empty = sw.createUnifiedPager({ slice: "SP.ads", request: fakeAmazon({ ads: [{ ads: [] }] }).request, baseUrl: "", headers: {} });
    assert.deepEqual(await empty(null), { items: [], nextToken: null });
    const indexEmpty = sw.createUnifiedPager({ slice: "SD.ads", mode: "index", request: fakeAmazon({ ads: [{ ads: [] }] }).request, baseUrl: "", headers: {} });
    assert.deepEqual(await indexEmpty(0), { items: [] });

    const looping = fakeAmazon({ adGroups: [{ adGroups: [spAdGroup("1")], nextToken: "same" }, { adGroups: [spAdGroup("2")], nextToken: "same" }] });
    await assert.rejects(sw.createUnifiedPager({ slice: "SP.adGroups", request: looping.request, baseUrl: "", headers: {} })(null), /repeated nextToken/);

    const noCampaign = fakeAmazon({ adGroups: [{ adGroups: [spAdGroup("1", "ENABLED", { campaignId: undefined })] }] });
    await assert.rejects(sw.createUnifiedPager({ slice: "SP.adGroups", request: noCampaign.request, baseUrl: "", headers: {} })(null), /record 0 is missing campaignId/);
    const noState = fakeAmazon({ campaigns: [{ campaigns: [{ campaignId: "1", name: "c" }] }] });
    await assert.rejects(sw.createUnifiedPager({ slice: "SP.campaigns", request: noState.request, baseUrl: "", headers: {} })(null), /missing state/);

    const dup = fakeAmazon({ adGroups: [{ adGroups: [spAdGroup("5"), spAdGroup("5", "PAUSED")] }] });
    await assert.rejects(sw.createUnifiedPager({ slice: "SP.adGroups", request: dup.request, baseUrl: "", headers: {} })(null), /adGroupId 5 twice/);
});

test("index mode serves SD product ads in startIndex pages and ends with an empty page", async () => {
    const ad = (id) => ({ adId: id, adGroupId: "8", campaignId: "7", state: "ENABLED", adType: "COMPONENT",
        creative: { componentCreative: { responsiveEcommerceSettings: { products: [{ productIdType: "ASIN", productId: `B00000000${id}` }] } } } });
    const amazon = fakeAmazon({ ads: [{ ads: [ad("1"), ad("2"), ad("3")] }] });
    const getPage = sw.createUnifiedPager({ slice: "SD.ads", mode: "index", request: amazon.request, baseUrl: "", headers: {}, chunkSize: 2 });
    assert.deepEqual((await getPage(0)).items.map((a) => [a.adId, a.state, a.asin]), [["1", "enabled", "B000000001"], ["2", "enabled", "B000000002"]]);
    assert.deepEqual((await getPage(1)).items.map((a) => a.adId), ["3"]);
    assert.deepEqual((await getPage(2)).items, []);
});

// ---- the real fetcher, Amazon mocked -------------------------------------------------------

function loadSpAdGroupFetcher(env, unifiedPages) {
    const source = fs.readFileSync(path.join(__dirname, "../../api-server/controllers/adGroups.controller.js"), "utf8").replace(/\r\n/g, "\n");
    const a = source.indexOf("async function fetchSPAdGroupsPage(");
    const b = source.indexOf("\nasync function fetchSBAdGroupsPage(", a);
    assert.ok(a > -1 && b > a);
    const legacyCalls = [];
    const unified = fakeAmazon({ adGroups: unifiedPages });
    const switchForTest = { ...sw,
        useUnifiedRead: (slice, consumer) => sw.useUnifiedRead(slice, consumer, env),
        pagerForSync: (opts) => sw.pagerForSync({ ...opts, http: unified.request, retry: (fn) => fn() }) };
    const ctx = {
        process: { env: { BATCH: "2" } }, Number, String, Object, Array,
        unifiedReadSwitch: switchForTest,
        getProfile: async () => ({ amazonUrl: "https://ads.example" }),
        retryWithBackoff: (fn) => fn(),
        amazonAxios: async (req) => { legacyCalls.push(req); return { status: 200, data: { adGroups: [{ adGroupId: "L1", campaignId: "C", name: "legacy", state: "enabled", defaultBid: 1 }] } }; },
        out: null,
    };
    vm.runInNewContext(`${source.slice(a, b)}\nout = fetchSPAdGroupsPage;`, ctx);
    return { fetch: ctx.out, legacyCalls, unifiedCalls: unified.calls };
}

test("the SP ad group sync stays on legacy by default and reads Unified only when the setting lists it", async () => {
    const args = { configId: "cfg", profileId: "123", checkConfigAds: { adsClientId: "client", adsAccessToken: "tok" }, currencyCode: "USD", timezone: "UTC" };
    const legacy = loadSpAdGroupFetcher({}, []);
    const legacyPage = await (await legacy.fetch(args))(null);
    assert.equal(legacy.legacyCalls[0].url, "https://ads.example/sp/adGroups/list");
    assert.equal(legacy.unifiedCalls.length, 0);
    assert.deepEqual(legacyPage.adGroups.map((g) => [g.adGroupId, g.status]), [["L1", "ENABLED"]]);

    const on = loadSpAdGroupFetcher(ON("SP.adGroups"), [{ adGroups: [spAdGroup("1"), spAdGroup("2", "ARCHIVED"), spAdGroup("3", "PAUSED")] }]);
    const getPage = await on.fetch(args);
    const p1 = await getPage(null);
    assert.equal(on.legacyCalls.length, 0, "no legacy call once the slice is switched");
    assert.equal(on.unifiedCalls[0].url, "https://ads.example/adsApi/v1/query/adGroups");
    assert.equal(on.unifiedCalls[0].headers["Amazon-Ads-ClientId"], "client");
    assert.equal(on.unifiedCalls[0].headers["Amazon-Advertising-API-Scope"], "123");
    // The legacy mapper runs unchanged on the mapped records: same output shape, archived kept, bids kept.
    assert.deepEqual(p1.adGroups.map((g) => [g.adGroupId, g.status, g.defaultBid, g.currencyCode, g.type]),
        [["1", "ENABLED", 0.75, "USD", "Sponsored Products"], ["2", "ARCHIVED", 0.75, "USD", "Sponsored Products"]]);
    const p2 = await getPage(p1.nextToken);
    assert.deepEqual([p2.adGroups.map((g) => [g.adGroupId, g.status]), p2.nextToken], [[["3", "PAUSED"]], null]);
});

// ---- the four other wired fetchers: same persisted records on both paths, over several pages ----

const CONTROLLERS = path.join(__dirname, "../../api-server/controllers");
function loadFetcher(file, fnName, endMarker, env, { legacyPages, unifiedPages, unifiedEntity, forceUnified, onUnmapped, onIdentitySources,
    account = {}, legacyFallbackHttp, context = {} }) {
    const source = fs.readFileSync(path.join(CONTROLLERS, file), "utf8").replace(/\r\n/g, "\n");
    const a = source.indexOf(`async function ${fnName}(`);
    const b = source.indexOf(endMarker, a);
    assert.ok(a > -1 && b > a, `${fnName} not found`);
    const legacyCalls = [];
    const unified = fakeAmazon({ [unifiedEntity]: unifiedPages });
    // forceUnified: test-only stand-in for a slice production keeps on legacy (NOT_ELIGIBLE), to check what it would store.
    const switchForTest = { ...sw,
        useUnifiedRead: (slice, consumer) => (forceUnified && Object.keys(env).length ? slice === forceUnified : sw.useUnifiedRead(slice, consumer, env)),
        pagerForSync: (opts) => sw.pagerForSync({ ...opts, retry: (fn) => fn(), ...(onUnmapped ? { onUnmapped } : {}), ...(onIdentitySources ? { onIdentitySources } : {}),
            // The SD legacy fallback goes through the same Amazon client as the Unified read.
            http: (req) => (legacyFallbackHttp && /\/sd\/productAds\?/.test(req.url) ? legacyFallbackHttp(req) : unified.request(req)) }) };
    const ctx = {
        process: { env: { BATCH: "2" } }, Number, String, Object, Array,
        unifiedReadSwitch: switchForTest,
        getProfile: async () => ({ amazonUrl: "https://ads.example", ...account }),
        retryWithBackoff: (fn) => fn(),
        amazonAxios: async (req) => { legacyCalls.push(req); return { status: 200, data: legacyPages(req) }; },
        out: null,
        ...context,
    };
    vm.runInNewContext(`${source.slice(a, b)}\nout = ${fnName};`, ctx);
    return { fetch: ctx.out, legacyCalls, unifiedCalls: unified.calls };
}
const fetchArgs = { configId: "cfg", profileId: "123", checkConfigAds: { adsClientId: "client", adsAccessToken: "tok" }, currencyCode: "USD", timezone: "America/Los_Angeles" };

// Drain a token-paged getPage the way the process* loops do.
async function drainTokens(getPage, listKey) {
    const out = [];
    let token = null;
    let pages = 0;
    do {
        const page = await getPage(token);
        out.push(page[listKey]);
        token = page.nextToken;
        assert.ok(++pages < 20, "runaway paging");
    } while (token);
    return out;
}
// Drain an index-paged getPage the way processSDProductAds does (stop on an empty page).
async function drainIndex(getPage, listKey) {
    const out = [];
    for (let i = 0; i < 20; i++) {
        const page = await getPage(i);
        if (!page[listKey].length) return out;
        out.push(page[listKey]);
    }
    throw new Error("runaway paging");
}
// v3 token paging over a fixed record list, BATCH = 2.
const v3Pages = (key, records) => (req) => {
    const start = req.data?.nextToken ? Number(req.data.nextToken) : 0;
    return { [key]: records.slice(start, start + 2), ...(start + 2 < records.length ? { nextToken: String(start + 2) } : {}) };
};
const plain = (x) => JSON.parse(JSON.stringify(x));

async function bothPaths(spec) {
    const legacy = loadFetcher(spec.file, spec.fn, spec.end, {}, spec);
    const legacyOut = await spec.drain(await legacy.fetch(fetchArgs), spec.listKey);
    assert.equal(legacy.unifiedCalls.length, 0, "default: legacy only");
    const on = loadFetcher(spec.file, spec.fn, spec.end, ON(spec.slice), spec);
    const unifiedOut = await spec.drain(await on.fetch(fetchArgs), spec.listKey);
    assert.equal(on.legacyCalls.length, 0, "switched: no legacy call");
    assert.equal(on.unifiedCalls.length, spec.unifiedPages.length, "every Unified page read once");
    assert.equal(on.unifiedCalls[1].data.nextToken, "u1", "second Unified page asked for with the first page's token");
    return { legacyOut: plain(legacyOut), unifiedOut: plain(unifiedOut), on };
}

test("SP campaigns: the persisted campaign records are identical on both paths across pages", async () => {
    const v3 = [
        { campaignId: "900719925474099312", name: "Brand - Exact", state: "ENABLED", startDate: "2026-03-01", budget: { budget: 25.5, budgetType: "DAILY" },
            targetingType: "MANUAL", dynamicBidding: { strategy: "LEGACY_FOR_SALES", placementBidding: [{ placement: "PLACEMENT_TOP", percentage: 50 }] } },
        { campaignId: "2", name: "Auto", state: "PAUSED", startDate: "2026-01-05", endDate: "2026-12-31", budget: { budget: 10, budgetType: "DAILY" },
            targetingType: "AUTO", dynamicBidding: { strategy: "AUTO_FOR_SALES", placementBidding: [] } },
        { campaignId: "3", name: "Old", state: "ARCHIVED", startDate: "2025-01-01", budget: { budget: 5, budgetType: "DAILY" }, targetingType: "MANUAL",
            dynamicBidding: { strategy: "MANUAL", placementBidding: [{ placement: "PLACEMENT_PRODUCT_PAGE", percentage: 20 }] } },
    ];
    const daily = (v) => [{ recurrenceTimePeriod: "DAILY", budgetValue: { monetaryBudgetValue: { monetaryBudget: { value: v, currencyCode: "USD" } } } }];
    const u1 = [
        // Unified lists 0 % placement defaults that SP v3 leaves out; the stored record must not change.
        { campaignId: "900719925474099312", name: "Brand - Exact", state: "ENABLED", startDateTime: "2026-03-01T00:00:00-08:00", budgets: daily(25.5),
            optimizations: { bidSettings: { bidStrategy: "SALES_DOWN_ONLY", bidAdjustments: { placementBidAdjustments: [{ placement: "TOP_OF_SEARCH", percentage: 50 },
                { placement: "PRODUCT_PAGE", percentage: 0 }, { placement: "REST_OF_SEARCH", percentage: 0 }] } } } },
        { campaignId: "2", name: "Auto", state: "PAUSED", startDateTime: "2026-01-05T00:00:00-08:00", endDateTime: "2026-12-31T23:59:59-08:00", budgets: daily(10),
            autoCreationSettings: { autoCreateTargets: true }, optimizations: { bidSettings: { bidStrategy: "SALES_UP_AND_DOWN",
                bidAdjustments: { placementBidAdjustments: [{ placement: "SITE_AMAZON_BUSINESS", percentage: 0 }] } } } },
    ];
    const u2 = [{ campaignId: "3", name: "Old", state: "ARCHIVED", startDateTime: "2025-01-01T08:00:00Z", budgets: daily(5),
        optimizations: { bidSettings: { bidStrategy: "MANUAL", bidAdjustments: { placementBidAdjustments: [{ placement: "PRODUCT_PAGE", percentage: 20 }] } } } }];
    const { legacyOut, unifiedOut, on } = await bothPaths({ file: "campaign.controller.js", fn: "fetchSPCampaignPage", end: "\nasync function processSBCampaigs(",
        slice: "SP.campaigns", listKey: "campaigns", drain: drainTokens, legacyPages: v3Pages("campaigns", v3),
        unifiedEntity: "campaigns", unifiedPages: [{ campaigns: u1, nextToken: "u1" }, { campaigns: u2 }] });
    assert.deepEqual(unifiedOut, legacyOut);
    assert.deepEqual(unifiedOut.map((p) => p.length), [2, 1], "BATCH-size chunks, like the legacy pages");
    assert.deepEqual(Object.keys(unifiedOut[0][0]).sort(), ["budget", "budgetType", "campaignId", "configId", "currencyCode", "dynamicBidding",
        "endDate", "name", "profileId", "startDate", "status", "targetingType", "timezone", "type"]);
    assert.deepEqual(unifiedOut.flat().map((c) => [c.campaignId, c.status, c.targetingType]),
        [["900719925474099312", "ENABLED", "MANUAL"], ["2", "PAUSED", "AUTO"], ["3", "ARCHIVED", "MANUAL"]]);
    assert.deepEqual(on.unifiedCalls[0].data.adProductFilter, { include: ["SPONSORED_PRODUCTS"] });
});

test("SB ad groups: identical persisted records on both paths, archived kept", async () => {
    const v3 = [
        { adGroupId: "11", campaignId: "5", name: "g1", state: "ENABLED" },
        { adGroupId: "12", campaignId: "5", name: "g2", state: "PAUSED" },
        { adGroupId: "13", campaignId: "6", name: "g3", state: "ARCHIVED" },
    ];
    const { legacyOut, unifiedOut, on } = await bothPaths({ file: "adGroups.controller.js", fn: "fetchSBAdGroupsPage", end: "\nasync function fetchSDAdGroupsPage(",
        slice: "SB.adGroups", listKey: "adGroups", drain: drainTokens, legacyPages: v3Pages("adGroups", v3),
        unifiedEntity: "adGroups", unifiedPages: [{ adGroups: v3.slice(0, 1), nextToken: "u1" }, { adGroups: v3.slice(1) }] });
    assert.deepEqual(unifiedOut, legacyOut);
    assert.deepEqual(Object.keys(unifiedOut[0][0]).sort(), ["adGroupId", "campaignId", "configId", "currencyCode", "name", "profileId", "status", "timezone", "type"]);
    assert.deepEqual(unifiedOut.flat().map((g) => g.status), ["ENABLED", "PAUSED", "ARCHIVED"]);
    assert.deepEqual(on.unifiedCalls[0].data.adProductFilter, { include: ["SPONSORED_BRANDS"] });
    assert.ok(on.unifiedCalls.every((c) => c.data.maxResults === 100), "SBQueryAdGroupRequest.maxResults.maximum is 100");
});

const productAd = (adId, state, product) => ({ adId, adGroupId: "21", campaignId: "5", state, adType: "PRODUCT_AD",
    creative: { productCreative: { productCreativeSettings: { advertisedProduct: product } } } });
const sdAd = (adId, state, products, settings = "responsiveEcommerceSettings") => ({ adId, adGroupId: "21", campaignId: "5", state, adType: "COMPONENT",
    creative: { componentCreative: { [settings]: { products } } } });

test("SP product ads: identical persisted records (sku, asin) on both paths", async () => {
    const v3 = [
        { adId: "31", adGroupId: "21", campaignId: "5", state: "ENABLED", sku: "SKU-1", asin: "B000TEST01" },
        { adId: "32", adGroupId: "21", campaignId: "5", state: "PAUSED", sku: "SKU-2", asin: "B000TEST02" },
        { adId: "33", adGroupId: "21", campaignId: "5", state: "ARCHIVED", sku: "SKU-3", asin: "B000TEST03" },
    ];
    const u = (n, state) => productAd(`3${n}`, state, { productIdType: "SKU", productId: `SKU-${n}`, resolvedProductIdType: "ASIN", resolvedProductId: `B000TEST0${n}` });
    const { legacyOut, unifiedOut } = await bothPaths({ file: "productAds.controller.js", fn: "fetchSPProductAdsPage", end: "\nasync function fetchSDProductAdsPage(",
        slice: "SP.ads", listKey: "productAds", drain: drainTokens, legacyPages: v3Pages("productAds", v3),
        // A COMPONENT ad (not in /sp/productAds/list) is left out at runtime by the same rule parity uses.
        unifiedEntity: "ads", unifiedPages: [{ ads: [u(1, "ENABLED"), { adId: "39", adGroupId: "21", campaignId: "5", state: "ENABLED", adType: "COMPONENT",
            creative: { componentCreative: {} } }, u(2, "PAUSED")], nextToken: "u1" }, { ads: [u(3, "ARCHIVED")] }] });
    assert.deepEqual(unifiedOut, legacyOut);
    assert.deepEqual(Object.keys(unifiedOut[0][0]).sort(), ["adGroupId", "adId", "asins", "campaignId", "configId", "currencyCode", "profileId", "sku", "status", "timezone", "type"]);
    assert.deepEqual(unifiedOut.flat().map((a) => [a.adId, a.sku, a.asins, a.status]),
        [["31", "SKU-1", "B000TEST01", "ENABLED"], ["32", "SKU-2", "B000TEST02", "PAUSED"], ["33", "SKU-3", "B000TEST03", "ARCHIVED"]]);
});

test("SD product ads: listed or not, production stays on legacy; the Unified path would store identical records", async () => {
    const v3 = [
        { adId: 41, adGroupId: 21, campaignId: 5, state: "enabled", asin: "B000TEST04" },
        { adId: 42, adGroupId: 21, campaignId: 5, state: "paused", asin: "B000TEST05" },
        // Seller record: SD v3 returns both sku and asin.
        { adId: 43, adGroupId: 21, campaignId: 5, state: "archived", sku: "SKU-6", asin: "B000TEST06" },
    ];
    const legacyPages = (req) => { const start = Number(/startIndex=(\d+)/.exec(req.url)[1]); return v3.slice(start, start + 2); };
    const ads = [
        sdAd("41", "ENABLED", [{ productIdType: "ASIN", productId: "B000TEST04" }]),
        sdAd("42", "PAUSED", [{ productIdType: "ASIN", productId: "B000TEST05" }], "productVideoSettings"),
        sdAd("43", "ARCHIVED", [{ productIdType: "SKU", productId: "SKU-6", resolvedProductIdType: "ASIN", resolvedProductId: "B000TEST06" }]),
    ];
    const spec = { file: "productAds.controller.js", fn: "fetchSDProductAdsPage", end: "\nexports.manualListProductAdsFromAmazon",
        legacyPages, unifiedEntity: "ads", unifiedPages: [{ ads: ads.slice(0, 2), nextToken: "u1" }, { ads: ads.slice(2) }] };
    // Production switch: listing SD.ads changes nothing.
    const listed = loadFetcher(spec.file, spec.fn, spec.end, ON("SD.ads"), spec);
    await drainIndex(await listed.fetch(fetchArgs), "productAds");
    assert.equal(listed.unifiedCalls.length, 0, "SD.ads is not eligible: no Unified call");
    assert.ok(listed.legacyCalls.length > 0);

    const legacy = loadFetcher(spec.file, spec.fn, spec.end, {}, spec);
    const legacyOut = plain(await drainIndex(await legacy.fetch(fetchArgs), "productAds"));
    const on = loadFetcher(spec.file, spec.fn, spec.end, ON("SD.ads"), { ...spec, forceUnified: "SD.ads" });
    const unifiedOut = plain(await drainIndex(await on.fetch(fetchArgs), "productAds"));
    assert.equal(on.legacyCalls.length, 0);
    assert.deepEqual(on.unifiedCalls.map((c) => [c.data.maxResults, c.data.nextToken]), [[100, undefined], [100, "u1"]], "SD ads: 100 per page");
    // Legacy SD returns numeric IDs; Unified returns strings. Mongo casts both to the Number schema type,
    // so the stored values are equal; everything else is identical.
    const asStored = (pages) => pages.map((p) => p.map((a) => ({ ...a, adId: Number(a.adId), adGroupId: Number(a.adGroupId), campaignId: Number(a.campaignId) })));
    assert.deepEqual(asStored(unifiedOut), asStored(legacyOut));
    assert.deepEqual(unifiedOut.flat().map((a) => [a.adId, a.status, a.sku, a.asins]),
        [["41", "ENABLED", null, "B000TEST04"], ["42", "PAUSED", null, "B000TEST05"], ["43", "ARCHIVED", "SKU-6", "B000TEST06"]]);
});

test("SD product ads: a seller ad without a verified ASIN blocks the entire sync page", async () => {
    const v3 = [{ adId: 51, adGroupId: 21, campaignId: 5, state: "enabled", sku: "SKU-51", asin: "B000TEST51" },
        { adId: 52, adGroupId: 21, campaignId: 5, state: "enabled", sku: "SKU-52", asin: "B000TEST52" }];
    const legacyPages = (req) => { const start = Number(/startIndex=(\d+)/.exec(req.url)[1]); return v3.slice(start, start + 2); };
    const flagged = [];
    const spec = { file: "productAds.controller.js", fn: "fetchSDProductAdsPage", end: "\nexports.manualListProductAdsFromAmazon", legacyPages, unifiedEntity: "ads",
        forceUnified: "SD.ads", onUnmapped: (x) => flagged.push(x),
        unifiedPages: [{ ads: [
            sdAd("51", "ENABLED", [{ productIdType: "SKU", productId: "SKU-51", resolvedProductIdType: "ASIN", resolvedProductId: "B000TEST51" }]),
            sdAd("52", "ENABLED", [{ productIdType: "SKU", productId: "SKU-52" }]), // documented SD shape: no ASIN to derive
        ] }] };
    const legacyOut = plain(await drainIndex(await loadFetcher(spec.file, spec.fn, spec.end, {}, spec).fetch(fetchArgs), "productAds")).flat();
    const getUnified = await loadFetcher(spec.file, spec.fn, spec.end, ON("SD.ads"), spec).fetch(fetchArgs);
    assert.deepEqual(legacyOut.map((a) => [a.adId, a.sku, a.asins]), [[51, "SKU-51", "B000TEST51"], [52, "SKU-52", "B000TEST52"]]);
    await assert.rejects(getUnified(0), /1 unmapped product ad/);
    assert.deepEqual(flagged, [{ slice: "SD.ads", unmapped: { ASIN_NOT_DERIVABLE: 1 }, adIds: ["52"] }]);
});

test("SB ad groups: the sync asks Unified for 100 per page and stores every record over several pages", async () => {
    const records = Array.from({ length: 205 }, (_, i) => ({ adGroupId: String(700 + i), campaignId: "5", name: `g${i}`, state: ["ENABLED", "PAUSED", "ARCHIVED"][i % 3] }));
    const calls = [];
    const request = async ({ url, data }) => {
        calls.push(JSON.parse(JSON.stringify(data)));
        if (data.maxResults > 100) { const e = new Error("400"); e.response = { status: 400 }; throw e; } // SBQueryAdGroupRequest.maxResults.maximum
        const start = data.nextToken ? Number(data.nextToken.slice(1)) : 0;
        const end = start + data.maxResults;
        return { status: 200, data: { adGroups: records.slice(start, end), ...(end < records.length ? { nextToken: `p${end}` } : {}) } };
    };
    const getPage = sw.pagerForSync({ slice: "SB.adGroups", amazonUrl: "https://ads.example", clientId: "client", accessToken: "tok", profileId: "123",
        configId: "cfg", chunkSize: 50, mode: "token", http: request, retry: (fn) => fn() });
    const pages = await drainTokens(async (token) => { const p = await getPage(token); return { adGroups: p.items, nextToken: p.nextToken }; }, "adGroups");
    assert.deepEqual(calls.map((c) => [c.maxResults, c.nextToken]), [[100, undefined], [100, "p100"], [100, "p200"]]);
    assert.deepEqual(calls.map((c) => c.adProductFilter.include[0]), ["SPONSORED_BRANDS", "SPONSORED_BRANDS", "SPONSORED_BRANDS"]);
    assert.deepEqual(pages.map((p) => p.length), [50, 50, 50, 50, 5]);
    assert.deepEqual(pages.flat().map((g) => g.adGroupId), records.map((g) => g.adGroupId));
    assert.equal(pages.flat().filter((g) => g.state === "ARCHIVED").length, 68);
});

test("SP ad groups: persisted defaultBid matches legacy when the two differ below the currency's minor unit", async () => {
    const v3 = [
        { adGroupId: "61", campaignId: "5", name: "g1", state: "ENABLED", defaultBid: 26.86 },
        { adGroupId: "62", campaignId: "5", name: "g2", state: "PAUSED", defaultBid: 5.14 },
        { adGroupId: "63", campaignId: "5", name: "g3", state: "ARCHIVED", defaultBid: 0.75 },
    ];
    const g = (id, state, defaultBid) => ({ adGroupId: id, campaignId: "5", name: `g${id.slice(1)}`, state, bid: { defaultBid, currencyCode: "USD" } });
    const { legacyOut, unifiedOut } = await bothPaths({ file: "adGroups.controller.js", fn: "fetchSPAdGroupsPage", end: "\nasync function fetchSBAdGroupsPage(",
        slice: "SP.adGroups", listKey: "adGroups", drain: drainTokens, legacyPages: v3Pages("adGroups", v3),
        unifiedEntity: "adGroups", unifiedPages: [{ adGroups: [g("61", "ENABLED", 26.864), g("62", "PAUSED", 5.13999)], nextToken: "u1" }, { adGroups: [g("63", "ARCHIVED", 0.75)] }] });
    assert.deepEqual(unifiedOut, legacyOut);
    assert.deepEqual(unifiedOut.flat().map((x) => x.defaultBid), [26.86, 5.14, 0.75]);
    assert.ok(!("unifiedBidCurrencyCode" in unifiedOut[0][0]), "parity-only fields are not stored");
});

// ---- round 12: SP audience bid adjustments and the SD identity fallback, through the real sync code ----------

const moment = require("moment");
const CONFIG_ID = "64b000000000000000000001";
// The real campaign model, loaded without helper/common (which opens a Redis client); calcMetrics is only used in
// document hooks, never when an update is cast.
function campaignModel() {
    const commonPath = require.resolve("../../api-server/helper/common");
    const saved = require.cache[commonPath];
    require.cache[commonPath] = { id: commonPath, filename: commonPath, loaded: true, exports: { calcMetrics: () => ({}) } };
    try { return require("../../api-server/models/campaign.model"); } finally {
        if (saved) require.cache[commonPath] = saved; else delete require.cache[commonPath];
    }
}
const daily = (v) => [{ recurrenceTimePeriod: "DAILY", budgetValue: { monetaryBudgetValue: { monetaryBudget: { value: v, currencyCode: "USD" } } } }];
// processSPCampaigs (and fetchSPCampaignPage) with Amazon, rules and the database mocked; returns what it would write.
async function runProcessSPCampaigns(env, { v3, unifiedPages, writes = [] }) {
    const ctx = {
        moment,
        autoAssignCampaignToAllRuleTypes: async () => {},
        budgetRulesSchema: "budgetRules", targetingRuleSchema: "targetingRules", placementRulesSchema: "placementRules",
        campaignsSchema: "campaigns", placementSchema: "placements",
        parallelBulkWrite: async (model, ops) => { writes.push([model, plain(ops)]); },
        cron_logs: () => {},
    };
    const spec = { legacyPages: (req) => (/budgetRecommendations/.test(req.url) ? {} : v3Pages("campaigns", v3)(req)), unifiedEntity: "campaigns", unifiedPages, context: ctx };
    const loaded = loadFetcher("campaign.controller.js", "processSPCampaigs", "\nasync function processSBCampaigs(", env, spec);
    await loaded.fetch({ profile: { configId: CONFIG_ID, profileId: "123", currencyCode: "USD", timezone: "UTC", name: "p", amazonUrl: "https://ads.example" },
        checkConfigAds: { adsClientId: "client", adsAccessToken: "tok" }, dates: ["2026-05-01"] });
    const of = (model) => writes.filter(([m]) => m === model).flatMap(([, ops]) => ops);
    return { campaignOps: of("campaigns"), placementOps: of("placements"), loaded };
}

test("SP campaigns: audience adjustments give the sync's Audience Segment rows the legacy values; no consumer needs audienceSegmentType", async () => {
    // Legacy SP v3 returns audienceSegmentType (sampled live: BEHAVIOR_DYNAMIC); Unified has no such field.
    const cohort = (audienceId, percentage) => ({ shopperCohortType: "AUDIENCE_SEGMENT", percentage, audienceSegments: [{ audienceId, audienceSegmentType: "BEHAVIOR_DYNAMIC" }] });
    const v3 = [
        { campaignId: "71", name: "aud", state: "ENABLED", startDate: "2026-03-01", budget: { budget: 20, budgetType: "DAILY" }, targetingType: "MANUAL",
            dynamicBidding: { strategy: "LEGACY_FOR_SALES", placementBidding: [{ placement: "PLACEMENT_TOP", percentage: 25 }],
                shopperCohortBidding: [cohort("900719925474099312", 40), cohort("5", 15)] } },
        { campaignId: "72", name: "plain", state: "PAUSED", startDate: "2026-03-01", budget: { budget: 5, budgetType: "DAILY" }, targetingType: "AUTO",
            dynamicBidding: { strategy: "MANUAL", placementBidding: [] } },
        { campaignId: "73", name: "aud2", state: "ENABLED", startDate: "2026-03-01", budget: { budget: 9, budgetType: "DAILY" }, targetingType: "MANUAL",
            dynamicBidding: { strategy: "AUTO_FOR_SALES", placementBidding: [], shopperCohortBidding: [cohort("6", 900)] } },
    ];
    const uni = (campaignId, name, state, v, bidStrategy, placements, audiences, extra = {}) => ({ campaignId, name, state, startDateTime: "2026-03-01T00:00:00Z",
        budgets: daily(v), optimizations: { bidSettings: { bidStrategy, bidAdjustments: { placementBidAdjustments: placements,
            ...(audiences ? { audienceBidAdjustments: audiences } : {}) } } }, ...extra });
    const unifiedPages = [
        { campaigns: [uni("71", "aud", "ENABLED", 20, "SALES_DOWN_ONLY", [{ placement: "TOP_OF_SEARCH", percentage: 25 }, { placement: "PRODUCT_PAGE", percentage: 0 }],
            [{ audienceId: "900719925474099312", percentage: 40 }, { audienceId: "5", percentage: 15 }]),
        uni("72", "plain", "PAUSED", 5, "MANUAL", [], undefined, { autoCreationSettings: { autoCreateTargets: true } })], nextToken: "u1" },
        { campaigns: [uni("73", "aud2", "ENABLED", 9, "SALES_UP_AND_DOWN", [], [{ audienceId: "6", percentage: 900 }])] },
    ];
    const legacy = await runProcessSPCampaigns({}, { v3, unifiedPages });
    const on = await runProcessSPCampaigns(ON("SP.campaigns"), { v3, unifiedPages });
    assert.equal(legacy.loaded.unifiedCalls.length, 0);
    assert.ok(on.loaded.legacyCalls.every((c) => /budgetRecommendations/.test(c.url)), "switched: campaigns come from Unified only");
    // Every placement row the sync writes, including the Audience Segment modifier, is identical.
    assert.equal(on.placementOps.length, 15);
    assert.deepEqual(on.placementOps, legacy.placementOps);
    const audienceRow = (ops, id) => ops.find((o) => o.updateOne.filter.campaignId === id && o.updateOne.filter.placement === "Audience Segment").updateOne.update.$set;
    assert.deepEqual(["71", "72", "73"].map((id) => [audienceRow(on.placementOps, id).placementModifier, audienceRow(on.placementOps, id).isAudience]),
        [[40, true], [0, true], [900, true]]);
    // The raw campaign updates differ only by the deprecated audienceSegmentType Unified does not carry ...
    const withoutType = (ops) => JSON.parse(JSON.stringify(ops, (k, v) => (k === "audienceSegmentType" ? undefined : v)));
    assert.notDeepEqual(on.campaignOps, legacy.campaignOps);
    assert.deepEqual(on.campaignOps, withoutType(legacy.campaignOps));
    // ... and the campaign model has no dynamicBidding path, so what is stored is identical (strict schema drops it).
    const Campaign = campaignModel();
    const cast = (ops) => ops.map((o) => { const q = Campaign.updateOne(o.updateOne.filter, o.updateOne.update); return JSON.stringify(q._castUpdate(q._update)); });
    assert.deepEqual(cast(on.campaignOps), cast(legacy.campaignOps));
    assert.ok(cast(on.campaignOps).every((u) => !u.includes("dynamicBidding")));
});

test("SP campaigns: an audience adjustment that cannot be mapped exactly stops the sync page; nothing is written", async () => {
    const amazon = fakeAmazon({ campaigns: [{ campaigns: [{ campaignId: "81", name: "c", state: "ENABLED", startDateTime: "2026-03-01T00:00:00Z", budgets: daily(1),
        optimizations: { bidSettings: { bidStrategy: "MANUAL", bidAdjustments: { audienceBidAdjustments: [{ audienceId: "1", percentage: 10 }, { percentage: 20 }] } } } }] }] });
    await assert.rejects(sw.createUnifiedPager({ slice: "SP.campaigns", request: amazon.request, baseUrl: "", headers: {} })(null),
        /SP\.campaigns has 1 campaign\(s\) with unmappable audience bid adjustments: 81/);
    const v3 = [{ campaignId: "81", name: "c", state: "ENABLED", startDate: "2026-03-01", budget: { budget: 1, budgetType: "DAILY" }, targetingType: "MANUAL",
        dynamicBidding: { strategy: "MANUAL", placementBidding: [] } }];
    const unifiedPages = [{ campaigns: [{ campaignId: "81", name: "c", state: "ENABLED", startDateTime: "2026-03-01T00:00:00Z", budgets: daily(1),
        optimizations: { bidSettings: { bidStrategy: "MANUAL", bidAdjustments: { audienceBidAdjustments: [{ audienceId: "1", percentage: 1000 }] } } } }] }];
    const writes = [];
    await assert.rejects(runProcessSPCampaigns(ON("SP.campaigns"), { v3, unifiedPages, writes }), /unmappable audience/);
    assert.deepEqual(writes, [], "no campaign or placement write");
    // The legacy path, same account: written as usual.
    const legacyWrites = [];
    await runProcessSPCampaigns({}, { v3, unifiedPages, writes: legacyWrites });
    assert.deepEqual(legacyWrites.map(([m, ops]) => [m, ops.length]), [["campaigns", 1], ["placements", 5]]);
});

test("regression: a Unified page with an audience ID rounded by JSON parsing stops the SP campaign sync; nothing is written (reviewer finding)", async () => {
    // The page as axios hands it over: the response text parsed with JSON.parse, which rounds 9007199254740993.
    const text = '{"campaigns":[{"campaignId":"82","name":"c","state":"ENABLED","startDateTime":"2026-03-01T00:00:00Z",'
        + '"budgets":' + JSON.stringify(daily(1)) + ',"optimizations":{"bidSettings":{"bidStrategy":"MANUAL","bidAdjustments":'
        + '{"audienceBidAdjustments":[{"audienceId":"5","percentage":10},{"audienceId":9007199254740993,"percentage":20}]}}}}]}';
    const unifiedPages = [JSON.parse(text)];
    const amazon = fakeAmazon({ campaigns: unifiedPages });
    await assert.rejects(sw.createUnifiedPager({ slice: "SP.campaigns", request: amazon.request, baseUrl: "", headers: {} })(null),
        /SP\.campaigns has 1 campaign\(s\) with unmappable audience bid adjustments: 82/);
    const v3 = [{ campaignId: "82", name: "c", state: "ENABLED", startDate: "2026-03-01", budget: { budget: 1, budgetType: "DAILY" }, targetingType: "MANUAL",
        dynamicBidding: { strategy: "MANUAL", placementBidding: [] } }];
    const writes = [];
    await assert.rejects(runProcessSPCampaigns(ON("SP.campaigns"), { v3, unifiedPages: [JSON.parse(text)], writes }), /unmappable audience/);
    assert.deepEqual(writes, [], "no campaign or placement write: the rounded ID 9007199254740992 is never stored");
});

test("SD product ads: listing misses resolve through the scoped legacy read; stored records match legacy and the sources are logged", async (t) => {
    const v3 = [
        { adId: 61, adGroupId: 21, campaignId: 5, state: "enabled", asin: "B000TEST61" },
        { adId: 62, adGroupId: 21, campaignId: 5, state: "paused", sku: "SKU-62", asin: "B000TEST62" },
        { adId: 63, adGroupId: 21, campaignId: 5, state: "archived", sku: "SKU-63", asin: "B000TEST63" },
    ];
    const legacyPages = (req) => { const start = Number(/startIndex=(\d+)/.exec(req.url)[1]); return v3.slice(start, start + 2); };
    // Product listings for this account and marketplace know SKU-62 only.
    const listingPath = require.resolve("../../api-server/models/productListing.model");
    const listingQueries = [];
    const saved = require.cache[listingPath];
    require.cache[listingPath] = { id: listingPath, filename: listingPath, loaded: true, exports: { find: (filter, projection) => {
        listingQueries.push(plain({ filter, projection }));
        return { lean: async () => [{ sku: "SKU-62", asin: "B000TEST62" }] };
    } } };
    t.after(() => { if (saved) require.cache[listingPath] = saved; else delete require.cache[listingPath]; });
    const fallbackCalls = [];
    const legacyFallbackHttp = async (req) => {
        fallbackCalls.push(req);
        const ids = new URL(req.url).searchParams.get("adIdFilter").split(",");
        return { status: 200, data: v3.filter((r) => ids.includes(String(r.adId))) };
    };
    const logs = [];
    const info = console.info;
    console.info = (line) => logs.push(line);
    t.after(() => { console.info = info; });
    const spec = { file: "productAds.controller.js", fn: "fetchSDProductAdsPage", end: "\nexports.manualListProductAdsFromAmazon", legacyPages, unifiedEntity: "ads",
        forceUnified: "SD.ads", account: { marketplaceStringId: "MKT1" }, legacyFallbackHttp,
        unifiedPages: [{ ads: [
            sdAd("61", "ENABLED", [{ productIdType: "ASIN", productId: "B000TEST61" }]),
            sdAd("62", "PAUSED", [{ productIdType: "SKU", productId: "SKU-62" }]),
            sdAd("63", "ARCHIVED", [{ productIdType: "SKU", productId: "SKU-63" }]),
        ] }] };
    const legacyOut = plain(await drainIndex(await loadFetcher(spec.file, spec.fn, spec.end, {}, spec).fetch(fetchArgs), "productAds"));
    const on = loadFetcher(spec.file, spec.fn, spec.end, ON("SD.ads"), spec);
    const unifiedOut = plain(await drainIndex(await on.fetch(fetchArgs), "productAds"));
    const asStored = (pages) => pages.flat().map((a) => ({ ...a, adId: Number(a.adId), adGroupId: Number(a.adGroupId), campaignId: Number(a.campaignId) }));
    assert.deepEqual(asStored(unifiedOut), asStored(legacyOut));
    assert.deepEqual(listingQueries, [{ filter: { configId: "cfg", profileId: "123", marketplaceId: "MKT1", sku: { $in: ["SKU-62", "SKU-63"] } },
        projection: { sku: 1, asin: 1, _id: 0 } }]);
    // One legacy call, for the one ad the listings could not resolve, with the same profile scope.
    assert.equal(fallbackCalls.length, 1);
    assert.equal(new URL(fallbackCalls[0].url).searchParams.get("adIdFilter"), "63");
    assert.equal(fallbackCalls[0].headers["Amazon-Advertising-API-Scope"], "123");
    assert.equal(fallbackCalls[0].method, "GET");
    assert.deepEqual(logs, ['Unified SD.ads profile 123: SD identity sources {"unified":1,"listing":1,"legacyFallback":1}']);
});
