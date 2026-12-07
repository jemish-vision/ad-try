"use strict";

/**
 * AMS V2 subscription management: create, reconcile and archive V2 stream subscriptions.
 *
 * Rules (from the migration plan):
 * - Only for an ACTIVE account mapping that is allowed into V2; the call uses the mapping's
 *   owning authorization (grantConfigId).
 * - One current subscription per account + dataset + destination (unique index). A second create
 *   for the same one returns the existing record instead of calling Amazon again.
 * - The record is saved as CREATE_PENDING before calling Amazon. A timeout or network failure
 *   leaves CREATE_UNKNOWN: reconcile with Amazon before trying again, never create blindly.
 * - A 207 response is read item by item; success and errors are told apart by their content.
 * - V1 subscriptions are not touched.
 */

const crypto = require("node:crypto");

const DEFAULT_DATASET = "ads-performance-v1";

function createRequestBody({ advertiserAccountId, realm, datasetId = DEFAULT_DATASET }) {
    return {
        accessRequestedAccounts: [{ advertiserAccountId }],
        streamSubscriptions: [{
            destination: { s3Destination: { bucketArn: realm.bucketArn, notification: { queueArn: realm.queueArn } } },
            configuration: { dataset: { datasetId } },
        }],
    };
}

function findDeep(node, test, depth = 0) {
    if (!node || typeof node !== "object" || depth > 8) return null;
    for (const [key, value] of Object.entries(node)) {
        if (test(key, value)) return { key, value, parent: node };
        const nested = findDeep(value, test, depth + 1);
        if (nested) return nested;
    }
    return null;
}

/** True when a (207) answer contains any non-empty error item. */
function hasErrorItems(data) {
    return Boolean(findDeep(data, (key, value) => /^(error|errors)$/i.test(key)
        && ((Array.isArray(value) && value.length) || (value && typeof value === "object" && !Array.isArray(value)))));
}

/**
 * Read Amazon's answer to a create call.
 * @returns {{ outcome: "CREATED"|"FAILED"|"UNKNOWN", remoteSubscriptionId?, remoteStatus?, error? }}
 */
function readCreateResponse({ status, data }) {
    if (status >= 500 || status === 429) return { outcome: "UNKNOWN", error: `HTTP ${status}: ${JSON.stringify(data)}` };
    const id = findDeep(data, (key, value) => /^(streamSubscriptionId|subscriptionId)$/.test(key) && typeof value === "string" && value);
    const errors = hasErrorItems(data);
    if (id && status < 300) {
        // An id means the subscription exists at Amazon: keep it, and record any error items too.
        const remoteStatus = typeof id.parent.status === "string" ? id.parent.status : null;
        return { outcome: "CREATED", remoteSubscriptionId: id.value, remoteStatus, ...(errors ? { error: `HTTP ${status} with errors: ${JSON.stringify(data)}` } : {}) };
    }
    if (status >= 400 || errors) return { outcome: "FAILED", error: `HTTP ${status}: ${JSON.stringify(data)}` };
    return { outcome: "UNKNOWN", error: `HTTP ${status} without a subscription id: ${JSON.stringify(data)}` };
}

async function allowedMapping(AccountMapping, advertiserAccountId, realm, scope = {}) {
    const mapping = await AccountMapping.findOne({ ...scope, advertiserAccountId, realm: realm.realm, status: "ACTIVE", v2Allowed: true }).lean();
    if (!mapping) {
        throw new Error(`Account ${advertiserAccountId} has no ACTIVE, V2-allowed mapping in ${realm.realm}; run scripts/ams-v2-accounts.js map ... --allow first`);
    }
    return mapping;
}

/**
 * Create the subscription (or return the existing current one).
 * @returns {{ status: "EXISTS"|"CREATED"|"FAILED"|"UNKNOWN", subscription, request? , response? }}
 */
