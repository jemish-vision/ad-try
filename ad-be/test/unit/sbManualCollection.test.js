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

// ---- SB v3 targeting responses, per item (the controller flow is in sbCreateWorkflow.test.js) ----------

const recovery = require("../../api-server/helpers/sbCreationRecovery.helper");

test("item parsing never reads an unrecognised response as success", () => {
    const p = recovery.parseItemResults;
    assert.deepEqual(p("keywords", { keywords: [{ keywordId: 1, code: "SUCCESS" }] }, 2).map((r) => r.status), ["unconfirmed", "unconfirmed"], "the shape the old code read");
    assert.deepEqual(p("keywords", [{ code: "SUCCESS" }, { keywordId: 5, code: "SUCCESS", errors: [{ KeywordError: { message: "x" } }] }], 2).map((r) => r.status), ["unconfirmed", "failed"]);
    assert.deepEqual(p("negativeKeywords", { keywordId: 3, code: "SUCCESS" }, 1), [{ status: "succeeded", id: "3" }]);
    assert.deepEqual(p("targets", { createTargetSuccessResults: [{ targetRequestIndex: 5, targetId: 1 }, { targetRequestIndex: 0 }] }, 1).map((r) => r.status), ["unconfirmed"]);
    assert.deepEqual(p("negativeTargets", {}, 1).map((r) => r.status), ["unconfirmed"]);
});
