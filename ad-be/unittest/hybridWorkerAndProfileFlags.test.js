const test = require("node:test");
const assert = require("node:assert/strict");
const {
  auditHybridWorkerAndRedisHealth,
  executeLiveSyncAudit,
} = require("../api-server/services/liveSyncAudit.service");
const {
  isMigratedTask,
  shouldLegacyExecute,
} = require("../shared/automationMode");
const { resolveMigratedSchedule } = require("../queue-service/scheduler/scheduleRegistry");

test("Scenario 5A: Verifies hybrid worker task separation (queue-service BullMQ vs worker-fast.js)", () => {
  const prevMode = process.env.AUTOMATION_EXECUTION_MODE;
  try {
    process.env.AUTOMATION_EXECUTION_MODE = "queue";

    // Heavy rule & report sync tasks must route to BullMQ queue-service (legacy skips them)
    assert.equal(isMigratedTask("TargetingRuleSchedules"), true);
    assert.equal(isMigratedTask("BudgetRuleSchedules"), true);
    assert.equal(isMigratedTask("PlacementRuleSchedules"), true);
    assert.equal(isMigratedTask("DaypartingRuleSchedules"), true);
    assert.equal(shouldLegacyExecute("TargetingRuleSchedules"), false);
    assert.equal(shouldLegacyExecute("BiWeeklyReport"), false);
    for (const name of ["Amazon Vendor Catalog & BSR Sync", "Amazon Vendor Purchase Orders Sync", "Sync Vendor Inventory"]) {
      assert.equal(resolveMigratedSchedule(name)?.family, "sp-api");
      assert.equal(shouldLegacyExecute(name), false);
    }

    // Fast lightweight crons must stay in worker-service/worker-fast.js
    assert.equal(isMigratedTask("CampaignMonitor"), false);
    assert.equal(isMigratedTask("RulesUpdate"), false);
    assert.equal(isMigratedTask("MaxBidSetting"), false);
    assert.equal(isMigratedTask("RecommendationSnapshot"), false);
    assert.equal(shouldLegacyExecute("CampaignMonitor"), true);
  } finally {
    if (prevMode === undefined) delete process.env.AUTOMATION_EXECUTION_MODE;
    else process.env.AUTOMATION_EXECUTION_MODE = prevMode;
  }
});

test("Scenario 5B: Detects worker mode conflict (AUTOMATION_EXECUTION_MODE=legacy while BullMQ is active) and stuck Redis import_lock", async () => {
  const prevMode = process.env.AUTOMATION_EXECUTION_MODE;
  try {
    process.env.AUTOMATION_EXECUTION_MODE = "legacy";

    const mockRedis = {
      ping: async () => "PONG",
      info: async () => "used_memory_human:42.50M\r\nmaxmemory_policy:noeviction\r\n",
      keys: async (pattern) => {
        if (pattern === "profileLease:*") return ["profileLease:1001"];
        if (pattern === "import_lock:*") return ["import_lock:cfg1_1001_campaign"];
        return [];
      },
      ttl: async () => -1, // Stuck lock with no TTL!
    };

    const mockQueues = {
      rulesQueue: {
        getJobCounts: async () => ({ waiting: 2, active: 1, completed: 50, failed: 0, delayed: 0 }),
        getWorkersCount: async () => 2,
      },
    };

    const res = await auditHybridWorkerAndRedisHealth({
      db: {},
      redisClient: mockRedis,
      queues: mockQueues,
    });

    assert.equal(res.status, "CRITICAL");
    assert.equal(res.doubleRunModeConflict, true);
    assert.equal(res.redis.stuckImportLocks.length, 1);
    assert.ok(res.criticalAlerts.some((a) => a.includes("Worker Mode Conflict")));
    assert.ok(res.criticalAlerts.some((a) => a.includes("Redis Stuck Import Lock")));
  } finally {
    if (prevMode === undefined) delete process.env.AUTOMATION_EXECUTION_MODE;
    else process.env.AUTOMATION_EXECUTION_MODE = prevMode;
  }
});

test("Scenario 5C: Profile sync audit strictly requires isActive: true and respects Ads/Seller sync flags", async () => {
  const now = new Date("2026-11-04T10:00:00.000Z");

  const db = {
    profiles: {
      find: () => ({
        toArray: async () => [
          { profileId: 10, name: "Active Ads Profile", isActive: true, isAdsSyncEnabled: true, isSpSyncEnabled: false },
          { profileId: 20, name: "Inactive Profile", isActive: false, isAdsSyncEnabled: true, isSpSyncEnabled: true },
          { profileId: 30, name: "Both Flags Off Profile", isActive: true, isAdsSyncEnabled: false, isSpSyncEnabled: false },
        ],
      }),
    },
    campaigns: {
      find: ({ profileId }) => ({
        toArray: async () => (profileId === 10 ? [{ campaignId: 1, spend: 25, sales: 100 }] : []),
      }),
      countDocuments: async () => 1,
    },
  };

  const res = await executeLiveSyncAudit({
    db,
    options: { now, includeIndexAndLatencyProbes: false },
  });

  assert.equal(res.summary.activeProfiles, 1);
  assert.equal(res.profiles.length, 1);
  assert.equal(res.profiles[0].profileId, 10);
  assert.equal(res.profiles[0].syncStatus, "HEALTHY");
});
