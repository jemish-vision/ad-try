require("dotenv").config();

const { checkReportHealth } = require("./checks/reportChecker");
const { sendHealthAlert } = require("./alerts/emailAlert");

async function runReportHealthMonitor({
  db,
  redisClient = null,
  emailSender = null,
  sendAlerts = true,
  now = new Date(),
} = {}) {
  const checkResult = await checkReportHealth({ db, now });
  let alert = { sent: false, reason: "STATUS_OK" };

  if (sendAlerts && (checkResult.status === "WARN" || checkResult.status === "CRITICAL")) {
    alert = await sendHealthAlert({
      checkResult,
      redisClient,
      emailSender,
    });
  }

  const alertFailed =
    sendAlerts &&
    (checkResult.status === "WARN" || checkResult.status === "CRITICAL") &&
    !alert.sent &&
    !String(alert.reason || "").startsWith("DEDUPLICATED_");
  const exitCode = checkResult.status === "CRITICAL" || alertFailed ? 1 : 0;
  const alertSummary = {
    sent: alert.sent,
    reason: alert.reason,
    ...(alert.error ? { error: alert.error } : {}),
  };

  return {
    status: checkResult.status,
    exitCode,
    summary: checkResult.summary,
    checkResult,
    alert: alertSummary,
    timestamp: checkResult.timestamp,
  };
}

async function runCli() {
  const requiredVariables = ["MONGO_URI", "REDIS_URL", "RECEIVER_EMAIL", "EMAIL_USER"];
  const missingVariables = requiredVariables.filter((name) => !process.env[name]);
  if (!process.env.EMAIL_PASS && !process.env.EMAIL_PASSWORD && !process.env.PASS) {
    missingVariables.push("EMAIL_PASS (or EMAIL_PASSWORD/PASS)");
  }
  if (missingVariables.length > 0) {
    throw new Error(
      `Missing required report-health configuration: ${missingVariables.join(", ")}.`
    );
  }

  const mongoose = require("mongoose");
  const { createRedisClient } = require("../queue-service/config/bullmq.config");
  let redisClient;

  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    redisClient = createRedisClient("producer");
    await redisClient.ping();

    const outcome = await runReportHealthMonitor({
      db: mongoose.connection.db,
      redisClient,
    });
    console.log(JSON.stringify(outcome));
    process.exitCode = outcome.exitCode;
  } finally {
    if (redisClient) {
      await redisClient.quit().catch((err) => {
        console.error("[ReportHealthMonitor] Redis shutdown failed:", err.message);
      });
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error("[ReportHealthMonitor] Fatal error:", err);
    process.exitCode = 1;
  });
}

module.exports = { runReportHealthMonitor };
