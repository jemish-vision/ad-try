const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withLegacySummaries } = require("../../api-server/helper/catalogItems");

test("2022-04-01 summaries keep the 2020-12-01 field names the UI reads", () => {
    const item = { asin: "B0TEST", summaries: [{ marketplaceId: "A1", brand: "Acme", itemName: "Mug",
        browseClassification: { displayName: "Mugs", classificationId: "123" }, color: "Red", size: "L", style: "Plain" }] };
    const [summary] = withLegacySummaries(item).summaries;
    assert.equal(summary.brandName, "Acme");
    assert.equal(summary.browseNode, "123");
    assert.deepEqual([summary.colorName, summary.sizeName, summary.styleName], ["Red", "L", "Plain"]);
    assert.equal(summary.brand, "Acme");
    assert.equal(summary.itemName, "Mug");
    assert.equal(item.summaries[0].brandName, undefined, "input is not mutated");
});

test("missing values are not invented and existing legacy values win", () => {
    const [summary] = withLegacySummaries({ summaries: [{ itemName: "No brand", brandName: "Old" , brand: "New" }] }).summaries;
    assert.equal(summary.brandName, "Old");
    assert.equal("browseNode" in summary, false);
    assert.equal("colorName" in summary, false);
    assert.deepEqual(withLegacySummaries({ asin: "X" }), { asin: "X" });
    assert.equal(withLegacySummaries(undefined), undefined);
});

// ---- both Catalog entry points in order.controller.js, Amazon mocked --------------------------

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadEntryPoints(amazon) {
    const source = fs.readFileSync(path.join(__dirname, "../../api-server/controllers/order.controller.js"), "utf8").replace(/\r\n/g, "\n");
    const slice = (from, to) => { const a = source.indexOf(from); const b = source.indexOf(to, a + 1); assert.ok(a > -1 && b > a, `${from} not found`); return source.slice(a, b); };
    const calls = [];
    const ctx = {
        exports: {}, JSON, Object, String, Number, Array, encodeURIComponent,
        withLegacySummaries,
        write_logs: () => {},
        require: () => { throw new Error("mock path must not run"); },
        profileSchema: { findOne: () => ({ lean: async () => ({ profileId: 1, configId: "cfg", marketplaceStringId: "ATVPDKIKX0DER" }) }) },
        marketPlaceConfigSchema: { findOne: () => ({ lean: async () => ({ endPoint: "https://sellingpartnerapi-na.amazon.com", marketPlaceId: "ATVPDKIKX0DER" }) }) },
        getSPAccessToken: async () => ({ spAccessToken: "sp-token" }),
        amazonAxios: async (req) => { calls.push(req); return amazon(req); },
    };
    vm.runInNewContext([slice("exports.checkASIN = async", "\nexports.checkASINFromDB"), slice("exports.productSearchOnAmazon = async", "\nexports.parseFields")].join("\n"), ctx);
    return { ...ctx.exports, calls };
}
const reply = () => { const res = { code: null, body: null }; res.status = (c) => { res.code = c; return res; }; res.send = (b) => { res.body = b; return res; }; return res; };
const summary = { marketplaceId: "ATVPDKIKX0DER", brand: "Acme", itemName: "Mug", browseClassification: { displayName: "Mugs", classificationId: "1055398" }, color: "Red" };

test("checkASIN calls Catalog 2022-04-01 for one item and returns the legacy summary aliases", async () => {
    const api = loadEntryPoints(async () => ({ status: 200, data: { asin: "B0TEST0001", summaries: [summary], attributes: { item_name: [{ value: "Mug", language_tag: "en_US" }] }, productTypes: [{ productType: "MUG" }] } }));
    const res = reply();
    await api.checkASIN({ body: { profileId: 1, asin: "B0TEST 0001" }, query: {}, headers: {} }, res);
    assert.equal(api.calls[0].url, "https://sellingpartnerapi-na.amazon.com/catalog/2022-04-01/items/B0TEST%200001?marketplaceIds=ATVPDKIKX0DER&includedData=attributes,summaries,productTypes");
    assert.equal(api.calls[0].headers["x-amz-access-token"], "sp-token");
    assert.deepEqual({ ...api.calls[0].meta }, { configId: "cfg", profileId: 1, sp: true });
    assert.equal(res.code, 200);
    const s = res.body.data.summaries[0];
    assert.deepEqual([s.brandName, s.browseNode, s.colorName, s.brand, s.itemName], ["Acme", "1055398", "Red", "Acme", "Mug"]);
    assert.equal(res.body.data.languageTag, "en_US");
});

test("productSearchOnAmazon searches 2022-04-01 by keyword and brand and aliases every item", async () => {
    const api = loadEntryPoints(async () => ({ status: 200, data: { items: [{ asin: "B0TEST0001", summaries: [summary] }, { asin: "B0TEST0002" }] } }));
    const res = reply();
    await api.productSearchOnAmazon({ body: { profileId: 1, keyword: "red mug", brand: "Acme & Co" }, query: {}, headers: {} }, res);
    assert.equal(api.calls[0].url, "https://sellingpartnerapi-na.amazon.com/catalog/2022-04-01/items?keywords=red%20mug&marketplaceIds=ATVPDKIKX0DER&includedData=images,summaries&brandNames=Acme%20%26%20Co");
    assert.equal(res.body.data.items[0].summaries[0].brandName, "Acme");
    assert.deepEqual({ ...res.body.data.items[1] }, { asin: "B0TEST0002" }, "an item without summaries is passed through, not filled in");
});

test("Catalog entry points report a failure instead of inventing a product", async () => {
    const thrown = loadEntryPoints(async () => { throw Object.assign(new Error("HTTP 404"), { response: { status: 404 } }); });
    const r1 = reply();
    await thrown.checkASIN({ body: { profileId: 1, asin: "B0MISSING0" }, query: {}, headers: {} }, r1);
    assert.deepEqual([r1.code, r1.body.isSuccess], [203, false]);
    const notOk = loadEntryPoints(async () => ({ status: 202, data: {} }));
    const r2 = reply();
    await notOk.productSearchOnAmazon({ body: { profileId: 1, keyword: "x" }, query: {}, headers: {} }, r2);
    assert.deepEqual([r2.code, r2.body.isSuccess, r2.body.data], [200, false, undefined]);
});
