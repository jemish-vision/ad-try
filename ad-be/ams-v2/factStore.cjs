"use strict";

/**
 * AMS V2 fact writer: store the newest version of each Amazon record, per profile.
 *
 * Each record is written with ONE conditional upsert, which MongoDB applies atomically to a
 * single document, so this is correct on standalone MongoDB without transactions:
 *
 *   updateOne({ configId, profileId, factKey, versionKey: { $lt: incoming } },
 *             { $set: record }, { upsert: true })
 *
 *   - no stored record       -> inserted
 *   - stored version older   -> replaced
 *   - stored version same or newer -> the filter misses, the upsert collides with the unique
 *     index (configId, profileId, factKey) and MongoDB returns E11000: nothing changes.
 *
 * Collisions are then sorted into: identical repeat (no-op), stale (older than stored) or
 * conflict (same version, different content; kept in amsv2factconflicts, stored fact unchanged).
 * Replaying a file, racing workers and crashes mid-batch therefore all converge to the same
 * final facts. This relies on the unique index existing: V2 services must call
 * assertIndexesReady() at startup.
 */

const keys = require("./keys.cjs");

const DEFAULT_RETENTION_DAYS = 396; // same as V1 campaign/hourly data
const CONFLICT_RETENTION_DAYS = 120;
const DAY_MS = 86_400_000;

function isDuplicateKey(entry) {
    return entry && (entry.code === 11000 || entry.code === 11001);
}

function expiryFor(reportDate, days) {
    const start = Date.parse(`${reportDate}T00:00:00Z`);
    if (!Number.isFinite(start)) throw new Error(`Invalid reportDate "${reportDate}"`);
    return new Date(start + days * DAY_MS);
}

