// createSBCampaigns as one recorded workflow: the real controller code (vm slice), the real workflow, request
// validation and operation store, against a stateful fake Amazon account (v4/v3 contract shapes) and an in-process
// collection with MongoDB semantics (unique opKey, conditional findOneAndUpdate, $set/$inc on dotted paths).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const mc = require("../../api-server/helpers/sbManualCollection.helper");
const recovery = require("../../api-server/helpers/sbCreationRecovery.helper");
const workflow = require("../../api-server/helpers/sbCreateWorkflow.helper");
const { createOperationStore, LEASE_MS } = require("../../api-server/helpers/sbCreateOperation.store");
const { validateSBCreateRequest } = require("../../api-server/helpers/sbCreateRequest.helper");

// ---- in-process collection with the MongoDB semantics the store relies on -------------------------------

const getPath = (doc, p) => p.split(".").reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), doc);
function setPath(doc, p, value) {
    const keys = p.split(".");
    let o = doc;
    for (const k of keys.slice(0, -1)) {
        if (o[k] === null || typeof o[k] !== "object") throw new Error(`Cannot create field '${keys.at(-1)}' in element {${k}: ${o[k]}}`);
        o = o[k];
    }
    o[keys.at(-1)] = value;
}
function matches(doc, filter) {
    return Object.entries(filter).every(([k, cond]) => {
        if (k === "$or") return cond.some((f) => matches(doc, f));
        const v = getPath(doc, k);
        if (cond === null) return v === null || v === undefined;
        if (cond && typeof cond === "object" && !(cond instanceof Date)) {
            return Object.entries(cond).every(([op, x]) => {
                if (op === "$ne") return v !== x;
                if (op === "$lt") return v !== null && v !== undefined && v < x;
                throw new Error(`unsupported operator ${op}`);
            });
        }
        return v === cond;
    });
}
function fakeModel() {
    const docs = new Map();
    const result = (value) => ({ lean: () => Promise.resolve(value), then: (a, b) => Promise.resolve(value).then(a, b) });
    const model = {
        docs,
        failNext: 0, // the next N findOneAndUpdate calls fail like an unreachable database
        findOne(filter) {
            const d = [...docs.values()].find((x) => matches(x, filter));
            return result(d ? structuredClone(d) : null);
        },
        findOneAndUpdate(filter, update) {
            if (model.failNext > 0) { model.failNext--; return { lean: () => Promise.reject(new Error("database unavailable")) }; }
            const d = [...docs.values()].find((x) => matches(x, filter));
            if (!d) return result(null);
            for (const [k, v] of Object.entries(update.$set || {})) setPath(d, k, structuredClone(v));
            for (const [k, v] of Object.entries(update.$inc || {})) setPath(d, k, (getPath(d, k) || 0) + v);
            return result(structuredClone(d));
        },
        async create(doc) {
            if (docs.has(doc.opKey)) throw Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });
            docs.set(doc.opKey, structuredClone(doc));
            return structuredClone(doc);
        },
    };
    return model;
}

// ---- fake Sponsored Brands account ------------------------------------------------------------------

