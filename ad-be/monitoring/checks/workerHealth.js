/**
 * AdvertiseIQ Worker Liveness & Heartbeat Health Check
 *
 * Evaluates:
 * 1. Worker Role Coverage: Ensures all essential worker processes are active.
 * 2. Heartbeat Freshness: Checks if any worker heartbeat is older than 45 seconds.
 * 3. Memory Pressure: Checks RSS and heap utilization across active workers.
 *
 * Status levels:
 * - 'OK': All required workers are reporting fresh heartbeats within normal memory thresholds.
 * - 'WARN': Worker memory pressure (> 1.2GB RSS or > 90% heap).
 * - 'CRITICAL': Any missing worker role or any worker heartbeat older than 45 seconds (dead worker).
 */

const DEFAULT_EXPECTED_ROLES = [
  "rules-worker",
  "sync-worker",
  "sp-api-worker",
  "queue-producer",
];

const DEFAULT_MAX_HEARTBEAT_AGE_MS = 45 * 1000;   // 45 seconds
const DEFAULT_WARN_RSS_BYTES = 1200 * 1024 * 1024; // 1.2 GB
const DEFAULT_WARN_HEAP_RATIO = 0.90;              // 90% heap used

/**
 * Checks health of active AdvertiseIQ background workers.
 *
 * @param {Object} params
 * @param {Object} params.redisClient - Redis client instance (or FakeRedis)
 * @param {Date|number|string} [params.now=new Date()] - Reference timestamp (for deterministic tests)
 * @param {Object} [params.options] - Custom threshold overrides
 * @returns {Promise<{ name: string, status: 'OK'|'WARN'|'CRITICAL', summary: string, details: Object, timestamp: string }>}
 */
async function checkWorkerHealth({ redisClient, now = new Date(), options = {} } = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);
  const nowMs = checkTime.getTime();

  const expectedRoles = options.expectedRoles || DEFAULT_EXPECTED_ROLES;
  const maxHeartbeatAgeMs = options.maxHeartbeatAgeMs ?? DEFAULT_MAX_HEARTBEAT_AGE_MS;
  const warnRssBytes = options.warnRssBytes ?? DEFAULT_WARN_RSS_BYTES;
  const warnHeapRatio = options.warnHeapRatio ?? DEFAULT_WARN_HEAP_RATIO;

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
    totalActiveWorkers: 0,
    workers: [],
    missingRoles: [],
    staleWorkers: [],
    highMemoryWorkers: [],
  };

  if (!redisClient) {
    return {
      name: "worker_health",
      status: "CRITICAL",
      summary: "Redis client not provided or disconnected",
      details,
      timestamp: checkTime.toISOString(),
    };
  }

  try {
    const keys = await redisClient.keys("advertiseiq:heartbeat:*");
    const foundRoles = new Set();

    for (const key of keys) {
      const raw = await redisClient.get(key);
      if (!raw) continue;

      let hb;
      try {
        hb = typeof raw === "string" ? JSON.parse(raw) : raw;
      } catch (_) {
        continue;
      }

      const role = hb.role || "unknown";
      foundRoles.add(role);

      const updatedAtMs = hb.updatedAt ? new Date(hb.updatedAt).getTime() : 0;
      const ageMs = nowMs - updatedAtMs;
      const ageSec = Math.floor(ageMs / 1000);

      const workerInfo = {
        role,
        instanceId: hb.instanceId,
        hostname: hb.hostname,
        pid: hb.pid,
        uptimeSec: hb.uptimeSec,
        ageSec,
        memoryUsage: hb.memoryUsage,
      };

      details.workers.push(workerInfo);

      // Check staleness
      if (ageMs > maxHeartbeatAgeMs) {
        escalate("CRITICAL", `Worker "${role}" (PID ${hb.pid}) heartbeat is DEAD/STALE (${ageSec}s old > 45s threshold)`);
        details.staleWorkers.push(workerInfo);
      }

      // Check memory pressure
      if (hb.memoryUsage) {
        const rss = hb.memoryUsage.rss || 0;
        const heapUsed = hb.memoryUsage.heapUsed || 0;
        const heapTotal = hb.memoryUsage.heapTotal || 1;
        const heapRatio = heapUsed / heapTotal;

        if (rss > warnRssBytes) {
          const rssMb = (rss / 1024 / 1024).toFixed(0);
          escalate("WARN", `Worker "${role}" (PID ${hb.pid}) has high RSS memory: ${rssMb}MB`);
          details.highMemoryWorkers.push({ ...workerInfo, reason: `RSS ${rssMb}MB` });
        } else if (heapRatio > warnHeapRatio) {
          const pct = (heapRatio * 100).toFixed(0);
          escalate("WARN", `Worker "${role}" (PID ${hb.pid}) high heap usage: ${pct}%`);
          details.highMemoryWorkers.push({ ...workerInfo, reason: `Heap ${pct}%` });
        }
      }
    }

    details.totalActiveWorkers = details.workers.length;

    // Check for missing expected roles
    for (const expected of expectedRoles) {
      if (!foundRoles.has(expected)) {
        escalate("CRITICAL", `Required worker role "${expected}" is NOT running (no heartbeat found)`);
        details.missingRoles.push(expected);
      }
    }
  } catch (err) {
    escalate("CRITICAL", `Failed to query worker heartbeats: ${err.message}`);
  }

  const summary = worstStatus === "OK"
    ? `All ${details.totalActiveWorkers} expected workers are healthy and active`
    : issues.join("; ");

  return {
    name: "worker_health",
    status: worstStatus,
    summary,
    details,
    timestamp: checkTime.toISOString(),
  };
}

module.exports = {
  checkWorkerHealth,
  DEFAULT_EXPECTED_ROLES,
  DEFAULT_MAX_HEARTBEAT_AGE_MS,
  DEFAULT_WARN_RSS_BYTES,
  DEFAULT_WARN_HEAP_RATIO,
};