/** Turn one decoded record into the stored fact document (exact numbers, identity, expiry). */
function buildFact(record, { sourceTaskKey = null, now = new Date(), retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
    for (const field of ["configId", "profileId", "datasetId", "advertiserAccountId", "dimensions", "version", "reportDate"]) {
        if (record[field] === undefined || record[field] === null || record[field] === "") {
            throw new Error(`Fact record is missing ${field}`);
        }
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(record.reportDate)) throw new Error(`Invalid reportDate "${record.reportDate}"`);
    if (record.reportHour !== null && record.reportHour !== undefined
        && !(Number.isInteger(record.reportHour) && record.reportHour >= 0 && record.reportHour <= 23)) {
        throw new Error(`Invalid reportHour "${record.reportHour}"`);
    }
    const metrics = keys.exactMetrics(record.metrics || {});
    const versionKey = keys.versionKey(record.version);
    return {
        configId: record.configId,
        profileId: record.profileId,
        factKey: keys.factKey(record),
        datasetId: record.datasetId,
        advertiserAccountId: record.advertiserAccountId,
        dimensions: Object.fromEntries(keys.canonicalDimensions(record.dimensions)),
        version: versionKey.replace(/^0+(?=\d)/, ""),
        versionKey,
        metrics,
        contentHash: keys.contentHash(metrics),
        tombstone: keys.isTombstone(metrics),
        reportDate: record.reportDate,
        reportHour: record.reportHour ?? null,
        reportStartTime: record.reportStartTime ?? null,
        adProduct: record.adProduct ?? null,
        sourceTaskKey,
        appliedAt: now,
        expireAt: expiryFor(record.reportDate, retentionDays),
    };
}

async function runUnordered(model, ops) {
    if (!ops.length) return { writeErrors: [] };
    try {
        await model.bulkWrite(ops, { ordered: false });
        return { writeErrors: [] };
    } catch (error) {
        if (Array.isArray(error?.writeErrors) && error.writeErrors.length) {
            return { writeErrors: error.writeErrors.map((entry) => ({ index: entry.index, code: entry.code, errmsg: entry.errmsg || entry.message })) };
        }
        throw error; // connection or server failure: nothing is known, the caller retries the batch
    }
}

const scopeKey = (fact) => `${String(fact.configId)}|${fact.profileId}|${fact.factKey}`;

/**
 * Apply decoded records. Safe to call again with the same records at any time.
 * @returns {{ applied, duplicates, stale, conflicts, failed: Array<{ index, error }> }}
 *   applied = inserted or replaced by a newer version. A non-empty `failed` means the
 *   batch must be retried (its task stays unfinished); everything else is final.
 */
async function applyFacts({ Fact, FactConflict }, records, options = {}) {
    const now = options.now instanceof Date ? options.now : new Date();
    const facts = records.map((record) => buildFact(record, { ...options, now }));
    const summary = { applied: 0, duplicates: 0, stale: 0, conflicts: 0, failed: [] };

    const ops = facts.map((fact) => ({
        updateOne: {
            filter: {
                configId: fact.configId,
                profileId: fact.profileId,
                factKey: fact.factKey,
                versionKey: { $lt: fact.versionKey },
            },
            update: { $set: fact },
            upsert: true,
        },
    }));
    const { writeErrors } = await runUnordered(Fact, ops);

    const collided = [];
    const failedIndexes = new Set();
    for (const entry of writeErrors) {
        if (isDuplicateKey(entry)) collided.push(entry.index);
        else {
            failedIndexes.add(entry.index);
            summary.failed.push({ index: entry.index, error: entry.errmsg || `write error ${entry.code}` });
        }
    }
    summary.applied = facts.length - collided.length - failedIndexes.size;
    if (!collided.length) return summary;

    // Sort collisions by comparing with what is stored now.
    const stored = new Map();
    const byTenant = new Map();
    for (const index of collided) {
        const fact = facts[index];
        const tenant = `${String(fact.configId)}|${fact.profileId}`;
        if (!byTenant.has(tenant)) byTenant.set(tenant, { configId: fact.configId, profileId: fact.profileId, factKeys: [] });
        byTenant.get(tenant).factKeys.push(fact.factKey);
    }
    for (const { configId, profileId, factKeys } of byTenant.values()) {
        const rows = await Fact.find(
            { configId, profileId, factKey: { $in: factKeys } },
            { configId: 1, profileId: 1, factKey: 1, versionKey: 1, contentHash: 1 },
        ).lean();
        for (const row of rows) stored.set(scopeKey(row), row);
    }

    const conflictOps = [];
    for (const index of collided) {
        const fact = facts[index];
        const current = stored.get(scopeKey(fact));
        if (!current) {
            // The collision came from a record that has since gone (only possible after TTL expiry): retry.
            summary.failed.push({ index, error: "stored fact disappeared during write; retry" });
            continue;
        }
        if (current.versionKey > fact.versionKey) summary.stale += 1;
        else if (current.versionKey < fact.versionKey) {
            // A concurrent writer stored an older version between our write and this read; retry.
            summary.failed.push({ index, error: "concurrent older write; retry" });
        } else if (current.contentHash === fact.contentHash) summary.duplicates += 1;
        else {
            summary.conflicts += 1;
            conflictOps.push({
                updateOne: {
                    filter: {
                        configId: fact.configId,
                        profileId: fact.profileId,
                        factKey: fact.factKey,
                        version: fact.version,
                        incomingContentHash: fact.contentHash,
                    },
                    update: {
                        $setOnInsert: {
                            storedContentHash: current.contentHash,
                            incomingMetrics: fact.metrics,
                            sourceTaskKey: fact.sourceTaskKey,
                            expireAt: new Date(now.getTime() + CONFLICT_RETENTION_DAYS * DAY_MS),
                        },
                    },
                    upsert: true,
                },
            });
        }
    }
    if (conflictOps.length && FactConflict) {
        const { writeErrors: conflictErrors } = await runUnordered(FactConflict, conflictOps);
        const real = conflictErrors.filter((entry) => !isDuplicateKey(entry));
        if (real.length) throw new Error(`Could not record fact conflicts: ${real[0].errmsg}`);
    }
    return summary;
}

module.exports = { applyFacts, buildFact, DEFAULT_RETENTION_DAYS };
