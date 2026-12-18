const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const moment = require("moment-timezone");
const { autoRevertExpiredTimeBasedRule, isExpiredAutoRevertRule } = require("../api-server/helpers/timeBasedRuleAutoRevert");

const time = (day) => new Date(`2026-12-${String(day).padStart(2, "0")}T12:00:00Z`);
const rule = { _id: "rule", configId: "config", profileId: 7, ruleType: "T", endDate: "2026-12-15", autoRevertOnEnd: true };

function row(id, attributes = {}) {
  return { ...rule, _id: id, ruleId: rule._id, ruleSchema: "TargetingRule", type: "SP", campaignId: 100,
    targetId: "K-123", adGroupId: 200, changed: "bid", oldValue: "1", newValue: "2", createdAt: time(1),
    isActive: true, isReverted: false, ...attributes };
}

function matches(record, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((criterion) => matches(record, criterion));
    if (expected?.$in) return expected.$in.includes(record[key]);
    if (expected?.$gte) return record[key] >= expected.$gte;
    if (expected?.$ne !== undefined) return record[key] !== expected.$ne;
    return record[key] === expected;
  });
}

function collection(records) {
  return {
    find(filter) {
      const found = records.filter((record) => matches(record, filter));
      return { select() { return this; }, sort() { found.sort((a, b) => a.createdAt - b.createdAt); return this; },
        lean: async () => found.map((record) => ({ ...record })) };
    },
    async updateMany(filter, update) {
      records.filter((record) => matches(record, filter)).forEach((record) => Object.assign(record, update.$set));
    },
  };
}

function fixture(rows, events = [], read = (change) => change.newValue, apply = (batch) => ({ succeeded: batch })) {
  const writes = [];
  const reads = [];
  const run = (overrides = {}) => autoRevertExpiredTimeBasedRule({
    rule, ruleSchema: rows[0]?.ruleSchema, currentDate: "2026-12-16", profile: { profileId: 7 },
    getAccessToken: async () => ({ adsAccessToken: "token" }),
    models: { changes: collection(rows), history: collection(events) },
    createLiveReader: () => async (change) => { reads.push(change); return read(change); },
    handlers: { SP: async (batch) => { writes.push(...batch); return apply(batch); } },
    ...overrides,
  });
  return { run, writes, reads };
}

const historyEvent = (attributes = {}) => ({ configId: "config", profileId: 7, changeLevel: 100, targetId: "123",
  type: "SP", changeType: "Update Targeting Bid", source: "MANUAL", oldValue: "2", newValue: "5", createdAt: time(2), ...attributes });

test("successful SP and SB placement writes log the rule attached to the applied change", async () => {
  const source = fs.readFileSync(require.resolve("../api-server/controllers/placement.controller"), "utf8");
  for (const [type, runner] of [["SP", "runSponsoredProductRule"], ["SB", "runSponsoredBrandRule"]]) {
    const start = source.indexOf("/** ---------------- Post Success Updates ---------------- */", source.indexOf(`const ${runner} =`));
    const end = source.indexOf("return !execution.beforeRequest", start);
    const history = [];
    const lifecycle = [];
    const appliedRule = { _id: `${type}-rule`, userId: "owner" };
    const sandbox = {
      campaignMap: { 12: { campaignId: 12, history: [{ rule: appliedRule, campaignId: 12, oldBid: 10, newBid: 15 }] } },
      successCampaignIds: new Set(["12"]), profile: { configId: "config", profileId: 7 }, execution: {},
      currentDate: "2026-12-18", currentTime: "05:30", cron_logs() {},
      recordRuleExecutionChange: async (entry) => lifecycle.push(entry),
      createBidHistory: async (...args) => history.push(args),
      placementSchema: { bulkWrite: async () => {} },
      sbPlacementSchema: { findOneAndUpdate: () => ({ lean: async () => null }) },
    };
    await vm.runInNewContext(`(async () => { ${source.slice(start, end)} })()`, sandbox);
    assert.equal(history.length, 1);
    assert.equal(history[0].at(-1), appliedRule._id);
    assert.equal(lifecycle[0].ruleId, appliedRule._id);
  }
});