async function createSubscription({ Subscription, AccountMapping }, api, { realm, advertiserAccountId, datasetId = DEFAULT_DATASET, requestedBy = null, now = new Date(), scope }) {
    const mapping = await allowedMapping(AccountMapping, advertiserAccountId, realm, scope);
    const identity = { realm: realm.realm, advertiserAccountId, datasetId, "destination.bucketArn": realm.bucketArn, isCurrent: true };
    const existing = await Subscription.findOne(identity).lean();
    if (existing) {
        if (existing.localState === "CREATE_UNKNOWN") {
            throw new Error("A previous create timed out (CREATE_UNKNOWN). Run: node scripts/ams-v2-subscriptions.js reconcile first");
        }
        return { status: "EXISTS", subscription: existing };
    }

    const createAttemptId = crypto.randomUUID();
    let record;
    try {
        record = await Subscription.create({
            realm: realm.realm,
            advertiserAccountId,
            datasetId,
            destination: { bucketArn: realm.bucketArn, queueArn: realm.queueArn },
            localState: "CREATE_PENDING",
            isCurrent: true,
            grantConfigId: mapping.grantConfigId,
            requestedBy,
            createAttemptId,
        });
    } catch (error) {
        if (error?.code === 11000) return { status: "EXISTS", subscription: await Subscription.findOne(identity).lean() };
        throw error;
    }

    const request = createRequestBody({ advertiserAccountId, realm, datasetId });
    let response;
    try {
        response = await api.createSubscriptions(realm, mapping.grantConfigId, request);
    } catch (error) {
        await Subscription.updateOne({ _id: record._id }, { $set: { localState: "CREATE_UNKNOWN", lastError: `No response: ${error.message}` } });
        return { status: "UNKNOWN", subscription: await Subscription.findOne({ _id: record._id }).lean(), request };
    }
    const result = readCreateResponse(response);
    const set = { lastReconciledAt: now };
    if (result.outcome === "CREATED") Object.assign(set, { localState: "ACTIVE", remoteSubscriptionId: result.remoteSubscriptionId, remoteStatus: result.remoteStatus, lastError: result.error ? result.error.slice(0, 4000) : null });
    else if (result.outcome === "FAILED") Object.assign(set, { localState: "FAILED", isCurrent: false, lastError: result.error.slice(0, 4000) });
    else Object.assign(set, { localState: "CREATE_UNKNOWN", lastError: result.error.slice(0, 4000) });
    await Subscription.updateOne({ _id: record._id }, { $set: set });
    return { status: result.outcome, subscription: await Subscription.findOne({ _id: record._id }).lean(), request, response };
}

/** Subscriptions listed by Amazon for one authorization, as flat items (best effort over the raw response). */
function remoteItems(data) {
    const items = [];
    const walk = (node) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) return node.forEach(walk);
        const id = node.streamSubscriptionId || node.subscriptionId;
        if (typeof id === "string") {
            items.push({
                remoteSubscriptionId: id,
                status: typeof node.status === "string" ? node.status : null,
                datasetId: findDeep(node, (k, v) => k === "datasetId" && typeof v === "string")?.value || null,
                bucketArn: findDeep(node, (k, v) => k === "bucketArn" && typeof v === "string")?.value || null,
                queueArn: findDeep(node, (k, v) => k === "queueArn" && typeof v === "string")?.value || null,
                advertiserAccountId: findDeep(node, (k, v) => k === "advertiserAccountId" && typeof v === "string")?.value || null,
            });
            return;
        }
        Object.values(node).forEach(walk);
    };
    walk(data);
    return items;
}

function querySubscriptionPage(api, realm, configId, advertiserAccountId, nextToken) {
    return api.querySubscriptions(realm, configId, {
        accessRequestedAccounts: [{ advertiserAccountId }],
        ...(nextToken ? { nextToken } : {}),
    });
}

async function listForAccount(api, realm, grant, advertiserAccountId) {
    const remote = [];
    const seenTokens = new Set();
    let nextToken;
    do {
        const { status, data } = await querySubscriptionPage(api, realm, grant, advertiserAccountId, nextToken);
        if (status !== 200) return { error: `HTTP ${status}: ${JSON.stringify(data)}` };
        remote.push(...remoteItems(data));
        nextToken = data?.nextToken;
        if (nextToken && (typeof nextToken !== "string" || seenTokens.has(nextToken) || seenTokens.size >= 100)) {
            return { error: "Amazon subscription query could not finish pagination." };
        }
        seenTokens.add(nextToken);
    } while (nextToken);
    return { remote };
}

/**
 * Match local records with what Amazon lists for their authorization and account; update status and resolve
 * CREATE_UNKNOWN. Records Amazon does not list are reported, not changed: a query with another
 * authorization can legitimately return nothing.
 */
async function reconcile({ Subscription }, api, { realm, now = new Date() }) {
    const local = await Subscription.find({ realm: realm.realm, isCurrent: true }).lean();
    const byAccountAndGrant = new Map();
    for (const record of local) {
        const key = JSON.stringify([String(record.grantConfigId), record.advertiserAccountId]);
        if (!byAccountAndGrant.has(key)) byAccountAndGrant.set(key, []);
        byAccountAndGrant.get(key).push(record);
    }
    const report = [];
    for (const records of byAccountAndGrant.values()) {
        const { grantConfigId, advertiserAccountId } = records[0];
        const grant = String(grantConfigId);
        const { remote, error } = await listForAccount(api, realm, grant, advertiserAccountId);
        if (error) {
            report.push({ grant, advertiserAccountId, error });
            continue;
        }
        for (const record of records) {
            const matches = remote.filter(item => (!item.advertiserAccountId || item.advertiserAccountId === advertiserAccountId)
                && (record.remoteSubscriptionId ? item.remoteSubscriptionId === record.remoteSubscriptionId
                    : item.status === "ACTIVE" && item.datasetId === record.datasetId
                    && item.bucketArn === record.destination.bucketArn && item.queueArn === record.destination.queueArn));
            if (matches.length !== 1) {
                report.push({ id: String(record._id), advertiserAccountId, localState: record.localState, found: false,
                    ...(matches.length > 1 ? { error: "Multiple Amazon subscriptions match this record." } : {}) });
                continue;
            }
            const [match] = matches;
            const archived = /ARCHIVED|DELETED/i.test(match.status || "");
            await Subscription.updateOne({ _id: record._id }, {
                $set: {
                    remoteSubscriptionId: match.remoteSubscriptionId,
                    remoteStatus: match.status,
                    localState: archived ? "ARCHIVED" : "ACTIVE",
                    isCurrent: !archived,
                    lastReconciledAt: now,
                },
            });
            report.push({ id: String(record._id), advertiserAccountId: record.advertiserAccountId, found: true, remoteStatus: match.status });
        }
    }
    return report;
}

