const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const moment = require("moment-timezone");
const customHourly = require("../api-server/helpers/customHourlySchedule");
const {
  validateCustomHourlySchedule, findCustomHourlySlot, isHourlyIntervalDue,
  isBaselineWindow, restoreCustomHourlyChanges,
} = customHourly;

const slot = (startTime, endTime, values = {}) => ({ startTime, endTime, enabled: true, ...values });
const rule = {
  configId: "config", profileId: 123, _id: "rule", days: ["Tuesday"],
  hourlyConfig: { slotType: "CUSTOM", slots: [
    slot("00:30", "01:00", { value: 4 }),
    slot("01:00", "01:30", { value: 5 }),
    slot("23:30", "24:00", { value: 3 }),
  ] },
};
const kolkata = (time) => moment.tz(time, "Asia/Kolkata");

test("custom schedules accept adjacency, gaps, and midnight end while rejecting overlap and malformed input", () => {
  assert.equal(validateCustomHourlySchedule(rule.hourlyConfig), "");
  assert.equal(validateCustomHourlySchedule({ slotType: "1_HOUR", slots: [slot("23:00", "00:00")] }), "");
  for (const slots of [
    [slot("00:30", "01:30"), slot("01:00", "02:00")],
    [slot("00:30", "01:30"), slot("00:30", "01:30")],
    [slot("00:30", "02:00"), slot("01:00", "01:30")],
    [slot("23:00", "00:00")], [slot("01:00", "01:00")], [slot("01:15", "02:00")],
    [slot("24:00", "24:00")], [slot("", "02:00")], [], [slot("01:00", "02:00", { enabled: false })],
  ]) assert.ok(validateCustomHourlySchedule({ slotType: "CUSTOM", slots }), JSON.stringify(slots));
});

test("slot selection follows local half-open boundaries and stops at the date and weekday limits", () => {
  for (const [dayAndTime, expected] of [
    ["2026-12-15T00:29:59", undefined], ["2026-12-15T00:30", 4],
    ["2026-12-15T01:00", 5], ["2026-12-15T01:30", undefined],
    ["2026-12-15T23:59", 3], ["2026-12-16T00:00", undefined],
  ]) assert.equal(findCustomHourlySlot(rule, kolkata(dayAndTime))?.value, expected);
  assert.equal(findCustomHourlySlot(rule, moment("2026-12-14T19:00:00Z").tz("Asia/Kolkata"))?.value, 4);
  assert.equal(findCustomHourlySlot({ ...rule, ruleType: "T", startDate: "2026-12-01", endDate: "2026-12-14" }, kolkata("2026-12-15T00:30")), undefined);
});

test("interval schedules use the last completed day, allowing multiple windows on the next eligible day", async () => {
  const intervalRule = { ...rule, days: ["Every 10 Days"] };
  const history = { findOne: (query) => {
    assert.equal(query.isRun, true);
    assert.deepEqual(query.ruleDate, { $lt: "2026-12-15" });
    return { sort: () => ({ lean: async () => ({ ruleDate: "2026-12-05" }) }) };
  } };
  for (const time of ["00:30", "01:00"]) {
    const now = kolkata(`2026-12-15T${time}`);
    const due = await isHourlyIntervalDue(intervalRule, now, history, "TargetingRule");
    assert.equal(due, true);
    assert.ok(findCustomHourlySlot(intervalRule, now, due));
  }
});

test("zero adjustment windows use restoration for numeric actions while status windows stay active", () => {
  const zero = slot("00:30", "01:30", { value: 0, bidPercentage: 10 });
  assert.equal(isBaselineWindow({ actionType: { actionName: "SetBid", actionValueType: "Number" } }, zero), true);
  assert.equal(isBaselineWindow({ actionType: { actionName: "Increase", actionValueType: "Percentage" } }, zero), false);
  assert.equal(isBaselineWindow({ actionType: { actionName: "Paused" } }, zero), false);
});

