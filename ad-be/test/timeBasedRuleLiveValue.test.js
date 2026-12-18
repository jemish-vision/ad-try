const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createTimeBasedRuleLiveReader } = require("../api-server/helpers/timeBasedRuleLiveValue");

const makeReader = (ruleSchema, request) => createTimeBasedRuleLiveReader({
  profile: { amazonUrl: "https://example.invalid/", profileId: 123, configId: "account" },
  accessToken: { adsClientId: "client", adsAccessToken: "token" },
  request,
  ruleSchema,
});

test("batches SP ID filters and extracts ordered values from the live response", async () => {
  const calls = [];
  const read = makeReader("TargetingRule", async (options) => {
    calls.push(options);
    return { data: { targetingClauses: [{ targetId: "4", bid: 0 }, { targetId: "3", bid: 1.25 }] } };
  });
  const results = await read.readBatch([
    { type: "SP", targetId: "T-3", changed: "bid" },
    { type: "SP", targetId: "T-4", changed: "bid" },
    { type: "SP", targetId: "T-5", changed: "bid" },
  ]);
  assert.deepEqual(results.map(({ value }) => value), [1.25, 0, null]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.invalid/sp/targets/list");
  assert.deepEqual(calls[0].data.targetIdFilter, { include: ["3", "4", "5"] });
  assert.equal(calls[0].headers["Amazon-Advertising-API-Scope"], 123);
});

test("uses the live campaign response for both placements and returns its bidding settings", async () => {
  let calls = 0;
  const read = makeReader("PlacementRule", async () => {
    calls += 1;
    return { data: { campaigns: [{
      campaignId: "7",
      bidding: { bidOptimization: true, bidAdjustmentsByPlacement: [{ placement: "TOP_OF_SEARCH", percentage: 25 }] },
    }] } };
  });
  const [top, rest] = await read.readBatch(["Top of Search", "Rest of Search"].map((placement) =>
    ({ type: "SB", campaignId: 7, placement, changed: "bidAdjustment" })));
  assert.equal(top.value, 25);
  assert.equal(rest.value, 0);
  assert.equal(rest.entity.bidding.bidOptimization, true);
  assert.equal(calls, 1);
});

test("Sponsored Brands product targets paginate a campaign-filtered live lookup", async () => {
  const calls = [];
  const read = makeReader("TargetingRule", async ({ data }) => {
    calls.push(data);
    return data.nextToken
      ? { data: { targets: [{ targetId: 15, state: "paused" }] } }
      : { data: { targets: [{ targetId: 7, state: "enabled" }], nextToken: "page-two" } };
  });
  assert.equal(await read({ type: "SB", campaignId: 23, targetId: "T-15", changed: "state" }), "paused");
  assert.deepEqual(calls[0].filters, [{ filterType: "CAMPAIGN_ID", values: ["23"] }]);
  assert.equal(calls[1].nextToken, "page-two");
});

test("Sponsored Display reads live budget and state through a campaign ID filter", async () => {
  const calls = [];
  const read = makeReader("BudgetRule", async (options) => {
    calls.push(options);
    return { data: [{ campaignId: 9, budget: 1200, state: "enabled" }] };
  });
  const results = await read.readBatch(["budget", "state"].map((changed) =>
    ({ type: "SD", campaignId: 9, changed })));
  assert.deepEqual(results.map(({ value }) => value), [1200, "enabled"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.campaignIdFilter, "9");
});

test("read failures and malformed responses fail closed while archived targets are superseded", async () => {
  const read = makeReader("TargetingRule", async ({ url }) => {
    if (url.endsWith("/sb/keywords/13")) throw new Error("Amazon unavailable");
    if (url.endsWith("/sb/keywords/14")) return { data: { keywordId: 14 } };
    return { data: { keywordId: 15, state: "archived", bid: 1.25 } };
  });
  const results = await read.readBatch([13, 14, 15].map((id) =>
    ({ type: "SB", targetId: `K-${id}`, changed: "bid" })));
  assert.match(results[0].reason.message, /Amazon unavailable/);
  assert.match(results[1].reason.message, /omitted the live value/);
  assert.equal(results[2].value, null);
});
