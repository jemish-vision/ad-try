#!/usr/bin/env node
/**
 * ============================================================================
 * AdvertiseIQ Pre-Live & Post-Live Full System Diagnostic CLI
 * Location: Node-AdvertiseIQ/unittest/live-health-audit.js
 * Command : npm run audit:live
 * ============================================================================
 *
 * Inspects and reports on all 5 critical production scenarios:
 *  1. Report Schema & 20-Minute Staged Cascade Check (Report #1 stuck in STAGED
 *     > 20m blocking Report #2 in STAGED -> 0 rows inserted in DB)
 *  2. Database Index Integrity, Query Plans (IXSCAN vs COLLSCAN) & API CRUD
 *     (GET / POST / PUT / DELETE) Health
 *  3. API Latency / Timeout & Maintenance Mode Risk (Pre-Live & Post-Live slow
 *     queries + active MongoDB currentOp lock detection)
 *  4. Hourly / Dayparting Rule Execution (6-to-12 +2% bid), 12:00 & 12:03
 *     Double-Run Detection & Base Bid Integrity
 *  5. Hybrid Worker Architecture (`queue-service` BullMQ + `worker-fast.js`)
 *     & Redis Lock / Stream Health
 */

require("dotenv").config();
const mongoose = require("mongoose");
const { createRedisClient } = require("../queue-service/config/bullmq.config");
const { getQueues, closeQueues } = require("../queue-service/queues/queues");
const { executeLiveSyncAudit } = require("../api-server/services/liveSyncAudit.service");

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
};

function badge(status) {
  const s = String(status || "").toUpperCase();
  if (["HEALTHY", "OK", "CLEAR", "FAST", "IXSCAN", "COMPLETED", "SUCCESS", "PASS"].includes(s)) {
    return `${C.green}${C.bold}[${s}]${C.reset}`;
  }
  if (["WARNING", "STALE", "DRAINING", "SYNCING", "MODERATE", "SLOW_WARN", "PENDING"].includes(s)) {
    return `${C.yellow}${C.bold}[${s}]${C.reset}`;
  }
  return `${C.red}${C.bold}[${s}]${C.reset}`;
}

function sectionHeader(num, title) {
  console.log(`\n${C.cyan}${C.bold}================================================================================${C.reset}`);
  console.log(`${C.cyan}${C.bold}  [${num}] ${title}${C.reset}`);
  console.log(`${C.cyan}${C.bold}================================================================================${C.reset}`);
}

