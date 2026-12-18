/**
 * AdvertiseIQ BullMQ & SQS Queue Watcher
 *
 * Evaluates:
 * 1. BullMQ Queue Backlog: Waiting and delayed jobs count per queue.
 * 2. BullMQ Failed Jobs: Unhandled/failed jobs count.
 * 3. Stuck Active Jobs: Jobs held in 'active' state beyond maximum allowed TTL.
 * 4. SQS & DLQ Depths: In-flight SQS messages and Dead-Letter-Queue messages.
 *
 * Status levels:
 * - 'OK': Normal throughput, low/zero backlog, zero DLQ messages.
 * - 'WARN': Elevated waiting backlog, isolated failed jobs, or jobs active > 15m.
 * - 'CRITICAL': Any DLQ messages, jobs active > 30m, high failure count, or severe backlog.
 */

const DEFAULT_WARN_WAITING = 50;
const DEFAULT_CRIT_WAITING = 200;
const DEFAULT_WARN_FAILED = 1;
const DEFAULT_CRIT_FAILED = 10;
const DEFAULT_STUCK_WARN_MS = 15 * 60 * 1000; // 15 mins
const DEFAULT_STUCK_CRIT_MS = 30 * 60 * 1000; // 30 mins
const DEFAULT_WARN_SQS_TOTAL = 5000;
const DEFAULT_CRIT_SQS_TOTAL = 10000;

/**
 * Checks BullMQ and SQS queue health.
 *
 * @param {Object} params
 * @param {Object} [params.queues] - Map of BullMQ queues { [name]: queueInstance }
 * @param {Object} [params.sqsClient] - AWS SQSClient or mock
 * @param {Array<Object>} [params.sqsQueues] - Array of SQS configurations [{ name, queueUrl, dlqUrl, region }]
 * @param {Date|number|string} [params.now=new Date()] - Reference timestamp (for deterministic testing)
 * @param {Object} [params.options] - Custom threshold overrides
 * @returns {Promise<{ name: string, status: 'OK'|'WARN'|'CRITICAL', summary: string, details: Object, timestamp: string }>}
 */
