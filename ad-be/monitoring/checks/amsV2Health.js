/**
 * AdvertiseIQ AMS V2 Health Checker
 *
 * Evaluates the V2 stream pipeline from its own records (no AWS calls):
 * 1. Stuck work: oldest unfinished file task.
 * 2. Quarantined files and rejected notifications (need a person).
 * 3. Report rebuilds waiting too long (projector stalled), and report collection updates still
 *    owed after publishing (live mode).
 * 4. Subscriptions in an unknown state, and budget/state polling errors or staleness.
 *
 * Status levels:
 * - 'OK': V2 disabled, or everything within normal windows.
 * - 'WARN': quarantine, rejections, unknown subscriptions, polling problems, work older than 2h.
 * - 'CRITICAL': unfinished file work older than 6h.
 */

const DEFAULT_TASK_WARN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_TASK_CRIT_MS = 6 * 60 * 60 * 1000;
const DEFAULT_REBUILD_WARN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_POLL_WARN_MS = 3 * 60 * 60 * 1000;
const DEFAULT_REPORTS_PENDING_WARN_MS = 30 * 60 * 1000;

function resolveCollection(db, name) {
  if (!db) return null;
  if (typeof db.collection === "function") return db.collection(name);
  return db[name] || null;
}

async function oldest(col, filter, field) {
  if (!col) return null;
  const doc = await col.findOne(filter, { sort: { [field]: 1 } });
  return doc ? doc[field] : null;
}

/**
 * @param {Object} params
 * @param {Object} params.db - Mongo Db instance or mock collection container
 * @param {boolean} [params.enabled] - defaults to AMS_V2_ENABLED=true
 * @param {Date|number|string} [params.now=new Date()]
 * @param {Object} [params.options] - thresholds
 * @returns {Promise<{ name: string, status: 'OK'|'WARN'|'CRITICAL', summary: string, details: Object, timestamp: string }>}
 */
async function checkAmsV2Health({ db, enabled = process.env.AMS_V2_ENABLED === "true", now = new Date(), options = {} } = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);
  const nowMs = checkTime.getTime();
  const result = (status, summary, details = {}) => ({ name: "ams_v2", status, summary, details, timestamp: checkTime.toISOString() });
  if (!enabled) return result("OK", "AMS V2 is disabled (AMS_V2_ENABLED is not true)");
  if (!db) return result("WARN", "No database handle: AMS V2 health was not checked");

  const issues = [];
  let worst = "OK";
  const escalate = (status, reason) => {
    issues.push(reason);
    if (status === "CRITICAL") worst = "CRITICAL";
    else if (worst !== "CRITICAL") worst = "WARN";
  };

  const tasks = resolveCollection(db, "amsv2filetasks");
  const notifications = resolveCollection(db, "amsv2notifications");
  const publications = resolveCollection(db, "amsv2publications");
  const subscriptions = resolveCollection(db, "amsv2subscriptions");
  const mappings = resolveCollection(db, "amsv2accountmappings");
  const details = {};

  try {
    const oldestUnfinished = await oldest(tasks, { state: { $in: ["PENDING", "PROCESSING"] } }, "createdAt");
    details.oldestUnfinishedTaskAgeMin = oldestUnfinished ? Math.round((nowMs - new Date(oldestUnfinished).getTime()) / 60000) : 0;
    const age = oldestUnfinished ? nowMs - new Date(oldestUnfinished).getTime() : 0;
    if (age > (options.taskCritMs || DEFAULT_TASK_CRIT_MS)) escalate("CRITICAL", `file work waiting for ${details.oldestUnfinishedTaskAgeMin} min`);
    else if (age > (options.taskWarnMs || DEFAULT_TASK_WARN_MS)) escalate("WARN", `file work waiting for ${details.oldestUnfinishedTaskAgeMin} min`);

    details.quarantinedFiles = tasks ? await tasks.countDocuments({ state: "QUARANTINED" }) : 0;
    if (details.quarantinedFiles) escalate("WARN", `${details.quarantinedFiles} quarantined file(s)`);

    details.rejectedNotifications24h = notifications
      ? await notifications.countDocuments({ state: "REJECTED", receivedAt: { $gte: new Date(nowMs - 24 * 3600 * 1000) } })
      : 0;
    if (details.rejectedNotifications24h) escalate("WARN", `${details.rejectedNotifications24h} rejected notification(s) in 24h`);

    const oldestDirty = await oldest(publications, { dirty: true }, "factsChangedAt");
    details.oldestRebuildWaitMin = oldestDirty ? Math.round((nowMs - new Date(oldestDirty).getTime()) / 60000) : 0;
    if (oldestDirty && nowMs - new Date(oldestDirty).getTime() > (options.rebuildWarnMs || DEFAULT_REBUILD_WARN_MS)) {
      escalate("WARN", `report rebuild waiting for ${details.oldestRebuildWaitMin} min`);
    }

    details.pendingReportUpdates = publications
      ? await publications.countDocuments({ reportsPending: true, updatedAt: { $lt: new Date(nowMs - (options.reportsPendingWarnMs || DEFAULT_REPORTS_PENDING_WARN_MS)) } })
      : 0;
    details.failedReportUpdates = publications ? await publications.countDocuments({ reportsPending: true, reportsError: { $nin: [null, ""] } }) : 0;
    if (details.failedReportUpdates) escalate("WARN", `${details.failedReportUpdates} published day(s) whose report update failed (see node scripts/ams-v2-status.js)`);
    if (details.pendingReportUpdates) escalate("WARN", `${details.pendingReportUpdates} published day(s) still waiting for the report collection update`);

    details.unknownSubscriptions = subscriptions ? await subscriptions.countDocuments({ isCurrent: true, localState: "CREATE_UNKNOWN" }) : 0;
    if (details.unknownSubscriptions) escalate("WARN", `${details.unknownSubscriptions} subscription(s) in an unknown state (reconcile)`);

    const pollLimit = new Date(nowMs - (options.pollWarnMs || DEFAULT_POLL_WARN_MS));
    details.pollingProblems = mappings
      ? await mappings.countDocuments({
        status: "ACTIVE",
        v2Allowed: true,
        $or: [{ lastManagementPollError: { $nin: [null, ""] } }, { lastManagementPollAt: { $lt: pollLimit } }],
      })
      : 0;
    if (details.pollingProblems) escalate("WARN", `${details.pollingProblems} profile(s) with budget/state polling errors or stale polling`);
  } catch (error) {
    escalate("WARN", `AMS V2 records could not be read: ${error.message}`);
  }

  return result(worst, issues.length ? issues.join("; ") : "AMS V2 pipeline healthy", details);
}

module.exports = {
  checkAmsV2Health,
  DEFAULT_TASK_WARN_MS,
  DEFAULT_TASK_CRIT_MS,
};