/**
 * Record a subscription that already exists at Amazon (for example created during the local
 * shadow run) in this database, without calling Amazon. Use when moving the V2 worker to the live
 * server, so live does not create a second subscription.
 */
async function adoptSubscription({ Subscription, AccountMapping }, { realm, advertiserAccountId, remoteSubscriptionId, remoteStatus = null, datasetId = DEFAULT_DATASET, now = new Date(), scope }) {
    if (!remoteSubscriptionId) throw new Error("--remote-id (Amazon's streamSubscriptionId) is required");
    const mapping = await allowedMapping(AccountMapping, advertiserAccountId, realm, scope);
    const identity = { realm: realm.realm, advertiserAccountId, datasetId, "destination.bucketArn": realm.bucketArn, isCurrent: true };
    const existing = await Subscription.findOne(identity).lean();
    if (existing) {
        if (existing.remoteSubscriptionId === remoteSubscriptionId) return { status: "EXISTS", subscription: existing };
        throw new Error(`A current subscription record already exists (${existing._id}, remote ${existing.remoteSubscriptionId || "none"})`);
    }
    const subscription = await Subscription.create({
        realm: realm.realm,
        advertiserAccountId,
        datasetId,
        destination: { bucketArn: realm.bucketArn, queueArn: realm.queueArn },
        remoteSubscriptionId,
        remoteStatus,
        localState: "ACTIVE",
        isCurrent: true,
        grantConfigId: mapping.grantConfigId,
        lastReconciledAt: now,
    });
    return { status: "ADOPTED", subscription };
}

/**
 * Read Amazon's answer to a delete call for one subscription. Archived only when the answer has
 * no error item and, for a 207, names this subscription among the results.
 * @returns {{ outcome: "ARCHIVED"|"FAILED"|"UNKNOWN", error? }}
 */
function readDeleteResponse({ status, data }, remoteSubscriptionId) {
    if (status >= 300) return { outcome: "FAILED", error: `HTTP ${status}: ${JSON.stringify(data)}` };
    if (hasErrorItems(data)) return { outcome: "FAILED", error: `HTTP ${status} with errors: ${JSON.stringify(data)}` };
    if (status === 207) {
        const named = findDeep(data, (key, value) => /^(streamSubscriptionId|subscriptionId)$/.test(key) && value === remoteSubscriptionId);
        if (!named) return { outcome: "UNKNOWN", error: `HTTP 207 does not mention ${remoteSubscriptionId}: ${JSON.stringify(data)}` };
    }
    return { outcome: "ARCHIVED" };
}

/** Ask Amazon to delete (archive) one V2 subscription by its local record id. */
async function archiveSubscription({ Subscription }, api, { realm, id, now = new Date() }) {
    const record = await Subscription.findOne({ _id: id }).lean();
    if (!record) throw new Error(`No V2 subscription record ${id}`);
    if (!record.remoteSubscriptionId) throw new Error("This record has no Amazon subscription id yet; reconcile first");
    await Subscription.updateOne({ _id: record._id }, { $set: { localState: "ARCHIVE_PENDING" } });
    let response;
    try {
        response = await api.deleteSubscriptions(realm, record.grantConfigId, { streamSubscriptionIds: [record.remoteSubscriptionId] });
    } catch (error) {
        await Subscription.updateOne({ _id: record._id }, { $set: { localState: "ACTIVE", lastError: `Archive outcome unknown (${error.message}); run reconcile` } });
        return { status: "UNKNOWN", response: null };
    }
    const result = readDeleteResponse(response, record.remoteSubscriptionId);
    if (result.outcome === "ARCHIVED") {
        await Subscription.updateOne({ _id: record._id }, { $set: { localState: "ARCHIVED", isCurrent: false, lastReconciledAt: now, lastError: null } });
        return { status: "ARCHIVED", response };
    }
    const note = result.outcome === "FAILED" ? `Archive failed: ${result.error}` : `Archive outcome unclear, run reconcile: ${result.error}`;
    await Subscription.updateOne({ _id: record._id }, { $set: { localState: "ACTIVE", lastError: note.slice(0, 4000) } });
    return { status: result.outcome, response };
}

module.exports = { DEFAULT_DATASET, createRequestBody, readCreateResponse, readDeleteResponse, createSubscription, adoptSubscription, reconcile, archiveSubscription, remoteItems, querySubscriptionPage };