const ASINS = ["B000000001", "B000000002", "B000000003"];
const creative = (extra = {}) => ({ name: "Kitchen collection", brandName: "Acme", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo", asins: [...ASINS], ...extra });
const WRITE_PATHS = ["/sb/v4/campaigns", "/sb/v4/adGroups", "/sb/v4/ads/manualCollection", "/sb/v4/ads/storeSpotlight", "/sb/v4/ads/video",
    "/sb/keywords", "/sb/targets", "/sb/negativeKeywords", "/sb/negativeTargets"];

function fakeAccount({ latency = 0 } = {}) {
    const db = { campaigns: [], adGroups: [], ads: [], keywords: [], targets: [], negativeKeywords: [], negativeTargets: [] };
    const hooks = {};
    const calls = [];
    const hide = new Set(); // kinds whose list calls answer empty, like a lookup that lags behind a create
    let next = 100;
    const id = () => String(next++);
    const pick = (list, f) => list.filter((x) => (!f.stateFilter || f.stateFilter.include.includes(x.state))
        && (!f.campaignIdFilter || f.campaignIdFilter.include.includes(x.campaignId))
        && (!f.adGroupIdFilter || f.adGroupIdFilter.include.includes(x.adGroupId))
        && (!f.adIdFilter || f.adIdFilter.include.includes(x.adId))
        && (!f.nameFilter || f.nameFilter.include.includes(x.name)));
    // v4 list `Ad`: creative.type (CreativeType) and an ad-level landingPage.
    const createAd = (type) => (r) => {
        const a = r.data.ads[0];
        const group = db.adGroups.find((g) => g.adGroupId === a.adGroupId);
        const { landingPage, ...creativeFields } = a.creative;
        const rec = { adId: id(), adGroupId: a.adGroupId, campaignId: group?.campaignId, name: a.name, state: "ENABLED",
            creative: { ...creativeFields, type }, ...(a.landingPage || landingPage ? { landingPage: a.landingPage || landingPage } : {}) };
        db.ads.push(rec);
        return { status: 207, data: { ads: { success: [{ index: 0, adId: rec.adId }], error: [] } } };
    };
    const handlers = {
        "/sb/v4/campaigns": (r) => {
            const bidding = r.data.campaigns[0].bidding;
            if (bidding?.bidOptimization === false && !bidding.bidAdjustmentsByPlacement?.length) { // as the live API answered
                return { status: 207, data: { campaigns: { success: [], error: [{ index: 0, errors: [{ errorType: "biddingError", errorValue: { biddingError: { message: "Bid adjustments by placement are required when bid optimization is off", reason: "INVALID_ARGUMENT" } } }] }] } } };
            }
            // As the live API reads it back: every placement listed, the ones not sent at 0.
            const sentAdjustments = bidding?.bidAdjustmentsByPlacement || [];
            const adjustments = ["TOP_OF_SEARCH", "OTHER", "DETAIL_PAGE", "HOME"].map((placement) => ({ percentage: sentAdjustments.find((a) => a.placement === placement)?.percentage ?? 0, placement }));
            const rec = { ...r.data.campaigns[0], bidding: { ...bidding, bidAdjustmentsByPlacement: adjustments }, campaignId: id(), state: "ENABLED" }; db.campaigns.push(rec);
            return { status: 207, data: { campaigns: { success: [{ index: 0, campaignId: rec.campaignId }], error: [] } } }; },
        "/sb/v4/adGroups": (r) => { const g = r.data.adGroups[0]; const rec = { adGroupId: id(), campaignId: String(g.campaignId), name: g.name, state: "ENABLED" }; db.adGroups.push(rec);
            return { status: 207, data: { adGroups: { success: [{ index: 0, adGroupId: rec.adGroupId }], error: [] } } }; },
        "/sb/v4/ads/manualCollection": createAd("MANUAL_COLLECTION"),
        "/sb/v4/ads/storeSpotlight": createAd("STORE_SPOTLIGHT"),
        "/sb/v4/ads/video": createAd("VIDEO"),
        "/sb/v4/campaigns/list": (r) => ({ status: 200, data: { campaigns: hide.has("campaigns") ? [] : pick(db.campaigns, r.data) } }),
        "/sb/v4/adGroups/list": (r) => ({ status: 200, data: { adGroups: hide.has("adGroups") ? [] : pick(db.adGroups, r.data) } }),
        "/sb/v4/ads/list": (r) => ({ status: 200, data: { ads: hide.has("ads") ? [] : pick(db.ads, r.data) } }),
        "/sb/keywords": (r) => { db.keywords.push(...r.data); return { status: 207, data: r.data.map(() => ({ keywordId: id(), code: "SUCCESS" })) }; },
        "/sb/targets": (r) => { db.targets.push(...r.data.targets); return { status: 207, data: { createTargetSuccessResults: r.data.targets.map((_, i) => ({ targetRequestIndex: i, targetId: id() })), createTargetErrorResults: [] } }; },
        "/sb/negativeKeywords": (r) => { db.negativeKeywords.push(...r.data); return { status: 207, data: r.data.map(() => ({ keywordId: id(), code: "SUCCESS" })) }; },
        "/sb/negativeTargets": (r) => { db.negativeTargets.push(...r.data.negativeTargets); return { status: 207, data: { createTargetSuccessResults: r.data.negativeTargets.map((_, i) => ({ targetRequestIndex: i, targetId: id() })), createTargetErrorResults: [] } }; },
    };
    async function axios(raw) {
        const req = JSON.parse(JSON.stringify(raw)); // plain objects from this realm (the controller runs in a vm context)
        calls.push(req);
        const p = req.url.replace("https://ads.example", "");
        const handler = handlers[p];
        if (!handler) throw new Error(`unexpected call ${p}`);
        if (latency) await new Promise((r) => setTimeout(r, latency));
        const hook = hooks[p]?.shift();
        const res = await (hook ? hook(req, () => handler(req)) : handler(req));
        // A hook may answer with the raw JSON text Amazon would send; it goes through the request's
        // transformResponse, as axios does (default: plain JSON.parse).
        if (res && typeof res.raw === "string") {
            const transforms = Array.isArray(raw.transformResponse) ? raw.transformResponse : [JSON.parse];
            return { status: res.status, data: JSON.parse(JSON.stringify(transforms.reduce((d, f) => f(d), res.raw))) };
        }
        return res;
    }
    const paths = () => calls.map((c) => c.url.replace("https://ads.example", ""));
    return { db, hooks, hide, calls, axios, paths, sent: (p) => paths().filter((x) => x === p).length, writes: () => paths().filter((p) => WRITE_PATHS.includes(p)).length };
}
const timeout = () => Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ECONNABORTED" });
const httpError = (status, data = {}) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

// ---- the real controller, wired to the fakes -------------------------------------------------------------

const SOURCE = fs.readFileSync(path.join(__dirname, "../../api-server/controllers/campaign.controller.js"), "utf8").replace(/\r\n/g, "\n");
function controllerFor(env) {
    const a = SOURCE.indexOf("// ── Sponsored Brands create: Amazon calls");
    const b = SOURCE.indexOf("\nconst handleError", a);
    assert.ok(a > -1 && b > a, "SB create block not found in campaign.controller.js");
    const ctx = {
        exports: {}, console: { log() {} }, JSON, Object, String, Number, Array, Set, Map, Boolean, Error, Promise, parseFloat,
        sbManualCollection: mc, sbCreationRecovery: recovery, sbCreateWorkflow: workflow,
        sbCreateOperationStore: { getDefaultStore: () => env.store },
        sbCreateBodies: require("../../api-server/helpers/sbCreateBodies.helper"),
        write_logs: (l) => env.logs.push(l),
        getProfile: async () => ({ amazonUrl: "https://ads.example" }),
        getAccessToken: async () => ({ adsClientId: "client", adsAccessToken: "token" }),
        axios: env.account.axios,
        mockTestingDataService: {},
    };
    vm.runInNewContext(SOURCE.slice(a, b), ctx);
    return ctx.exports.createSBCampaigns;
}
function setup({ latency = 0 } = {}) {
    let t = Date.parse("2026-12-07T10:00:00Z");
    const env = { account: fakeAccount({ latency }), model: fakeModel(), logs: [], clock: { now: () => t, advance: (ms) => { t += ms; } } };
    // The store, with a switch that stops the "process" right after the Nth save from now: the save is in the
    // database, and nothing after it runs (the error propagates like a crash; the claim is left to expire).
    const base = createOperationStore(env.model, { now: env.clock.now });
    let crash = null;
    const tick = () => { if (crash && --crash.left === 0) { crash = null; env.crashes++; throw new Error("process stopped (test)"); } };
    env.crashes = 0;
    env.crashAfterSaves = (n) => { crash = { left: n }; };
    env.store = { ...base, save: async (...a) => { const r = await base.save(...a); tick(); return r; },
        release: async (...a) => { const r = await base.release(...a); tick(); return r; } };
    env.db = env.account.db;
    env.controller = controllerFor(env);
    env.run = async (req, controller = env.controller) => {
        const res = { statusCode: null, body: null };
        res.status = (code) => { res.statusCode = code; return res; };
        res.send = (body) => { res.body = JSON.parse(JSON.stringify(body)); return res; };
        await controller(req, res);
        return res;
    };
    env.record = () => [...env.model.docs.values()][0];
    env.counts = () => ["campaigns", "adGroups", "ads", "keywords", "negativeKeywords", "negativeTargets"].map((k) => env.db[k].length);
    return env;
}
const request = (extra = {}) => ({ config: { configId: "c" }, body: {
    profileId: 1, campaignName: "Acme SB 1", dailyBudget: "25", startDate: "20261210", siteType: "AMAZON", placements: { topOfSearch: "25", restOfSearch: "0" },
    adFormat: "manualCollection", landingPageType: "productList", creative: creative({ title: "Acme kitchen picks" }),
    sbTargetType: "keyword", sbKeywordTargeting: [{ keyword: "mug", matchType: "EXACT", bid: "1.2" }],
    negativeKeywords: [{ keyword: "cheap", matchType: "NEGATIVE_EXACT" }], negativeProducts: [{ product: { asin: "B000000009" } }],
    ...extra } });
const ALL_STEPS = ["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"];
const spotlight = { adFormat: "storeSpotlight", landingPageType: "store", storePageUrl: "https://www.amazon.com/stores/page/ABC",
    creative: { name: "Acme store", brandName: "Acme", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo", headline: "Shop Acme", asins: [...ASINS] } };
const video = { adFormat: "video", creative: { name: "Acme video", brandName: "Acme", headline: "Watch Acme", videoAssetId: "amzn1.assetlibrary.asset1.video", asins: ["B000000001"] } };

// ---- happy paths and request shape --------------------------------------------------------------------------

test("all steps confirmed: lookups precede each create, spec bodies and media types, IDs returned, record completed", async () => {
    const env = setup();
    const res = await env.run(request({ landingPageType: "store", storePageUrl: "https://www.amazon.com/stores/page/ABC" }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.completedSteps, ALL_STEPS);
    assert.deepEqual([res.body.campaignId, res.body.adGroupId, res.body.adId], [env.db.campaigns[0].campaignId, env.db.adGroups[0].adGroupId, env.db.ads[0].adId]);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
    assert.deepEqual(env.account.paths().slice(0, 6), ["/sb/v4/campaigns/list", "/sb/v4/campaigns", "/sb/v4/adGroups/list", "/sb/v4/adGroups", "/sb/v4/ads/list", "/sb/v4/ads/manualCollection"]);
    const campaign = env.account.calls.find((x) => x.url.endsWith("/sb/v4/campaigns"));
    assert.equal(campaign.headers["Content-Type"], "application/vnd.sbcampaignresource.v4+json");
    assert.deepEqual(campaign.data.campaigns[0], { name: "Acme SB 1", budget: 25, budgetType: "DAILY", startDate: "2026-12-10", state: "ENABLED", bidding: { bidOptimization: false, bidAdjustmentsByPlacement: [{ percentage: 25, placement: "TOP_OF_SEARCH" }, { percentage: 0, placement: "OTHER" }] } });
    const adGroup = env.account.calls.find((x) => x.url.endsWith("/sb/v4/adGroups"));
    assert.equal(adGroup.headers["Content-Type"], "application/vnd.sbadgroupresource.v4+json");
    assert.deepEqual(adGroup.data.adGroups[0], { campaignId: env.db.campaigns[0].campaignId, name: "Acme SB 1", state: "ENABLED" });
    const record = env.record();
    assert.deepEqual([record.status, record.claim, record.pendingWrite, record.completedSteps], ["completed", null, null, ALL_STEPS]);
});

test("Store Spotlight and Video are sent in their v4 shapes and need a confirmed adId too", async () => {
    const s = setup();
    const r1 = await s.run(request(spotlight));
    assert.equal(r1.statusCode, 200, JSON.stringify(r1.body));
    const sp = s.account.calls.find((x) => x.url.endsWith("/sb/v4/ads/storeSpotlight")).data.ads[0];
    assert.deepEqual(sp.landingPage, { pageType: "STORE", url: "https://www.amazon.com/stores/page/ABC" });
    assert.equal(sp.creative.subpages.length, 3);
    assert.equal(sp.campaignId, undefined, "not part of the v4 ad schema");
    const v = setup();
    const r2 = await v.run(request(video));
    assert.equal(r2.statusCode, 200, JSON.stringify(r2.body));
    const vd = v.account.calls.find((x) => x.url.endsWith("/sb/v4/ads/video")).data.ads[0];
    assert.deepEqual([vd.name, vd.creative.videoAssetIds, vd.creative.asins, vd.landingPage], ["Acme video", ["amzn1.assetlibrary.asset1.video"], ["B000000001"], undefined]);
});

test("a completed request sent again returns the stored result and writes nothing", async () => {
    const env = setup();
    const first = await env.run(request());
    const writes = env.account.writes();
    const again = await env.run(request());
    assert.equal(again.statusCode, 200);
    assert.deepEqual([again.body.replayed, again.body.campaignId, again.body.adId], [true, first.body.campaignId, first.body.adId]);
    assert.equal(env.account.writes(), writes);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
});

// ---- P1: validation before any Amazon write -----------------------------------------------------------------

test("regression: an unsupported ad format, bad inputs or malformed targeting lists are refused with zero writes and no record", async () => {
    const env = setup();
    const cases = [
        [{ adFormat: "carousel" }, ["adFormat"]],
        [{ dailyBudget: "0", startDate: "2026-13-40" }, ["dailyBudget", "startDate"]],
        [{ siteType: "AMAZON_FRESH" }, ["siteType"]],
        [{ creative: creative({ headline: "Old headline" }) }, ["creative.headline"]],
        [{ sbKeywordTargeting: { keyword: "mug" } }, ["sbKeywordTargeting"]],
        [{ sbKeywordTargeting: [{ keyword: "mug", matchType: "EXACT" }, { keyword: "", matchType: "WIDE", bid: "1" }] }, ["sbKeywordTargeting[0].bid", "sbKeywordTargeting[1].keyword", "sbKeywordTargeting[1].matchType"]],
        [{ negativeKeywords: [{ keyword: "cheap", matchType: "EXACT" }], negativeProducts: [{ product: {} }] }, ["negativeKeywords[0].matchType", "negativeProducts[0].product.asin"]],
        [{ sbKeywordTargeting: [{ keyword: "mug", matchType: "EXACT", bid: "1" }, { keyword: "mug", matchType: "exact", bid: "2" }] }, ["sbKeywordTargeting[1]"]],
        [{ ...spotlight, creative: { ...spotlight.creative, asins: ASINS.slice(0, 2) } }, ["creative.asins"]],
        [{ ...video, creative: { name: "Acme video" } }, ["creative.videoAssetId"]],
        [{ resume: { completedSteps: ["campaign", "adGroup", "ad", "targeting"], token: "x" } }, ["resume.completedSteps", "resume.token"]],
    ];
    for (const [extra, fields] of cases) {
        const res = await env.run(request(extra));
        assert.equal(res.statusCode, 400, JSON.stringify(extra));
        for (const f of fields) assert.ok(res.body.errors.some((e) => e.field === f), `${f} in ${JSON.stringify(res.body.errors)}`);
    }
    assert.equal(env.account.calls.length, 0, "no Amazon call at all");
    assert.equal(env.model.docs.size, 0, "no operation record");
});

test("request validation normalizes dates and site restrictions to the v4 contract", () => {
    const ok = validateSBCreateRequest(request({ startDate: "2026-12-10", endDate: "20261231", siteType: "AMAZON_BUSINESS", placements: { topOfSearch: "50" } }).body);
    assert.deepEqual(ok.errors, []);
    assert.deepEqual([ok.request.campaign.startDate, ok.request.campaign.endDate, ok.request.campaign.siteRestrictions, ok.request.campaign.bidAdjustmentsByPlacement],
        ["2026-12-10", "2026-12-31", ["AMAZON_BUSINESS"], [{ percentage: 50, placement: "TOP_OF_SEARCH" }]]);
    assert.equal(validateSBCreateRequest(request({ siteType: "AMAZON" }).body).request.campaign.siteRestrictions, undefined);
    assert.deepEqual(validateSBCreateRequest(request({ endDate: "20261201" }).body).errors.map((e) => e.field), ["endDate"]);
});

// ---- P1: every format needs a confirmed adId ----------------------------------------------------------------

for (const [label, extra, adPath] of [["Store Spotlight", spotlight, "/sb/v4/ads/storeSpotlight"], ["Video", video, "/sb/v4/ads/video"], ["Manual Collection", {}, "/sb/v4/ads/manualCollection"]]) {
    test(`regression: an empty ${label} 207 is pending, never success, and no targeting is sent`, async () => {
        const env = setup();
        env.account.hooks[adPath] = [async () => ({ status: 207, data: { ads: { success: [], error: [] } } })];
        const first = await env.run(request(extra));
        assert.deepEqual([first.statusCode, first.body.failedStep, first.body.outcome, first.body.pending.step], [202, "ad", "pending", "ad"]);
        assert.deepEqual(first.body.completedSteps, ["campaign", "adGroup"]);
        assert.equal(env.account.writes(), 3, "campaign, ad group, the unconfirmed ad - no targeting");
        // Resent: the ad is looked up; Amazon has none, so it stays pending and nothing is sent.
        const held = await env.run(request(extra));
        assert.deepEqual([held.statusCode, held.body.outcome, env.account.sent(adPath)], [202, "pending", 1]);
        // The caller checked Amazon and confirms this exact pending write is missing: it is sent once more.
        const confirmed = await env.run(request({ ...extra, resume: { confirmPendingWrite: held.body.pending.pendingWriteId } }));
        assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.body));
        assert.deepEqual([env.account.sent(adPath), env.db.ads.length, env.db.keywords.length], [2, 1, 1]);
    });
}

// ---- P0: duplicates -----------------------------------------------------------------------------------------

test("regression: two concurrent fresh requests create one campaign; the other gets in_progress, then the stored result", async () => {
    const env = setup({ latency: 5 });
    const second = controllerFor(env); // a second app instance sharing the database
    const [a, b] = await Promise.all([env.run(request()), env.run(request(), second)]);
    const statuses = [a.statusCode, b.statusCode].sort();
    assert.deepEqual(statuses, [200, 202]);
    const waiting = a.statusCode === 202 ? a : b;
    assert.equal(waiting.body.outcome, "in_progress");
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
    assert.equal(env.account.sent("/sb/v4/campaigns"), 1);
    const later = await env.run(request(), second);
    assert.deepEqual([later.statusCode, later.body.replayed, later.body.campaignId], [200, true, env.db.campaigns[0].campaignId]);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
});

test("regression: resending a request (or reusing its confirmation) never repeats a completed write, sequentially or concurrently", async () => {
    const env = setup({ latency: 2 });
    env.account.hooks["/sb/keywords"] = [async (req, apply) => { await apply(); throw httpError(503); }];
    const first = await env.run(request());
    assert.deepEqual([first.statusCode, first.body.failedStep, first.body.outcome], [202, "targeting", "pending"]);
    const confirm = { resume: { confirmPendingWrite: first.body.pending.pendingWriteId } };
    // The same confirmation, twice at once: one attempt holds the claim, the other is told it is in progress.
    const [x, y] = await Promise.all([env.run(request(confirm)), env.run(request(confirm), controllerFor(env))]);
    assert.deepEqual([x.statusCode, y.statusCode].sort(), [200, 202]);
    // And again afterwards: stale, so the stored result comes back.
    const stale = await env.run(request(confirm));
    const plain = await env.run(request());
    assert.deepEqual([stale.statusCode, stale.body.replayed, plain.body.replayed], [200, true, true]);
    assert.equal(env.account.sent("/sb/keywords"), 2, "the unconfirmed keyword was re-sent once, after confirmation");
    assert.deepEqual([env.account.sent("/sb/negativeKeywords"), env.account.sent("/sb/negativeTargets")], [1, 1]);
    assert.deepEqual(env.counts(), [1, 1, 1, 2, 1, 1], "Amazon really had the first keyword: the caller's confirmation was wrong, and only that write repeats");
});

test("regression: create accepted, response times out, recovery lookup fails, next lookup empty: no second campaign", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/campaigns"] = [async (req, apply) => { await apply(); throw timeout(); }];
    const first = await env.run(request());
    assert.deepEqual([first.statusCode, first.body.outcome, first.body.pending.step], [202, "pending", "campaign"]);
    const pendingId = first.body.pending.pendingWriteId;

    env.account.hooks["/sb/v4/campaigns/list"] = [async () => { throw httpError(503); }];
    const lookupFailed = await env.run(request());
    assert.deepEqual([lookupFailed.statusCode, lookupFailed.body.outcome, lookupFailed.body.pending.pendingWriteId], [202, "pending", pendingId], "the pending write survives a failed lookup");

    env.account.hooks["/sb/v4/campaigns/list"] = [async () => ({ status: 200, data: { campaigns: [] } })];
    const stale = await env.run(request());
    assert.deepEqual([stale.statusCode, stale.body.outcome, stale.body.pending.pendingWriteId], [202, "pending", pendingId]);
    assert.equal(env.account.sent("/sb/v4/campaigns"), 1, "no second create");

    const visible = await env.run(request());
    assert.equal(visible.statusCode, 200, JSON.stringify(visible.body));
    assert.deepEqual([visible.body.reconciled, env.db.campaigns.length, env.account.sent("/sb/v4/campaigns")], [["campaign"], 1, 1]);
});

test("regression: a process that stops mid-write leaves a pending write; the next attempt reconciles it after the lease, and the stalled one is fenced out", async () => {
    const env = setup();
    let release;
    env.account.hooks["/sb/v4/campaigns"] = [async (req, apply) => { apply(); await new Promise((r) => { release = r; }); throw timeout(); }];
    const stalled = env.run(request()); // instance A stops here, holding the claim
    await new Promise((r) => setTimeout(r, 10));
    const blocked = await env.run(request(), controllerFor(env));
    assert.deepEqual([blocked.statusCode, blocked.body.outcome], [202, "in_progress"]);
    env.clock.advance(LEASE_MS + 1); // A's lease runs out (a crash looks the same)
    const b = await env.run(request(), controllerFor(env));
    assert.equal(b.statusCode, 200, JSON.stringify(b.body));
    assert.deepEqual([b.body.reconciled, env.db.campaigns.length], [["campaign"], 1]);
    release();
    const a = await stalled; // A wakes up: its claim is gone, so it records nothing and sends nothing more
    assert.deepEqual([a.statusCode, a.body.outcome], [202, "in_progress"]);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
    assert.equal(env.record().status, "completed");
});

test("a stalled instance whose create answers late cannot record over the completed operation or continue", async () => {
    const env = setup();
    let release;
    env.account.hooks["/sb/v4/campaigns"] = [async (req, apply) => { const r = apply(); await new Promise((x) => { release = x; }); return r; }];
    const stalled = env.run(request());
    await new Promise((r) => setTimeout(r, 10));
    env.clock.advance(LEASE_MS + 1);
    const b = await env.run(request(), controllerFor(env));
    assert.equal(b.statusCode, 200, JSON.stringify(b.body));
    const before = structuredClone(env.record());
    release();
    const a = await stalled;
    assert.deepEqual([a.statusCode, a.body.outcome], [202, "in_progress"]);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1], "A sent nothing after its claim was taken");
    assert.deepEqual(env.record(), before, "A changed nothing in the record");
});

