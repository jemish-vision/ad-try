"use strict";

/**
 * AMS V2 notification capture: SQS -> durable inbox. One loop per realm.
 *
 * For every received message: save the raw message, find its files, create one task per file,
 * mark the message ACCOUNTED, and only then delete it from SQS. A message that names no usable
 * file is kept as REJECTED and NOT deleted, so after the queue's maximum receives it lands in the
 * dead-letter queue instead of being lost. While a batch is being saved its visibility is extended.
 */

const {
    ReceiveMessageCommand,
    DeleteMessageBatchCommand,
    ChangeMessageVisibilityBatchCommand,
} = require("@aws-sdk/client-sqs");
const { parseNotification } = require("./notifications.cjs");
const inbox = require("./inbox.cjs");

const sleep = (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function handleMessage(models, realm, message, now) {
    const sentTimestamp = Number(message.Attributes?.SentTimestamp);
    const identity = { queueArn: realm.queueArn, sqsMessageId: message.MessageId };
    await inbox.recordNotification(models, {
        realm,
        ...identity,
        sentAt: Number.isFinite(sentTimestamp) && sentTimestamp > 0 ? new Date(sentTimestamp) : null,
        rawBody: message.Body || "",
        now,
    });
    const parsed = parseNotification(message.Body || "", realm);
    if (!parsed.objects.length) {
        await inbox.markNotification(models, identity, "REJECTED", { rejectReason: parsed.problems.join("; ").slice(0, 2000) });
        return { outcome: "REJECTED", problems: parsed.problems };
    }
    const { taskKeys, created } = await inbox.upsertTasks(models, realm, parsed.objects, {
        datasetId: parsed.datasetId,
        notificationId: message.MessageId,
        now,
    });
    await inbox.markNotification(models, identity, "ACCOUNTED", {
        taskKeys,
        datasetId: parsed.datasetId,
        rejectReason: parsed.problems.length ? parsed.problems.join("; ").slice(0, 2000) : null,
    });
    return { outcome: "ACCOUNTED", files: taskKeys.length, created, problems: parsed.problems };
}

async function inChunks(items, size, fn) {
    for (let index = 0; index < items.length; index += size) await fn(items.slice(index, index + size));
}

/**
 * Receive and handle one batch. Returns counts; throws only on SQS/database errors.
 */
async function captureOnce({ sqs, models, realm, config, log = () => {}, clock = () => new Date(), signal }) {
    const response = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: realm.queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: config.visibilitySeconds,
        MessageSystemAttributeNames: ["SentTimestamp", "ApproximateReceiveCount"],
    }), signal ? { abortSignal: signal } : undefined);
    const messages = response.Messages || [];
    const counts = { received: messages.length, accounted: 0, rejected: 0, files: 0, deleteFailures: 0 };
    if (!messages.length) return counts;

    const keepAlive = setInterval(() => {
        inChunks(messages, 10, (chunk) => sqs.send(new ChangeMessageVisibilityBatchCommand({
            QueueUrl: realm.queueUrl,
            Entries: chunk.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: config.visibilitySeconds })),
        }))).catch((error) => log("warn", `[${realm.realm}] visibility extension failed: ${error.message}`));
    }, Math.max(10_000, Math.floor(config.visibilitySeconds * 1000 / 3)));

    const done = [];
    try {
        for (const message of messages) {
            const result = await handleMessage(models, realm, message, clock());
            if (result.outcome === "ACCOUNTED") {
                counts.accounted += 1;
                counts.files += result.files;
                done.push(message);
                if (result.problems.length) log("warn", `[${realm.realm}] message ${message.MessageId}: ${result.problems.join("; ")}`);
            } else {
                counts.rejected += 1;
                log("error", `[${realm.realm}] message ${message.MessageId} kept for investigation (not deleted): ${result.problems.join("; ")}`);
            }
        }
    } finally {
        clearInterval(keepAlive);
    }

    await inChunks(done, 10, async (chunk) => {
        const result = await sqs.send(new DeleteMessageBatchCommand({
            QueueUrl: realm.queueUrl,
            Entries: chunk.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })),
        }));
        counts.deleteFailures += result.Failed?.length || 0;
    });
    if (counts.deleteFailures) {
        log("warn", `[${realm.realm}] ${counts.deleteFailures} SQS delete(s) failed; those messages return and are recognised as already saved`);
    }
    return counts;
}

/** Capture until `signal` aborts. Errors are logged and retried after a pause. */
async function runCapture(deps) {
    const { realm, log = () => {}, signal } = deps;
    log("info", `[${realm.realm}] capture started on ${realm.queueUrl}`);
    while (!signal?.aborted) {
        try {
            const counts = await captureOnce(deps);
            if (counts.received) log("info", `[${realm.realm}] received ${counts.received}, accounted ${counts.accounted}, rejected ${counts.rejected}, files ${counts.files}`);
        } catch (error) {
            if (signal?.aborted) break;
            log("error", `[${realm.realm}] capture error: ${error.message}`);
            await sleep(5000, signal);
        }
    }
    log("info", `[${realm.realm}] capture stopped`);
}

module.exports = { captureOnce, runCapture, handleMessage };
