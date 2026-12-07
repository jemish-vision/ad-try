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
    assert.deepEqual(Object.keys(sw.ELIGIBLE).sort(), ["SB.adGroups", "SD.ads", "SP.adGroups", "SP.ads", "SP.campaigns"]);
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
    const ad = (id) => ({ adId: id, adGroupId: "8", campaignId: "7", state: "ENABLED",
        creative: { productCreative: { productCreativeSettings: { advertisedProduct: { productIdType: "ASIN", productId: `B00000000${id}` } } } } });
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