test("a pending write is adopted only if the resource matches the attempt; a same-name campaign with another budget is a conflict", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/campaigns"] = [async () => { throw timeout(); }]; // never reached Amazon
    await env.run(request());
    env.db.campaigns.push({ campaignId: "777", name: "Acme SB 1", budget: 99, budgetType: "DAILY", state: "ENABLED" }); // someone else's
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, res.body.details.candidates], [409, "conflict", ["777"]]);
    assert.equal(env.account.sent("/sb/v4/campaigns"), 1);
    assert.ok(res.body.pending, "still pending: our write may exist too");
});

test("a fresh request whose campaign name already exists in Amazon is refused before any write", async () => {
    const env = setup();
    env.db.campaigns.push({ campaignId: "555", name: "Acme SB 1", budget: 25, budgetType: "DAILY", state: "ENABLED" });
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, res.body.details.candidates, env.account.writes()], [409, "conflict", ["555"], 0]);
});

// ---- P1: completed work is bound to its inputs ------------------------------------------------------------

test("regression: after targeting completed, a resend with a changed keyword is refused; a corrected rejected item is accepted", async () => {
    const env = setup();
    env.account.hooks["/sb/negativeKeywords"] = [async () => ({ status: 207, data: [{ code: "INVALID_ARGUMENT", errors: [{ KeywordError: { message: "Negative keyword not allowed", reason: "INVALID" } }] }] })];
    const first = await env.run(request());
    assert.deepEqual([first.statusCode, first.body.failedStep, first.body.completedSteps], [203, "negativeKeywords", ["campaign", "adGroup", "ad", "targeting"]]);

    const writes = env.account.writes();
    const changed = await env.run(request({ sbKeywordTargeting: [{ keyword: "cup", matchType: "EXACT", bid: "1.2" }] }));
    assert.deepEqual([changed.statusCode, changed.body.outcome, changed.body.failedStep], [409, "inputs_changed", "targeting"]);
    const bid = await env.run(request({ sbKeywordTargeting: [{ keyword: "mug", matchType: "EXACT", bid: "9" }] }));
    assert.equal(bid.statusCode, 409, "a confirmed keyword's bid is part of it");
    const ad = await env.run(request({ creative: creative({ title: "Another title" }) }));
    assert.equal(ad.statusCode, 409, "the confirmed ad cannot be changed by resending");
    assert.equal(env.account.writes(), writes, "nothing sent for refused changes");

    const corrected = await env.run(request({ negativeKeywords: [{ keyword: "cheapest", matchType: "NEGATIVE_EXACT" }] }));
    assert.equal(corrected.statusCode, 200, JSON.stringify(corrected.body));
    assert.deepEqual(env.db.keywords.map((k) => k.keywordText), ["mug"]);
    assert.deepEqual(env.db.negativeKeywords.map((k) => k.keywordText), ["cheapest"]);
});

