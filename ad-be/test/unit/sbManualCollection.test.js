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

// Resume tokens are signed with SB_RESUME_SECRET (else JWT_SECRET). A throwaway value for this test process only.
process.env.SB_RESUME_SECRET = "unit-test-only-not-a-real-secret";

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
        // v3 SB shapes (sponsored-brands/3-0): keyword creates return one result per item in request order;
        // target creates return success and error lists keyed by targetRequestIndex.
        "/sb/keywords": (r) => { db.keywords.push(...r.data); return { status: 207, data: r.data.map(() => ({ keywordId: id(), code: "SUCCESS" })) }; },
        "/sb/targets": (r) => { db.targets.push(...r.data.targets); return { status: 207, data: { createTargetSuccessResults: r.data.targets.map((_, i) => ({ targetRequestIndex: i, targetId: id() })), createTargetErrorResults: [] } }; },
        "/sb/negativeKeywords": (r) => { db.negativeKeywords.push(...r.data); return { status: 207, data: r.data.map(() => ({ keywordId: id(), code: "SUCCESS" })) }; },
        "/sb/negativeTargets": (r) => { db.negativeTargets.push(...r.data.negativeTargets); return { status: 207, data: { createTargetSuccessResults: r.data.negativeTargets.map((_, i) => ({ targetRequestIndex: i, targetId: id() })), createTargetErrorResults: [] } }; },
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
        exports: {}, console: { log() {} }, JSON, Object, String, Number, Array, Set, Map, Boolean, parseFloat,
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
// A token the server would have issued for request() with this state (same account, profile and request identity).
const tokenFor = (state, binding = {}) => recovery.issueResumeToken({ completedSteps: [], items: {}, ...state }, {
    configId: "c", userId: undefined, profileId: 1,
    fingerprint: recovery.requestFingerprint({ campaignName: "Acme SB 1", adGroupName: "Acme SB 1", adFormat: "manualCollection", adName: "Kitchen collection" }),
    ...binding,
});
const sent = (c, p) => c.account.paths().filter((x) => x === p).length;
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
    assert.deepEqual(resume.body.errors.map((e) => e.field), ["resume.adGroupId", "resume.completedSteps", "resume.token"]);
    const dup = await run(c, request({ sbKeywordTargeting: [{ keyword: "mug", matchType: "EXACT", bid: "1" }, { keyword: "mug", matchType: "exact", bid: "2" }] }));
    assert.equal(dup.statusCode, 400);
    assert.deepEqual(dup.body.errors.map((e) => e.field), ["sbKeywordTargeting[1]"]);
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
        resume: { token: first.body.resume.token },
        statusCode: 203,
    });
    assert.equal(typeof first.body.resume.token, "string");
    assert.match(first.body.message, /Brand logo asset not found/);
    assert.equal(db.keywords.length, 0, "no targeting on an ad group whose ad failed");

    // Sending it again WITHOUT resume does not create a second campaign: it stops on the existing name.
    const blind = await run(c, request());
    assert.equal(blind.statusCode, 409);
    assert.deepEqual([blind.body.failedStep, blind.body.outcome, blind.body.details.existingCampaignIds], ["campaign", "conflict", [db.campaigns[0].campaignId]]);
    assert.deepEqual(blind.body.resume.options.map((o) => o.campaignId), [db.campaigns[0].campaignId], "one server-issued token per existing campaign");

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
    assert.deepEqual([first.body.failedStep, first.body.outcome, first.body.confirmed, first.body.pendingConfirmation, Object.keys(first.body.resume)],
        ["campaign", "ambiguous", {}, "campaign", ["token"]]);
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
    const r2 = await run(gone, request({ resume: { token: tokenFor({ campaignId: "999", adGroupId: "998", completedSteps: ["campaign", "adGroup"] }) } }));
    assert.deepEqual([r2.statusCode, r2.body.failedStep, r2.body.outcome, r2.body.confirmed], [409, "campaign", "not_found", {}]);
    assert.deepEqual(gone.account.paths(), ["/sb/v4/campaigns/list"]);

    const throttled = loadController();
    throttled.account.hooks["/sb/v4/adGroups"] = [async () => { throw httpError(429); }];
    const r3 = await run(throttled, request());
    assert.deepEqual([r3.statusCode, r3.body.failedStep, r3.body.outcome, r3.body.completedSteps], [203, "adGroup", "rejected", ["campaign"]]);
    assert.equal(throttled.account.db.adGroups.length, 0);
});

// ---- round 4 regressions -------------------------------------------------------------------------