test("restoration uses scoped originals and closes only confirmed records after a partial response", async () => {
  const sp = { _id: "sp-history", type: "SP", oldValue: "3.59", newValue: "5.00" };
  const sb = { _id: "sb-history", type: "SB", oldValue: "2.00", newValue: "4.00" };
  let closed;
  await assert.rejects(restoreCustomHourlyChanges({
    rule, ruleSchema: "TargetingRule", profile: { timezone: "Asia/Kolkata" },
    currentSlot: { date: "2026-12-15", startTime: "01:00" },
    model: {
      find(query) {
        assert.deepEqual(query, {
          configId: "config", profileId: 123, ruleId: "rule", ruleSchema: "TargetingRule",
          isActive: true, isReverted: { $ne: true },
          $nor: [{ ruleDate: "2026-12-15", ruleTime: "01:00" }],
        });
        return { lean: async () => [sp, sb] };
      },
      async updateMany(query, update) {
        assert.deepEqual(query._id, { $in: [sp._id] });
        closed = update.$set.isActive === false;
      },
    },
    getAccessToken: async () => ({ adsAccessToken: "mock" }),
    handlers: {
      SP: async (rows) => {
        assert.equal(rows[0].oldValue, "3.59");
        return { succeeded: rows };
      },
      SB: async (rows) => ({ failed: rows }),
    },
  }), /could not be restored/);
  assert.equal(closed, true);
});

test("placement scheduler applies the active window, restores in a gap and skips stale work", async () => {
  const source = fs.readFileSync(require.resolve("../api-server/controllers/placement.controller"), "utf8");
  const execute = source.slice(source.indexOf("exports.executePlacementRulesForProfile ="), source.indexOf("exports.CronPlacementRule ="));
  const placementRule = {
    ...rule, isHourlyBid: true, actionType: [{ placement: "Top of Search", actionName: "Set Bid" }],
    hourlyConfig: { slotType: "CUSTOM", slots: [
      slot("09:30", "10:00", { actions: [{ placement: "Top of Search", actionName: "Set Bid", actionValue: 25 }] }),
    ] },
  };
  const profile = { configId: rule.configId, profileId: rule.profileId, timezone: "Asia/Kolkata" };
  const calls = [];
  let clock = new Date("2026-12-15T04:00:00Z");
  const sandbox = {
    ...customHourly, exports: {}, process: { env: { AUTOMATION_EXECUTION_MODE: "queue" } }, global: {},
    moment: (...args) => args.length ? moment(...args) : moment(clock),
    placementRulesSchema: { find: () => ({ lean: async () => [placementRule] }) },
    ruleRunHistorySchema: { find: () => ({ lean: async () => [] }) },
    affectedCampaignByRuleSchema: {},
    restoreCustomHourlyChanges: async ({ currentSlot }) => calls.push(["restore", currentSlot?.startTime]),
    revertedSPRuleEffect() {}, revertedSBRuleEffect() {}, cron_logs() {},
    getAccessToken: async () => ({ adsAccessToken: "mock" }),
    runWithRuleSlot: async (identity, apply) => {
      assert.equal(identity.scheduledTime, "09:30");
      await apply({ assertActive: async () => {} });
      return { skipped: false };
    },
    runSponsoredProductRule: async (rules, _credentials, _profile, _date, _time, _data, _manual, execution) => {
      await execution.beforeRequest();
      calls.push(["apply", rules[0].rule.actionType[0].actionValue]);
      return true;
    },
    runSponsoredBrandRule: async () => true,
  };
  vm.runInNewContext(execute, sandbox);
  await sandbox.exports.executePlacementRulesForProfile(profile, clock);
  const oldOccurrence = clock;
  clock = new Date("2026-12-15T04:30:00Z");
  await sandbox.exports.executePlacementRulesForProfile(profile, oldOccurrence);
  await sandbox.exports.executePlacementRulesForProfile(profile, clock);
  assert.deepEqual(calls, [["restore", "09:30"], ["apply", 25], ["restore", undefined]]);
});