test("a mixed keyword 207 reports each item; the resend sends only the rejected keyword, with its corrected bid", async () => {
    const env = setup();
    const keywords = [{ keyword: "mug", matchType: "EXACT", bid: "1.2" }, { keyword: "cup", matchType: "PHRASE", bid: "0.01" }, { keyword: "jar", matchType: "BROAD", bid: "1" }];
    env.account.hooks["/sb/keywords"] = [async (req) => {
        env.db.keywords.push(req.data[0], req.data[2]);
        return { status: 207, data: [{ keywordId: 7001, code: "SUCCESS" }, { code: "INVALID_ARGUMENT", errors: [{ KeywordError: { message: "Bid is below the minimum", reason: "INVALID_BID" } }] }, { keywordId: 7003, code: "SUCCESS" }] };
    }];
    const first = await env.run(request({ sbKeywordTargeting: keywords }));
    assert.deepEqual([first.statusCode, first.body.failedStep, first.body.outcome], [203, "targeting", "rejected"]);
    assert.deepEqual(first.body.details.items.succeeded.map((i) => [i.keywordText, i.id]), [["mug", "7001"], ["jar", "7003"]]);
    assert.deepEqual(first.body.details.items.failed.map((i) => [i.keywordText, i.message]), [["cup", "Bid is below the minimum"]]);
    assert.equal(env.db.negativeKeywords.length, 0);
    const fixed = keywords.map((k) => (k.keyword === "cup" ? { ...k, bid: "0.5" } : k));
    const second = await env.run(request({ sbKeywordTargeting: fixed }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.deepEqual(env.account.calls.filter((x) => x.url.endsWith("/sb/keywords"))[1].data.map((k) => [k.keywordText, k.bid]), [["cup", 0.5]]);
});

test("keyword results missing from a 207 are held; only those keywords are sent, after confirmation", async () => {
    const env = setup();
    const keywords = [{ keyword: "mug", matchType: "EXACT", bid: "1" }, { keyword: "cup", matchType: "EXACT", bid: "1" }];
    env.account.hooks["/sb/keywords"] = [async (req) => { env.db.keywords.push(req.data[0]); return { status: 207, data: [{ keywordId: 8001, code: "SUCCESS" }] }; }];
    const first = await env.run(request({ sbKeywordTargeting: keywords }));
    assert.deepEqual([first.statusCode, first.body.outcome, first.body.pending.items.map((i) => i.keywordText)], [202, "pending", ["cup"]]);
    const held = await env.run(request({ sbKeywordTargeting: keywords }));
    assert.deepEqual([held.statusCode, env.account.sent("/sb/keywords")], [202, 1]);
    const changedPending = await env.run(request({ sbKeywordTargeting: [keywords[0], { ...keywords[1], bid: "3" }] }));
    assert.equal(changedPending.statusCode, 409, "an unconfirmed item cannot be edited: it may exist");
    const ok = await env.run(request({ sbKeywordTargeting: keywords, resume: { confirmPendingWrite: held.body.pending.pendingWriteId } }));
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.deepEqual(env.account.calls.filter((x) => x.url.endsWith("/sb/keywords"))[1].data.map((k) => k.keywordText), ["cup"]);
});

test("product targets and negative targets: error lists fail the step and are matched by targetRequestIndex", async () => {
    const env = setup();
    env.account.hooks["/sb/targets"] = [async (req) => {
        env.db.targets.push(req.data.targets[1]);
        return { status: 207, data: { createTargetSuccessResults: [{ targetRequestIndex: 1, targetId: 9002 }], createTargetErrorResults: [{ targetRequestIndex: 0, code: "INVALID_ARGUMENT", details: "ASIN not eligible" }] } };
    }];
    const products = [{ asin: "B00000000A", bid: "1" }, { asin: "B00000000B", bid: "1" }];
    const first = await env.run(request({ sbTargetType: "product", sbProductTargeting: products }));
    assert.deepEqual([first.statusCode, first.body.failedStep, first.body.details.items.succeeded.map((i) => i.asin)], [203, "targeting", ["B00000000B"]]);
    env.account.hooks["/sb/negativeTargets"] = [async () => ({ status: 207, data: { createTargetSuccessResults: [], createTargetErrorResults: [{ targetRequestIndex: 0, code: "INVALID_ARGUMENT", details: "Invalid ASIN" }] } })];
    const second = await env.run(request({ sbTargetType: "product", sbProductTargeting: products }));
    assert.deepEqual([second.statusCode, second.body.failedStep], [203, "negativeTargets"]);
    assert.deepEqual(env.account.calls.filter((x) => x.url.endsWith("/sb/targets"))[1].data.targets.map((t) => t.expressions[0].value), ["B00000000A"]);
});

// ---- other outcomes ----------------------------------------------------------------------------------------

test("ad rejected after campaign and ad group: confirmed IDs returned; the resend continues the same operation without duplicates", async () => {
    const env = setup();
    const failure = { errorType: "otherError", errorValue: { otherError: { message: "Brand logo asset not found", reason: "INVALID_ASSET" } } };
    env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => ({ status: 207, data: { ads: { success: [], error: [{ index: 0, errors: [failure] }] } } })];
    const first = await env.run(request());
    assert.equal(first.statusCode, 203);
    assert.deepEqual([first.body.failedStep, first.body.outcome, first.body.confirmed, first.body.completedSteps, first.body.pending],
        ["ad", "rejected", { campaignId: env.db.campaigns[0].campaignId, adGroupId: env.db.adGroups[0].adGroupId }, ["campaign", "adGroup"], undefined]);
    assert.match(first.body.message, /Brand logo asset not found/);
    const second = await env.run(request({ creative: creative({ title: "Acme kitchen picks", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo2" }) }));
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
});

test("throttled, rejected and ID-less creates: 429 is rejected and retried later; a success without an ID is pending", async () => {
    const t = setup();
    t.account.hooks["/sb/v4/adGroups"] = [async () => { throw httpError(429); }];
    const r1 = await t.run(request());
    assert.deepEqual([r1.statusCode, r1.body.outcome, r1.body.completedSteps, r1.body.pending], [203, "rejected", ["campaign"], undefined]);
    assert.equal((await t.run(request())).statusCode, 200);
    assert.deepEqual(t.counts(), [1, 1, 1, 1, 1, 1]);

    const n = setup();
    n.account.hooks["/sb/v4/campaigns"] = [async () => ({ status: 207, data: { campaigns: { success: [{ index: 0 }], error: [] } } })];
    const r2 = await n.run(request());
    assert.deepEqual([r2.statusCode, r2.body.outcome, r2.body.pending.step], [202, "pending", "campaign"]);
    assert.equal(n.account.sent("/sb/v4/adGroups"), 0);
});

test("a campaign this operation created that has since disappeared is not_found, not recreated", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw httpError(400, { message: "Bad logo" }); }];
    await env.run(request());
    env.db.campaigns[0].state = "ARCHIVED";
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, res.body.failedStep], [409, "not_found", "campaign"]);
    assert.equal(env.account.sent("/sb/v4/campaigns"), 1);
});

test("when the operation record cannot be written, nothing is sent to Amazon", async () => {
    const env = setup();
    env.model.failNext = 1; // the write-ahead save of the campaign's pending write fails
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome], [503, "store_unavailable"]);
    assert.equal(env.account.writes(), 0);
    env.clock.advance(LEASE_MS + 1);
    assert.equal((await env.run(request())).statusCode, 200, "the next attempt recovers");
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
});

