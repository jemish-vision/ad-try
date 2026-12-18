const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveBaselineBid,
  hasRuleExecutedInSlotOrHour,
  markRuleExecutedInSlotAndHour,
} = require("../api-server/helpers/ruleBaselineGuard.helper");
const { auditRuleExecutionAndBaseBidIntegrity } = require("../api-server/services/liveSyncAudit.service");

test("Scenario 4A: 6-to-12 +2% hourly rule preserves original basic bid ($1.00) across all hours and resets cleanly after 12:00", () => {
  const originalBasicBid = 1.00;
  let currentDbBid = originalBasicBid;
  let existingActive = null;

  // Simulate hours 6, 7, 8, 9, 10, 11 with +2% bid increase
  for (const hour of [6, 7, 8, 9, 10, 11]) {
    const base = resolveBaselineBid({
      existingActive,
      recentRevert: null,
      currentValue: currentDbBid,
      allowMultiTimeChanges: false,
      isHourly: true,
    });
    assert.equal(base, 1.00, `At hour ${hour}:00, baseline bid must remain 1.00`);

    const calculatedBid = Number((base * 1.02).toFixed(2));
    assert.equal(calculatedBid, 1.02);

    // First hour (06:00) creates the active modification record
    if (!existingActive) {
      existingActive = {
        oldValue: String(base),
        newValue: String(calculatedBid),
        isActive: true,
      };
    }
    currentDbBid = calculatedBid; // DB now has 1.02
  }

  // At 12:00: 0% slot runs to restore basic bid (1.00)
  const baseAt1200 = resolveBaselineBid({
    existingActive,
    recentRevert: null,
    currentValue: currentDbBid,
    allowMultiTimeChanges: false,
    isHourly: true,
  });
  assert.equal(baseAt1200, 1.00);
  const resetBidAt1200 = Number((baseAt1200 * (1 + 0 / 100)).toFixed(2));
  assert.equal(resetBidAt1200, 1.00);

  // 12:00 closes existingActive and writes revertRecord (oldValue: "1.02", newValue: "1.00", isReverted: true)
  existingActive = null;
  const recentRevertAt1200 = {
    oldValue: "1.02",
    newValue: "1.00",
    isActive: false,
    isReverted: true,
  };

  // Suppose at 12:03 a duplicate trigger fires BEFORE currentDbBid (still 1.02) finished syncing to 1.00!
  const baseAt1203 = resolveBaselineBid({
    existingActive: null,
    recentRevert: recentRevertAt1200,
    currentValue: 1.02, // stale un-synced +2% bid in DB
    allowMultiTimeChanges: false,
    isHourly: true,
  });

  // Must still resolve to 1.00 (the true basic bid), NEVER 1.02!
  assert.equal(baseAt1203, 1.00);
});

test("Scenario 4B: Same-hour slot guard blocks a second execution at 12:03 after running at 12:00", () => {
  const executedMap = new Map();
  const ruleId = "6720a0000000000000000099";

  // Initially not executed for hour 12
  assert.equal(hasRuleExecutedInSlotOrHour(executedMap, ruleId, "12:00", true), false);

  // Rule runs at 12:00
  markRuleExecutedInSlotAndHour(executedMap, ruleId, "12:00");

  // Check at 12:00 and at 12:03 within the same hour
  assert.equal(hasRuleExecutedInSlotOrHour(executedMap, ruleId, "12:00", true), true);
  assert.equal(hasRuleExecutedInSlotOrHour(executedMap, ruleId, "12:03", true), true);
  assert.equal(hasRuleExecutedInSlotOrHour(executedMap, ruleId, "12:15", true), true);

  // Next hour (13:00) is allowed to run
  assert.equal(hasRuleExecutedInSlotOrHour(executedMap, ruleId, "13:00", true), false);
});

test("Scenario 4C: Audit detects 12:00 & 12:03 duplicate same-hour rule runs and base bid overwrites", async () => {
  const now = new Date("2026-11-04T12:30:00.000Z");

  const db = {
    rulerunhistories: {
      find: () => ({
        toArray: async () => [
          {
            ruleId: "rule_hourly_1",
            ruleSchema: "TargetingRule",
            profileId: 5001,
            ruleDate: "2026-11-04",
            ruleTime: "12:00",
            isRun: true,
          },
          {
            ruleId: "rule_hourly_1",
            ruleSchema: "TargetingRule",
            profileId: 5001,
            ruleDate: "2026-11-04",
            ruleTime: "12:03",
            isRun: true,
          },
        ],
      }),
    },
    affectedcampaignbyrules: {
      find: () => ({
        toArray: async () => [
          {
            ruleId: "rule_hourly_1",
            ruleSchema: "TargetingRule",
            profileId: 5001,
            campaignId: 9001,
            targetId: "K-111",
            ruleDate: "2026-11-04",
            ruleTime: "06:00 AM",
            oldValue: "1.00",
            newValue: "1.02",
            isActive: false,
            isReverted: false,
            createdAt: new Date("2026-11-04T06:00:00.000Z"),
          },
          {
            ruleId: "rule_hourly_1",
            ruleSchema: "TargetingRule",
            profileId: 5001,
            campaignId: 9001,
            targetId: "K-111",
            ruleDate: "2026-11-04",
            ruleTime: "12:00 PM",
            oldValue: "1.02",
            newValue: "1.00",
            isActive: false,
            isReverted: true,
            createdAt: new Date("2026-11-04T12:00:00.000Z"),
          },
          {
            ruleId: "rule_hourly_1",
            ruleSchema: "TargetingRule",
            profileId: 5001,
            campaignId: 9001,
            targetId: "K-111",
            ruleDate: "2026-11-04",
            ruleTime: "12:03 PM",
            oldValue: "1.02",
            newValue: "1.02",
            isActive: true,
            isReverted: false,
            createdAt: new Date("2026-11-04T12:03:00.000Z"),
          },
        ],
      }),
    },
  };

  const profileMap = new Map([[5001, "Apex US"]]);
  const res = await auditRuleExecutionAndBaseBidIntegrity({
    db,
    profileMap,
    options: { now },
  });

  assert.equal(res.status, "CRITICAL");
  assert.equal(res.duplicateSameHourRuns.length, 1);
  assert.deepEqual(res.duplicateSameHourRuns[0].timesExecuted, ["12:00", "12:03"]);
  assert.equal(res.baseBidCorruptions.length, 1);
  assert.equal(res.baseBidCorruptions[0].expectedBaseBid, 1.00);
  assert.equal(res.baseBidCorruptions[0].corruptedBaseBid, 1.02);
});
