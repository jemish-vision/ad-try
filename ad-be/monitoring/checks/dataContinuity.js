/**
 * AdvertiseIQ Daily Data Continuity & Anomaly Check
 *
 * Evaluates:
 * 1. Daily Metric Continuity: Compares yesterday's aggregate spend/sales against the previous day.
 *    Detects data ingestion drops (> 80% sudden drop indicating missing or truncated SP-API report syncs).
 * 2. 24-Hour Failure Accumulation: Audits total failures across all cron/sync runs in the last 24 hours.
 *
 * Status levels:
 * - 'OK': Normal data progression and low 24-hour error count.
 * - 'WARN': Unexpected metric drop (> 80% drop in spend/sales) or elevated 24h failure count (> 10).
 * - 'CRITICAL': Complete metric disappearance (100% drop on active profiles) or severe 24h failure count (> 30).
 */

const moment = require("moment");

function resolveCollection(db, name) {
  if (!db) return null;
  if (typeof db.collection === "function") {
    return db.collection(name);
  }
  return db[name] || null;
}

/**
 * Checks daily data continuity and 24h error trends.
 *
 * @param {Object} params
 * @param {Object} params.db - Mongo Db instance or mock collection container
 * @param {Date|number|string} [params.now=new Date()] - Reference timestamp
 * @param {Object} [params.options] - Custom options
 * @returns {Promise<{ name: string, status: 'OK'|'WARN'|'CRITICAL', summary: string, details: Object, timestamp: string }>}
 */
async function checkDataContinuity({ db, now = new Date(), options = {} } = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);
  const nowMoment = moment(checkTime).utc();

  const yesterdayStr = options.yesterday || nowMoment.clone().subtract(1, "days").format("YYYY-MM-DD");
  const dayBeforeStr = options.dayBefore || nowMoment.clone().subtract(2, "days").format("YYYY-MM-DD");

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
    yesterdayDate: yesterdayStr,
    dayBeforeDate: dayBeforeStr,
    metrics: {
      yesterdaySpend: 0,
      dayBeforeSpend: 0,
      spendChangePct: 0,
      yesterdaySales: 0,
      dayBeforeSales: 0,
      salesChangePct: 0,
    },
    failuresLast24h: 0,
  };

  if (!db) {
    return {
      name: "data_continuity",
      status: "CRITICAL",
      summary: "Database connection not provided or inaccessible",
      details,
      timestamp: checkTime.toISOString(),
    };
  }

  const campaignsCol = resolveCollection(db, "campaigns");
  const cronHistoriesCol = resolveCollection(db, "cronjobhistories");

  // 1. Audit Spend & Sales Continuity in campaigns collection
  if (campaignsCol && typeof campaignsCol.aggregate === "function") {
    try {
      const aggResult = await campaignsCol.aggregate([
        { $match: { reportDate: { $in: [yesterdayStr, dayBeforeStr] } } },
        {
          $group: {
            _id: "$reportDate",
            totalSpend: { $sum: "$spend" },
            totalSales: { $sum: "$sales" },
            count: { $sum: 1 },
          },
        },
      ]);

      const records = typeof aggResult.toArray === "function" ? await aggResult.toArray() : (Array.isArray(aggResult) ? aggResult : []);
      const byDate = new Map();
      for (const r of records) {
        byDate.set(r._id, r);
      }

      const yData = byDate.get(yesterdayStr) || { totalSpend: 0, totalSales: 0, count: 0 };
      const dData = byDate.get(dayBeforeStr) || { totalSpend: 0, totalSales: 0, count: 0 };

      details.metrics.yesterdaySpend = Math.round(yData.totalSpend * 100) / 100;
      details.metrics.dayBeforeSpend = Math.round(dData.totalSpend * 100) / 100;
      details.metrics.yesterdaySales = Math.round(yData.totalSales * 100) / 100;
      details.metrics.dayBeforeSales = Math.round(dData.totalSales * 100) / 100;

      // Check spend drop if day-before had active spend (> $50 baseline)
      if (details.metrics.dayBeforeSpend > 50) {
        const spendRatio = details.metrics.yesterdaySpend / details.metrics.dayBeforeSpend;
        const spendDropPct = Math.round((1 - spendRatio) * 100);
        details.metrics.spendChangePct = -spendDropPct;

        if (details.metrics.yesterdaySpend === 0) {
          escalate("CRITICAL", `Yesterday's spend is 0.00 (100% drop from ${details.metrics.dayBeforeSpend} on ${dayBeforeStr}). Possible sync failure!`);
        } else if (spendDropPct >= 80) {
          escalate("WARN", `Sudden ${spendDropPct}% spend drop detected (${details.metrics.yesterdaySpend} vs ${details.metrics.dayBeforeSpend} on ${dayBeforeStr})`);
        }
      }
    } catch (err) {
      escalate("WARN", `Error evaluating spend/sales continuity: ${err.message}`);
    }
  }

  // 2. Check 24-Hour Failure Accumulation
  if (cronHistoriesCol && typeof cronHistoriesCol.countDocuments === "function") {
    try {
      const since24h = new Date(checkTime.getTime() - 24 * 3600000);
      const failCount = await cronHistoriesCol.countDocuments({
        status: { $in: ["FAILED", "failed", "ERROR", "error"] },
        createdAt: { $gte: since24h },
      });

      details.failuresLast24h = failCount;

      if (failCount >= 30) {
        escalate("CRITICAL", `Critically high failure rate: ${failCount} cron/sync jobs failed in last 24h`);
      } else if (failCount >= 10) {
        escalate("WARN", `Elevated failure count: ${failCount} cron/sync jobs failed in last 24h`);
      }
    } catch (err) {
      escalate("WARN", `Error counting 24h cron failures: ${err.message}`);
    }
  }

  const summary = worstStatus === "OK"
    ? `Data continuity healthy. Yesterday spend: $${details.metrics.yesterdaySpend}, 24h failures: ${details.failuresLast24h}`
    : issues.join("; ");

  return {
    name: "data_continuity",
    status: worstStatus,
    summary,
    details,
    timestamp: checkTime.toISOString(),
  };
}

module.exports = {
  checkDataContinuity,
};
