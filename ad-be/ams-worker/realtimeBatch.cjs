const crypto = require("node:crypto");
const mongoose = require("mongoose");
const moment = require("moment-timezone");

const TRAFFIC_DATASETS = new Set(["sp-traffic", "sb-traffic", "sd-traffic"]);
const DEFAULT_LEASE_TTL_MS = 180_000;
const LEASE_CONCURRENCY = 25;

function finiteNumber(value, field) {
    const number = Number(value);
    if (value === undefined || value === null || value === "" || !Number.isFinite(number)) {
        throw new Error(`Invalid ${field}`);
    }
    return number;
}

function isDuplicateKeyError(error) {
    if (!error) return false;
    if (error.code === 11000 || error.code === 11001) return true;
    if (Array.isArray(error.writeErrors) && error.writeErrors.length > 0) {
        return error.writeErrors.every((entry) => entry && (entry.code === 11000 || entry.code === 11001));
    }
    return typeof error.message === "string" && error.message.includes("E11000");
}

function isLegacyCompleted(doc) {
    return Boolean(doc) && (doc.state === "COMPLETED" || doc.state === undefined);
}

async function execQuery(queryOrPromise) {
    if (queryOrPromise && typeof queryOrPromise.lean === "function") {
        return queryOrPromise.lean();
    }
    return queryOrPromise;
}

