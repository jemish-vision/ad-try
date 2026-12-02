/**
 * AdvertiseIQ Pre-Live Health Gate Runner
 *
 * Runs all 4 core infrastructure and business health checks prior to FTP deployment or live synchronization.
 *
 * Verdict Rules:
 * - NO-GO (Exit Code 1): Any check evaluates to 'CRITICAL'. Immediate alert emails are dispatched.
 * - GO WITH CAUTION (Exit Code 0): At least one 'WARN' but zero 'CRITICAL'.
 * - GO (Exit Code 0): All 4 checks evaluate to 'OK'.
 *
 * Usage:
 *   npm run health:prelive
 *   node monitoring/runPreLive.js
 */

require("dotenv").config();
const { checkReportHealth } = require("./checks/reportChecker");
const { checkQueueHealth } = require("./checks/queueWatcher");
const { checkWorkerHealth } = require("./checks/workerHealth");
const { checkRuleAudit } = require("./checks/ruleAudit");
const { checkAmsV2Health } = require("./checks/amsV2Health");
const { sendHealthAlert } = require("./alerts/emailAlert");

/**
 * Runs the aggregated pre-live health gate.
 *
 * @param {Object} params
 * @param {Object} [params.db] - MongoDB connection/database
 * @param {Object} [params.redisClient] - Redis client instance
 * @param {Object} [params.queues] - BullMQ queues map
 * @param {Object} [params.sqsClient] - AWS SQS client
 * @param {Array} [params.sqsQueues] - SQS queue list
 * @param {Function} [params.emailSender] - Email dispatch function
 * @param {boolean} [params.sendAlerts=true] - Whether to send emails on degradation
 * @param {Date} [params.now=new Date()] - Reference timestamp
 * @returns {Promise<{ verdict: 'GO'|'GO_WITH_CAUTION'|'NO_GO', exitCode: number, results: Array<Object>, summary: string }>}
 */
async function runPreLiveGate({
  db = null,
  redisClient = null,
  queues = {},
  sqsClient = null,
  sqsQueues = [],
  emailSender = null,
  sendAlerts = true,
  now = new Date(),
} = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);

  const results = [];

  // Run all 4 checks in parallel
  const [reportRes, queueRes, workerRes, ruleRes] = await Promise.all([
    checkReportHealth({ db, now: checkTime }),
    checkQueueHealth({ queues, sqsClient, sqsQueues, now: checkTime }),
    checkWorkerHealth({ redisClient, now: checkTime }),
    checkRuleAudit({ db, now: checkTime }),
  ]);

  results.push(reportRes, queueRes, workerRes, ruleRes);
  // AMS V2 pipeline, only when it is switched on (AMS_V2_ENABLED=true).
  if (process.env.AMS_V2_ENABLED === "true") results.push(await checkAmsV2Health({ db, now: checkTime }));

  const criticalIssues = results.filter((r) => r.status === "CRITICAL");
  const warnIssues = results.filter((r) => r.status === "WARN");

  let verdict = "GO";
  let exitCode = 0;

  if (criticalIssues.length > 0) {
    verdict = "NO_GO";
    exitCode = 1;
  } else if (warnIssues.length > 0) {
    verdict = "GO_WITH_CAUTION";
    exitCode = 0;
  }

  // Dispatch email alerts for any degraded checks if requested
  if (sendAlerts) {
    const degraded = results.filter((r) => r.status === "CRITICAL" || r.status === "WARN");
    for (const item of degraded) {
      try {
        await sendHealthAlert({
          checkResult: item,
          redisClient,
          emailSender,
        });
      } catch (err) {
        console.error(`[PreLiveGate] Failed to send alert email for ${item.name}:`, err.message);
      }
    }
  }

  const summary = verdict === "GO"
    ? "All pre-live health checks passed! System is ready for live operations."
    : verdict === "GO_WITH_CAUTION"
    ? `Passed with ${warnIssues.length} warning(s). Review before deployment.`
    : `Deployment gate FAILED: ${criticalIssues.length} CRITICAL issue(s) detected.`;

  return {
    verdict,
    exitCode,
    results,
    summary,
    timestamp: checkTime.toISOString(),
  };
}

// Standalone CLI execution
if (require.main === module) {
  (async () => {
    let mongoose = null;
    let redis = null;

    try {
      console.log("================================================================================");
      console.log("                       ADVERTISEIQ PRE-LIVE HEALTH GATE                         ");
      console.log(`                       Execution Time: ${new Date().toISOString()}              `);
      console.log("================================================================================");

      // Connect MongoDB if MONGO_URI is set
      let db = null;
      if (process.env.MONGO_URI) {
        mongoose = require("mongoose");
        await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
        db = mongoose.connection.db;
      }

      // Connect Redis if available
      try {
        const { createRedisClient } = require("../queue-service/config/bullmq.config");
        redis = createRedisClient("producer");
      } catch (_) {}

      // Get BullMQ queues if available
      let queues = {};
      try {
        const { getQueues } = require("../queue-service/queues/queues");
        queues = getQueues();
      } catch (_) {}

      const outcome = await runPreLiveGate({
        db,
        redisClient: redis,
        queues,
        sendAlerts: true,
      });

      console.log("\n--- HEALTH CHECK RESULTS ---");
      for (const res of outcome.results) {
        const tag = `[${res.status}]`.padEnd(12);
        const name = res.name.padEnd(16);
        console.log(`  ${tag} ${name} - ${res.summary}`);
      }

      console.log("\n--------------------------------------------------------------------------------");
      console.log(`FINAL VERDICT: [${outcome.verdict}] - ${outcome.summary}`);
      console.log("================================================================================\n");

      // Clean up connections
      if (redis && typeof redis.quit === "function") {
        await redis.quit().catch(() => {});
      }
      if (mongoose && typeof mongoose.disconnect === "function") {
        await mongoose.disconnect().catch(() => {});
      }

      process.exit(outcome.exitCode);
    } catch (err) {
      console.error("[PreLiveGate] Fatal error running pre-live gate:", err);
      if (mongoose) await mongoose.disconnect().catch(() => {});
      process.exit(1);
    }
  })();
}

module.exports = {
  runPreLiveGate,
};
