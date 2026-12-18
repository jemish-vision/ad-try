/**
 * AdvertiseIQ Report Health & Staleness Checker
 *
 * Evaluates:
 * 1. Data Staleness: Time elapsed since the last successful sync/report.
 * 2. Stuck Reports: Reports lingering in PENDING / IN_PROGRESS beyond allowed thresholds.
 * 3. Recent Failures: Recent failed reports in the reports / cronjobhistories collection.
 *
 * Status levels:
 * - 'OK': All syncs within normal operating windows (< 2h).
 * - 'WARN': Stale reports (> 2h) or minor pending delays.
 * - 'CRITICAL': Severe staleness (> 6h) or stuck jobs (> 2h).
 */

const DEFAULT_WARN_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours
const DEFAULT_CRIT_STALE_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_STUCK_WARN_MS = 60 * 60 * 1000;     // 1 hour
const DEFAULT_STUCK_CRIT_MS = 2 * 60 * 60 * 1000; // 2 hours

function resolveCollection(db, name) {
  if (!db) return null;
  if (typeof db.collection === "function") {
    return db.collection(name);
  }
  return db[name] || null;
}

/**
 * Checks report health and data staleness.
 *
 * @param {Object} params
 * @param {Object} params.db - Mongo Db instance or mock collection container
 * @param {Date|number|string} [params.now=new Date()] - Reference timestamp (for deterministic tests)
 * @param {Object} [params.options] - Custom thresholds
 * @returns {Promise<{ name: string, status: 'OK'|'WARN'|'CRITICAL', summary: string, details: Object, timestamp: string }>}
 */