test("the end date is inclusive and expiry requires a Time Based rule explicitly opted in", async () => {
  const { run, reads, writes } = fixture([row("1")]);
  assert.equal(isExpiredAutoRevertRule(rule, "2026-12-15"), false);
  assert.equal(isExpiredAutoRevertRule(rule, "2026-12-16"), true);
  await run({ currentDate: "2026-12-14" });
  await run({ currentDate: "2026-12-15" });
  await run({ rule: { ...rule, autoRevertOnEnd: false } });
  await run({ rule: { ...rule, ruleType: "N" } });
  assert.deepEqual([reads.length, writes.length], [0, 0]);
});

test("restores the first baseline across inactive lifecycle rows and closes all confirmed rows", async () => {
  const rows = [row("1", { isActive: false }), row("2", { oldValue: "2", newValue: "3", createdAt: time(4) })];
  const { run, writes } = fixture(rows, [historyEvent({ ruleId: rule._id, source: "RULE", newValue: "3", createdAt: time(5) })], () => 3);
  await run();
  await run();
  assert.deepEqual(writes.map(({ _id, oldValue, newValue }) => [_id, oldValue, newValue]), [["2", "1", "3"]]);
  assert.ok(rows.every((item) => item.isReverted && !item.isActive && item.closedAt));
});

test("skips another rule's intervening write even when this rule ran again afterward", async () => {
  const rows = [row("1", { isActive: false }), row("2", { createdAt: time(5), newValue: "3" }),
    row("3", { ruleId: "other", createdAt: time(3), newValue: "4", isActive: false })];
  const { run, writes, reads } = fixture(rows);
  await run();
  assert.deepEqual([reads.length, writes.length], [0, 0]);
  assert.equal(rows[1].autoRevertSuperseded, true);
  assert.equal(rows[1].isActive, false);
  assert.equal(rows[1].isReverted, false);
  assert.equal(rows[2].closedAt, undefined);
});

test("checks manual history and live values independently for each setting", async () => {
  const rows = [row("1"), row("2", { targetId: "K-124" }), row("3", { targetId: "K-125" }),
    row("4", { targetId: "K-124", changed: "state", oldValue: "PAUSED", newValue: "ENABLED" })];
  const { run, writes } = fixture(rows, [historyEvent()], (change) => ({ "2": 5, "3": "2.00", "4": "enabled" })[change._id]);
  await run();
  assert.deepEqual(writes.map((change) => change._id), ["3", "4"]);
  assert.deepEqual(rows.map((item) => item.isReverted), [false, false, true, true]);
  assert.ok(rows.every((item) => !item.isActive));
});

test("leaves unreadable or rejected settings pending and retries only outstanding settings", async () => {
  const rows = [row("1"), row("2", { targetId: "K-124" }), row("3", { targetId: "K-125" })];
  let firstAttempt = true;
  const { run, writes } = fixture(rows, [], (change) => {
    if (change._id === "2" && firstAttempt) throw new Error("live read unavailable");
    return change.newValue;
  }, (batch) => ({ succeeded: batch.filter((change) => change._id !== "3" || !firstAttempt) }));
  await assert.rejects(run(), /2 setting/);
  assert.deepEqual(rows.map((item) => item.isActive), [false, true, true]);
  firstAttempt = false;
  await run();
  assert.deepEqual(writes.map((change) => change._id), ["1", "3", "2", "3"]);
  assert.ok(rows.every((item) => item.isReverted && !item.isActive));
});

test("ignores earlier completed lifecycles and preserves separate placement settings", async () => {
  const placement = { ruleSchema: "PlacementRule", targetId: null, adGroupId: null, changed: "bidAdjustment", placement: "Top of Search" };
  const rows = [row("1", { ...placement, oldValue: "0", isActive: false, isReverted: true }),
    row("2", { ...placement, oldValue: "15", newValue: "25", createdAt: time(5) })];
  const { run, writes } = fixture(rows, [historyEvent({ targetId: null, createdAt: time(6), changeType: "Update Product Pages Placement Bid" })]);
  await run();
  assert.deepEqual(writes.map(({ oldValue }) => oldValue), ["15"]);
});