// Reviewer case 1: Amazon accepts the create, the response times out, and the next lookup is stale (empty).
for (const [step, createPath, listPath, key] of [
    ["campaign", "/sb/v4/campaigns", "/sb/v4/campaigns/list", "campaigns"],
    ["adGroup", "/sb/v4/adGroups", "/sb/v4/adGroups/list", "adGroups"],
    ["ad", "/sb/v4/ads/manualCollection", "/sb/v4/ads/list", "ads"],
]) {
    test(`regression: a stale lookup after a ${step} timeout sends no second create until the caller confirms`, async () => {
        const c = loadController();
        c.account.hooks[createPath] = [async (req, apply) => { await apply(); throw timeout(); }];
        const first = await run(c, request());
        assert.deepEqual([first.statusCode, first.body.failedStep, first.body.outcome], [202, step, "ambiguous"]);
        assert.equal(c.account.db[key].length, 1, "Amazon did create it");

        // The lookup on resume does not see it yet (the list lags): stay pending, send nothing.
        c.account.hooks[listPath] = [async () => ({ status: 200, data: { [key]: [] } })];
        const stale = await run(c, request({ resume: first.body.resume }));
        assert.deepEqual([stale.statusCode, stale.body.failedStep, stale.body.outcome, stale.body.pendingConfirmation], [202, step, "ambiguous", step]);
        assert.match(stale.body.message, /still unconfirmed/);
        assert.equal(sent(c, createPath), 1, "no second create on an inconclusive lookup");
        assert.equal(c.account.db[key].length, 1);

        // Once the lookup sees it, resume adopts it; still exactly one.
        const later = await run(c, request({ resume: stale.body.resume }));
        assert.equal(later.statusCode, 200, JSON.stringify(later.body));
        assert.deepEqual(later.body.reconciled, [step]);
        assert.deepEqual([c.account.db.campaigns.length, c.account.db.adGroups.length, c.account.db.ads.length], [1, 1, 1]);
        assert.equal(sent(c, createPath), 1);
    });
}

test("regression: after an unclear create that never happened, the step is sent again only with explicit confirmation", async () => {
    const c = loadController();
    c.account.hooks["/sb/v4/campaigns"] = [async () => { throw timeout(); }]; // lost before Amazon applied it
    const first = await run(c, request());
    const held = await run(c, request({ resume: first.body.resume }));
    assert.deepEqual([held.statusCode, held.body.outcome, sent(c, "/sb/v4/campaigns")], [202, "ambiguous", 1]);
    const confirmed = await run(c, request({ resume: { ...held.body.resume, retryAmbiguousStep: true } }));
    assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.body));
    assert.deepEqual([sent(c, "/sb/v4/campaigns"), c.account.db.campaigns.length], [2, 1]);
});

// Reviewer case 2: completion flags written by the caller must not skip work.
test("regression: caller-supplied or altered resume state cannot skip creation", async () => {
    const c = loadController();
    // The reviewer's request: claim ad and targeting are done.
    const claimed = await run(c, request({ resume: { completedSteps: ["campaign", "adGroup", "ad", "targeting"], campaignId: "100", adGroupId: "101" } }));
    assert.equal(claimed.statusCode, 400);
    assert.deepEqual(claimed.body.errors.map((e) => e.field), ["resume.completedSteps", "resume.campaignId", "resume.adGroupId", "resume.token"]);
    assert.equal(c.account.calls.length, 0, "refused before any Amazon call");

    // A real token whose state is edited to claim more steps fails its signature.
    const fail = loadController();
    fail.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw httpError(400, { message: "Bad logo" }); }];
    const first = await run(fail, request());
    const [payload, mac] = first.body.resume.token.split(".");
    const state = JSON.parse(Buffer.from(payload, "base64url").toString());
    state.s.completedSteps = ["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"];
    const forged = `${Buffer.from(JSON.stringify(state)).toString("base64url")}.${mac}`;
    const callsBefore = fail.account.calls.length;
    const tampered = await run(fail, request({ resume: { token: forged } }));
    assert.equal(tampered.statusCode, 400);
    assert.match(tampered.body.message, /altered/);
    assert.equal(fail.account.calls.length, callsBefore);

    // The genuine token is bound to the account, the profile and the request identity.
    const token = first.body.resume.token;
    const otherUser = await run(fail, { ...request({ resume: { token } }), user: { id: "someone-else" } });
    const otherConfig = await run(fail, { ...request({ resume: { token } }), config: { configId: "other" } });
    const otherProfile = await run(fail, request({ profileId: 2, resume: { token } }));
    const otherCampaign = await run(fail, request({ campaignName: "Different", resume: { token } }));
    assert.deepEqual([otherUser, otherConfig, otherProfile, otherCampaign].map((r) => r.statusCode), [400, 400, 400, 400]);
    assert.match(otherUser.body.message, /different account/);
    assert.match(otherProfile.body.message, /different profile/);
    assert.match(otherCampaign.body.message, /different request/);
    const expired = recovery.normalizeResume({ token }, { configId: "c", profileId: 1, fingerprint: "x" }, { now: Date.now() + 8 * 24 * 3600 * 1000 });
    assert.match(expired.errors[0].message, /expired/);
    assert.equal(fail.account.calls.length, callsBefore);

    // The genuine token still finishes the work: the ad and every targeting item are actually created.
    const done = await run(fail, request({ resume: { token } }));
    assert.equal(done.statusCode, 200, JSON.stringify(done.body));
    const { db } = fail.account;
    assert.deepEqual([db.campaigns.length, db.adGroups.length, db.ads.length, db.keywords.length, db.negativeKeywords.length, db.negativeTargets.length], [1, 1, 1, 1, 1, 1]);
});