test("the unique opKey index is created before the first claim; if it cannot be, nothing is claimed or sent", async () => {
    const env = setup();
    let attempts = 0;
    env.model.createIndexes = async () => { attempts++; if (attempts === 1) throw new Error("not authorized to create index"); };
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, env.model.docs.size, env.account.calls.length], [503, "store_unavailable", 0, 0]);
    assert.equal((await env.run(request())).statusCode, 200, "retried on the next request");
    await env.run(request());
    assert.equal(attempts, 2, "created once, then cached");
});

// ---- round 6: restarts between saves, ad evidence, allowlist bypass --------------------------------------

// What any save may leave in the record: a confirmed ID belongs to a completed step (or to the step whose write is
// still pending). A cleared pending write next to an incomplete step is the gap a restart could fall into.
function assertRecordInvariant(env, label) {
    const r = env.record();
    for (const [step, key] of [["campaign", "campaignId"], ["adGroup", "adGroupId"], ["ad", "adId"]]) {
        if (r.ids?.[key]) assert.ok(r.completedSteps.includes(step) || r.pendingWrite?.step === step, `${label}: ${key} recorded but ${step} neither completed nor pending`);
    }
}

// Drive an operation to the end the way a careful caller would: resend; confirm a pending write only when
// nothing reached Amazon for it (here: when the fake account has no such resource).
async function finish(env, req) {
    for (let i = 0; i < 12; i++) {
        env.clock.advance(LEASE_MS + 1);
        const res = await env.run(req);
        if (res.statusCode === 200) return res;
        const id = res.body.pending?.pendingWriteId;
        const r2 = await env.run(id ? { ...req, body: { ...req.body, resume: { confirmPendingWrite: id } } } : req);
        if (r2.statusCode === 200) return r2;
    }
    throw new Error("operation did not finish");
}

test("regression: a restart after any save of a campaign recovery, followed by stale lookups, never creates a second campaign", async () => {
    let boundaries = 0;
    for (let k = 1; k < 40; k++) {
        const env = setup();
        env.account.hooks["/sb/v4/campaigns"] = [async (req, apply) => { await apply(); throw timeout(); }];
        assert.equal((await env.run(request())).statusCode, 202);
        env.crashAfterSaves(k); // the recovery request stops right after its k-th save
        const recovering = await env.run(request());
        if (env.crashes === 0) { assert.equal(recovering.statusCode, 200, JSON.stringify(recovering.body)); break; }
        boundaries++;
        assertRecordInvariant(env, `k=${k}`);
        env.clock.advance(LEASE_MS + 1);
        env.account.hide.add("campaigns"); // after the restart Amazon's list lags: the campaign is not visible
        const before = env.account.sent("/sb/v4/campaigns");
        const afterRestart = await env.run(request());
        assert.equal(env.account.sent("/sb/v4/campaigns"), before, `k=${k}: no campaign create after the restart (got ${afterRestart.statusCode} ${afterRestart.body.outcome})`);
        env.account.hide.delete("campaigns");
        await finish(env, request());
        assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1], `k=${k}`);
        assert.equal(env.account.sent("/sb/v4/campaigns"), 1, `k=${k}`);
    }
    assert.ok(boundaries >= 8, `every save of the recovery run was a crash point (${boundaries})`);
});

test("regression: a restart after any save of a confirmed keyword retry never re-sends the keyword without a new confirmation", async () => {
    let boundaries = 0;
    for (let k = 1; k < 20; k++) {
        const env = setup();
        env.account.hooks["/sb/keywords"] = [async (req, apply) => { await apply(); throw httpError(503); }];
        const first = await env.run(request());
        assert.equal(first.body.pending.step, "targeting");
        const confirm = { resume: { confirmPendingWrite: first.body.pending.pendingWriteId } };
        env.crashAfterSaves(k);
        const retry = await env.run(request(confirm));
        if (env.crashes === 0) { assert.equal(retry.statusCode, 200, JSON.stringify(retry.body)); break; }
        boundaries++;
        const sentByRetry = env.account.sent("/sb/keywords") - 1;
        env.clock.advance(LEASE_MS + 1);
        const before = env.account.sent("/sb/keywords");
        const plain = await env.run(request()); // no confirmation
        assert.equal(env.account.sent("/sb/keywords"), before, `k=${k}: keyword re-sent without a new confirmation (${plain.statusCode} ${plain.body.outcome})`);
        const stale = await env.run(request(confirm)); // the old confirmation, again
        assert.equal(env.account.sent("/sb/keywords"), before, `k=${k}: the used confirmation sent it again`);
        assert.ok(sentByRetry <= 1 && [200, 202].includes(stale.statusCode), `k=${k}`);
    }
    assert.ok(boundaries >= 2, `crash points covered: ${boundaries}`);
});

test("regression: a pending Manual Collection ad is never adopted from a same-name Video ad with the same ASINs", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw timeout(); }]; // never reached Amazon
    const first = await env.run(request());
    assert.deepEqual([first.statusCode, first.body.pending.step], [202, "ad"]);
    env.db.ads.push({ adId: "9900", adGroupId: env.db.adGroups[0].adGroupId, campaignId: env.db.campaigns[0].campaignId, name: "Kitchen collection", state: "ENABLED",
        creative: { type: "VIDEO", brandName: "Acme", asins: [...ASINS], title: "Another title", videoAssetIds: ["amzn1.assetlibrary.asset1.v"] } });
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, res.body.details.candidates, res.body.pending.step], [409, "conflict", ["9900"], "ad"]);
    assert.deepEqual([env.account.sent("/sb/v4/ads/manualCollection"), env.db.keywords.length], [1, 0], "nothing sent, no targeting");
});

test("a pending ad is adopted only on positive evidence: type, creative and landing page; missing evidence keeps it pending", async () => {
    const mcAd = (env, extra = {}, creativeExtra = {}) => ({ adId: "9901", adGroupId: env.db.adGroups[0].adGroupId, campaignId: env.db.campaigns[0].campaignId,
        name: "Kitchen collection", state: "ENABLED", landingPage: { pageType: "PRODUCT_LIST" },
        creative: { type: "MANUAL_COLLECTION", brandName: "Acme", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo", asins: [...ASINS], title: "Acme kitchen picks", ...creativeExtra }, ...extra });
    const cases = [
        ["different title", {}, { title: "Other picks" }, 409],
        ["different ASINs", {}, { asins: ["B000000001", "B000000002", "B000000004"] }, 409],
        ["store landing page instead of product list", { landingPage: { pageType: "STORE", url: "https://www.amazon.com/stores/page/X" } }, {}, 409],
        ["another ad group (not returned: the lookup is filtered to the confirmed ad group)", { adGroupId: "1" }, {}, 202, "empty"],
        ["no creative type in the lookup", {}, { type: undefined }, 202],
        ["no landing page in the lookup", { landingPage: undefined }, {}, 202],
        ["no ASINs in the lookup", {}, { asins: undefined }, 202],
        ["no campaignId in the lookup", { campaignId: undefined }, {}, 202],
    ];
    for (const [label, extra, creativeExtra, expected, why] of cases) {
        const env = setup();
        env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw timeout(); }];
        await env.run(request());
        env.db.ads.push(mcAd(env, extra, creativeExtra));
        const res = await env.run(request());
        assert.equal(res.statusCode, expected, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.pending?.step, "ad", label);
        if (expected === 202 && why !== "empty") assert.ok(res.body.details.missingEvidence.length, label);
        assert.equal(env.account.sent("/sb/v4/ads/manualCollection"), 1, label);
    }
    const ok = setup();
    ok.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw timeout(); }];
    await ok.run(request());
    ok.db.ads.push(mcAd(ok));
    const adopted = await ok.run(request());
    assert.deepEqual([adopted.statusCode, adopted.body.adId, adopted.body.reconciled], [200, "9901", ["ad"]]);
});

for (const [label, extra, adPath] of [["Manual Collection", {}, "/sb/v4/ads/manualCollection"], ["Store Spotlight", spotlight, "/sb/v4/ads/storeSpotlight"], ["Video", video, "/sb/v4/ads/video"]]) {
    test(`a ${label} ad Amazon created before the response timed out is adopted from the v4 list shape, once`, async () => {
        const env = setup();
        env.account.hooks[adPath] = [async (req, apply) => { await apply(); throw timeout(); }];
        assert.equal((await env.run(request(extra))).statusCode, 202);
        const res = await env.run(request(extra));
        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.deepEqual([res.body.reconciled, env.account.sent(adPath), env.db.ads.length], [["ad"], 1, 1]);
    });
}

test("regression: adFormat and match types are checked as own allowlist keys: inherited names send nothing", async () => {
    const env = setup();
    for (const adFormat of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "", 5, ["video"], { video: 1 }]) {
        const res = await env.run(request({ adFormat }));
        assert.equal(res.statusCode, 400, `adFormat ${JSON.stringify(adFormat)}`);
        assert.ok(res.body.errors.some((e) => e.field === "adFormat"), JSON.stringify(adFormat));
    }
    for (const extra of [{ sbKeywordTargeting: [{ keyword: "mug", matchType: "constructor", bid: "1" }] },
        { negativeKeywords: [{ keyword: "cheap", matchType: "__proto__" }] }, { negativeKeywords: [{ keyword: "cheap", matchType: "toString" }] }]) {
        assert.equal((await env.run(request(extra))).statusCode, 400, JSON.stringify(extra));
    }
    assert.equal(env.account.calls.length, 0, "no Amazon call at all");
    assert.equal(env.model.docs.size, 0, "no operation record");
    assert.deepEqual(validateSBCreateRequest(request({ adFormat: "productCollection" }).body).request.format, "manualCollection", "the documented alias still works");
});

