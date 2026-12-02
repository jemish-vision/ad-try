/**
 * AdvertiseIQ Daily Health & Performance Monitor
 *
 * Runs daily morning audit:
 * 1. Executes all 4 core checks (reports, queues, workers, rules).
 * 2. Runs data continuity check (yesterday vs day-before spend/sales drops).
 * 3. Compiles and dispatches a comprehensive Daily Executive Digest email.
 *
 * Usage:
 *   npm run health:daily
 *   node monitoring/runDaily.js
 */

require("dotenv").config();
const os = require("os");
const { checkReportHealth } = require("./checks/reportChecker");
const { checkQueueHealth } = require("./checks/queueWatcher");
const { checkWorkerHealth } = require("./checks/workerHealth");
const { checkRuleAudit } = require("./checks/ruleAudit");
const { checkDataContinuity } = require("./checks/dataContinuity");
const { checkAmsV2Health } = require("./checks/amsV2Health");

function buildDailyDigestHtml({ verdict, results, timestamp, environment }) {
  const isOk = verdict === "GO";
  const headerColor = isOk ? "#2e7d32" : (verdict === "GO_WITH_CAUTION" ? "#f57c00" : "#d32f2f");
  const verdictBadge = isOk ? "SYSTEM HEALTHY" : (verdict === "GO_WITH_CAUTION" ? "WARNINGS DETECTED" : "CRITICAL ATTENTION REQUIRED");

  const rows = results.map((r) => {
    const badgeColor = r.status === "OK" ? "#2e7d32" : (r.status === "WARN" ? "#f57c00" : "#d32f2f");
    return `
      <tr style="border-bottom:1px solid #e0e0e0;">
        <td style="padding:10px 14px; font-weight:bold;">${r.name}</td>
        <td style="padding:10px 14px; color:${badgeColor}; font-weight:bold;">${r.status}</td>
        <td style="padding:10px 14px; color:#444; font-size:13px;">${r.summary}</td>
      </tr>
    `;
  }).join("");

  return `
  <div style="font-family: Arial, sans-serif; background:#f4f6f8; padding:20px;">
    <div style="max-width:700px; margin:auto; background:#ffffff; border-radius:8px; box-shadow:0 2px 8px rgba(0,0,0,0.08); overflow:hidden;">
      <div style="background:${headerColor}; padding:18px 22px; color:#ffffff;">
        <h2 style="margin:0; font-size:20px;">☀️ AdvertiseIQ Daily Health Digest: ${verdictBadge}</h2>
        <p style="margin:4px 0 0; font-size:13px; opacity:0.9;">
          Environment: ${environment || "production"} | Host: ${os.hostname()} | Time: ${timestamp}
        </p>
      </div>
      <div style="padding:22px;">
        <h3 style="margin-top:0; font-size:16px; color:#333;">Operational Health Overview</h3>
        <table style="width:100%; border-collapse:collapse; font-size:14px; margin-top:8px;">
          <thead>
            <tr style="background:#f5f5f5; text-align:left;">
              <th style="padding:10px 14px;">Component</th>
              <th style="padding:10px 14px;">Status</th>
              <th style="padding:10px 14px;">Details</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
      <div style="background:#fafafa; padding:12px 20px; font-size:12px; color:#777; text-align:center;">
        AdvertiseIQ · Automated Daily Monitor
      </div>
    </div>
  </div>
  `;
}

/**
 * Runs the daily morning monitor audit.
 *
 * @param {Object} params
 * @param {Object} [params.db] - MongoDB database connection
 * @param {Object} [params.redisClient] - Redis client instance
 * @param {Object} [params.queues] - BullMQ queues map
 * @param {Object} [params.sqsClient] - AWS SQS client
 * @param {Array} [params.sqsQueues] - SQS queue list
 * @param {Function} [params.emailSender] - Email dispatch function
 * @param {boolean} [params.sendEmail=true] - Whether to send daily digest email
 * @param {Date} [params.now=new Date()] - Reference timestamp
 * @returns {Promise<{ verdict: 'GO'|'GO_WITH_CAUTION'|'NO_GO', exitCode: number, results: Array<Object>, summary: string }>}
 */