test("without a signing secret, resume is refused (503) and failures say so instead of issuing a token", async () => {
    const saved = process.env.SB_RESUME_SECRET;
    const savedJwt = process.env.JWT_SECRET;
    delete process.env.SB_RESUME_SECRET;
    delete process.env.JWT_SECRET;
    try {
        const c = loadController();
        c.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw httpError(400, { message: "Bad logo" }); }];
        const first = await run(c, request());
        assert.deepEqual([first.statusCode, first.body.resume, Object.keys(first.body.confirmed)], [203, null, ["campaignId", "adGroupId"]]);
        const again = await run(c, request({ resume: { token: "a.b" } }));
        assert.equal(again.statusCode, 503);
    } finally {
        process.env.SB_RESUME_SECRET = saved;
        if (savedJwt !== undefined) process.env.JWT_SECRET = savedJwt;
    }
});

// Reviewer case 3: a 207 with a rejected keyword must not report success.
test("regression: a mixed keyword 207 reports which keywords succeeded and which need retry; resume sends only those", async () => {
    const c = loadController();
    const keywords = [{ keyword: "mug", matchType: "EXACT", bid: "1.2" }, { keyword: "cup", matchType: "PHRASE", bid: "0.01" }, { keyword: "jar", matchType: "BROAD", bid: "1" }];
    c.account.hooks["/sb/keywords"] = [async (req) => {
        c.account.db.keywords.push(req.data[0], req.data[2]);
        return { status: 207, data: [
            { keywordId: 7001, code: "SUCCESS" },
            { code: "INVALID_ARGUMENT", errors: [{ KeywordError: { message: "Bid is below the minimum", reason: "INVALID_BID" } }] },
            { keywordId: 7003, code: "SUCCESS" },
        ] };
    }];
    const first = await run(c, request({ sbKeywordTargeting: keywords }));
    assert.equal(first.statusCode, 203, JSON.stringify(first.body));
    assert.deepEqual([first.body.failedStep, first.body.outcome, first.body.completedSteps], ["targeting", "rejected", ["campaign", "adGroup", "ad"]]);
    assert.deepEqual(first.body.details.items.succeeded, [{ index: 0, keywordText: "mug", matchType: "exact", id: "7001" }, { index: 2, keywordText: "jar", matchType: "broad", id: "7003" }]);
    assert.deepEqual(first.body.details.items.failed, [{ index: 1, keywordText: "cup", matchType: "phrase", code: "INVALID_ARGUMENT", message: "Bid is below the minimum" }]);
    assert.match(first.body.message, /2 of 3 targeting item\(s\) created, 1 rejected \(Bid is below the minimum\)/);
    assert.equal(c.account.db.negativeKeywords.length, 0, "the flow stops at the failed step");

    // Corrected bid: only the rejected keyword is sent again.
    const fixed = keywords.map((k) => (k.keyword === "cup" ? { ...k, bid: "0.5" } : k));
    const second = await run(c, request({ sbKeywordTargeting: fixed, resume: first.body.resume }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    const keywordCalls = c.account.calls.filter((x) => x.url.endsWith("/sb/keywords"));
    assert.deepEqual(keywordCalls[1].data.map((k) => [k.keywordText, k.bid]), [["cup", 0.5]]);
    assert.deepEqual(c.account.db.keywords.map((k) => k.keywordText).sort(), ["cup", "jar", "mug"]);
});

test("regression: keyword results missing from a 207 are unconfirmed, held, and re-sent only after confirmation", async () => {
    const c = loadController();
    const keywords = [{ keyword: "mug", matchType: "EXACT", bid: "1" }, { keyword: "cup", matchType: "EXACT", bid: "1" }];
    c.account.hooks["/sb/keywords"] = [async (req) => { c.account.db.keywords.push(...req.data); return { status: 207, data: [{ keywordId: 8001, code: "SUCCESS" }] }; }];
    const first = await run(c, request({ sbKeywordTargeting: keywords }));
    assert.deepEqual([first.statusCode, first.body.outcome, first.body.pendingConfirmation], [202, "ambiguous", "targeting"]);
    assert.deepEqual(first.body.details.items.unconfirmed.map((i) => i.keywordText), ["cup"]);
    const held = await run(c, request({ sbKeywordTargeting: keywords, resume: first.body.resume }));
    assert.deepEqual([held.statusCode, held.body.details.items.unconfirmed.map((i) => i.keywordText)], [202, ["cup"]]);
    assert.equal(sent(c, "/sb/keywords"), 1, "nothing re-sent while unconfirmed");
    const confirmed = await run(c, request({ sbKeywordTargeting: keywords, resume: { ...held.body.resume, retryAmbiguousStep: true } }));
    assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.body));
    assert.deepEqual(c.account.calls.filter((x) => x.url.endsWith("/sb/keywords"))[1].data.map((k) => k.keywordText), ["cup"], "only the unconfirmed keyword");
});