test("a record with a confirmed campaign ID but the step not marked complete (older record) is verified and completed, never recreated", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/adGroups"] = [async () => { throw httpError(400, { message: "bad" }); }];
    await env.run(request());
    const doc = env.record();
    doc.completedSteps = []; // as the pre-fix two-save adoption could leave it
    env.account.hide.add("campaigns");
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, env.account.sent("/sb/v4/campaigns")], [409, "not_found", 1]);
    env.account.hide.delete("campaigns");
    assert.equal((await env.run(request())).statusCode, 200);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
});

test("regression: a restart after any save of a confirmed campaign retry keeps the write pending; no create without a new confirmation", async () => {
    let boundaries = 0;
    for (let k = 1; k < 40; k++) {
        const env = setup();
        env.account.hooks["/sb/v4/campaigns"] = [async () => { throw timeout(); }]; // never reached Amazon
        const first = await env.run(request());
        const confirm = { resume: { confirmPendingWrite: first.body.pending.pendingWriteId } };
        env.crashAfterSaves(k);
        const retry = await env.run(request(confirm));
        if (env.crashes === 0) { assert.equal(retry.statusCode, 200, JSON.stringify(retry.body)); break; }
        boundaries++;
        assertRecordInvariant(env, `k=${k}`);
        const r = env.record();
        assert.ok(r.pendingWrite || r.completedSteps.includes("campaign"), `k=${k}: the campaign is neither pending nor complete after the restart`);
        env.clock.advance(LEASE_MS + 1);
        const before = env.account.sent("/sb/v4/campaigns");
        await env.run(request()); // no confirmation
        await env.run(request(confirm)); // the used confirmation
        assert.equal(env.account.sent("/sb/v4/campaigns"), before, `k=${k}: campaign sent without a new confirmation`);
        await finish(env, request());
        assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1], `k=${k}`);
    }
    assert.ok(boundaries >= 8, `crash points covered: ${boundaries}`);
});

// ---- round 7: one adoption validator, valid IDs, every sent field ----------------------------------------

const TARGETING_PATHS = ["/sb/keywords", "/sb/targets", "/sb/negativeKeywords", "/sb/negativeTargets"];
const targetingWrites = (env) => TARGETING_PATHS.reduce((n, p) => n + env.account.sent(p), 0);
const CROP = { top: 0, left: 0, width: 400, height: 400 };
// A Manual Collection ad as the v4 list returns it for request(), under env's confirmed ad group.
const listedAd = (env, { creative: c = {}, ...extra } = {}) => ({ adId: "9901", adGroupId: env.db.adGroups[0].adGroupId, campaignId: env.db.campaigns[0].campaignId,
    name: "Kitchen collection", state: "ENABLED", landingPage: { pageType: "PRODUCT_LIST" },
    creative: { type: "MANUAL_COLLECTION", brandName: "Acme", brandLogoAssetID: "amzn1.assetlibrary.asset1.logo", asins: [...ASINS], title: "Acme kitchen picks", ...c }, ...extra });
async function pendingManualCollection(extra = {}) {
    const env = setup();
    env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw timeout(); }]; // never reached Amazon
    const first = await env.run(request(extra));
    assert.deepEqual([first.statusCode, first.body.pending.step], [202, "ad"]);
    return env;
}

test("regression: a pending Manual Collection ad is not adopted from an ad with a different brand logo; no targeting is sent", async () => {
    const env = await pendingManualCollection();
    env.db.ads.push(listedAd(env, { creative: { brandLogoAssetID: "amzn1.assetlibrary.asset1.OTHER" } }));
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, res.body.pending.step, res.body.details.differs], [409, "conflict", "ad", ["creative.brandLogoAssetID"]]);
    assert.deepEqual([env.account.sent("/sb/v4/ads/manualCollection"), targetingWrites(env)], [1, 0]);
    assert.equal(res.body.confirmed.adId, undefined);
});

test("regression: a matching lookup record without a valid adId is never adopted; the ad stays pending and no targeting is sent", async () => {
    for (const adId of [undefined, null, "", "undefined", "abc", "12a", 0, -5, 1.5]) {
        const env = await pendingManualCollection();
        env.db.ads.push(listedAd(env, { adId }));
        const res = await env.run(request());
        assert.deepEqual([res.statusCode, res.body.outcome, res.body.pending?.step], [202, "pending", "ad"], `adId ${JSON.stringify(adId)}: ${JSON.stringify(res.body)}`);
        assert.ok(res.body.details.missingEvidence.includes("adId"), `adId ${JSON.stringify(adId)}`);
        assert.equal(res.body.confirmed.adId, undefined);
        assert.deepEqual([env.account.sent("/sb/v4/ads/manualCollection"), targetingWrites(env)], [1, 0], `adId ${JSON.stringify(adId)}`);
    }
});

test("the logo crop, when sent, must come back equal; a lookup without it keeps the ad pending", async () => {
    const withCrop = { creative: creative({ title: "Acme kitchen picks", brandLogoCrop: CROP }) };
    for (const [label, listed, status] of [
        ["different crop", { creative: { brandLogoCrop: { ...CROP, width: 300 } } }, 409],
        ["no crop in the lookup", {}, 202],
        ["same crop (numbers as strings)", { creative: { brandLogoCrop: { top: "0", left: "0", width: "400", height: "400" } } }, 200],
    ]) {
        const env = await pendingManualCollection(withCrop);
        env.db.ads.push(listedAd(env, listed));
        const res = await env.run(request(withCrop));
        assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(targetingWrites(env), status === 200 ? 3 : 0, label);
        assert.equal(env.account.sent("/sb/v4/ads/manualCollection"), 1, label);
    }
    // A crop Amazon returns that the request never sent is not evidence either way.
    const env = await pendingManualCollection();
    env.db.ads.push(listedAd(env, { creative: { brandLogoCrop: CROP } }));
    assert.equal((await env.run(request())).statusCode, 200);
});

test("fresh adoption uses the same validator: an existing same-name ad must match every sent field and carry a valid adId", async () => {
    for (const [label, listed, status] of [
        ["different logo", { creative: { brandLogoAssetID: "amzn1.assetlibrary.asset1.OTHER" } }, 409],
        ["different title", { creative: { title: "Other" } }, 409],
        ["Video ad", { creative: { type: "VIDEO" } }, 409],
        ["no adId", { adId: undefined }, 202],
        ["no logo in the lookup", { creative: { brandLogoAssetID: undefined } }, 202],
        ["full match", {}, 200],
    ]) {
        const env = setup();
        // The ad already exists in the confirmed ad group before this request's ad step (no write of ours pending).
        env.account.hooks["/sb/v4/adGroups"] = [async (req, apply) => { const r = await apply(); env.db.ads.push(listedAd(env, listed)); return r; }];
        const res = await env.run(request());
        assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(env.account.sent("/sb/v4/ads/manualCollection"), 0, `${label}: never created`);
        if (status !== 200) {
            assert.equal(targetingWrites(env), 0, label);
            assert.equal(res.body.pending, undefined, `${label}: nothing of ours is pending`);
            if (status === 202) assert.ok(res.body.details.missingEvidence.length, label);
        } else {
            assert.deepEqual([res.body.adId, res.body.reconciled], ["9901", ["ad"]]);
        }
    }
});

test("recovery compares every field the campaign and ad group bodies sent, and needs their IDs", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/campaigns"] = [async () => { throw timeout(); }];
    await env.run(request({ placements: { topOfSearch: "20" }, endDate: "20261231" }));
    const listed = { campaignId: "700", name: "Acme SB 1", budget: 25, budgetType: "DAILY", startDate: "2026-12-10", endDate: "2026-12-31", state: "ENABLED",
        bidding: { bidOptimization: false, bidAdjustmentsByPlacement: [{ percentage: 20, placement: "TOP_OF_SEARCH" }] } };
    for (const [label, candidate, status] of [
        ["different placement adjustment", { ...listed, bidding: { bidOptimization: false, bidAdjustmentsByPlacement: [{ percentage: 30, placement: "TOP_OF_SEARCH" }] } }, 409],
        ["different end date", { ...listed, endDate: "2027-01-31" }, 409],
        ["no campaignId", { ...listed, campaignId: undefined }, 202],
        ["no bidding in the lookup", { ...listed, bidding: undefined }, 202],
    ]) {
        env.db.campaigns.splice(0, env.db.campaigns.length, candidate);
        const res = await env.run(request({ placements: { topOfSearch: "20" }, endDate: "20261231" }));
        assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(env.account.sent("/sb/v4/adGroups"), 0, label);
    }
    env.db.campaigns.splice(0, env.db.campaigns.length, listed);
    const ok = await env.run(request({ placements: { topOfSearch: "20" }, endDate: "20261231" }));
    assert.deepEqual([ok.statusCode, ok.body.campaignId, env.account.sent("/sb/v4/campaigns")], [200, "700", 1]);
});

test("a create Amazon reports as successful with an invalid ID is pending, not adopted, and no targeting is sent", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => ({ status: 207, data: { ads: { success: [{ index: 0, adId: "undefined" }], error: [] } } })];
    const res = await env.run(request());
    assert.deepEqual([res.statusCode, res.body.outcome, res.body.pending.step, res.body.confirmed.adId, targetingWrites(env)], [202, "pending", "ad", undefined, 0]);
});

