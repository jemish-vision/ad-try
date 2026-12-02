"use strict";

/**
 * AMS V2 durable inbox: notifications as received, and one task per delivered file.
 *
 * Order of work for a notification: save it, create its file tasks, mark it ACCOUNTED, and only
 * then delete the SQS message. Every save is safe to repeat (unique keys), so a crash at any
 * point just means SQS delivers again and the saves are no-ops.
 *
 * File tasks are claimed with a lease. A worker that dies stops renewing; once the lease has
 * expired another worker claims the task and processes the file again (fact writes are safe to
 * repeat). Failures retry with backoff; a task is QUARANTINED after MAX_ATTEMPTS or at once for
 * a permanent problem (for example a file whose columns do not match the confirmed mapping).
 */

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 120; // replay evidence: notifications and finished tasks
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

const taskKeyOf = ({ bucket, key }) => `${bucket}/${key}`;
const isDuplicateKey = (error) => error?.code === 11000 || error?.code === 11001;

async function upsertWithRetry(model, filter, update) {
    try {
        return await model.updateOne(filter, update, { upsert: true });
    } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        // A concurrent writer inserted the same document: apply the update to it instead.
        const { $setOnInsert, ...rest } = update;
        return Object.keys(rest).length ? model.updateOne(filter, rest) : { matchedCount: 1, upsertedCount: 0 };
    }
}

/** Save the notification exactly as received (once per queue + SQS message id). */
async function recordNotification({ Notification }, { realm, queueArn, sqsMessageId, sentAt = null, rawBody, now = new Date() }) {
    await upsertWithRetry(Notification, { queueArn, sqsMessageId }, {
        $setOnInsert: {
            realm: realm.realm || realm,
            queueArn,
            sqsMessageId,
            sentAt,
            receivedAt: now,
            rawBody,
            state: "RECEIVED",
            taskKeys: [],
            expireAt: new Date(now.getTime() + RETENTION_DAYS * DAY_MS),
        },
    });
    return Notification.findOne({ queueArn, sqsMessageId }).lean();
}

async function markNotification({ Notification }, { queueArn, sqsMessageId }, state, extra = {}) {
    await Notification.updateOne({ queueArn, sqsMessageId }, { $set: { state, ...extra } });
}

/**
 * Create (or find) one task per file. A file seen again with a different ETag after it was
 * finished is reset to PENDING so the new content is processed.
 * @returns {{ taskKeys: string[], created: number, reset: number }}
 */
async function upsertTasks({ FileTask }, realm, objects, { datasetId = null, notificationId = null, now = new Date() } = {}) {
    const taskKeys = [];
    let created = 0;
    let reset = 0;
    for (const object of objects) {
        const taskKey = taskKeyOf(object);
        taskKeys.push(taskKey);
        const update = {
            $setOnInsert: {
                taskKey,
                realm: realm.realm || realm,
                bucket: object.bucket,
                key: object.key,
                versionId: object.versionId || null,
                etag: object.etag || null,
                size: object.size ?? null,
                datasetId: datasetId || null,
                state: "PENDING",
                attempts: 0,
                nextAttemptAt: null,
                notificationIds: notificationId ? [notificationId] : [],
            },
        };
        const result = await upsertWithRetry(FileTask, { taskKey }, update);
        if (result.upsertedCount) created += 1;
        else if (notificationId) await FileTask.updateOne({ taskKey }, { $addToSet: { notificationIds: notificationId } });

        if (!result.upsertedCount && object.etag) {
            const changed = await FileTask.updateOne(
                { taskKey, etag: { $ne: object.etag }, state: { $in: ["DONE", "QUARANTINED", "FAILED"] } },
                {
                    $set: {
                        etag: object.etag,
                        versionId: object.versionId || null,
                        size: object.size ?? null,
                        state: "PENDING",
                        attempts: 0,
                        nextAttemptAt: null,
                        lastError: null,
                        completedAt: null,
                        expireAt: null,
                    },
                },
            );
            if (changed.matchedCount) reset += 1;
        }
    }
    return { taskKeys, created, reset };
}

/** Claim the oldest runnable task (or one whose previous worker's lease expired). */
async function claimTask({ FileTask }, { owner, realms, now = new Date(), leaseMs }) {
    const filter = {
        $or: [
            { state: "PENDING", $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
            { state: "PROCESSING", leaseUntil: { $lte: now } },
        ],
    };
    if (realms) filter.realm = { $in: realms };
    return FileTask.findOneAndUpdate(
        filter,
        { $set: { state: "PROCESSING", leaseOwner: owner, leaseUntil: new Date(now.getTime() + leaseMs) }, $inc: { attempts: 1 } },
        { sort: { createdAt: 1 }, new: true },
    ).lean();
}

async function renewTask({ FileTask }, task, owner, now, leaseMs) {
    const result = await FileTask.updateOne(
        { _id: task._id, state: "PROCESSING", leaseOwner: owner },
        { $set: { leaseUntil: new Date(now.getTime() + leaseMs) } },
    );
    return result.matchedCount === 1;
}

async function completeTask({ FileTask }, task, owner, { rowsRead = 0, rowsApplied = 0, now = new Date() } = {}) {
    const result = await FileTask.updateOne(
        { _id: task._id, state: "PROCESSING", leaseOwner: owner },
        {
            $set: {
                state: "DONE",
                completedAt: now,
                expireAt: new Date(now.getTime() + RETENTION_DAYS * DAY_MS),
                rowsRead,
                rowsApplied,
                lastError: null,
                leaseOwner: null,
                leaseUntil: null,
            },
        },
    );
    return result.matchedCount === 1;
}

/** Record a failure: retry later with backoff, or quarantine when permanent or out of attempts. */
async function failTask({ FileTask }, task, owner, error, { now = new Date(), permanent = false } = {}) {
    const attempts = task.attempts || 1;
    const quarantine = permanent || attempts >= MAX_ATTEMPTS;
    const message = String(error?.message || error).slice(0, 2000);
    const set = quarantine
        ? { state: "QUARANTINED", lastError: message, leaseOwner: null, leaseUntil: null }
        : {
            state: "PENDING",
            lastError: message,
            leaseOwner: null,
            leaseUntil: null,
            nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]),
        };
    await FileTask.updateOne({ _id: task._id, leaseOwner: owner }, { $set: set });
    return quarantine ? "QUARANTINED" : "RETRY";
}

/** Put quarantined/failed tasks back in the queue (after the cause has been fixed). */
async function requeueTasks({ FileTask }, filter) {
    const result = await FileTask.updateMany(
        { ...filter, state: { $in: ["QUARANTINED", "FAILED"] } },
        { $set: { state: "PENDING", attempts: 0, nextAttemptAt: null, lastError: null, leaseOwner: null, leaseUntil: null } },
    );
    return result.modifiedCount ?? result.matchedCount ?? 0;
}

module.exports = {
    MAX_ATTEMPTS,
    RETENTION_DAYS,
    taskKeyOf,
    recordNotification,
    markNotification,
    upsertTasks,
    claimTask,
    renewTask,
    completeTask,
    failTask,
    requeueTasks,
};
