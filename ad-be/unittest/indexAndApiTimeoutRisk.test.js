const test = require("node:test");
const assert = require("node:assert/strict");
const {
  auditIndexesAndApiCrudHealth,
  auditApiLatencyAndTimeoutRisk,
} = require("../api-server/services/liveSyncAudit.service");

test("Scenario 2: Detects missing indexes, COLLSCAN query plans, and verifies GET/POST/PUT/DELETE CRUD health", async () => {
  const store = new Map();

  const db = {
    campaigns: {
      indexes: async () => [
        { name: "_id_", key: { _id: 1 } },
        { name: "profile_date_idx", key: { profileId: 1, reportDate: -1 } },
        { name: "campaignId_idx", key: { campaignId: 1 } },
      ],
      find: () => ({
        limit: () => ({
          explain: async () => ({
            queryPlanner: { winningPlan: { stage: "IXSCAN" } },
            executionStats: { totalDocsExamined: 12, totalKeysExamined: 12, executionTimeMillis: 2 },
          }),
        }),
      }),
    },
    targeting: {
      indexes: async () => [{ name: "_id_", key: { _id: 1 } }], // Missing profileId + reportDate index!
      find: () => ({
        limit: () => ({
          explain: async () => ({
            queryPlanner: { winningPlan: { stage: "COLLSCAN" } },
            executionStats: { totalDocsExamined: 25000, totalKeysExamined: 0, executionTimeMillis: 480 },
          }),
        }),
      }),
    },
    cronjobhistories: {
      indexes: async () => [
        { name: "_id_", key: { _id: 1 } },
        { name: "cronName_idx", key: { cronName: 1 } },
        { name: "historyDate_idx", key: { historyDate: 1 } },
      ],
      insertOne: async (doc) => {
        store.set(doc.cronName, { ...doc });
        return { acknowledged: true, insertedId: "probe_1" };
      },
      findOne: async (q) => store.get(q.cronName) || null,
      updateOne: async (q, u) => {
        const existing = store.get(q.cronName);
        if (existing && u.$set) Object.assign(existing, u.$set);
        return { acknowledged: true, modifiedCount: 1 };
      },
      deleteOne: async (q) => {
        store.delete(q.cronName);
        return { acknowledged: true, deletedCount: 1 };
      },
    },
  };

  const res = await auditIndexesAndApiCrudHealth({ db });

  // Should flag COLLSCAN on targeting (25,000 docs examined) as CRITICAL
  assert.equal(res.status, "CRITICAL");
  assert.ok(res.missingIndexes.some((m) => m.collection === "targeting"));
  assert.ok(res.criticalAlerts.some((a) => a.includes("COLLSCAN") && a.includes("targeting")));

  // CRUD health probe should pass all 4 methods (POST, GET, PUT, DELETE) and clean up after itself
  assert.equal(res.crudHealth.POST.ok, true);
  assert.equal(res.crudHealth.GET.ok, true);
  assert.equal(res.crudHealth.PUT.ok, true);
  assert.equal(res.crudHealth.DELETE.ok, true);
  assert.equal(store.size, 0);
});

test("Scenario 3: Detects slow DB operations and Maintenance Mode timeout risks", async () => {
  const db = {
    profiles: {
      findOne: async () => ({ profileId: 1001, isActive: true }),
    },
    campaigns: {
      find: () => ({
        limit: () => ({
          toArray: async () => [{ campaignId: 1 }],
        }),
      }),
    },
    admin: () => ({
      command: async () => ({
        inprog: [
          {
            opid: 9912,
            op: "update",
            ns: "AdvertiseIQ.targeting",
            secs_running: 45,
            waitingForLock: true,
            desc: "conn142",
          },
        ],
      }),
    }),
  };

  const res = await auditApiLatencyAndTimeoutRisk({ db });

  assert.equal(res.status, "CRITICAL_MAINTENANCE_RISK");
  assert.equal(res.maintenanceModeRisk, true);
  assert.equal(res.activeSlowDbOps.length, 1);
  assert.equal(res.lockedDbOpsCount, 1);
  assert.ok(res.criticalAlerts.some((a) => a.includes("45s")));
});