async function runLiveHealthAudit() {
  const startedAt = Date.now();
  console.log(`\n${C.magenta}${C.bold}╔══════════════════════════════════════════════════════════════════════════════╗${C.reset}`);
  console.log(`${C.magenta}${C.bold}║     ADVERTISE-IQ PRE-LIVE / POST-LIVE SYSTEM HEALTH & DIAGNOSTIC AUDIT       ║${C.reset}`);
  console.log(`${C.magenta}${C.bold}╚══════════════════════════════════════════════════════════════════════════════╝${C.reset}`);
  console.log(`${C.dim}Executed At: ${new Date().toISOString()} | Environment: ${process.env.NODE_ENV || "development"}${C.reset}`);

  let redisClient = null;
  const queues = {};

  try {
    // 1. Connect MongoDB
    const mongoUrl = process.env.MONGO_URI || process.env.MONGO_DB_URL || process.env.MONGODB_URI;
    if (!mongoUrl) {
      throw new Error("MONGO_DB_URL is missing in .env");
    }
    await mongoose.connect(mongoUrl, {
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 8000,
    });
    const db = mongoose.connection.db;
    console.log(`${C.green}✔ Connected to MongoDB (${db.databaseName})${C.reset}`);

    try {
      redisClient = createRedisClient("producer");
      redisClient.on("error", () => {});
      await redisClient.ping();
      console.log(`${C.green}✔ Connected to Redis${C.reset}`);
      Object.assign(queues, getQueues());
    } catch (redisErr) {
      console.log(`${C.yellow}⚠ Redis connection warning: ${redisErr.message}${C.reset}`);
    }

    // 3. Execute Comprehensive Audit
    const report = await executeLiveSyncAudit({
      db,
      redisClient,
      queues,
      options: {
        stagedThresholdMinutes: 20,
        includeIndexAndLatencyProbes: true,
      },
    });

    // =========================================================================
    // SECTION 1: REPORT SCHEMA, 20-MINUTE STAGED CASCADE & PROFILE SYNC CHECK
    // =========================================================================
    sectionHeader(1, "REPORT SCHEMA, 20-MIN STAGED CASCADE & ACTIVE PROFILE SYNC");
    const sr = report.stagedReportAudit || {};
    console.log(
      `  Report Staging Status : ${badge(sr.status || "HEALTHY")} ` +
      `(Recent Reports: ${sr.totalRecentReports || 0} | Completed: ${sr.completedCount || 0} | ` +
      `Staged: ${sr.stagedCount || 0} | Pending: ${sr.pendingCount || 0} | Failed: ${sr.failedCount || 0})`
    );
    console.log(
      `  20-Min Staged Check   : ${(sr.stuckStagedOverThreshold || []).length === 0 ? `${C.green}0 reports stuck in STAGED > 20m${C.reset}` : `${C.red}${sr.stuckStagedOverThreshold.length} report(s) stuck in STAGED > 20m!${C.reset}`}`
    );
    console.log(
      `  Cascading Pile-ups    : ${(sr.cascadingStagedChains || []).length === 0 ? `${C.green}0 cascading STAGED chains detected${C.reset}` : `${C.red}${sr.cascadingStagedChains.length} cascading STAGED pile-up(s) detected!${C.reset}`}`
    );
    console.log(
      `  Redis Staging Buffer  : ${badge(report.redisBuffer?.status || "CLEAR")} ` +
      `(Active Manifests: ${report.summary?.stagedBatchesInRedis || 0}, Stalled Runs: ${(report.redisBuffer?.stalledRuns || []).length})`
    );

    if ((sr.stuckStagedOverThreshold || []).length > 0) {
      console.log(`\n  ${C.red}${C.bold}Stuck Reports in STAGED (> ${sr.stagedThresholdMinutes} minutes):${C.reset}`);
      console.table(
        sr.stuckStagedOverThreshold.map((r) => ({
          Profile: `${r.profileName} (${r.profileId})`,
          Report: r.reportName,
          ReportID: r.reportId,
          Status: r.status,
          AgeMin: `${r.ageMinutes}m`,
          Dates: `${r.startDate}..${r.endDate}`,
          VerifiedRows: r.verifiedRows,
          RedisManifest: r.redisManifestState,
        }))
      );
    }

    if ((sr.cascadingStagedChains || []).length > 0) {
      console.log(`\n  ${C.red}${C.bold}Cascading Staged Report Chains (1st Report Blocked 2nd Report):${C.reset}`);
      for (const c of sr.cascadingStagedChains) {
        console.log(`    ${C.red}✖ [${c.profileName} (${c.profileId})] ${c.reportName}: ${c.reason}${C.reset}`);
      }
    }

    console.log(
      `\n  Active Profiles (${report.summary.activeProfiles} with isActive=true & Ads/Seller Sync ON) — ` +
      `Synced: ${C.green}${report.summary.syncedProfiles}${C.reset} | ` +
      `Stale: ${C.yellow}${report.summary.staleProfiles}${C.reset} | ` +
      `Missing Data: ${C.red}${report.summary.missingDataProfiles}${C.reset} | ` +
      `Error: ${C.red}${report.summary.errorProfiles}${C.reset}`
    );
    if (report.profiles.length > 0) {
      console.table(
        report.profiles.map((p) => ({
          ProfileID: p.profileId,
          Name: (p.name || "").slice(0, 24),
          Flags: `Ads:${p.isAdsSyncEnabled ? "ON" : "OFF"} | Seller:${p.isSpSyncEnabled ? "ON" : "OFF"}`,
          Status: p.syncStatus,
          SP_Yest: p.schemaRecords.campaignsYesterday,
          Target_Yest: p.schemaRecords.targetingYesterday,
          Orders_Yest: p.sellerRecords?.ordersYesterday ?? 0,
          Spend_Yest: p.schemaRecords.totalSpendYesterday,
        }))
      );
    }

    // =========================================================================
    // SECTION 2: DATABASE INDEXES, QUERY PLANS & API CRUD (GET/POST/PUT/DELETE)
    // =========================================================================
    sectionHeader(2, "DATABASE INDEXES, QUERY PLANS (IXSCAN) & API CRUD (GET/POST/PUT/DELETE)");
    const idx = report.indexAndCrudAudit || {};
    const crud = idx.crudHealth || {};
    console.log(
      `  Index & Plan Status   : ${badge(idx.status || "HEALTHY")} ` +
      `(Collections Checked: ${idx.collectionsChecked || 0}, Total Live Indexes: ${idx.totalIndexesFound || 0})`
    );
    console.log(
      `  CRUD Operations Probe : ` +
      `GET ${badge(crud.GET?.ok ? "OK" : "FAIL")} (${crud.GET?.latencyMs ?? 0}ms) | ` +
      `POST ${badge(crud.POST?.ok ? "OK" : "FAIL")} (${crud.POST?.latencyMs ?? 0}ms) | ` +
      `PUT ${badge(crud.PUT?.ok ? "OK" : "FAIL")} (${crud.PUT?.latencyMs ?? 0}ms) | ` +
      `DELETE ${badge(crud.DELETE?.ok ? "OK" : "FAIL")} (${crud.DELETE?.latencyMs ?? 0}ms)`
    );

    if ((idx.queryPlans || []).length > 0) {
      console.table(
        idx.queryPlans.map((qp) => ({
          Query: qp.name,
          Collection: qp.collection,
          PlanStage: qp.stage,
          KeysExamined: qp.keysExamined,
          DocsExamined: qp.docsExamined,
          ExecTimeMs: `${qp.executionTimeMs}ms`,
        }))
      );
    }

    // =========================================================================
    // SECTION 3: API LATENCY, TIMEOUT & MAINTENANCE MODE RISK (PRE/POST LIVE)
    // =========================================================================
    sectionHeader(3, "ALL API MODULES, LATENCY / TIMEOUT & MAINTENANCE MODE RISK (PRE-LIVE & POST-LIVE)");
    const lat = report.apiLatencyAudit || {};
    const rms = lat.routeModulesSummary || {};
    const mCounts = rms.methods || {};
    console.log(
      `  API Timeout Risk      : ${badge(lat.status || "HEALTHY")} ` +
      `| Maintenance Mode Risk: ${lat.maintenanceModeRisk ? `${C.red}${C.bold}YES (CRITICAL)${C.reset}` : `${C.green}${C.bold}NO (SAFE)${C.reset}`}`
    );
    console.log(
      `  API Route Modules     : ${C.green}${C.bold}${rms.totalModulesMounted || 0} Modules Mounted${C.reset} | ` +
      `${C.bold}${rms.totalRoutesVerified || 0} Total API Routes Verified${C.reset} ` +
      `(GET: ${mCounts.GET || 0} | POST: ${mCounts.POST || 0} | PUT: ${mCounts.PUT || 0} | DELETE: ${mCounts.DELETE || 0} | PATCH: ${mCounts.PATCH || 0})`
    );
    console.log(
      `  Live DB API Probes    : ${(lat.endpoints || []).length} Endpoint Pipelines Benchmarked | ` +
      `Active Slow DB Ops: ${(lat.activeSlowDbOps || []).length} (>= 5s) | Waiting For Lock: ${lat.lockedDbOpsCount || 0}`
    );

    if ((lat.endpoints || []).length > 0) {
      console.table(
        lat.endpoints.map((ep) => ({
          Endpoint: ep.endpoint,
          Method: ep.method,
          Collection: ep.collection,
          LatencyMs: `${ep.latencyMs}ms`,
          Rows: ep.rowsReturned,
          Status: ep.status,
        }))
      );
    }

    // =========================================================================
    // SECTION 4: HOURLY / DAYPARTING RULES (6-TO-12 +2% BID) & DOUBLE-RUN CHECK
    // =========================================================================
    sectionHeader(4, "HOURLY RULES (6-TO-12 +2% BID), 12:00/12:03 DOUBLE-RUN & BASE BID AUDIT");
    const rl = report.ruleExecutionAudit || {};
    console.log(
      `  Rule Execution Status : ${badge(rl.status || "HEALTHY")} ` +
      `(Active Hourly/Dayparting Rules: ${rl.activeHourlyRulesCount || 0}, Recent Runs Audited: ${rl.totalRuleRunsChecked || 0})`
    );
    console.log(
      `  Same-Hour Double Runs : ${(rl.duplicateSameHourRuns || []).length === 0 ? `${C.green}0 duplicate same-hour runs (no 12:00 & 12:03 double triggers)${C.reset}` : `${C.red}${rl.duplicateSameHourRuns.length} duplicate same-hour rule run(s) detected!${C.reset}`}`
    );
    console.log(
      `  Base Bid Integrity    : ${(rl.baseBidCorruptions || []).length === 0 ? `${C.green}100% intact (all base bids preserved across hourly slots)${C.reset}` : `${C.red}${rl.baseBidCorruptions.length} base bid overwrite(s) detected!${C.reset}`}`
    );
    console.log(
      `  Stuck Running Rules   : ${(rl.stuckRunningRules || []).length === 0 ? `${C.green}0 rules stuck in isRunning=true${C.reset}` : `${C.yellow}${rl.stuckRunningRules.length} rule(s) with isRunning=true > 20m${C.reset}`}`
    );

    if ((rl.duplicateSameHourRuns || []).length > 0) {
      console.table(rl.duplicateSameHourRuns);
    }
    if ((rl.baseBidCorruptions || []).length > 0) {
      console.table(rl.baseBidCorruptions);
    }

    // =========================================================================
    // SECTION 5: HYBRID WORKER ARCHITECTURE (queue-service + worker-fast.js)
    // =========================================================================
    sectionHeader(5, "HYBRID WORKER ARCHITECTURE (queue-service BullMQ + worker-fast.js) & REDIS");
    const hw = report.hybridWorkerAudit || {};
    console.log(
      `  Worker Health Status  : ${badge(hw.status || "HEALTHY")} ` +
      `| AUTOMATION_EXECUTION_MODE: ${C.bold}${hw.automationExecutionMode}${C.reset}`
    );
    console.log(
      `  Task Split            : ${hw.migratedBullmqTasksCount} heavy/report/rule tasks -> queue-service (BullMQ) | ` +
      `${(hw.workerFastTasks || []).length} lightweight crons -> worker-service/worker-fast.js`
    );
    console.log(
      `  Redis Health          : ${hw.redis?.connected ? `${C.green}CONNECTED${C.reset}` : `${C.red}DISCONNECTED${C.reset}`} ` +
      `(Ping: ${hw.redis?.pingLatencyMs ?? "-"}ms | Memory: ${hw.redis?.usedMemoryHuman || "N/A"} | ` +
      `Policy: ${hw.redis?.maxmemoryPolicy || "N/A"} | Active Profile Leases: ${hw.redis?.activeProfileLeases || 0} | ` +
      `Stuck Import Locks: ${(hw.redis?.stuckImportLocks || []).length})`
    );

    const qRows = Object.entries(hw.bullmqQueues || {}).map(([qName, q]) => ({
      Queue: qName,
      WorkersConnected: q.workersCount ?? "N/A",
      Active: q.active || 0,
      Waiting: q.waiting || 0,
      Delayed: q.delayed || 0,
      Completed: q.completed || 0,
      Failed: q.failed || 0,
    }));
    if (qRows.length > 0) {
      console.table(qRows);
    }

    // =========================================================================
    // FINAL EXECUTIVE VERDICT
    // =========================================================================
    sectionHeader(6, "FINAL PRE-LIVE / POST-LIVE EXECUTIVE VERDICT");
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

    if (report.criticalAlerts.length === 0) {
      console.log(`  ${C.green}${C.bold}✔ ALL CRITICAL CHECKS PASSED (${elapsedSec}s) — SAFE FOR LIVE / PRODUCTION HEALTHY${C.reset}`);
    } else {
      console.log(`  ${C.red}${C.bold}✖ ${report.criticalAlerts.length} CRITICAL ALERT(S) DETECTED (${elapsedSec}s):${C.reset}`);
      for (const alert of report.criticalAlerts) {
        console.log(`    ${C.red}• ${alert}${C.reset}`);
      }
    }

    if (report.warnings.length > 0) {
      console.log(`\n  ${C.yellow}${C.bold}⚠ ${report.warnings.length} Warning(s):${C.reset}`);
      for (const warn of report.warnings.slice(0, 12)) {
        console.log(`    ${C.yellow}• ${warn}${C.reset}`);
      }
      if (report.warnings.length > 12) {
        console.log(`    ${C.dim}...and ${report.warnings.length - 12} more warnings${C.reset}`);
      }
    }
    console.log("");
  } catch (err) {
    console.error(`\n${C.red}${C.bold}✖ Fatal error during live health audit: ${err.message}${C.reset}`);
    process.exitCode = 1;
  } finally {
    try {
      await closeQueues();
    } catch (_) {}
    if (redisClient) {
      try {
        await redisClient.quit();
      } catch (_) {}
    }
    try {
      await mongoose.disconnect();
    } catch (_) {}
    process.exit(process.exitCode || 0);
  }
}

if (require.main === module) {
  runLiveHealthAudit();
}

module.exports = { runLiveHealthAudit };