test("an Amazon update timestamp can reveal a later change with the same value", async () => {
  const rows = [row("1")];
  const { run, writes } = fixture(rows);
  await run({ createLiveReader: () => ({ readBatch: async () => [{ status: "fulfilled", value: 2,
    entity: { extendedData: { lastUpdateDateTime: time(5).toISOString() } } }] }) });
  assert.deepEqual(writes, []);
  assert.equal(rows[0].autoRevertSuperseded, true);
  assert.equal(rows[0].isActive, false);
});

for (const [ruleSchema, setting] of [
  ["TargetingRule", { changed: "bid" }],
  ["BudgetRule", { changed: "budget", targetId: null, adGroupId: null }],
  ["PlacementRule", { changed: "bidAdjustment", placement: "Top of Search", targetId: null, adGroupId: null }],
]) {
  test(`${ruleSchema} leaves a Console edit made after initial validation untouched`, async () => {
    const rows = [row("1", { ruleSchema, ...setting })];
    let liveValue = 2;
    let sent = false;
    const { run } = fixture(rows, [], () => liveValue);
    await run({ handlers: { SP: async (batch, rule, token, profile, { beforeRequest }) => {
      liveValue = 7;
      try {
        await beforeRequest();
      } catch {
        return { failed: batch };
      }
      sent = true;
      return { succeeded: batch };
    } } });
    assert.equal(sent, false);
    assert.equal(liveValue, 7);
    assert.equal(rows[0].autoRevertSuperseded, true);
    assert.equal(rows[0].isReverted, false);
  });
}

test("a new Console edit blocks an Amazon retry and an unreadable preflight stays pending", async () => {
  const rows = [row("1"), row("2", { targetId: "T-456" })];
  let liveValue = 2;
  const sent = [];
  let readProduct = 0;
  const { run } = fixture(rows, [], (change) => {
    if (change._id === "2" && ++readProduct > 1) throw new Error("Amazon unavailable");
    return change._id === "2" ? 2 : liveValue;
  });
  await assert.rejects(run({ handlers: { SP: async (batch, rule, token, profile, { beforeRequest }) => {
    try {
      await beforeRequest();
      sent.push(batch[0]._id);
      liveValue = 9;
      await beforeRequest();
      sent.push(batch[0]._id);
      return { succeeded: batch };
    } catch {
      return { failed: batch };
    }
  } } }), /1 setting/);
  assert.deepEqual(sent, ["1"]);
  assert.equal(rows[0].autoRevertSuperseded, true);
  assert.equal(rows[1].isActive, true);
});

test("a late sibling placement edit blocks a stale full bidding payload", async () => {
  const rows = [row("1", { ruleSchema: "PlacementRule", changed: "bidAdjustment", placement: "Top of Search" })];
  let sibling = 10;
  const { run } = fixture(rows);
  const createLiveReader = () => ({ readBatch: async () => [{ status: "fulfilled", value: 2,
    entity: { dynamicBidding: { placementBidding: [{ placement: "PLACEMENT_PRODUCT_PAGE", percentage: sibling }] } } }] });
  await assert.rejects(run({ createLiveReader, handlers: { SP: async (batch, rule, token, profile, { beforeRequest }) => {
    sibling = 20;
    await assert.rejects(beforeRequest, /could not be verified/);
    return { failed: batch };
  } } }), /1 setting/);
  assert.equal(rows[0].isActive, true);
  assert.equal(rows[0].isReverted, false);
});