async function checkReportHealth({ db, now = new Date(), options = {} } = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);
  const nowMs = checkTime.getTime();

  const warnStaleMs = options.warnStaleMs || DEFAULT_WARN_STALE_MS;
  const critStaleMs = options.critStaleMs || DEFAULT_CRIT_STALE_MS;
  const stuckWarnMs = options.stuckWarnMs || DEFAULT_STUCK_WARN_MS;
  const stuckCritMs = options.stuckCritMs || DEFAULT_STUCK_CRIT_MS;

  const reportsCol = resolveCollection(db, "reports");
  const cronHistoriesCol = resolveCollection(db, "cronjobhistories");

  const issues = [];
  let worstStatus = "OK";

  function escalate(newStatus, reason) {
    issues.push(reason);
    if (newStatus === "CRITICAL") {
      worstStatus = "CRITICAL";
    } else if (newStatus === "WARN" && worstStatus !== "CRITICAL") {
      worstStatus = "WARN";
    }
  }

  const details = {
    checkedAt: checkTime.toISOString(),
    reportsChecked: 0,
    staleSyncs: [],
    stuckReports: [],
    recentReportFailures: [],
    recentFailures: [],
  };

  // If no DB is provided, report critical configuration error
  if (!reportsCol && !cronHistoriesCol) {
    return {
      name: "report_checker",
      status: "CRITICAL",
      summary: "Database connection not provided or inaccessible",
      details,
      timestamp: checkTime.toISOString(),
    };
  }

  // 1. Check reports that have not completed, including staged imports.
  if (reportsCol && typeof reportsCol.find === "function") {
    try {
      const stuckCursor = reportsCol.find({
        status: {
          $in: [
            "PENDING", "IN_PROGRESS", "PROCESSING", "STAGED", "IMPORTING",
            "VERIFYING", "WRITE_FAILED", "pending", "in_progress",
          ],
        },
      });
      const inFlightReports = typeof stuckCursor.toArray === "function"
        ? await stuckCursor.toArray()
        : (Array.isArray(stuckCursor) ? stuckCursor : []);

      for (const rep of inFlightReports) {
        const createdAt = rep.createdAt ? new Date(rep.createdAt).getTime() : nowMs;
        const updatedAt = rep.updatedAt ? new Date(rep.updatedAt).getTime() : createdAt;
        const effectiveTime = Math.max(createdAt, updatedAt);
        const ageMs = nowMs - effectiveTime;

        if (ageMs > stuckCritMs) {
          const ageHours = (ageMs / 3600000).toFixed(1);
          const reportType = rep.reportType || rep.reportTypeId || rep.reportName || "unknown";
          escalate("CRITICAL", `Report ${reportType} (Profile: ${rep.profileId || "-"}) stuck in ${rep.status} for ${ageHours}h`);
          details.stuckReports.push({
            reportId: rep._id,
            profileId: rep.profileId,
            reportType,
            status: rep.status,
            ageHours: Number(ageHours),
            severity: "CRITICAL",
          });
        } else if (ageMs > stuckWarnMs) {
          const ageHours = (ageMs / 3600000).toFixed(1);
          const reportType = rep.reportType || rep.reportTypeId || rep.reportName || "unknown";
          escalate("WARN", `Report ${reportType} (Profile: ${rep.profileId || "-"}) pending for ${ageHours}h`);
          details.stuckReports.push({
            reportId: rep._id,
            profileId: rep.profileId,
            reportType,
            status: rep.status,
            ageHours: Number(ageHours),
            severity: "WARN",
          });
        }
      }
    } catch (err) {
      escalate("WARN", `Error querying in-flight reports: ${err.message}`);
    }
  }

  // 2. Check sync staleness from reports collection
  if (reportsCol && typeof reportsCol.find === "function") {
    try {
      const completedCursor = reportsCol.find({
        status: { $in: ["COMPLETED", "SUCCESS", "completed", "success"] },
      });
      const completedReports = typeof completedCursor.toArray === "function"
        ? await completedCursor.toArray()
        : (Array.isArray(completedCursor) ? completedCursor : []);

      details.reportsChecked = completedReports.length;

      // Group by reportType to find newest sync per type
      const latestByType = new Map();
      for (const rep of completedReports) {
        const type = rep.reportType || rep.reportTypeId || rep.reportName || "default";
        const date = rep.updatedAt || rep.createdAt || rep.endDate;
        const ts = date ? new Date(date).getTime() : 0;
        if (!latestByType.has(type) || ts > latestByType.get(type).ts) {
          latestByType.set(type, { ts, report: rep });
        }
      }

      for (const [type, data] of latestByType.entries()) {
        const elapsedMs = nowMs - data.ts;
        const elapsedHours = (elapsedMs / 3600000).toFixed(1);

        if (elapsedMs > critStaleMs) {
          escalate("CRITICAL", `Report type "${type}" is CRITICALLY stale (${elapsedHours}h since last success)`);
          details.staleSyncs.push({
            reportType: type,
            lastSyncAt: new Date(data.ts).toISOString(),
            elapsedHours: Number(elapsedHours),
            severity: "CRITICAL",
          });
        } else if (elapsedMs > warnStaleMs) {
          escalate("WARN", `Report type "${type}" is stale (${elapsedHours}h since last success)`);
          details.staleSyncs.push({
            reportType: type,
            lastSyncAt: new Date(data.ts).toISOString(),
            elapsedHours: Number(elapsedHours),
            severity: "WARN",
          });
        }
      }
    } catch (err) {
      escalate("WARN", `Error querying completed reports: ${err.message}`);
    }
  }

  // 3. Surface recent report-level failures, including row-validation failures.
  if (reportsCol && typeof reportsCol.find === "function") {
    try {
      const failedCursor = reportsCol.find({
        status: { $in: ["FAILED", "FATAL", "VALIDATION_FAILED", "IMPORT_FAILED"] },
      });
      const failedReports = typeof failedCursor.toArray === "function"
        ? await failedCursor.toArray()
        : (Array.isArray(failedCursor) ? failedCursor : []);
      const failureStatuses = new Set(["FAILED", "FATAL", "VALIDATION_FAILED", "IMPORT_FAILED"]);

      for (const rep of failedReports) {
        if (!failureStatuses.has(String(rep.status || "").toUpperCase())) continue;
        const failedAt = rep.failedAt || rep.updatedAt || rep.createdAt;
        const ageMs = failedAt ? nowMs - new Date(failedAt).getTime() : Infinity;
        if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > warnStaleMs) continue;

        details.recentReportFailures.push({
          reportId: rep._id,
          reportType: rep.reportType || rep.reportTypeId || rep.reportName || "unknown",
          profileId: rep.profileId,
          status: rep.status,
          error: rep.errorMessage || "Report validation or import failed",
          failedAt,
        });
      }

      if (details.recentReportFailures.length >= 5) {
        escalate("CRITICAL", `High number of recent report failures (${details.recentReportFailures.length} in last 2h)`);
      } else if (details.recentReportFailures.length > 0) {
        escalate("WARN", `${details.recentReportFailures.length} recent report failure(s) detected`);
      }
    } catch (err) {
      escalate("WARN", `Error querying recent report failures: ${err.message}`);
    }
  }

  // 4. Check recent failures from cronjobhistories
  if (cronHistoriesCol && typeof cronHistoriesCol.find === "function") {
    try {
      const failedCursor = cronHistoriesCol.find({
        status: { $in: ["FAILED", "failed", "ERROR", "error"] },
      });
      const failedJobs = typeof failedCursor.toArray === "function"
        ? await failedCursor.toArray()
        : (Array.isArray(failedCursor) ? failedCursor : []);

      for (const fail of failedJobs) {
        const createdAt = fail.createdAt ? new Date(fail.createdAt).getTime() : 0;
        const ageMs = nowMs - createdAt;
        // Count failures in the last 2 hours
        if (ageMs <= warnStaleMs) {
          details.recentFailures.push({
            cronName: fail.cronName,
            profileId: fail.profileId,
            error: fail.error || fail.message || "Unknown error",
            failedAt: fail.createdAt,
          });
        }
      }

      if (details.recentFailures.length >= 5) {
        escalate("CRITICAL", `High number of recent cron failures (${details.recentFailures.length} failures in last 2h)`);
      } else if (details.recentFailures.length > 0) {
        escalate("WARN", `${details.recentFailures.length} recent cron failure(s) detected`);
      }
    } catch (err) {
      escalate("WARN", `Error querying cron histories: ${err.message}`);
    }
  }

  const summary = worstStatus === "OK"
    ? "All report syncs are fresh and within normal operating parameters"
    : issues.join("; ");

  return {
    name: "report_checker",
    status: worstStatus,
    summary,
    details,
    timestamp: checkTime.toISOString(),
  };
}

module.exports = {
  checkReportHealth,
  DEFAULT_WARN_STALE_MS,
  DEFAULT_CRIT_STALE_MS,
  DEFAULT_STUCK_WARN_MS,
  DEFAULT_STUCK_CRIT_MS,
};
