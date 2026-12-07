const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildFeesBatch, matchFeesResults } = require("../../api-server/helpers/feesEstimateBatch.helper");

const root = path.join(__dirname, "../../api-server");
const savedModules = new Map();
const stub = (rel, exports) => {
    const file = require.resolve(path.join(root, rel));
    savedModules.set(file, require.cache[file]);
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const state = { cache: new Map(), calls: [], respond: null, logs: [] };
stub("helper/common", { getSPAccessToken: async () => ({ spAccessToken: "token" }), getProfile: async () => ({ configId: "c", profileId: 1, marketplaceStringId: "M1", currencyCode: "USD" }) });
stub("models/marketPlaceConfig.model", { findOne: () => ({ lean: async () => ({ endPoint: "https://sp.example", marketPlaceId: "M1" }) }) });
stub("models/productListing.model", {});
stub("services/redis.service", { getCacheWithLog: async (k) => state.cache.get(k) ?? null, setCacheWithLog: async (k, v) => { state.cache.set(k, v); } });
stub("helper/amazonAxios", async (options) => { state.calls.push(options); return state.respond(options); });
stub("helper/retryHelper", { retryWithBackoff: (fn) => fn() });
stub("../winston/utility/logger", { write_logs: (entry) => state.logs.push(entry) });
const controller = require.resolve("../../api-server/controllers/competitorComparison.controller");
const previousController = require.cache[controller];
delete require.cache[controller];
const { getFeesEstimate } = require(controller);
savedModules.set(controller, previousController);
for (const [file, previous] of savedModules) {
    if (previous) require.cache[file] = previous;
    else delete require.cache[file];
}

const fee = (amount) => ({ TotalFeesEstimate: { Amount: amount, CurrencyCode: "USD" }, FeeDetailList: [{ FeeType: "ReferralFee", FinalFee: { Amount: amount, CurrencyCode: "USD" } }] });
const answer = (request, status = "Success", amount = 1.5) => ({
    Status: status,
    FeesEstimateIdentifier: { SellerInputIdentifier: request.FeesEstimateRequest.Identifier, IdValue: request.IdValue },
    ...(status === "Success" ? { FeesEstimate: fee(amount) } : { Error: { Code: "InvalidParameterValue", Message: "Bad ASIN" } }),
});
async function call(items, extra = {}) {
    let body;
    const res = { status: () => res, send: (b) => { body = b; return res; } };
    await getFeesEstimate({ body: { configId: "c", profileId: 1, items, ...extra }, headers: {} }, res);
    return body;
}
beforeEach(() => { state.cache.clear(); state.calls.length = 0; state.logs.length = 0; });

test("one batch request for all cache misses; results keep input order and are matched by identifier", async () => {
    state.respond = ({ data }) => ({ data: [answer(data[1], "Success", 4), answer(data[0], "Success", 2)] }); // reversed on purpose
    const body = await call([{ asin: "B000000001", price: 10, isFba: true }, { asin: "bad", price: 5 }, { asin: "B000000002", price: 20 }]);
    assert.equal(state.calls.length, 1);
    assert.match(state.calls[0].url, /\/products\/fees\/v0\/feesEstimate$/);
    assert.deepEqual(state.calls[0].data.map((r) => [r.IdType, r.IdValue, r.FeesEstimateRequest.IsAmazonFulfilled]), [["ASIN", "B000000001", true], ["ASIN", "B000000002", false]]);
    assert.deepEqual(body.data.map((r) => [r.asin, r.fees?.total ?? null]), [["B000000001", 2], ["BAD", null], ["B000000002", 4]]);
    assert.equal(state.cache.size, 2);
});

test("a failed item is reported, not cached, and does not affect the others; cached items skip Amazon", async () => {
    state.respond = ({ data }) => ({ data: [answer(data[0], "ClientError"), answer(data[1], "Success", 3)] });
    const first = await call([{ asin: "B000000001", price: 10 }, { asin: "B000000002", price: 20 }]);
    assert.equal(first.data[0].fees, null);
    assert.equal(first.data[0].error, "Bad ASIN");
    assert.equal(first.data[1].fees.total, 3);
    assert.equal(state.cache.size, 1);

    state.calls.length = 0;
    state.respond = ({ data }) => ({ data: data.map((r) => answer(r, "Success", 7)) });
    const second = await call([{ asin: "B000000001", price: 10 }, { asin: "B000000002", price: 20 }]);
    assert.equal(state.calls[0].data.length, 1, "only the uncached item is requested");
    assert.deepEqual(second.data.map((r) => r.fees.total), [7, 3]);
});

test("a whole-batch failure or a missing answer marks each item failed without caching", async () => {
    state.respond = () => { throw Object.assign(new Error("throttled"), { response: { data: { errors: [{ message: "QuotaExceeded" }] } } }); };
    const failed = await call([{ asin: "B000000001", price: 10 }, { asin: "B000000002", price: 20 }]);
    assert.deepEqual(failed.data.map((r) => r.error), ["QuotaExceeded", "QuotaExceeded"]);
    assert.equal(state.cache.size, 0);

    state.respond = ({ data }) => ({ data: [answer(data[0])] });
    const partial = await call([{ asin: "B000000001", price: 10 }, { asin: "B000000002", price: 20 }]);
    assert.equal(partial.data[0].fees.total, 1.5);
    assert.equal(partial.data[1].fees, null);
    assert.match(partial.data[1].error, /no fee estimate/);
});

test("helpers: batch size limit and duplicate or unknown identifiers are ignored", () => {
    assert.throws(() => buildFeesBatch(Array.from({ length: 21 }, (_, i) => ({ key: String(i), asin: "A", price: 1, shipping: 0, isFba: false })), { marketplaceId: "M", currency: "USD" }));
    const entries = [{ key: "a" }];
    const ok = { Status: "Success", FeesEstimate: fee(1), FeesEstimateIdentifier: { SellerInputIdentifier: "a" } };
    const later = { Status: "ClientError", FeesEstimateIdentifier: { SellerInputIdentifier: "a" } };
    const stray = { Status: "Success", FeesEstimate: fee(9), FeesEstimateIdentifier: { SellerInputIdentifier: "zzz" } };
    const map = matchFeesResults(entries, [stray, ok, later]);
    assert.ok(map.get("a").result);
    assert.equal(map.size, 1);
    assert.match(matchFeesResults(entries, { errors: [] }).get("a").error, /no fee estimates/);
});

test("the same price in two currencies is estimated and cached separately", async () => {
    state.respond = ({ data }) => ({ data: data.map((r) => answer(r, "Success", r.FeesEstimateRequest.PriceToEstimateFees.ListingPrice.CurrencyCode === "EUR" ? 2 : 3)) });
    const usd = await call([{ asin: "B000000001", price: 10 }], { currency: "usd" });
    const eur = await call([{ asin: "B000000001", price: 10 }], { currency: "EUR" });
    assert.equal(state.calls.length, 2, "the EUR request is not served from the USD cache entry");
    assert.equal(state.calls[0].data[0].FeesEstimateRequest.PriceToEstimateFees.ListingPrice.CurrencyCode, "USD", "currency is normalized");
    assert.deepEqual([usd.data[0].fees.total, eur.data[0].fees.total], [3, 2]);
    assert.ok([...state.cache.keys()].some((k) => k.includes("_USD_")) && [...state.cache.keys()].some((k) => k.includes("_EUR_")));
});

test("a 429 from Amazon is reported per item and nothing is cached", async () => {
    state.respond = () => { throw Object.assign(new Error("Request failed with status code 429"), { response: { status: 429, data: { errors: [{ code: "QuotaExceeded", message: "You exceeded your quota" }] } } }); };
    const body = await call([{ asin: "B000000001", price: 10 }, { asin: "B000000002", price: 12 }]);
    assert.deepEqual(body.data.map((r) => [r.fees, r.error]), [[null, "You exceeded your quota"], [null, "You exceeded your quota"]]);
    assert.equal(state.cache.size, 0);
});