test("product targets and negative targets: createTargetErrorResults fail the step; success lists are matched by targetRequestIndex", async () => {
    const c = loadController();
    c.account.hooks["/sb/targets"] = [async (req) => {
        c.account.db.targets.push(req.data.targets[1]);
        return { status: 207, data: { createTargetSuccessResults: [{ targetRequestIndex: 1, targetId: 9002 }], createTargetErrorResults: [{ targetRequestIndex: 0, code: "INVALID_ARGUMENT", details: "ASIN not eligible" }] } };
    }];
    const products = [{ asin: "B00000000A", bid: "1" }, { asin: "B00000000B", bid: "1" }];
    const first = await run(c, request({ sbTargetType: "product", sbProductTargeting: products }));
    assert.deepEqual([first.statusCode, first.body.failedStep, first.body.outcome], [203, "targeting", "rejected"]);
    assert.deepEqual(first.body.details.items.succeeded, [{ index: 1, asin: "B00000000B", id: "9002" }]);
    assert.deepEqual(first.body.details.items.failed.map((f) => [f.asin, f.message]), [["B00000000A", "ASIN not eligible"]]);

    // The old code read `negativeTargets` from this response and could never see an error.
    c.account.hooks["/sb/negativeTargets"] = [async () => ({ status: 207, data: { createTargetSuccessResults: [], createTargetErrorResults: [{ targetRequestIndex: 0, code: "INVALID_ARGUMENT", details: "Invalid ASIN" }] } })];
    const second = await run(c, request({ sbTargetType: "product", sbProductTargeting: products, resume: first.body.resume }));
    assert.deepEqual([second.statusCode, second.body.failedStep, second.body.completedSteps], [203, "negativeTargets", ["campaign", "adGroup", "ad", "targeting", "negativeKeywords"]]);
    assert.deepEqual(c.account.calls.filter((x) => x.url.endsWith("/sb/targets"))[1].data.targets.map((t) => t.expressions[0].value), ["B00000000A"]);
});

test("item parsing never reads an unrecognised response as success", () => {
    const p = recovery.parseItemResults;
    assert.deepEqual(p("keywords", { keywords: [{ keywordId: 1, code: "SUCCESS" }] }, 2).map((r) => r.status), ["unconfirmed", "unconfirmed"], "the shape the old code read");
    assert.deepEqual(p("keywords", [{ code: "SUCCESS" }, { keywordId: 5, code: "SUCCESS", errors: [{ KeywordError: { message: "x" } }] }], 2).map((r) => r.status), ["unconfirmed", "failed"]);
    assert.deepEqual(p("negativeKeywords", { keywordId: 3, code: "SUCCESS" }, 1), [{ status: "succeeded", id: "3" }]);
    assert.deepEqual(p("targets", { createTargetSuccessResults: [{ targetRequestIndex: 5, targetId: 1 }, { targetRequestIndex: 0 }] }, 1).map((r) => r.status), ["unconfirmed"]);
    assert.deepEqual(p("negativeTargets", {}, 1).map((r) => r.status), ["unconfirmed"]);
});
