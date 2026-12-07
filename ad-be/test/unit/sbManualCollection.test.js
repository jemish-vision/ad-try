const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mc = require("../../api-server/helpers/sbManualCollection.helper");

const ASINS = ["B000000001", "B000000002", "B000000003"];
const creative = (extra = {}) => ({ name: "Kitchen collection", brandName: "Acme", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo", asins: [...ASINS], ...extra });

// ---- request contract ------------------------------------------------------------------

test("product-list landing page: documented v4 body with ASINs, brand, logo, title and no campaignId", () => {
    const body = mc.buildManualCollectionBody({ adGroupId: "144115188075855873", creative: creative({ title: "Best of Acme kitchen" }) });
    assert.deepEqual(body, { ads: [{
        adGroupId: "144115188075855873", name: "Kitchen collection", state: "ENABLED",
        creative: { asins: ASINS, brandName: "Acme", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo", title: "Best of Acme kitchen",
            landingPage: { pageType: "PRODUCT_LIST" } },
    }] });
    assert.equal(mc.MEDIA_TYPE, "application/vnd.sbadresource.v4+json");
    assert.equal(mc.PATH, "/sb/v4/ads/manualCollection");
});

test("Store landing page sends pageType STORE with the selected Store URL; title is optional", () => {
    const body = mc.buildManualCollectionBody({ adGroupId: "9", creative: creative(), landingPageType: "store", storePageUrl: "https://www.amazon.com/stores/page/ABC" });
    assert.deepEqual(body.ads[0].creative.landingPage, { pageType: "STORE", url: "https://www.amazon.com/stores/page/ABC" });
    assert.equal("title" in body.ads[0].creative, false);
    assert.deepEqual(mc.validateManualCollectionInput({ creative: creative(), landingPageType: "store", storePageUrl: "https://www.amazon.com/stores/page/ABC" }), []);
});

// ---- validation ------------------------------------------------------------------------

const fields = (body) => mc.validateManualCollectionInput(body).map((e) => e.field);

test("2 and 11 ASINs are rejected with the count; 3 and 10 are accepted; nothing is trimmed or de-duplicated", () => {
    const make = (n) => Array.from({ length: n }, (_, i) => `B${String(i).padStart(9, "0")}`);
    assert.match(mc.validateManualCollectionInput({ creative: creative({ asins: make(2) }) })[0].message, /3 to 10 products; 2 selected/);
    assert.match(mc.validateManualCollectionInput({ creative: creative({ asins: make(11) }) })[0].message, /11 selected/);
    assert.deepEqual(fields({ creative: creative({ asins: make(3) }) }), []);
    assert.deepEqual(fields({ creative: creative({ asins: make(10) }) }), []);
    assert.match(mc.validateManualCollectionInput({ creative: creative({ asins: ["B000000001", "B000000001", "B000000002"] }) })[0].message, /repeated: B000000001/);
    assert.match(mc.validateManualCollectionInput({ creative: creative({ asins: ["b000000001", "B000000002", "B00000003"] }) })[0].message, /b000000001, B00000003/);
    assert.deepEqual(fields({ creative: creative({ asins: undefined }) }), ["creative.asins"]);
});

test("a 33-character title is rejected with its length; 32 passes unchanged; a legacy headline is not silently reused", () => {
    const t32 = "A".repeat(32);
    assert.deepEqual(fields({ creative: creative({ title: t32 }) }), []);
    assert.equal(mc.buildManualCollectionBody({ adGroupId: "1", creative: creative({ title: t32 }) }).ads[0].creative.title, t32);
    const over = mc.validateManualCollectionInput({ creative: creative({ title: "A".repeat(33) }) });
    assert.deepEqual(over.map((e) => e.field), ["creative.title"]);
    assert.match(over[0].message, /33 characters; the limit is 32/);
    assert.deepEqual(fields({ creative: creative({ title: "   " }) }), ["creative.title"]);
    assert.deepEqual(fields({ creative: creative({ headline: "Old product collection headline" }) }), ["creative.headline"]);
});

test("brand name, ad name, custom image, landing type and Store URL problems are named", () => {
    assert.deepEqual(fields({ creative: creative({ brandName: "" }) }), ["creative.brandName"]);
    assert.deepEqual(fields({ creative: creative({ brandName: "B".repeat(31) }) }), ["creative.brandName"]);
    assert.deepEqual(fields({ creative: creative({ name: "" }) }), ["creative.name"]);
    assert.deepEqual(fields({ creative: creative({ customImageAssetId: "img" }) }), ["creative.customImageAssetId"]);
    assert.deepEqual(fields({ creative: creative(), landingPageType: "detailPage" }), ["landingPageType"]);
    assert.deepEqual(fields({ creative: creative(), landingPageType: "store" }), ["storePageUrl"]);
    assert.deepEqual(fields({ creative: creative(), landingPageType: "store", storePageUrl: "not a url" }), ["storePageUrl"]);
    assert.equal(mc.landingPageKind("productList"), "PRODUCT_LIST");
    assert.equal(mc.landingPageKind(undefined), "PRODUCT_LIST", "the old default stays a product list");
});

// ---- response handling -----------------------------------------------------------------

test("207 success returns the ad ID; per-ad errors, empty bodies and unlisted ads are failures", () => {
    const ok = mc.parseManualCollectionResponse({ ads: { success: [{ index: 0, adId: "555", ad: { adId: "555", campaignId: "1", adGroupId: "9", name: "x", state: "ENABLED" } }] } });
    assert.deepEqual([ok.ok, ok.created[0].adId], [true, "555"]);

    const rejected = mc.parseManualCollectionResponse({ ads: { error: [{ index: 0, errors: [
        { errorType: "rangeError", errorValue: { rangeError: { message: "Too few products", reason: "TOO_FEW", cause: { location: "$.ads[0].creative.asins" }, lowerLimit: "3", upperLimit: "10" } } },
        { errorType: "otherError", errorValue: { otherError: { message: "ASIN not eligible", reason: "INELIGIBLE", cause: { location: "$.ads[0].creative.asins[1]", trigger: "B000000002" } } } },
    ] }] } });
    assert.equal(rejected.ok, false);
    assert.deepEqual(rejected.errors[0].messages, ["Too few products ($.ads[0].creative.asins) [allowed 3..10]", "ASIN not eligible ($.ads[0].creative.asins[1]: B000000002)"]);

    assert.equal(mc.parseManualCollectionResponse({}).ok, false, "an empty 207 is not a creation");
    assert.equal(mc.parseManualCollectionResponse({ ads: { success: [{ index: 0 }] } }).ok, false, "success without an adId is not a creation");
    const mixed = mc.parseManualCollectionResponse({ ads: { success: [{ index: 0, adId: "1" }], error: [{ index: 1, errors: [] }] } }, 2);
    assert.deepEqual([mixed.ok, mixed.created.length, mixed.errors[0].index], [false, 1, 1], "mixed success is reported as failure with the created ID kept");
});

// ---- the real controller flow, against a stateful fake Amazon account ---------------------

const recovery = require("../../api-server/helpers/sbCreationRecovery.helper");

// A minimal SB account: creates and lists campaigns, ad groups and ads the way the v4 contract describes,
// and records keyword / target / negative calls. `hooks[path]` holds one-shot overrides: (req, apply) => ...
function fakeAccount() {
    const db = { campaigns: [], adGroups: [], ads: [], keywords: [], targets: [], negativeKeywords: [], negativeTargets: [] };
    const hooks = {};
    const calls = [];
    let next = 100;
    const id = () => String(next++);
    const pick = (list, f) => list.filter((x) => (!f.stateFilter || f.stateFilter.include.includes(x.state))
        && (!f.campaignIdFilter || f.campaignIdFilter.include.includes(x.campaignId))
        && (!f.adGroupIdFilter || f.adGroupIdFilter.include.includes(x.adGroupId))
        && (!f.adIdFilter || f.adIdFilter.include.includes(x.adId))
        && (!f.nameFilter || f.nameFilter.include.includes(x.name)));
    const handlers = {
        "/sb/v4/campaigns": (r) => { const c = { campaignId: id(), name: r.data.campaigns[0].name, state: "ENABLED" }; db.campaigns.push(c);
            return { status: 207, data: { campaigns: { success: [{ index: 0, campaignId: c.campaignId }], error: [] } } }; },
        "/sb/v4/adGroups": (r) => { const g = { adGroupId: id(), campaignId: String(r.data.adGroups[0].campaignId), name: r.data.adGroups[0].name, state: "ENABLED" }; db.adGroups.push(g);
            return { status: 207, data: { adGroups: { success: [{ index: 0, adGroupId: g.adGroupId }], error: [] } } }; },
        "/sb/v4/ads/manualCollection": (r) => { const a = { adId: id(), adGroupId: r.data.ads[0].adGroupId, name: r.data.ads[0].name, state: "ENABLED" }; db.ads.push(a);
            return { status: 207, data: { ads: { success: [{ index: 0, adId: a.adId }], error: [] } } }; },
        "/sb/v4/campaigns/list": (r) => ({ status: 200, data: { campaigns: pick(db.campaigns, r.data) } }),
        "/sb/v4/adGroups/list": (r) => ({ status: 200, data: { adGroups: pick(db.adGroups, r.data) } }),
        "/sb/v4/ads/list": (r) => ({ status: 200, data: { ads: pick(db.ads, r.data) } }),
        "/sb/keywords": (r) => { db.keywords.push(...r.data); return { status: 207, data: r.data.map((_, i) => ({ keywordId: id(), code: "SUCCESS", index: i })) }; },
        "/sb/targets": (r) => { db.targets.push(...r.data.targets); return { status: 207, data: { createTargetSuccessResults: [], createTargetErrorResults: [] } }; },
        "/sb/negativeKeywords": (r) => { db.negativeKeywords.push(...r.data); return { status: 207, data: [] }; },
        "/sb/negativeTargets": (r) => { db.negativeTargets.push(...r.data.negativeTargets); return { status: 207, data: {} }; },
    };
    async function axios(req) {
        calls.push(req);
        const p = req.url.replace("https://ads.example", "");
        const handler = handlers[p];
        if (!handler) throw new Error(`unexpected call ${p}`);
        const hook = hooks[p]?.shift();
        return hook ? hook(req, () => handler(req)) : handler(req);
    }
    return { db, hooks, calls, axios, paths: () => calls.map((c) => c.url.replace("https://ads.example", "")) };
}
const timeout = () => Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ECONNABORTED" });
const httpError = (status, data = {}) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

function loadController(account = fakeAccount()) {
    const source = fs.readFileSync(path.join(__dirname, "../../api-server/controllers/campaign.controller.js"), "utf8").replace(/\r\n/g, "\n");
    const slice = (from, to) => { const a = source.indexOf(from); const b = source.indexOf(to, a + 1); assert.ok(a > -1 && b > a, `${from} not found`); return source.slice(a, b); };
    const code = [
        slice("const checkFirstError = (data) => {", "\nconst AddCampaginAndAdGroups"),
        slice("const createSBCampaign = async", "\nconst handleError"),
    ].join("\n");
    const logs = [];
    const ctx = {
        exports: {}, console: { log() {} }, JSON, Object, String, Number, Array, Set, Boolean, parseFloat,
        sbManualCollection: mc, sbCreationRecovery: recovery,
        write_logs: (l) => logs.push(l),
        getProfile: async () => ({ amazonUrl: "https://ads.example" }),
        getAccessToken: async () => ({ adsClientId: "client", adsAccessToken: "token" }),
        axios: account.axios,
        mockTestingDataService: {},
    };
    vm.runInNewContext(code, ctx);
    return { createSBCampaigns: ctx.exports.createSBCampaigns, account, logs };
}

function response() {
    const res = { statusCode: null, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.send = (body) => { res.body = JSON.parse(JSON.stringify(body)); return res; };
    return res;
}
const request = (extra = {}) => ({ config: { configId: "c" }, body: {
    profileId: 1, campaignName: "Acme SB 1", dailyBudget: "25", startDate: "20261210", siteType: "AMAZON", placements: {},
    adFormat: "manualCollection", landingPageType: "productList", creative: creative({ title: "Acme kitchen picks" }),
    sbTargetType: "keyword", sbKeywordTargeting: [{ keyword: "mug", matchType: "EXACT", bid: "1.2" }],
    negativeKeywords: [{ keyword: "cheap", matchType: "NEGATIVE_EXACT" }], negativeProducts: [{ product: { asin: "B000000009" } }],
    ...extra } });
const run = async (controller, req) => { const res = response(); await controller.createSBCampaigns(req, res); return res; };
const ALL_STEPS = ["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"];

test("creation flow: Store landing page, every step confirmed, IDs returned", async () => {
    const c = loadController();
    const res = await run(c, request({ landingPageType: "store", storePageUrl: "https://www.amazon.com/stores/page/ABC" }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const { db } = c.account;
    assert.deepEqual([res.body.campaignId, res.body.adGroupId, res.body.adId], [db.campaigns[0].campaignId, db.adGroups[0].adGroupId, db.ads[0].adId]);
    assert.deepEqual(res.body.completedSteps, ALL_STEPS);
    const ad = c.account.calls.find((x) => x.url.endsWith("/sb/v4/ads/manualCollection"));
    assert.equal(ad.headers["Content-Type"], "application/vnd.sbadresource.v4+json");
    assert.equal(ad.headers.Accept, "application/vnd.sbadresource.v4+json");
    assert.equal(ad.data.ads[0].adGroupId, db.adGroups[0].adGroupId, "the ad goes into the confirmed ad group");
    assert.deepEqual(ad.data.ads[0].creative.landingPage, { pageType: "STORE", url: "https://www.amazon.com/stores/page/ABC" });
    assert.deepEqual([db.campaigns.length, db.adGroups.length, db.ads.length, db.keywords.length, db.negativeKeywords.length, db.negativeTargets.length], [1, 1, 1, 1, 1, 1]);
    // Lookups run before each create, so a resubmitted request cannot silently duplicate.
    assert.deepEqual(c.account.paths().slice(0, 6), ["/sb/v4/campaigns/list", "/sb/v4/campaigns", "/sb/v4/adGroups/list", "/sb/v4/adGroups", "/sb/v4/ads/list", "/sb/v4/ads/manualCollection"]);
});

test("creation flow: a legacy productCollection request creates a Manual Collection with a product-list page", async () => {
    const c = loadController();
    const res = await run(c, request({ adFormat: "productCollection" }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.ok(!c.account.paths().some((p) => p.includes("productCollection")), "the retired route is never called");
    const ad = c.account.calls.find((x) => x.url.endsWith("/sb/v4/ads/manualCollection"));
    assert.deepEqual(ad.data.ads[0].creative.landingPage, { pageType: "PRODUCT_LIST" });
});

test("creation flow: invalid input or a malformed resume is refused before anything is sent to Amazon", async () => {
    const c = loadController();
    const bad = await run(c, request({ creative: creative({ asins: ASINS.slice(0, 2), title: "T".repeat(40) }) }));
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(bad.body.errors.map((e) => e.field), ["creative.asins", "creative.title"]);
    const headline = await run(c, request({ creative: creative({ headline: "Old headline field" }) }));
    assert.equal(headline.statusCode, 400);
    assert.match(headline.body.message, /title/);
    const resume = await run(c, request({ resume: { adGroupId: "5", completedSteps: ["bogus"] } }));
    assert.equal(resume.statusCode, 400);
    assert.deepEqual(resume.body.errors.map((e) => e.field), ["resume.campaignId", "resume.completedSteps"]);
    assert.equal(c.account.calls.length, 0);
});

test("ad rejected after campaign and ad group: structured partial result, then resume finishes without duplicates", async () => {
    const c = loadController();
    const failure = { errorType: "otherError", errorValue: { otherError: { message: "Brand logo asset not found", reason: "INVALID_ASSET",
        cause: { location: "$.ads[0].creative.brandLogoAssetID" } } } };
    c.account.hooks["/sb/v4/ads/manualCollection"] = [async () => ({ status: 207, data: { ads: { success: [], error: [{ index: 0, errors: [failure] }] } } })];
    const first = await run(c, request());
    assert.equal(first.statusCode, 203);
    const { db } = c.account;
    assert.deepEqual({ ...first.body, message: undefined, errors: undefined, nextAction: undefined }, {
        isSuccess: false, partial: true, failedStep: "ad", outcome: "rejected", message: undefined, errors: undefined, nextAction: undefined,
        confirmed: { campaignId: db.campaigns[0].campaignId, adGroupId: db.adGroups[0].adGroupId },
        completedSteps: ["campaign", "adGroup"],
        resume: { campaignId: db.campaigns[0].campaignId, adGroupId: db.adGroups[0].adGroupId, completedSteps: ["campaign", "adGroup"] },
        statusCode: 203,
    });
    assert.match(first.body.message, /Brand logo asset not found/);
    assert.equal(db.keywords.length, 0, "no targeting on an ad group whose ad failed");

    // Sending it again WITHOUT resume does not create a second campaign: it stops on the existing name.
    const blind = await run(c, request());
    assert.equal(blind.statusCode, 409);
    assert.deepEqual([blind.body.failedStep, blind.body.outcome, blind.body.details.existingCampaignIds], ["campaign", "conflict", [db.campaigns[0].campaignId]]);

    // With resume: the confirmed campaign and ad group are checked, not recreated; the ad and targeting are added.
    const second = await run(c, request({ resume: first.body.resume }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.deepEqual([db.campaigns.length, db.adGroups.length, db.ads.length, db.keywords.length], [1, 1, 1, 1]);
    assert.equal(second.body.adId, db.ads[0].adId);
    assert.deepEqual(second.body.completedSteps, ALL_STEPS);
});

test("timeout after Amazon accepted the campaign create: ambiguous result, then resume adopts it instead of creating another", async () => {
    const c = loadController();
    c.account.hooks["/sb/v4/campaigns"] = [async (req, apply) => { await apply(); throw timeout(); }];
    const first = await run(c, request());
    assert.equal(first.statusCode, 202);
    assert.deepEqual([first.body.failedStep, first.body.outcome, first.body.confirmed, first.body.resume],
        ["campaign", "ambiguous", {}, { completedSteps: [], ambiguousStep: "campaign" }]);
    assert.equal(c.account.db.campaigns.length, 1, "Amazon did create it");
    assert.equal(c.account.db.adGroups.length, 0, "nothing is built on an unconfirmed campaign");

    const second = await run(c, request({ resume: first.body.resume }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.equal(c.account.db.campaigns.length, 1);
    assert.equal(second.body.campaignId, c.account.db.campaigns[0].campaignId);
    assert.deepEqual(second.body.reconciled, ["campaign"]);
});

test("timeout after Amazon accepted the ad create: resume finds the ad by name in the confirmed ad group", async () => {
    const c = loadController();
    c.account.hooks["/sb/v4/ads/manualCollection"] = [async (req, apply) => { await apply(); throw timeout(); }];
    const first = await run(c, request());
    assert.equal(first.statusCode, 202);
    assert.deepEqual([first.body.failedStep, first.body.outcome, Object.keys(first.body.confirmed)], ["ad", "ambiguous", ["campaignId", "adGroupId"]]);
    const second = await run(c, request({ resume: first.body.resume }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.deepEqual([c.account.db.ads.length, second.body.adId, second.body.reconciled], [1, c.account.db.ads[0].adId, ["ad"]]);
    assert.equal(c.account.paths().filter((p) => p === "/sb/v4/ads/manualCollection").length, 1, "the ad was sent once");
});

test("targeting failure after the ad was created: the ad ID is returned and resume only retries targeting", async () => {
    const c = loadController();
    c.account.hooks["/sb/keywords"] = [async () => { throw httpError(400, { code: "INVALID_ARGUMENT", details: "Keyword bid below minimum" }); }];
    const first = await run(c, request());
    assert.equal(first.statusCode, 203);
    const { db } = c.account;
    assert.deepEqual([first.body.failedStep, first.body.outcome, first.body.confirmed.adId, first.body.completedSteps],
        ["targeting", "rejected", db.ads[0].adId, ["campaign", "adGroup", "ad"]]);
    assert.match(first.body.message, /Keyword bid below minimum/);
    const second = await run(c, request({ resume: first.body.resume }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.deepEqual([db.campaigns.length, db.adGroups.length, db.ads.length, db.keywords.length, db.negativeKeywords.length], [1, 1, 1, 1, 1]);
    assert.equal(c.account.paths().filter((p) => p === "/sb/v4/ads/manualCollection").length, 1);
});

test("an unclear targeting outcome is surfaced and not re-sent until the caller confirms", async () => {
    const c = loadController();
    c.account.hooks["/sb/keywords"] = [async (req, apply) => { await apply(); throw httpError(503); }];
    const first = await run(c, request());
    assert.deepEqual([first.statusCode, first.body.failedStep, first.body.outcome], [202, "targeting", "ambiguous"]);
    const held = await run(c, request({ resume: first.body.resume }));
    assert.deepEqual([held.statusCode, held.body.failedStep, held.body.outcome], [202, "targeting", "ambiguous"]);
    assert.equal(c.account.db.keywords.length, 1, "not sent again without confirmation");
    const confirmed = await run(c, request({ resume: { ...first.body.resume, retryAmbiguousStep: true } }));
    assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.body));
    assert.equal(c.account.db.keywords.length, 2, "sent again only after the caller said it was missing");
});

test("unconfirmed IDs stop the flow: success without an ID, a resumed ID Amazon does not have, a throttled create", async () => {
    const noId = loadController();
    noId.account.hooks["/sb/v4/campaigns"] = [async () => ({ status: 207, data: { campaigns: { success: [{ index: 0 }], error: [] } } })];
    const r1 = await run(noId, request());
    assert.deepEqual([r1.statusCode, r1.body.failedStep, r1.body.outcome], [202, "campaign", "ambiguous"]);
    assert.ok(!noId.account.paths().includes("/sb/v4/adGroups"), "no ad group without a confirmed campaignId");

    const gone = loadController();
    const r2 = await run(gone, request({ resume: { campaignId: "999", adGroupId: "998", completedSteps: ["campaign", "adGroup"] } }));
    assert.deepEqual([r2.statusCode, r2.body.failedStep, r2.body.outcome, r2.body.confirmed], [409, "campaign", "not_found", {}]);
    assert.deepEqual(gone.account.paths(), ["/sb/v4/campaigns/list"]);

    const throttled = loadController();
    throttled.account.hooks["/sb/v4/adGroups"] = [async () => { throw httpError(429); }];
    const r3 = await run(throttled, request());
    assert.deepEqual([r3.statusCode, r3.body.failedStep, r3.body.outcome, r3.body.completedSteps], [203, "adGroup", "rejected", ["campaign"]]);
    assert.equal(throttled.account.db.adGroups.length, 0);
});