async function mapWithConcurrency(items, concurrency, fn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await fn(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

function trafficInstructions(body, profile) {
    if (!TRAFFIC_DATASETS.has(body.dataset_id)) throw new Error("Unsupported traffic dataset");
    if (!body.time_window_start || !moment(body.time_window_start, moment.ISO_8601, true).isValid()) {
        throw new Error("Invalid time_window_start");
    }
    if (!profile?.configId || !Number.isFinite(Number(profile.profileId))) {
        throw new Error("Invalid profile");
    }

    const timezone = profile.timezone || "UTC";
    const start = moment(body.time_window_start, moment.ISO_8601, true).tz(timezone);
    const reportDate = start.format("YYYY-MM-DD");
    const campaignId = finiteNumber(body.campaign_id, "campaign_id");
    const adGroupId = finiteNumber(body.ad_group_id, "ad_group_id");
    const keywordId = finiteNumber(body.keyword_id ?? body.target_id, "keyword_id/target_id");
    const impressions = finiteNumber(body.impressions ?? 0, "impressions");
    const clicks = finiteNumber(body.clicks ?? 0, "clicks");
    const cost = finiteNumber(body.cost ?? 0, "cost");
    if (!body.marketplace_id) throw new Error("Missing marketplace_id");

    const placement = {
        "Other on-Amazon": "Rest of Search",
        "Other Placements": "Rest of Search",
        "Detail Page on-Amazon": "Product Pages",
        "Top of Search on-Amazon": "Top of Search",
        "Top of Search": "Top of Search",
    }[body.placement] || "";
    const type = body.dataset_id.slice(0, 2).toUpperCase();
    const hourlyFilter = {
        configId: profile.configId,
        profileId: profile.profileId,
        reportDate,
        campaignId,
        adGroupId,
        keywordId,
        placement,
        startTime: start.format("HH:mm"),
        type,
    };
    const hourlySet = {
        marketplaceId: body.marketplace_id,
        endTime: start.clone().add(1, "hour").format("HH:mm"),
    };
    if (body.keyword_text !== undefined) hourlySet.keywordText = body.keyword_text;
    if (body.match_type !== undefined) hourlySet.matchType = body.match_type;

    return {
        campaignKind: type,
        windowStart: start.toDate(),
        hourly: {
            filter: hourlyFilter,
            inc: { impressions, clicks, spends: cost },
            set: hourlySet,
        },
        campaign: {
            configId: profile.configId,
            profileId: profile.profileId,
            campaignId,
            reportDate,
            type,
        },
    };
}

function messageKey(item, queueUrl) {
    if (item.kind === "traffic") {
        return String(item.body.idempotency_id || `sqs:${queueUrl}:${item.messageId}`);
    }
    return `staged:${queueUrl}:${item.messageId}`;
}

function stagedDocument(item, queueUrl) {
    const hash = crypto.createHash("sha256").update(`${queueUrl}:${item.messageId}`).digest();
    return {
        _id: new mongoose.Types.ObjectId(hash.subarray(0, 12)),
        messageId: item.messageId,
        receiptHandle: item.receiptHandle,
        body: item.body,
        message: item.message,
        // When SQS received the message: orders conversion snapshots that carry no timestamp.
        sentAt: item.sentAt instanceof Date && Number.isFinite(item.sentAt.getTime()) ? item.sentAt : null,
    };
}

/**
 * Atomically acquire an exclusive lease for an idempotency key on standalone MongoDB.
 * Legacy records without a `state` field are treated as COMPLETED.
 */
async function acquireMessageLease(processedModel, key, leaseOwner, now = new Date(), leaseTtlMs = DEFAULT_LEASE_TTL_MS) {
    const nowMs = now.getTime();
    const leaseUntil = new Date(nowMs + leaseTtlMs);

    try {
        await processedModel.updateOne(
            { idempotencyId: key },
            {
                $setOnInsert: {
                    idempotencyId: key,
                    state: "IN_PROGRESS",
                    leaseOwner: null,
                    leaseUntil: new Date(0),
                    campaignApplied: false,
                    hourlyApplied: false,
                    stagedApplied: false,
                    conversionApplied: false,
                    managementApplied: false,
                    createdAt: now,
                },
            },
            { upsert: true },
        );
    } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
    }

    const leasedDoc = await execQuery(
        processedModel.findOneAndUpdate(
            {
                idempotencyId: key,
                state: "IN_PROGRESS",
                $or: [
                    { leaseUntil: { $lte: now } },
                    { leaseUntil: { $exists: false } },
                    { leaseUntil: null },
                ],
            },
            { $set: { leaseOwner, leaseUntil } },
            { returnDocument: "after", new: true },
        ),
    );

    if (leasedDoc) {
        return { status: "LEASED", doc: leasedDoc };
    }

    const existing = await execQuery(processedModel.findOne({ idempotencyId: key }));
    if (isLegacyCompleted(existing)) {
        return { status: "COMPLETED", doc: existing };
    }
    return { status: "BUSY", doc: existing || null };
}

async function releaseMessageLease(processedModel, key, leaseOwner) {
    await processedModel.updateOne(
        { idempotencyId: key, state: "IN_PROGRESS", leaseOwner },
        { $set: { leaseUntil: new Date(0) }, $unset: { leaseOwner: "" } },
    );
}

async function markMessageCompleted(processedModel, key, leaseOwner, extraSet = {}) {
    await processedModel.updateOne(
        { idempotencyId: key, leaseOwner },
        {
            $set: { state: "COMPLETED", completedAt: new Date(), ...extraSet },
            $unset: { leaseOwner: "", leaseUntil: "" },
        },
    );
}

async function runBulkWithPartialTracking(model, ops, { ignoreDuplicate = false } = {}) {
    if (!ops.length) {
        return { succeededIndexes: new Set(), failedErrors: new Map() };
    }
    try {
        const result = await model.bulkWrite(ops, { ordered: false });
        return {
            matchedCount: result?.matchedCount,
            succeededIndexes: new Set(ops.map((_, index) => index)),
            failedErrors: new Map(),
        };
    } catch (error) {
        const failedErrors = new Map();
        if (Array.isArray(error?.writeErrors) && error.writeErrors.length > 0) {
            for (const writeErr of error.writeErrors) {
                if (ignoreDuplicate && (writeErr.code === 11000 || writeErr.code === 11001)) {
                    continue;
                }
                const message = writeErr.errmsg || writeErr.message || error.message || "Bulk write item failed";
                failedErrors.set(writeErr.index, new Error(message));
            }
            const succeededIndexes = new Set();
            for (let i = 0; i < ops.length; i++) {
                if (!failedErrors.has(i)) succeededIndexes.add(i);
            }
            return { succeededIndexes, failedErrors };
        }
        for (let i = 0; i < ops.length; i++) {
            failedErrors.set(i, error instanceof Error ? error : new Error(String(error)));
        }
        return { succeededIndexes: new Set(), failedErrors };
    }
}

const HOURLY_IDENTITY_FIELDS = [
    "configId", "profileId", "reportDate", "campaignId", "adGroupId",
    "keywordId", "placement", "startTime", "type",
];
const CAMPAIGN_IDENTITY_FIELDS = ["configId", "profileId", "campaignId", "reportDate", "type"];
// Keep application evidence for the lifetime of the hourly row. A count-limited list
// can evict an unfinished message after its $inc landed but before progress persisted.
// Later traffic must not make retrying that message apply its delta again.
const OR_CHUNK_SIZE = 200;

function identityOf(doc, fields) {
    return JSON.stringify(fields.map((field) => {
        const value = doc?.[field];
        return value === undefined || value === null ? null : String(value);
    }));
}

function pickFields(doc, fields) {
    const out = {};
    for (const field of fields) out[field] = doc[field];
    return out;
}

/**
 * Make sure one document exists per identity, then return the lowest _id for each.
 * Writes then target that single document by _id, so the per-document conditions
 * below stay correct even if historical duplicates exist (non-unique index fallback).
 */
async function resolveTargetDocuments(model, filtersByIdentity, fields, setOnInsertByIdentity) {
    const failed = new Map();
    const identities = [...filtersByIdentity.keys()];
    const ensureOps = identities.map((identity) => ({
        updateOne: {
            filter: filtersByIdentity.get(identity),
            update: { $setOnInsert: setOnInsertByIdentity.get(identity) },
            upsert: true,
        },
    }));
    const ensured = await runBulkWithPartialTracking(model, ensureOps, { ignoreDuplicate: true });
    for (const [index, error] of ensured.failedErrors.entries()) failed.set(identities[index], error);

    const ids = new Map();
    const lookups = identities.filter((identity) => !failed.has(identity));
    for (let index = 0; index < lookups.length; index += OR_CHUNK_SIZE) {
        const chunk = lookups.slice(index, index + OR_CHUNK_SIZE);
        const projection = Object.fromEntries([["_id", 1], ...fields.map((field) => [field, 1])]);
        const docs = await execQuery(model.find(
            { $or: chunk.map((identity) => filtersByIdentity.get(identity)) },
            projection,
            { sort: { _id: 1 } },
        ));
        for (const doc of docs || []) {
            const identity = identityOf(doc, fields);
            if (!ids.has(identity)) ids.set(identity, doc._id);
        }
    }
    for (const identity of lookups) {
        if (!ids.has(identity)) failed.set(identity, new Error("Target document missing after upsert"));
    }
    return { ids, failed };
}

/**
 * Apply traffic deltas to hourly rows exactly once per message.
 * The $inc and the message id are written in one single-document update, so a crash,
 * retry or second worker can never add the same message twice (no transactions needed).
 */
async function applyHourlyTraffic(hourlyModel, writes) {
    const filtersByIdentity = new Map();
    const setOnInsertByIdentity = new Map();
    for (const write of writes) {
        const identity = identityOf(write.filter, HOURLY_IDENTITY_FIELDS);
        if (!filtersByIdentity.has(identity)) {
            filtersByIdentity.set(identity, pickFields(write.filter, HOURLY_IDENTITY_FIELDS));
            setOnInsertByIdentity.set(identity, { ...write.set });
        }
    }
    const { ids, failed } = await resolveTargetDocuments(
        hourlyModel, filtersByIdentity, HOURLY_IDENTITY_FIELDS, setOnInsertByIdentity,
    );

    const failedErrors = new Map();
    const opIndexes = [];
    const ops = [];
    writes.forEach((write, index) => {
        const identity = identityOf(write.filter, HOURLY_IDENTITY_FIELDS);
        if (failed.has(identity)) {
            failedErrors.set(index, failed.get(identity));
            return;
        }
        opIndexes.push(index);
        ops.push({
            updateOne: {
                filter: { _id: ids.get(identity), streamMessageIds: { $ne: write.key }, v1TransferPending: { $ne: true }, source: { $ne: "AMS_V2" } },
                update: {
                    $inc: { ...write.inc, v1WriteRevision: 1 },
                    $set: { ...write.set },
                    $push: { streamMessageIds: { $each: [write.key] } },
                },
            },
        });
    });
    const applied = await runBulkWithPartialTracking(hourlyModel, ops);
    for (const [opIndex, error] of applied.failedErrors.entries()) failedErrors.set(opIndexes[opIndex], error);
    // A row can be frozen or removed by a transfer between resolving it and writing.
    // Only a persisted message id proves that an unmatched operation is safe to acknowledge.
    if (applied.matchedCount !== ops.length && applied.succeededIndexes.size) {
        const targets = await execQuery(hourlyModel.find({ _id: { $in: ops.map((op) => op.updateOne.filter._id) } }, { _id: 1, streamMessageIds: 1 }));
        const recorded = new Map(targets.map((row) => [String(row._id), new Set(row.streamMessageIds || [])]));
        for (const opIndex of applied.succeededIndexes) {
            const index = opIndexes[opIndex];
            const id = ops[opIndex].updateOne.filter._id;
            if (!recorded.get(String(id))?.has(writes[index].key)) {
                failedErrors.set(index, new Error("Hourly row moved while applying traffic; retry"));
            }
        }
    }
    return { failedErrors };
}

/**
 * Store a conversion snapshot on its hourly row unless a newer snapshot is already there.
 * The version check and the write are one single-document update.
 */
async function applyHourlyConversion(hourlyModel, { filter, set, version }) {
    const identity = identityOf(filter, HOURLY_IDENTITY_FIELDS);
    const { ids, failed } = await resolveTargetDocuments(
        hourlyModel,
        new Map([[identity, pickFields(filter, HOURLY_IDENTITY_FIELDS)]]),
        HOURLY_IDENTITY_FIELDS,
        new Map([[identity, { marketplaceId: set.marketplaceId, endTime: set.endTime }]]),
    );
    if (failed.has(identity)) throw failed.get(identity);

    const id = ids.get(identity);
    const result = await hourlyModel.updateOne(
        {
            _id: id,
            v1TransferPending: { $ne: true },
            source: { $ne: "AMS_V2" },
            ...(version ? { $or: [
                { conversionUpdatedAt: { $exists: false } },
                { conversionUpdatedAt: null },
                { conversionUpdatedAt: { $lte: version } },
            ] } : {}),
        },
        { $set: version ? { ...set, conversionUpdatedAt: version } : set, $inc: { v1WriteRevision: 1 } },
    );
    if (result?.matchedCount === 0) {
        const current = await execQuery(hourlyModel.findOne({ _id: id }));
        if (!current || current.v1TransferPending || current.source === "AMS_V2") {
            throw new Error("Hourly row moved while applying conversions; retry");
        }
    }
    return { applied: result?.matchedCount !== 0 };
}

/**
 * Recalculate campaign-day streaming totals from the hourly rows.
 * Setting totals from the source (instead of $inc) is safe to repeat. computedAt stops
 * a slower worker that read older hourly data from overwriting a newer result.
 * bulkWrite updateOne is used on purpose: the campaign models' findOneAndUpdate hook
 * rewrites updates and would reset acos/roas/cpc/cvr/ctr.
 */
async function recomputeCampaignTotals(hourlyModel, campaignModels, targets) {
    const failed = new Map();
    const unique = new Map();
    for (const target of targets) {
        const identity = identityOf(target, CAMPAIGN_IDENTITY_FIELDS);
        if (!unique.has(identity)) unique.set(identity, pickFields(target, CAMPAIGN_IDENTITY_FIELDS));
    }
    if (!unique.size) return { failed };

    const computedAt = new Date();
    const totals = new Map();
    const identities = [...unique.keys()];
    try {
        for (let index = 0; index < identities.length; index += OR_CHUNK_SIZE) {
            const chunk = identities.slice(index, index + OR_CHUNK_SIZE).map((identity) => unique.get(identity));
            const sum = (field) => ({ $sum: { $ifNull: [`$${field}`, 0] } });
            const rows = await hourlyModel.aggregate([
                { $match: { $or: chunk } },
                {
                    $group: {
                        _id: {
                            configId: "$configId", profileId: "$profileId", campaignId: "$campaignId",
                            reportDate: "$reportDate", type: "$type",
                        },
                        impressions: sum("impressions"),
                        clicks: sum("clicks"),
                        spends: sum("spends"),
                        sales: sum("sales"),
                        units: sum("units"),
                        orders: sum("orders"),
                    },
                },
            ]);
            for (const row of rows || []) totals.set(identityOf(row._id, CAMPAIGN_IDENTITY_FIELDS), row);
        }
    } catch (error) {
        for (const identity of identities) failed.set(identity, error);
        return { failed };
    }

    for (const kind of ["SP", "SB", "SD"]) {
        const model = campaignModels[kind];
        const kindIdentities = identities.filter((identity) => unique.get(identity).type === kind && totals.has(identity));
        if (!kindIdentities.length) continue;
        if (!model) {
            for (const identity of kindIdentities) failed.set(identity, new Error(`No campaign model for ${kind}`));
            continue;
        }
        const campaignFilter = (identity) => {
            const { configId, profileId, campaignId, reportDate } = unique.get(identity);
            return { profileId, configId, campaignId, reportDate };
        };
        const ensured = await runBulkWithPartialTracking(model, kindIdentities.map((identity) => ({
            updateOne: {
                filter: campaignFilter(identity),
                update: { $setOnInsert: { "streaming.lastSyncAt": computedAt } },
                upsert: true,
            },
        })), { ignoreDuplicate: true });
        for (const [index, error] of ensured.failedErrors.entries()) failed.set(kindIdentities[index], error);

        const ready = kindIdentities.filter((identity) => !failed.has(identity));
        const written = await runBulkWithPartialTracking(model, ready.map((identity) => {
            const row = totals.get(identity);
            return {
                updateOne: {
                    filter: {
                        ...campaignFilter(identity),
                        $or: [
                            { "streaming.computedAt": { $exists: false } },
                            { "streaming.computedAt": null },
                            { "streaming.computedAt": { $lte: computedAt } },
                        ],
                    },
                    update: {
                        $set: {
                            "streaming.impressions": row.impressions,
                            "streaming.clicks": row.clicks,
                            "streaming.spend": row.spends,
                            "streaming.sales": row.sales,
                            "streaming.units": row.units,
                            "streaming.orders": row.orders,
                            "streaming.computedAt": computedAt,
                            "streaming.lastSyncAt": new Date(),
                        },
                    },
                },
            };
        }));
        for (const [index, error] of written.failedErrors.entries()) failed.set(ready[index], error);
    }
    return { failed };
}

async function persistStepProgress(processedModel, entries, leaseOwner, flagField) {
    if (!entries.length) return;
    const keys = entries.map((entry) => entry.key);
    await processedModel.updateMany(
        { idempotencyId: { $in: keys }, state: "IN_PROGRESS", leaseOwner },
        { $set: { [flagField]: true } },
    );
    for (const entry of entries) {
        entry.doc[flagField] = true;
    }
}

/**
 * Persist a batch without MongoDB transactions (safe on standalone MongoDB instances).
 * Uses atomic per-message leases and step progress so crashes, retries, and concurrent
 * workers never lose writes or double-increment metrics.
 */
async function persistBatch(batch, queueUrl, models, _connection, options = {}) {
    if (!batch || batch.length === 0) return [];

    const now = options.now instanceof Date ? options.now : new Date();
    const nowMs = now.getTime();
    const leaseTtlMs = Number(options.leaseTtlMs) > 0 ? Number(options.leaseTtlMs) : DEFAULT_LEASE_TTL_MS;
    const leaseOwner = options.leaseOwner || crypto.randomUUID();

    // Group in-batch duplicates under one idempotency key while preserving all receipt handles.
    const entriesByKey = new Map();
    for (const item of batch) {
        const key = messageKey(item, queueUrl);
        if (!entriesByKey.has(key)) {
            entriesByKey.set(key, {
                key,
                item,
                receipts: new Set([item.receiptHandle]),
                doc: null,
                error: null,
            });
        } else {
            entriesByKey.get(key).receipts.add(item.receiptHandle);
        }
    }

    const entries = [...entriesByKey.values()];
    const existingDocs = await execQuery(
        models.processed.find(
            { idempotencyId: { $in: entries.map((entry) => entry.key) } },
            { idempotencyId: 1, state: 1, leaseUntil: 1, campaignApplied: 1, hourlyApplied: 1, stagedApplied: 1 },
        ),
    );
    const existingMap = new Map((existingDocs || []).map((doc) => [doc.idempotencyId, doc]));

    const ackReceipts = new Set();
    const candidates = [];

    for (const entry of entries) {
        const existing = existingMap.get(entry.key);
        if (isLegacyCompleted(existing)) {
            for (const r of entry.receipts) ackReceipts.add(r);
            continue;
        }
        if (existing?.state === "IN_PROGRESS" && existing.leaseUntil && new Date(existing.leaseUntil).getTime() > nowMs) {
            // Another active worker owns this message; leave it in SQS.
            continue;
        }
        candidates.push(entry);
    }

    const leasedEntries = [];
    if (candidates.length > 0) {
        const leaseResults = await mapWithConcurrency(
            candidates,
            LEASE_CONCURRENCY,
            async (entry) => ({
                entry,
                outcome: await acquireMessageLease(models.processed, entry.key, leaseOwner, now, leaseTtlMs),
            }),
        );

        for (const { entry, outcome } of leaseResults) {
            if (outcome.status === "COMPLETED") {
                for (const r of entry.receipts) ackReceipts.add(r);
            } else if (outcome.status === "LEASED") {
                entry.doc = outcome.doc;
                leasedEntries.push(entry);
            }
            // If BUSY, another worker acquired the lease; do not write or ack.
        }
    }

    if (leasedEntries.length === 0) {
        return [...ackReceipts];
    }

    // 1. Hourly traffic rows first: they are the source of every traffic total.
    const hourlyGroups = new Map();
    for (const entry of leasedEntries) {
        if (entry.item.kind !== "traffic" || entry.doc.campaignApplied) continue;
        const { configId, profileId, type } = entry.item.instructions.campaign;
        try {
            const owner = models.ownership ? await models.ownership.ownerOf({
                configId, profileId, adProduct: type, at: entry.item.instructions.windowStart,
            }) : "V1";
            const hourlyModel = owner === "V2" ? models.hourlyShadow : models.hourly;
            if (!hourlyModel) throw new Error("V2 owns this hour but V1's side collection is unavailable");
            entry.hourlyOwner = owner;
            if (entry.doc.hourlyApplied) continue;
            if (!hourlyGroups.has(hourlyModel)) hourlyGroups.set(hourlyModel, []);
            hourlyGroups.get(hourlyModel).push(entry);
        } catch (error) {
            entry.error = error;
        }
    }
    for (const [hourlyModel, hourlyTargets] of hourlyGroups) {
        const { failedErrors } = await applyHourlyTraffic(hourlyModel, hourlyTargets.map((entry) => ({
            key: entry.key,
            ...entry.item.instructions.hourly,
        })));
        for (const [idx, err] of failedErrors.entries()) hourlyTargets[idx].error = hourlyTargets[idx].error || err;
        await persistStepProgress(
            models.processed,
            hourlyTargets.filter((_, idx) => !failedErrors.has(idx)),
            leaseOwner,
            "hourlyApplied",
        );
    }

    // 2. Campaign-day totals recalculated from the hourly rows (safe to repeat).
    const shadowTargets = leasedEntries.filter(
        (entry) => entry.hourlyOwner === "V2" && entry.doc.hourlyApplied && !entry.doc.campaignApplied && !entry.error,
    );
    // Shadow traffic is preserved for rollback. The active report collection owns campaign totals.
    if (shadowTargets.length) await persistStepProgress(models.processed, shadowTargets, leaseOwner, "campaignApplied");
    const campaignTargets = leasedEntries.filter(
        (entry) => entry.hourlyOwner === "V1" && entry.doc.hourlyApplied && !entry.doc.campaignApplied && !entry.error,
    );
    if (campaignTargets.length > 0) {
        const { failed } = await recomputeCampaignTotals(
            models.hourly,
            { SP: models.sp, SB: models.sb, SD: models.sd },
            campaignTargets.map((entry) => entry.item.instructions.campaign),
        );
        const succeeded = [];
        for (const entry of campaignTargets) {
            const error = failed.get(identityOf(entry.item.instructions.campaign, CAMPAIGN_IDENTITY_FIELDS));
            if (error) entry.error = entry.error || error;
            else succeeded.push(entry);
        }
        await persistStepProgress(models.processed, succeeded, leaseOwner, "campaignApplied");
    }

    // 3. Staged messages (only for entries not yet stagedApplied; idempotent $setOnInsert by deterministic _id)
    const stagedTargets = leasedEntries.filter(
        (entry) => entry.item.kind !== "traffic" && !entry.doc.stagedApplied,
    );
    if (stagedTargets.length > 0) {
        const ops = stagedTargets.map((entry) => {
            const doc = stagedDocument(entry.item, queueUrl);
            return {
                updateOne: {
                    filter: { _id: doc._id },
                    update: { $setOnInsert: doc },
                    upsert: true,
                },
            };
        });
        const { succeededIndexes, failedErrors } = await runBulkWithPartialTracking(models.staged, ops, { ignoreDuplicate: true });
        const succeededEntries = [];
        for (const idx of succeededIndexes) succeededEntries.push(stagedTargets[idx]);
        for (const [idx, err] of failedErrors.entries()) stagedTargets[idx].error = stagedTargets[idx].error || err;
        await persistStepProgress(models.processed, succeededEntries, leaseOwner, "stagedApplied");
    }

    // 4. Finalize completed entries vs release leases on incomplete entries
    const completedEntries = [];
    const incompleteEntries = [];
    const errors = [];

    for (const entry of leasedEntries) {
        const isDone = entry.item.kind === "traffic"
            ? Boolean(entry.doc.campaignApplied && entry.doc.hourlyApplied)
            : Boolean(entry.doc.stagedApplied);

        if (isDone && !entry.error) {
            completedEntries.push(entry);
        } else {
            incompleteEntries.push(entry);
            if (entry.error) errors.push(entry.error);
        }
    }

    if (completedEntries.length > 0) {
        const res = await models.processed.updateMany(
            { idempotencyId: { $in: completedEntries.map((entry) => entry.key) }, leaseOwner },
            {
                $set: { state: "COMPLETED", completedAt: new Date() },
                $unset: { leaseOwner: "", leaseUntil: "" },
            },
        );
        // Only ack receipts if completion persisted (guard against lost lease on expired TTL).
        if (res?.matchedCount === undefined || res.matchedCount === completedEntries.length) {
            for (const entry of completedEntries) {
                for (const r of entry.receipts) ackReceipts.add(r);
            }
        } else {
            const finalized = await execQuery(
                models.processed.find(
                    { idempotencyId: { $in: completedEntries.map((entry) => entry.key) }, state: "COMPLETED" },
                    { idempotencyId: 1 },
                ),
            );
            const finalizedSet = new Set((finalized || []).map((doc) => doc.idempotencyId));
            for (const entry of completedEntries) {
                if (finalizedSet.has(entry.key)) {
                    for (const r of entry.receipts) ackReceipts.add(r);
                }
            }
        }
    }

    if (incompleteEntries.length > 0) {
        await models.processed.updateMany(
            { idempotencyId: { $in: incompleteEntries.map((entry) => entry.key) }, state: "IN_PROGRESS", leaseOwner },
            { $set: { leaseUntil: new Date(0) }, $unset: { leaseOwner: "" } },
        ).catch(() => {});
    }

    if (errors.length > 0 && typeof options.onPartialFailure === "function") {
        options.onPartialFailure(errors);
    }

    if (ackReceipts.size === 0 && errors.length > 0) {
        throw errors[0];
    }

    return [...ackReceipts];
}

module.exports = {
    TRAFFIC_DATASETS,
    DEFAULT_LEASE_TTL_MS,
    trafficInstructions,
    persistBatch,
    messageKey,
    acquireMessageLease,
    releaseMessageLease,
    markMessageCompleted,
    isDuplicateKeyError,
    isLegacyCompleted,
    execQuery,
    applyHourlyTraffic,
    applyHourlyConversion,
    recomputeCampaignTotals,
};
