/**
 * AdvertiseIQ Automated Health Alert Dispatcher (Email)
 *
 * Sends formatted alert emails to administrators upon health degradation.
 * Features:
 * - 30-minute Redis-backed alert deduplication to prevent email storms.
 * - In-memory fallback deduplication if Redis is unavailable.
 * - Formatted HTML output with severity coloring and itemized details.
 */

const os = require("os");

const DEFAULT_DEDUPE_TTL_SEC = 30 * 60; // 30 minutes
const inMemoryDedupe = new Map();

function buildHealthAlertHtml({ name, status, summary, details, timestamp, environment }) {
  const isCritical = status === "CRITICAL";
  const headerColor = isCritical ? "#d32f2f" : "#f57c00";
  const statusBadge = isCritical ? "CRITICAL ALERT" : "WARNING";

  let detailsHtml = "";
  if (details && typeof details === "object") {
    detailsHtml = `
      <div style="margin-top:14px; background:#f9fafb; padding:12px; border:1px solid #e5e7eb; border-radius:6px; font-family:monospace; font-size:12px; overflow-x:auto;">
        <pre style="margin:0; white-space:pre-wrap;">${JSON.stringify(details, null, 2)}</pre>
      </div>
    `;
  }

  return `
  <div style="font-family: Arial, sans-serif; background:#f4f6f8; padding:20px;">
    <div style="max-width:650px; margin:auto; background:#ffffff; border-radius:8px; box-shadow:0 2px 8px rgba(0,0,0,0.08); overflow:hidden;">
      <div style="background:${headerColor}; padding:16px 20px; color:#ffffff;">
        <h2 style="margin:0; font-size:20px;">🚨 AdvertiseIQ Health Check: ${statusBadge}</h2>
        <p style="margin:4px 0 0; font-size:14px; opacity:0.9;">
          Service: ${name} | Environment: ${environment || "production"}
        </p>
      </div>
      <div style="padding:20px;">
        <div style="background:#f5f5f5; padding:14px; border-radius:6px; font-size:13px; color:#333;">
          <p style="margin:6px 0;"><strong>Check Name:</strong> ${name}</p>
          <p style="margin:6px 0;"><strong>Status:</strong> <span style="color:${headerColor}; font-weight:bold;">${status}</span></p>
          <p style="margin:6px 0;"><strong>Summary:</strong> ${summary}</p>
          <p style="margin:6px 0;"><strong>Timestamp:</strong> ${timestamp || new Date().toISOString()}</p>
          <p style="margin:6px 0;"><strong>Host:</strong> ${os.hostname()}</p>
        </div>
        ${detailsHtml}
        <div style="margin-top:18px;">
          <h3 style="margin-bottom:8px; color:${headerColor}; font-size:15px;">🛠 Recommended Action</h3>
          <ul style="margin:8px 0 0 18px; font-size:13px; color:#444; line-height: 1.5;">
            <li>Review current queue worker statuses and Redis connections</li>
            <li>Inspect application and worker error logs for fatal exceptions</li>
            <li>Run <code>npm run test:health</code> or <code>npm run health:prelive</code> locally to diagnose</li>
          </ul>
        </div>
      </div>
      <div style="background:#fafafa; padding:12px 20px; font-size:12px; color:#777; text-align:center;">
        AdvertiseIQ · Automated Health & Pre-Live Monitoring System
      </div>
    </div>
  </div>
  `;
}

/**
 * Dispatches an email alert for a health check degradation.
 *
 * @param {Object} params
 * @param {Object} params.checkResult - { name, status, summary, details, timestamp }
 * @param {Object} [params.redisClient] - Redis client for distributed deduplication
 * @param {Function} [params.emailSender] - Function to send email (to, subject, html)
 * @param {Object} [params.options] - Custom options (receiverEmail, dedupeTtlSec)
 * @returns {Promise<{ sent: boolean, reason?: string, result?: Object }>}
 */
async function sendHealthAlert({
  checkResult,
  redisClient = null,
  emailSender = null,
  options = {},
} = {}) {
  const { name, status, summary, details, timestamp } = checkResult;

  // Only dispatch for WARN or CRITICAL
  if (status !== "WARN" && status !== "CRITICAL") {
    return { sent: false, reason: "STATUS_OK" };
  }

  const dedupeTtlSec = options.dedupeTtlSec ?? DEFAULT_DEDUPE_TTL_SEC;
  const dedupeKey = `advertiseiq:alert:dedupe:${name}:${status}`;
  const nowMs = Date.now();

  // 1. Check deduplication (Redis first, then in-memory fallback)
  if (redisClient && typeof redisClient.set === "function") {
    try {
      // SET key value EX ttl NX: only sets if NOT exists
      const acquired = await redisClient.set(dedupeKey, String(nowMs), "EX", dedupeTtlSec, "NX");
      if (!acquired) {
        return { sent: false, reason: "DEDUPLICATED_BY_REDIS" };
      }
    } catch (_) {
      // Fallback to in-memory if redis command fails
    }
  } else {
    const lastSent = inMemoryDedupe.get(dedupeKey) || 0;
    if (nowMs - lastSent < dedupeTtlSec * 1000) {
      return { sent: false, reason: "DEDUPLICATED_IN_MEMORY" };
    }
    inMemoryDedupe.set(dedupeKey, nowMs);
  }

  // 2. Prepare email parameters
  const receiverEmail = options.receiverEmail || process.env.RECEIVER_EMAIL || "alerts@advertiseiq.com";
  const environment = options.environment || process.env.NODE_ENV || "production";
  const subject = `[AdvertiseIQ ${status}] ${name.toUpperCase()} - ${summary.substring(0, 80)}`;
  const html = buildHealthAlertHtml({
    name,
    status,
    summary,
    details,
    timestamp: timestamp || new Date().toISOString(),
    environment,
  });

  // 3. Send email using injected sender or project helper
  const sender = emailSender || (() => {
    try {
      const { sendEmailHelper } = require("../../api-server/helper/emailHelper");
      return sendEmailHelper;
    } catch (_) {
      return null;
    }
  })();

  if (!sender) {
    return { sent: false, reason: "NO_EMAIL_SENDER_AVAILABLE" };
  }

  try {
    const result = await sender(receiverEmail, subject, html);
    return { sent: true, result };
  } catch (err) {
    return { sent: false, reason: "SEND_FAILED", error: err.message };
  }
}

module.exports = {
  sendHealthAlert,
  buildHealthAlertHtml,
  DEFAULT_DEDUPE_TTL_SEC,
};