test("the sent-body comparison: sets for scalar lists, order-free objects, Amazon's extra fields ignored, ID-spelling variants read", () => {
    const { compareSent } = require("../../api-server/helpers/sbCreateBodies.helper");
    const sent = { name: "A", creative: { brandLogoAssetID: "L", asins: ["1", "2"], subpages: [{ asin: "1", url: "u" }, { asin: "2", url: "u" }] } };
    assert.deepEqual(compareSent(sent, { name: "A", extra: 1, creative: { brandLogoAssetId: "L", asins: ["2", "1"], subpages: [{ asin: "2", url: "u", pageTitle: "t" }, { asin: "1", url: "u" }] } }), { differs: [], missing: [] });
    assert.deepEqual(compareSent(sent, { name: "A", creative: { brandLogoAssetID: "L", asins: ["1"], subpages: [{ asin: "1", url: "u" }, { asin: "2", url: "v" }] } }).differs, ["creative.asins", "creative.subpages[1]"]);
    assert.deepEqual(compareSent(sent, { name: "A", creative: { asins: ["1", "2"], subpages: [{ asin: "1" }, { asin: "2", url: "u" }] } }).missing, ["creative.brandLogoAssetID", "creative.subpages[0].url"]);
});

// ---- round 8: IDs as exact text -------------------------------------------------------------------------

const BIG = "9007199254740993"; // 2^53 + 1: as a JavaScript number it becomes 9007199254740992
const BIG_NEIGHBOUR = "9007199254740992";
const ids = require("../../api-server/helpers/amazonId.helper");
const followOnWrites = (env) => ["/sb/v4/adGroups", "/sb/v4/ads/manualCollection", ...TARGETING_PATHS].reduce((n, p) => n + env.account.sent(p), 0);

// An operation whose ad group has ID 2^53+1 (sent by Amazon as a JSON string, as the v4 spec types it) and whose
// Manual Collection ad write is pending.
async function pendingAdUnderBigAdGroup() {
    const env = setup();
    env.account.hooks["/sb/v4/adGroups"] = [async (req, apply) => {
        await apply();
        env.db.adGroups[0].adGroupId = BIG;
        return { status: 207, raw: `{"adGroups":{"success":[{"index":0,"adGroupId":"${BIG}"}],"error":[]}}` };
    }];
    env.account.hooks["/sb/v4/ads/manualCollection"] = [async () => { throw timeout(); }];
    const first = await env.run(request());
    assert.deepEqual([first.statusCode, first.body.confirmed.adGroupId, first.body.pending.step], [202, BIG, "ad"]);
    return env;
}
const listedRaw = (env, adGroupIdLiteral, adIdLiteral = '"9901"') => `{"ads":[{"adId":${adIdLiteral},"adGroupId":${adGroupIdLiteral},"campaignId":"${env.db.campaigns[0].campaignId}","name":"Kitchen collection","state":"ENABLED","landingPage":{"pageType":"PRODUCT_LIST"},"creative":{"type":"MANUAL_COLLECTION","brandName":"Acme","brandLogoAssetID":"amzn1.assetlibrary.asset1.logo","asins":${JSON.stringify(ASINS)},"title":"Acme kitchen picks"}}]}`;