async function checkQueueHealth({
  queues = {},
  sqsClient = null,
  sqsQueues = [],
  now = new Date(),
  options = {},
} = {}) {
  const checkTime = now instanceof Date ? now : new Date(now);
  const nowMs = checkTime.getTime();

  const warnWaiting = options.warnWaiting ?? DEFAULT_WARN_WAITING;
  const critWaiting = options.critWaiting ?? DEFAULT_CRIT_WAITING;
  const warnFailed = options.warnFailed ?? DEFAULT_WARN_FAILED;
  const critFailed = options.critFailed ?? DEFAULT_CRIT_FAILED;
  const stuckWarnMs = options.stuckWarnMs ?? DEFAULT_STUCK_WARN_MS;
  const stuckCritMs = options.stuckCritMs ?? DEFAULT_STUCK_CRIT_MS;
  const warnSqsTotal = options.warnSqsTotal ?? DEFAULT_WARN_SQS_TOTAL;
  const critSqsTotal = options.critSqsTotal ?? DEFAULT_CRIT_SQS_TOTAL;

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
    bullmq: {},
    stuckJobs: [],
    sqs: [],
  };

  // 1. Inspect BullMQ Queues
  const queueEntries = Object.entries(queues);
  for (const [qName, queue] of queueEntries) {
    if (!queue) continue;

    try {
      let counts = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 };
      if (typeof queue.getJobCounts === "function") {
        counts = await queue.getJobCounts("waiting", "active", "completed", "failed", "delayed");
      }

      details.bullmq[qName] = counts;

      // Check waiting backlog
      if (counts.waiting >= critWaiting) {
        escalate("CRITICAL", `Queue "${qName}" has CRITICAL waiting backlog: ${counts.waiting} jobs`);
      } else if (counts.waiting >= warnWaiting) {
        escalate("WARN", `Queue "${qName}" has elevated waiting backlog: ${counts.waiting} jobs`);
      }

      // Check failed count
      if (counts.failed >= critFailed) {
        escalate("CRITICAL", `Queue "${qName}" has high failed count: ${counts.failed} failed jobs`);
      } else if (counts.failed >= warnFailed) {
        escalate("WARN", `Queue "${qName}" has failed jobs: ${counts.failed} failed jobs`);
      }

      // Check active stuck jobs if queue supports getActive
      if (typeof queue.getActive === "function" && counts.active > 0) {
        const activeJobs = await queue.getActive(0, 50);
        for (const job of activeJobs) {
          const processedOn = job.processedOn || job.timestamp || nowMs;
          const activeDurationMs = nowMs - processedOn;

          if (activeDurationMs > stuckCritMs) {
            const minutes = (activeDurationMs / 60000).toFixed(1);
            escalate("CRITICAL", `Job ${job.id} in "${qName}" is stuck in active state for ${minutes}m`);
            details.stuckJobs.push({
              queue: qName,
              jobId: job.id,
              activeMinutes: Number(minutes),
              severity: "CRITICAL",
            });
          } else if (activeDurationMs > stuckWarnMs) {
            const minutes = (activeDurationMs / 60000).toFixed(1);
            escalate("WARN", `Job ${job.id} in "${qName}" has been active for ${minutes}m`);
            details.stuckJobs.push({
              queue: qName,
              jobId: job.id,
              activeMinutes: Number(minutes),
              severity: "WARN",
            });
          }
        }
      }
    } catch (err) {
      escalate("WARN", `Error reading BullMQ queue "${qName}": ${err.message}`);
    }
  }

  // 2. Inspect SQS Queues & DLQ
  if (sqsClient && Array.isArray(sqsQueues) && sqsQueues.length > 0) {
    for (const sqsConf of sqsQueues) {
      const qLabel = sqsConf.name || sqsConf.region || "sqs";
      try {
        let attrs = null;

        if (typeof sqsClient.send === "function") {
          // AWS SDK v3
          const { GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");
          const cmd = new GetQueueAttributesCommand({
            QueueUrl: sqsConf.queueUrl,
            AttributeNames: [
              "ApproximateNumberOfMessages",
              "ApproximateNumberOfMessagesNotVisible",
              "ApproximateNumberOfMessagesDelayed",
            ],
          });
          const res = await sqsClient.send(cmd);
          attrs = res.Attributes || {};
        } else if (typeof sqsClient.getQueueAttributes === "function") {
          // Mock or custom interface
          attrs = await sqsClient.getQueueAttributes(sqsConf.queueUrl);
        }

        if (attrs) {
          const visible = Number(attrs.ApproximateNumberOfMessages || 0);
          const inFlight = Number(attrs.ApproximateNumberOfMessagesNotVisible || 0);
          const delayed = Number(attrs.ApproximateNumberOfMessagesDelayed || 0);
          const total = visible + inFlight + delayed;

          const sqsInfo = {
            name: qLabel,
            visible,
            inFlight,
            delayed,
            total,
            dlqCount: 0,
          };

          // Check DLQ if configured
          if (sqsConf.dlqUrl) {
            let dlqAttrs = null;
            if (typeof sqsClient.send === "function") {
              const { GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");
              const dlqCmd = new GetQueueAttributesCommand({
                QueueUrl: sqsConf.dlqUrl,
                AttributeNames: ["ApproximateNumberOfMessages"],
              });
              const dlqRes = await sqsClient.send(dlqCmd);
              dlqAttrs = dlqRes.Attributes || {};
            } else if (typeof sqsClient.getQueueAttributes === "function") {
              dlqAttrs = await sqsClient.getQueueAttributes(sqsConf.dlqUrl);
            }

            const dlqCount = Number(dlqAttrs?.ApproximateNumberOfMessages || 0);
            sqsInfo.dlqCount = dlqCount;

            // ANY message in DLQ is CRITICAL
            if (dlqCount > 0) {
              escalate("CRITICAL", `SQS DLQ "${qLabel}" contains ${dlqCount} unhandled poison messages`);
            }
          }

          if (total >= critSqsTotal) {
            escalate("CRITICAL", `SQS Queue "${qLabel}" pending messages critically high: ${total}`);
          } else if (total >= warnSqsTotal) {
            escalate("WARN", `SQS Queue "${qLabel}" elevated message backlog: ${total}`);
          }

          details.sqs.push(sqsInfo);
        }
      } catch (err) {
        escalate("WARN", `Error querying SQS queue "${qLabel}": ${err.message}`);
      }
    }
  }

  const summary = worstStatus === "OK"
    ? "All queues and worker pipelines are healthy"
    : issues.join("; ");

  return {
    name: "queue_watcher",
    status: worstStatus,
    summary,
    details,
    timestamp: checkTime.toISOString(),
  };
}

module.exports = {
  checkQueueHealth,
  DEFAULT_WARN_WAITING,
  DEFAULT_CRIT_WAITING,
  DEFAULT_WARN_FAILED,
  DEFAULT_CRIT_FAILED,
  DEFAULT_STUCK_WARN_MS,
  DEFAULT_STUCK_CRIT_MS,
  DEFAULT_WARN_SQS_TOTAL,
  DEFAULT_CRIT_SQS_TOTAL,
};
