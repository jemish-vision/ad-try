/**
 * AdvertiseIQ Rule & History Health Audit
 *
 * Evaluates:
 * 1. Stuck Rules: Rules with isRunning: true exceeding 15m (WARN) or 30m (CRITICAL).
 * 2. Overdue Rules: Enabled rules whose scheduled next execution is overdue by > 1 hour.
 * 3. Missing Execution Histories: Rules marked as executed without corresponding history logs.
 *
 * Status levels:
 * - 'OK': No stuck rules, all scheduled rules running on time with proper audit trails.
 * - 'WARN': Rules in running state 15-30m, overdue scheduled rules, or missing history logs.
 * - 'CRITICAL': Any rule stuck in running state for more than 30 minutes.
 */

const DEFAULT_STUCK_WARN_MS = 15 * 60 * 1000; // 15 mins
const DEFAULT_STUCK_CRIT_MS = 30 * 60 * 1000; // 30 mins
const DEFAULT_OVERDUE_WARN_MS = 60 * 60 * 1000; // 1 hour

const RULE_COLLECTION_NAMES = [
  "targetingrules",
  "budgetrules",
  "placementrules",
  "recomandationrules",
];

function resolveCollection(db, name) {
  if (!db) return null;
  if (typeof db.collection === "function") {
    return db.collection(name);
  }
  return db[name] || null;
}

/**
 * Audits rule execution states and execution history logs.
 *
 * @param {Object} params
 * @param {Object} params.db - Mongo Db instance or mock collection container
 * @param {Date|number|string} [params.now=new Date()] - Reference timestamp
 * @param {Object} [params.options] - Custom threshold overrides
 * @returns {Promise<{ name: string, status: 'OK'|'WARN'|'CRITICAL', summary: string, details: Object, timestamp: string }>}
 */
async function checkRuleAudit({ db, now = new Date(), options = {} } = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);
  const nowMs = checkTime.getTime();

  const stuckWarnMs = options.stuckWarnMs ?? DEFAULT_STUCK_WARN_MS;
  const stuckCritMs = options.stuckCritMs ?? DEFAULT_STUCK_CRIT_MS;
  const overdueWarnMs = options.overdueWarnMs ?? DEFAULT_OVERDUE_WARN_MS;
  const ruleCollections = options.ruleCollections || RULE_COLLECTION_NAMES;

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
    totalRulesAudited: 0,
    stuckRules: [],
    overdueRules: [],
    unloggedRules: [],
  };

  if (!db) {
    return {
      name: "rule_audit",
      status: "CRITICAL",
      summary: "Database connection not provided or inaccessible",
      details,
      timestamp: checkTime.toISOString(),
    };
  }

  const historyCol = resolveCollection(db, "rulerunhistories") || resolveCollection(db, "ruleRunHistories");

  // 1. Audit each rule collection
  for (const colName of ruleCollections) {
    const col = resolveCollection(db, colName);
    if (!col || typeof col.find !== "function") continue;

    try {
      // Find rules that are currently running
      const runningCursor = col.find({ isRunning: true });
      const runningRules = typeof runningCursor.toArray === "function"
        ? await runningCursor.toArray()
        : (Array.isArray(runningCursor) ? runningCursor : []);

      details.totalRulesAudited += runningRules.length;

      for (const rule of runningRules) {
        const startTs = rule.lastStartedAt || rule.updatedAt || rule.createdAt;
        const startMs = startTs ? new Date(startTs).getTime() : nowMs;
        const durationMs = nowMs - startMs;
        const durationMin = (durationMs / 60000).toFixed(1);

        if (durationMs > stuckCritMs) {
          escalate("CRITICAL", `Rule ${rule._id} in "${colName}" is STUCK running for ${durationMin}m (> 30m)`);
          details.stuckRules.push({
            collection: colName,
            ruleId: rule._id,
            profileId: rule.profileId,
            durationMin: Number(durationMin),
            severity: "CRITICAL",
          });
        } else if (durationMs > stuckWarnMs) {
          escalate("WARN", `Rule ${rule._id} in "${colName}" has been running for ${durationMin}m (> 15m)`);
          details.stuckRules.push({
            collection: colName,
            ruleId: rule._id,
            profileId: rule.profileId,
            durationMin: Number(durationMin),
            severity: "WARN",
          });
        }
      }

      // 2. Check overdue rules (rules scheduled to run in the past but didn't)
      const overdueCursor = col.find({
        status: { $in: ["ACTIVE", "active", "ENABLED", "enabled", true] },
        isRunning: false,
        nextRunTime: { $lt: new Date(nowMs - overdueWarnMs) },
      });
      const overdueRules = typeof overdueCursor.toArray === "function"
        ? await overdueCursor.toArray()
        : (Array.isArray(overdueCursor) ? overdueCursor : []);

      for (const rule of overdueRules) {
        const overdueMs = nowMs - new Date(rule.nextRunTime).getTime();
        const overdueHours = (overdueMs / 3600000).toFixed(1);
        escalate("WARN", `Rule ${rule._id} in "${colName}" is overdue for execution by ${overdueHours}h`);
        details.overdueRules.push({
          collection: colName,
          ruleId: rule._id,
          profileId: rule.profileId,
          overdueHours: Number(overdueHours),
        });
      }

      // 3. Check for recently executed rules with missing history logs
      if (historyCol && typeof historyCol.findOne === "function") {
        const recentCursor = col.find({
          lastExecutedAt: { $gte: new Date(nowMs - 24 * 3600000) },
        });
        const recentRules = typeof recentCursor.toArray === "function"
          ? await recentCursor.toArray()
          : (Array.isArray(recentCursor) ? recentCursor : []);

        for (const rule of recentRules) {
          const historyEntry = await historyCol.findOne({ ruleId: rule._id });
          if (!historyEntry) {
            escalate("WARN", `Rule ${rule._id} in "${colName}" executed recently but has NO audit history log`);
            details.unloggedRules.push({
              collection: colName,
              ruleId: rule._id,
              profileId: rule.profileId,
              lastExecutedAt: rule.lastExecutedAt,
            });
          }
        }
      }
    } catch (err) {
      escalate("WARN", `Error auditing rules in collection "${colName}": ${err.message}`);
    }
  }

  const summary = worstStatus === "OK"
    ? "All rules and execution audit histories are healthy"
    : issues.join("; ");

  return {
    name: "rule_audit",
    status: worstStatus,
    summary,
    details,
    timestamp: checkTime.toISOString(),
  };
}

module.exports = {
  checkRuleAudit,
  DEFAULT_STUCK_WARN_MS,
  DEFAULT_STUCK_CRIT_MS,
  DEFAULT_OVERDUE_WARN_MS,
  RULE_COLLECTION_NAMES,
};
