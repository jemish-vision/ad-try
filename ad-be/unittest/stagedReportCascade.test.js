const test = require("node:test");
const assert = require("node:assert/strict");
const { auditReportStagedCascades } = require("../api-server/services/liveSyncAudit.service");

function createMockDb(reports = []) {
  return {
    reports: {
      find: () => ({
        toArray: async () => reports,
      }),
    },
  };
}

test("Scenario 1A: Detects a single report stuck in STAGED for > 20 minutes as CRITICAL", async () => {
  const now = new Date("2026-11-04T10:00:00.000Z");
  const twentyFiveMinsAgo = new Date(now.getTime() - 25 * 60 * 1000);

  const db = createMockDb([
    {
      _id: "rep_1",
      reportId: "amzn-rep-101",
      profileId: 1001,
      reportName: "CAMPAIGNS",
      adProduct: "SPONSORED_PRODUCTS",
      status: "STAGED",
      startDate: "2026-11-03",
      endDate: "2026-11-03",
      importRunId: "run-101",
      verifiedRows: 0,
      createdAt: twentyFiveMinsAgo,
      updatedAt: twentyFiveMinsAgo,
    },
  ]);

  const profileMap = new Map([[1001, "US Store"]]);
  const res = await auditReportStagedCascades({
    db,
    profileMap,
    options: { now, stagedThresholdMinutes: 20 },
  });

  assert.equal(res.status, "CRITICAL");
  assert.equal(res.stuckStagedOverThreshold.length, 1);
  assert.equal(res.stuckStagedOverThreshold[0].reportId, "amzn-rep-101");
  assert.equal(res.stuckStagedOverThreshold[0].ageMinutes, 25);
  assert.ok(res.criticalAlerts.some((a) => a.includes("amzn-rep-101") && a.includes("25m")));
});

test("Scenario 1B: Fresh STAGED report (< 20 minutes old) is WARNING (draining), not CRITICAL", async () => {
  const now = new Date("2026-11-04T10:00:00.000Z");
  const fiveMinsAgo = new Date(now.getTime() - 5 * 60 * 1000);

  const db = createMockDb([
    {
      _id: "rep_fresh",
      reportId: "amzn-rep-fresh",
      profileId: 1001,
      reportName: "CAMPAIGNS",
      adProduct: "SPONSORED_PRODUCTS",
      status: "STAGED",
      startDate: "2026-11-03",
      endDate: "2026-11-03",
      importRunId: "run-fresh",
      verifiedRows: 0,
      createdAt: fiveMinsAgo,
      updatedAt: fiveMinsAgo,
    },
  ]);

  const res = await auditReportStagedCascades({
    db,
    options: { now, stagedThresholdMinutes: 20 },
  });

  assert.equal(res.status, "WARNING");
  assert.equal(res.stuckStagedOverThreshold.length, 0);
  assert.equal(res.cascadingStagedChains.length, 0);
  assert.equal(res.criticalAlerts.length, 0);
});

test("Scenario 1C: Detects Cascading Staged Pile-up (1st report stuck in STAGED during live deploy -> 2nd cron report also stuck in STAGED)", async () => {
  const now = new Date("2026-11-04T10:00:00.000Z");
  const firstReportTime = new Date(now.getTime() - 40 * 60 * 1000); // 40m ago during live deploy
  const secondReportTime = new Date(now.getTime() - 10 * 60 * 1000); // 10m ago next cron run

  const db = createMockDb([
    {
      _id: "rep_first",
      reportId: "amzn-rep-1st-stuck",
      profileId: 2002,
      reportName: "CAMPAIGNS",
      adProduct: "SPONSORED_PRODUCTS",
      status: "STAGED",
      startDate: "2026-11-03",
      endDate: "2026-11-03",
      importRunId: "run-1st",
      verifiedRows: 0,
      createdAt: firstReportTime,
      updatedAt: firstReportTime,
    },
    {
      _id: "rep_second",
      reportId: "amzn-rep-2nd-blocked",
      profileId: 2002,
      reportName: "CAMPAIGNS",
      adProduct: "SPONSORED_PRODUCTS",
      status: "STAGED",
      startDate: "2026-11-03",
      endDate: "2026-11-03",
      importRunId: "run-2nd",
      verifiedRows: 0,
      createdAt: secondReportTime,
      updatedAt: secondReportTime,
    },
  ]);

  const profileMap = new Map([[2002, "UK Brand Store"]]);
  const res = await auditReportStagedCascades({
    db,
    profileMap,
    options: { now, stagedThresholdMinutes: 20 },
  });

  assert.equal(res.status, "CRITICAL");
  assert.equal(res.cascadingStagedChains.length, 1);

  const cascade = res.cascadingStagedChains[0];
  assert.equal(cascade.profileId, 2002);
  assert.equal(cascade.stagedChainLength, 2);
  assert.equal(cascade.firstStuckReport.reportId, "amzn-rep-1st-stuck");
  assert.equal(cascade.subsequentBlockedReports[0].reportId, "amzn-rep-2nd-blocked");
  assert.ok(res.criticalAlerts.some((a) => a.includes("Report Cascade Stuck") && a.includes("amzn-rep-1st-stuck")));
});