test("regression: an ad under the adjacent large ad group ID is never adopted; zero follow-on writes", async () => {
    for (const [label, answer, status] of [
        ["number literal 2^53 in the JSON (kept exact: another ad group)", (env) => ({ status: 200, raw: listedRaw(env, BIG_NEIGHBOUR) }), 409],
        ["string \"2^53\" (another ad group)", (env) => ({ status: 200, data: { ads: [listedAd(env, { adGroupId: BIG_NEIGHBOUR })] } }), 409],
        ["an already-rounded JavaScript number (not an ID)", (env) => ({ status: 200, data: { ads: [listedAd(env, { adGroupId: Number(BIG_NEIGHBOUR) })] } }), 202],
        ["the same ID as a JavaScript number, rounded (not an ID)", (env) => ({ status: 200, data: { ads: [listedAd(env, { adGroupId: Number(BIG) })] } }), 202],
    ]) {
        const env = await pendingAdUnderBigAdGroup();
        const writes = followOnWrites(env);
        env.account.hooks["/sb/v4/ads/list"] = [async () => answer(env)];
        const res = await env.run(request());
        assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.body)}`);
        assert.deepEqual([res.body.pending?.step, res.body.confirmed.adId], ["ad", undefined], label);
        if (status === 409) assert.deepEqual(res.body.details.differs, ["adGroupId"], label);
        else assert.ok(res.body.details.missingEvidence.includes("adGroupId"), label);
        assert.equal(followOnWrites(env), writes, `${label}: zero follow-on writes`);
    }
    // Control: the right ad group ID as a JSON number literal is kept exact and matches.
    const env = await pendingAdUnderBigAdGroup();
    env.account.hooks["/sb/v4/ads/list"] = [async () => ({ status: 200, raw: listedRaw(env, BIG) })];
    const ok = await env.run(request());
    assert.deepEqual([ok.statusCode, ok.body.adGroupId, ok.body.adId, ok.body.reconciled], [200, BIG, "9901", ["ad"]]);
});

test("regression: zero is not an ID in either form: lookups, parents and create results stay pending with zero follow-on writes", async () => {
    for (const adId of ["0", 0]) {
        const env = await pendingManualCollection();
        env.db.ads.push(listedAd(env, { adId }));
        const res = await env.run(request());
        assert.deepEqual([res.statusCode, res.body.outcome, res.body.confirmed.adId, targetingWrites(env)], [202, "pending", undefined, 0], `adId ${JSON.stringify(adId)}`);
        assert.ok(res.body.details.missingEvidence.includes("adId"));
    }
    for (const adGroupId of ["0", 0]) {
        const env = await pendingManualCollection();
        env.db.ads.push(listedAd(env, { adGroupId }));
        env.account.hooks["/sb/v4/ads/list"] = [async () => ({ status: 200, data: { ads: [listedAd(env, { adGroupId })] } })];
        const res = await env.run(request());
        assert.deepEqual([res.statusCode, targetingWrites(env)], [202, 0], `adGroupId ${JSON.stringify(adGroupId)}`);
        assert.ok(res.body.details.missingEvidence.includes("adGroupId"));
    }
    for (const [path, body, next] of [
        ["/sb/v4/campaigns", (v) => ({ campaigns: { success: [{ index: 0, campaignId: v }], error: [] } }), "/sb/v4/adGroups"],
        ["/sb/v4/adGroups", (v) => ({ adGroups: { success: [{ index: 0, adGroupId: v }], error: [] } }), "/sb/v4/ads/manualCollection"],
        ["/sb/v4/ads/manualCollection", (v) => ({ ads: { success: [{ index: 0, adId: v }], error: [] } }), "/sb/keywords"],
    ]) {
        for (const v of ["0", 0]) {
            const env = setup();
            env.account.hooks[path] = [async () => ({ status: 207, data: body(v) })];
            const res = await env.run(request());
            assert.deepEqual([res.statusCode, res.body.outcome, env.account.sent(next), targetingWrites(env)], [202, "pending", 0, 0], `${path} ${JSON.stringify(v)}`);
        }
    }
    for (const keywordId of ["0", 0]) {
        const env = setup();
        env.account.hooks["/sb/keywords"] = [async () => ({ status: 207, data: [{ keywordId, code: "SUCCESS" }] })];
        const res = await env.run(request());
        assert.deepEqual([res.statusCode, res.body.failedStep, env.account.sent("/sb/negativeKeywords")], [202, "targeting", 0], `keywordId ${JSON.stringify(keywordId)}`);
    }
});

test("int64 IDs in create responses keep their exact digits end to end; an unsafe number without source text is not an ID", async () => {
    const env = setup();
    env.account.hooks["/sb/v4/campaigns"] = [async (req, apply) => {
        await apply();
        env.db.campaigns[0].campaignId = BIG;
        return { status: 207, raw: `{"campaigns":{"success":[{"index":0,"campaignId":${BIG}}],"error":[]}}` }; // number literal
    }];
    env.account.hooks["/sb/keywords"] = [async (req, apply) => { await apply(); return { status: 207, raw: `[{"keywordId":${BIG},"code":"SUCCESS"}]` }; }];
    const res = await env.run(request());
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.campaignId, BIG);
    assert.equal(env.account.calls.find((c) => c.url.endsWith("/sb/v4/adGroups")).data.adGroups[0].campaignId, BIG, "the exact parent ID is sent on");
    assert.equal(env.record().items.find((i) => i.step === "targeting").id, BIG);
    // The same responses already parsed by a JSON.parse without source access: refused, not rounded.
    assert.deepEqual(recovery.confirmedId({ campaigns: { success: [{ index: 0, campaignId: Number(BIG) }] } }, "campaigns", "campaignId").ok, false);
    assert.deepEqual(recovery.parseItemResults("keywords", [{ keywordId: Number(BIG), code: "SUCCESS" }], 1)[0].status, "unconfirmed");
});

test("ID rules: exact positive decimal text, or a safe positive integer; compared as text", () => {
    for (const v of ["1", "123", BIG, "9".repeat(30), 1, Number.MAX_SAFE_INTEGER]) assert.ok(ids.isId(v), JSON.stringify(v));
    for (const v of ["0", 0, "00", "0123", "-1", -1, 1.5, "1.0", " 1", "1e3", "", "9".repeat(31), Number(BIG), 2 ** 53, NaN, Infinity, null, undefined, true, [1], {}]) {
        assert.equal(ids.isId(v), false, JSON.stringify(v) ?? String(v));
    }
    assert.ok(ids.sameId("123", 123) && !ids.sameId(BIG, Number(BIG)) && !ids.sameId(BIG, BIG_NEIGHBOUR) && !ids.sameId("0", 0));
    const parsed = ids.parseJsonExact(`{"a":${BIG},"b":12,"c":1.5,"d":"x","e":-${BIG}}`);
    assert.deepEqual(parsed, { a: BIG, b: 12, c: 1.5, d: "x", e: `-${BIG}` });
    assert.equal(ids.parseJsonExact("<html>bad gateway</html>"), "<html>bad gateway</html>");
    const { compareSent } = require("../../api-server/helpers/sbCreateBodies.helper");
    assert.deepEqual(compareSent({ adGroupId: BIG }, { adGroupId: Number(BIG_NEIGHBOUR) }), { differs: [], missing: ["adGroupId"] });
    assert.deepEqual(compareSent({ adGroupId: BIG }, { adGroupId: BIG_NEIGHBOUR }).differs, ["adGroupId"]);
    assert.deepEqual(compareSent({ adGroupId: "123" }, { adGroupId: 123 }), { differs: [], missing: [] });
    assert.deepEqual(compareSent({ campaignId: "123" }, { campaignId: "0123" }).missing, ["campaignId"]);
    assert.deepEqual(compareSent({ budget: BIG }, { budget: Number(BIG_NEIGHBOUR) }).differs, ["budget"], "non-ID numbers never round into a match");
    assert.deepEqual(compareSent({ budget: 25 }, { budget: "25.00" }), { differs: [], missing: [] });
});

test("the 207 ad parser itself counts only valid ad IDs as created", () => {
    for (const adId of ["0", 0, Number(BIG), "abc", "", null]) {
        const r = mc.parseManualCollectionResponse({ ads: { success: [{ index: 0, adId }], error: [] } }, 1);
        assert.deepEqual([r.ok, r.created.length, r.missing], [false, 0, [0]], JSON.stringify(adId));
    }
    const ok = mc.parseManualCollectionResponse({ ads: { success: [{ index: 0, adId: BIG }], error: [] } }, 1);
    assert.deepEqual([ok.ok, ok.created[0].adId], [true, BIG]);
});

// ---- live finding: manual placement bidding needs a placement adjustment ---------------------------------------

test("regression: a campaign without placement adjustments is refused before any Amazon write (Amazon rejects bidOptimization false without them)", async () => {
    const env = setup();
    for (const placements of [undefined, null, {}, { topOfSearch: "", restOfSearch: null }]) {
        const res = await env.run(request({ placements }));
        assert.equal(res.statusCode, 400, JSON.stringify(placements));
        assert.deepEqual(res.body.errors.map((e) => e.field), ["placements"], JSON.stringify(placements));
    }
    for (const [placements, fields] of [
        [{ topOfSearch: "-100" }, ["placements.topOfSearch"]],
        [{ topOfSearch: "10", restOfSearch: 901 }, ["placements.restOfSearch"]],
        [{ topOfSearch: "ten" }, ["placements.topOfSearch"]],
        [[25, 0], ["placements"]],
        ["25", ["placements"]],
    ]) {
        const res = await env.run(request({ placements }));
        assert.deepEqual([res.statusCode, res.body.errors.map((e) => e.field)], [400, fields], JSON.stringify(placements));
    }
    assert.deepEqual([env.account.calls.length, env.model.docs.size], [0, 0], "no Amazon call, no record");
});

test("placement adjustments are sent with manual bidding: either one, 0 included, and the -99/900 limits", async () => {
    for (const [placements, expected] of [
        [{ topOfSearch: "0" }, [{ percentage: 0, placement: "TOP_OF_SEARCH" }]],
        [{ restOfSearch: -99 }, [{ percentage: -99, placement: "OTHER" }]],
        [{ topOfSearch: "900", restOfSearch: "12.5" }, [{ percentage: 900, placement: "TOP_OF_SEARCH" }, { percentage: 12.5, placement: "OTHER" }]],
    ]) {
        const env = setup();
        const res = await env.run(request({ placements }));
        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.deepEqual(env.account.calls.find((c) => c.url.endsWith("/sb/v4/campaigns")).data.campaigns[0].bidding, { bidOptimization: false, bidAdjustmentsByPlacement: expected });
    }
});

test("the fake account refuses manual bidding without adjustments as the live API did, so no test path sends it unnoticed", async () => {
    const env = setup();
    const res = await env.account.axios({ url: "https://ads.example/sb/v4/campaigns", data: { campaigns: [{ name: "x", budget: 1, bidding: { bidOptimization: false } }] } });
    assert.equal(res.data.campaigns.error.length, 1);
    assert.equal(env.db.campaigns.length, 0);
});

// ---- live finding: Amazon reads placements back with zero-valued defaults --------------------------------------

const PLACEMENT_READBACK = require("../fixtures/sb/campaign-readback-placement-defaults.json");
// The request whose campaign the fixture is: topOfSearch 25, restOfSearch 0 (the default test request).
async function pendingCampaign(extra = {}) {
    const env = setup();
    env.account.hooks["/sb/v4/campaigns"] = [async () => { throw timeout(); }]; // the response is lost; the fixture stands for what Amazon created
    const first = await env.run(request(extra));
    assert.deepEqual([first.statusCode, first.body.pending.step], [202, "campaign"]);
    return env;
}
const readback = (mutate = (c) => c) => mutate(structuredClone(PLACEMENT_READBACK.campaigns[0]));

test("regression: a campaign read back with Amazon's zero-valued placement defaults (live shape) is adopted after a lost response", async () => {
    const env = await pendingCampaign();
    env.db.campaigns.push(readback());
    const res = await env.run(request());
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.campaignId, res.body.reconciled, env.account.sent("/sb/v4/campaigns")], ["89000000000001", ["campaign"], 1]);
    assert.deepEqual(env.counts(), [1, 1, 1, 1, 1, 1]);
});

test("placement adjustments are matched by placement: changed, missing, duplicated or unrequested nonzero values stop adoption with zero follow-on writes", async () => {
    const adj = (c) => c.bidding.bidAdjustmentsByPlacement;
    for (const [label, mutate, status] of [
        ["requested TOP_OF_SEARCH changed", (c) => { adj(c)[0].percentage = 30; return c; }, 409],
        ["requested OTHER changed from 0", (c) => { adj(c)[1].percentage = 5; return c; }, 409],
        ["requested OTHER missing", (c) => { c.bidding.bidAdjustmentsByPlacement = adj(c).filter((a) => a.placement !== "OTHER"); return c; }, 409],
        ["unrequested HOME nonzero", (c) => { adj(c)[3].percentage = 10; return c; }, 409],
        ["unrequested DETAIL_PAGE negative", (c) => { adj(c)[2].percentage = -10; return c; }, 409],
        ["a placement listed twice", (c) => { adj(c).push({ percentage: 25, placement: "TOP_OF_SEARCH" }); return c; }, 409],
        ["an entry without a percentage", (c) => { delete adj(c)[2].percentage; return c; }, 409],
        ["no bidding in the lookup", (c) => { delete c.bidding; return c; }, 202],
        ["adjustments in another order", (c) => { c.bidding.bidAdjustmentsByPlacement = [...adj(c)].reverse(); return c; }, 200],
        ["unrequested placements omitted", (c) => { c.bidding.bidAdjustmentsByPlacement = adj(c).slice(0, 2); return c; }, 200],
    ]) {
        const env = await pendingCampaign();
        env.db.campaigns.push(readback(mutate));
        const res = await env.run(request());
        assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(env.account.sent("/sb/v4/campaigns"), 1, label);
        if (status !== 200) {
            assert.equal(env.account.sent("/sb/v4/adGroups"), 0, `${label}: zero follow-on writes`);
            if (status === 409) assert.ok(res.body.details.differs.every((d) => d.startsWith("bidding.bidAdjustmentsByPlacement")), `${label}: ${res.body.details.differs}`);
        }
    }
});

test("one placement sent: Amazon's defaults for the other three (OTHER included) are accepted at 0 only", async () => {
    const zeros = (top) => (c) => { c.bidding.bidAdjustmentsByPlacement = [{ percentage: top, placement: "TOP_OF_SEARCH" }, { percentage: 0, placement: "OTHER" }, { percentage: 0, placement: "DETAIL_PAGE" }, { percentage: 0, placement: "HOME" }]; return c; };
    for (const [label, mutate, status] of [["defaults at 0", zeros(40), 200], ["OTHER at 15, not sent", (c) => { zeros(40)(c); c.bidding.bidAdjustmentsByPlacement[1].percentage = 15; return c; }, 409]]) {
        const env = await pendingCampaign({ placements: { topOfSearch: "40" } });
        env.db.campaigns.push(readback(mutate));
        const res = await env.run(request({ placements: { topOfSearch: "40" } }));
        assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.body)}`);
    }
});

test("the fake account reads placements back as the live API does, so every recovery test sees the defaults", async () => {
    const env = setup();
    await env.run(request({ placements: { topOfSearch: "40" } }));
    assert.deepEqual(env.db.campaigns[0].bidding.bidAdjustmentsByPlacement, [
        { percentage: 40, placement: "TOP_OF_SEARCH" }, { percentage: 0, placement: "OTHER" }, { percentage: 0, placement: "DETAIL_PAGE" }, { percentage: 0, placement: "HOME" }]);
});