test("all expiry restore endpoints pass the final guard to the Amazon request", async () => {
  for (const controller of ["targeting", "budgetRules", "placement"]) {
    const source = fs.readFileSync(require.resolve(`../api-server/controllers/${controller}.controller`), "utf8").replace(/\r\n/g, "\n");
    const adTypes = controller === "placement" ? ["SP", "SB"] : ["SP", "SB", "SD"];
    for (const adType of adTypes) {
      const method = `reverted${adType}RuleEffect`;
      const handlerSource = source.slice(source.indexOf(`const ${method} =`)).match(/^[\s\S]*?\n};?(?=\n|$)/)[0];
      const variants = controller === "targeting" ? [
        { changed: "bid", targetId: "T-1" }, { changed: "campaignState" }, { changed: "adGroupState" },
        ...(adType === "SD" ? [] : [{ changed: "bid", targetId: "K-1" }]),
      ] : [{ changed: controller === "placement" ? "bidAdjustment" : "budget" }];
      let guardedWrites = 0;
      const beforeRequest = () => { throw new Error("Console edit detected"); };
      const handler = vm.runInNewContext(`${handlerSource}\n${method}`, {
        moment, write_logs() {}, sanitizeRevertBid: Number, buildRevertedPlacementAdjustments: () => [],
        retryWithBackoff: (work) => work(),
        amazonAxios: async ({ meta }) => {
          assert.equal(meta.beforeRequest, beforeRequest);
          guardedWrites++;
          await meta.beforeRequest();
        },
      });
      for (const change of variants) {
        const result = await handler([row("1", { ...change, placement: "Top of Search",
          liveEntity: { dynamicBidding: {}, bidding: {} } })], rule, {},
        { amazonUrl: "https://mock.invalid", profileId: 7, timezone: "Asia/Kolkata" },
        { autoRevertOnEnd: true, beforeRequest });
        assert.equal(result.succeeded.length, 0);
        assert.equal(result.failed[0]?.reason, "Console edit detected");
      }
      assert.equal(guardedWrites, variants.length);
    }
  }
});

for (const [file, scheduler, model, schema] of [
  ["targeting", "executeTargetingRulesForProfile", "targetingRuleSchema", "TargetingRule"],
  ["budgetRules", "executeBudgetRulesForProfile", "budgetRulesSchema", "BudgetRule"],
  ["placement", "executePlacementRulesForProfile", "placementRulesSchema", "PlacementRule"],
]) {
  test(`${schema} scheduler dispatches expiry in profile time and continues past a failed restore`, async () => {
    const source = fs.readFileSync(require.resolve(`../api-server/controllers/${file}.controller`), "utf8");
    const start = source.indexOf(`exports.${scheduler} =`);
    const end = source.indexOf("\n};", start) + 3;
    const calls = [];
    const ruleQueries = [];
    const reference = { ...rule, startDate: "2026-12-01", times: [], days: [] };
    const sandbox = {
      exports: {}, global: {}, process: { env: { AUTOMATION_EXECUTION_MODE: "queue" } }, moment,
      cron_logs() {}, write_logs() {}, getAccessToken() {}, markRuleExecutedInSlotAndHour() {},
      revertedSPRuleEffect() {}, revertedSBRuleEffect() {}, revertedSDRuleEffect() {},
      isExpiredAutoRevertRule,
      async autoRevertExpiredTimeBasedRule({ rule: current, currentDate, ruleSchema }) {
        calls.push([current._id, currentDate, ruleSchema]);
        if (current._id === "failed") throw new Error("read unavailable");
      },
      [model]: { find: (query) => {
        ruleQueries.push(query);
        return { lean: async () => [{ ...reference, _id: "failed" }, reference,
          { ...reference, _id: "endsToday", endDate: "2026-12-16" }] };
      } },
      ruleRunHistorySchema: { find: () => ({ lean: async () => [] }) },
      cronJobHistorySchema: { findOneAndUpdate: () => ({ lean: async () => null }) },
    };
    vm.runInNewContext(source.slice(start, end), sandbox);
    await sandbox.exports[scheduler]({ configId: "config", profileId: 7, timezone: "Asia/Kolkata" }, new Date("2026-12-15T18:30:00Z"));
    assert.deepEqual(calls, [["failed", "2026-12-16", schema], ["rule", "2026-12-16", schema]]);
    assert.equal(ruleQueries[0].$or.some((branch) => branch.autoRevertOnEnd && branch.endDate.$lt === "2026-12-16"), true);
  });
}