async function runDailyMonitor({
  db = null,
  redisClient = null,
  queues = {},
  sqsClient = null,
  sqsQueues = [],
  emailSender = null,
  sendEmail = true,
  now = new Date(),
} = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);

  const [reportRes, queueRes, workerRes, ruleRes, dataRes] = await Promise.all([
    checkReportHealth({ db, now: checkTime }),
    checkQueueHealth({ queues, sqsClient, sqsQueues, now: checkTime }),
    checkWorkerHealth({ redisClient, now: checkTime }),
    checkRuleAudit({ db, now: checkTime }),
    checkDataContinuity({ db, now: checkTime }),
  ]);

  const results = [reportRes, queueRes, workerRes, ruleRes, dataRes];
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

  // Dispatch daily digest email
  if (sendEmail) {
    const receiverEmail = process.env.RECEIVER_EMAIL || "admin@advertiseiq.com";
    const environment = process.env.NODE_ENV || "production";
    const subject = `[AdvertiseIQ Daily Digest] Status: ${verdict} (${results.filter(r => r.status === 'OK').length}/${results.length} Healthy)`;
    const html = buildDailyDigestHtml({
      verdict,
      results,
      timestamp: checkTime.toISOString(),
      environment,
    });

    const sender = emailSender || (() => {
      try {
        const { sendEmailHelper } = require("../api-server/helper/emailHelper");
        return sendEmailHelper;
      } catch (_) {
        return null;
      }
    })();

    if (sender) {
      try {
        await sender(receiverEmail, subject, html);
      } catch (err) {
        console.error("[DailyMonitor] Failed to send digest email:", err.message);
      }
    }
  }

  const summary = verdict === "GO"
    ? "All daily health and data continuity checks passed cleanly."
    : verdict === "GO_WITH_CAUTION"
    ? `Completed with ${warnIssues.length} warning(s).`
    : `Daily check detected ${criticalIssues.length} CRITICAL issue(s).`;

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
      console.log("                      ADVERTISEIQ DAILY HEALTH MONITOR                          ");
      console.log(`                      Execution Time: ${new Date().toISOString()}             `);
      console.log("================================================================================");

      let db = null;
      if (process.env.MONGO_URI) {
        mongoose = require("mongoose");
        await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
        db = mongoose.connection.db;
      }

      try {
        const { createRedisClient } = require("../queue-service/config/bullmq.config");
        redis = createRedisClient("producer");
      } catch (_) {}

      let queues = {};
      try {
        const { getQueues } = require("../queue-service/queues/queues");
        queues = getQueues();
      } catch (_) {}

      const outcome = await runDailyMonitor({
        db,
        redisClient: redis,
        queues,
        sendEmail: true,
      });

      console.log("\n--- DAILY MONITOR RESULTS ---");
      for (const res of outcome.results) {
        const tag = `[${res.status}]`.padEnd(12);
        const name = res.name.padEnd(18);
        console.log(`  ${tag} ${name} - ${res.summary}`);
      }

      console.log("\n--------------------------------------------------------------------------------");
      console.log(`FINAL RESULT: [${outcome.verdict}] - ${outcome.summary}`);
      console.log("================================================================================\n");

      if (redis && typeof redis.quit === "function") {
        await redis.quit().catch(() => {});
      }
      if (mongoose && typeof mongoose.disconnect === "function") {
        await mongoose.disconnect().catch(() => {});
      }

      process.exit(outcome.exitCode);
    } catch (err) {
      console.error("[DailyMonitor] Fatal error:", err);
      if (mongoose) await mongoose.disconnect().catch(() => {});
      process.exit(1);
    }
  })();
}

module.exports = {
  runDailyMonitor,
  buildDailyDigestHtml,
};
