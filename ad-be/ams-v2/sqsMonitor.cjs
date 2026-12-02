"use strict";

/**
 * AMS V2 queues in the scheduled SQS monitor (cronMonitorSQSMessageCount).
 * Alerts when a V2 notification queue backs up (same threshold as V1) or when a V2 dead-letter
 * queue holds anything (those notifications failed 5 times and need a person).
 */

const { GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");

const BACKLOG_THRESHOLD = 10000;

async function counts(sqs, url) {
    const { Attributes: a = {} } = await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: url,
        AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"],
    }));
    const visible = Number(a.ApproximateNumberOfMessages) || 0;
    const inFlight = Number(a.ApproximateNumberOfMessagesNotVisible) || 0;
    const delayed = Number(a.ApproximateNumberOfMessagesDelayed) || 0;
    return { visible, inFlight, delayed, total: visible + inFlight + delayed };
}

/**
 * @param deps { config (loadAmsV2Config), sqsFor(realm), alert({ queueName, visibleCount, inFlightCount, delayedCount, totalCount }), log? }
 * @returns {Array<{ realm, queue, dlq, alerted: string[] }>}
 */
async function checkV2Queues({ config, sqsFor, alert, log = () => {} }) {
    const report = [];
    for (const realm of config.realms) {
        const entry = { realm: realm.realm, alerted: [] };
        try {
            const sqs = sqsFor(realm);
            entry.queue = await counts(sqs, realm.queueUrl);
            entry.dlq = await counts(sqs, realm.dlqUrl);
            if (entry.queue.total > BACKLOG_THRESHOLD) {
                await alert({ queueName: `${realm.realm} AMS V2 queue`, visibleCount: entry.queue.visible, inFlightCount: entry.queue.inFlight, delayedCount: entry.queue.delayed, totalCount: entry.queue.total });
                entry.alerted.push("backlog");
            }
            if (entry.dlq.visible > 0) {
                await alert({ queueName: `${realm.realm} AMS V2 dead-letter queue`, visibleCount: entry.dlq.visible, inFlightCount: entry.dlq.inFlight, delayedCount: entry.dlq.delayed, totalCount: entry.dlq.total });
                entry.alerted.push("dead-letter");
            }
        } catch (error) {
            entry.error = error.message;
            log(`AMS V2 queue check ${realm.realm} failed: ${error.message}`);
        }
        report.push(entry);
    }
    return report;
}

module.exports = { checkV2Queues, BACKLOG_THRESHOLD };
