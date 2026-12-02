"use strict";

/**
 * AMS V2 report generations: rebuild one profile-day of report rows from facts, then switch
 * readers to it in one step. Works on standalone MongoDB without transactions:
 *
 *   1. markPartitionsChanged()  after facts are stored: the profile-day is "dirty" and its
 *                               change revision goes up by one.
 *   2. rebuildPartition()       lease a new BUILDING generation, read the facts, write all its
 *                               rows, mark it COMPLETE. Readers never see these rows yet.
 *   3. publishGeneration()      ONE fenced update of the publication pointer. A slower or older
 *                               generation can never replace a newer one.
 *   4. The previous generation is marked SUPERSEDED and its rows expire later.
 *
 * A builder that dies leaves a BUILDING generation that is never published; abandonStaleBuilds()
 * retires it and the next rebuild starts a fresh one. Readers always see a complete generation.
 *
 * The mapping from facts to report rows (`project`) is dataset-specific and passed in.
 */

const crypto = require("node:crypto");

const DEFAULT_LEASE_MS = 5 * 60_000;
const RETIRED_GRACE_MS = 2 * 86_400_000; // superseded rows stay readable briefly for in-flight reads
const PUBLISH_ATTEMPTS = 5;
const GRAINS = ["HOURLY", "DAILY"];
const AD_PRODUCTS = ["SP", "SB", "SD"];

class LeaseLostError extends Error {
    constructor(message = "Generation lease lost to another builder") {
        super(message);
        this.name = "LeaseLostError";
    }
}

function partitionOf({ configId, profileId, reportDate }) {
    if (!configId || profileId === undefined || profileId === null || !/^\d{4}-\d{2}-\d{2}$/.test(reportDate || "")) {
        throw new Error("A partition needs configId, profileId and reportDate (YYYY-MM-DD)");
    }
    return { configId, profileId, reportDate };
}

const partitionId = (p) => `${String(p.configId)}|${p.profileId}|${p.reportDate}`;
const isDuplicateKey = (error) => error?.code === 11000 || error?.code === 11001;

/**
 * Record that facts changed for these profile-days. Call AFTER the facts are stored, for every
 * record in the batch (also duplicates), so a retried file always re-marks its days.
 */
async function markPartitionsChanged(Publication, partitions, now = new Date()) {
    const unique = new Map();
    for (const partition of partitions) unique.set(partitionId(partition), partitionOf(partition));
    for (const partition of unique.values()) {
        // changeRevision only ever goes up; a builder may clear "dirty" only if the revision is
        // still the one it read before reading the facts (timestamps can tie within a millisecond).
        const change = { $set: { dirty: true }, $max: { factsChangedAt: now }, $inc: { changeRevision: 1 } };
        try {
            await Publication.updateOne(partition, { ...change, $setOnInsert: { fence: 0, generation: 0, generationId: null } }, { upsert: true });
        } catch (error) {
            if (!isDuplicateKey(error)) throw error;
            // Another writer created the document at the same moment: update it instead.
            await Publication.updateOne(partition, change);
        }
    }
    return unique.size;
}

/** Profile-days waiting for a rebuild, oldest change first. */
async function findDirtyPartitions(Publication, limit = 50) {
    const rows = await Publication.find({ dirty: true }, null, { sort: { factsChangedAt: 1 } }).limit(limit).lean();
    return rows.map((row) => partitionOf(row));
}

async function startGeneration({ Generation, Publication }, partition, { owner, now, leaseMs = DEFAULT_LEASE_MS }) {
    const active = await Generation.findOne({ ...partition, state: "BUILDING", leaseUntil: { $gt: now } }).lean();
    if (active) return { status: "BUSY" };
    // Read the change revision BEFORE the facts: any change stored after this raises it.
    const pointer = await Publication.findOne(partition).select("changeRevision").lean();
    const last = await Generation.findOne(partition).sort({ generation: -1 }).lean();
    try {
        const generation = await Generation.create({
            ...partition,
            generation: (last?.generation || 0) + 1,
            state: "BUILDING",
            buildOwner: owner,
            leaseUntil: new Date(now.getTime() + leaseMs),
            startedAt: now,
            builtFromRevision: pointer?.changeRevision || 0,
        });
        return { status: "STARTED", generation };
    } catch (error) {
        if (isDuplicateKey(error)) return { status: "BUSY" }; // another builder took this number
        throw error;
    }
}

async function renewLease({ Generation }, generation, owner, now, leaseMs = DEFAULT_LEASE_MS) {
    const result = await Generation.updateOne(
        { _id: generation._id, buildOwner: owner, state: "BUILDING" },
        { $set: { leaseUntil: new Date(now.getTime() + leaseMs) } },
    );
    return result.matchedCount === 1;
}

/**
 * Retire a generation and let its rows expire. Rows are only given an expiry when the generation
 * really is retired (now or by an earlier call), and never while readers are pointed at it.
 */
async function retireGeneration({ Generation, ReportRow, Publication }, generationId, state, now, onlyFrom) {
    const generation = await Generation.findOne({ _id: generationId }).lean();
    if (!generation) return false;
    const pointer = await Publication.findOne(partitionOf(generation)).select("generationId").lean();
    if (pointer?.generationId && String(pointer.generationId) === String(generationId)) return false;

    const expireAt = new Date(now.getTime() + RETIRED_GRACE_MS);
    const result = await Generation.updateOne({ _id: generationId, state: { $in: onlyFrom } }, { $set: { state, expireAt } });
    const retired = result.matchedCount === 1 || generation.state === state;
    if (!retired) return false;
    await ReportRow.updateMany({ generationId, expireAt: null }, { $set: { expireAt } });
    return result.matchedCount === 1;
}

/**
 * Point readers at a COMPLETE generation. Safe to call again; never replaces a newer generation.
 * @returns {{ status: "PUBLISHED" | "SUPERSEDED", alreadyPublished?: boolean }}
 */
async function publishGeneration(models, generationId, { now = new Date() } = {}) {
    const { Generation, Publication } = models;
    const generation = await Generation.findOne({ _id: generationId }).lean();
    if (!generation || !["COMPLETE", "PUBLISHED"].includes(generation.state)) {
        throw new Error(`Generation ${generationId} is not complete and cannot be published`);
    }
    const partition = partitionOf(generation);

    for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt += 1) {
        let pointer = await Publication.findOne(partition).lean();
        if (!pointer) {
            try {
                await Publication.updateOne(partition, { $setOnInsert: { fence: 0, generation: 0, generationId: null } }, { upsert: true });
            } catch (error) {
                if (!isDuplicateKey(error)) throw error;
            }
            pointer = await Publication.findOne(partition).lean();
        }
        if (pointer.generationId && String(pointer.generationId) === String(generation._id)) {
            await finalizePublication(models, generation, pointer, now);
            return { status: "PUBLISHED", alreadyPublished: true };
        }
        if ((pointer.generation || 0) > generation.generation) {
            await retireGeneration(models, generation._id, "SUPERSEDED", now, ["COMPLETE"]);
            return { status: "SUPERSEDED" };
        }
        const switched = await Publication.updateOne(
            { _id: pointer._id, fence: pointer.fence },
            {
                $set: {
                    generationId: generation._id,
                    generation: generation.generation,
                    previousGenerationId: pointer.generationId || null,
                    publishedAt: now,
                    builtFromFactsAt: generation.startedAt,
                },
                $inc: { fence: 1 },
            },
        );
        if (switched.matchedCount === 1) {
            await finalizePublication(models, generation, { ...pointer, previousGenerationId: pointer.generationId }, now);
            return { status: "PUBLISHED" };
        }
        // Someone else published in between: read the pointer again and decide again.
    }
    throw new Error(`Could not publish generation ${generationId}: the pointer kept changing`);
}

async function finalizePublication(models, generation, pointer, now) {
    const { Generation, Publication, ReportRow } = models;
    // Clear "dirty" only if no change was recorded after this generation read its revision.
    const revision = generation.builtFromRevision || 0;
    await Publication.updateOne(
        {
            ...partitionOf(generation),
            generationId: generation._id,
            ...(revision ? { changeRevision: revision } : { $or: [{ changeRevision: 0 }, { changeRevision: { $exists: false } }] }),
        },
        { $set: { dirty: false } },
    );
    await Generation.updateOne({ _id: generation._id, state: "COMPLETE" }, { $set: { state: "PUBLISHED", publishedAt: now } });
    // The published generation's rows never expire (repairs any earlier interrupted cleanup).
    await Generation.updateOne({ _id: generation._id, expireAt: { $ne: null } }, { $set: { expireAt: null } });
    await ReportRow.updateMany({ generationId: generation._id, expireAt: { $ne: null } }, { $set: { expireAt: null } });
    if (pointer.previousGenerationId && String(pointer.previousGenerationId) !== String(generation._id)) {
        await retireGeneration(models, pointer.previousGenerationId, "SUPERSEDED", now, ["COMPLETE", "PUBLISHED"]);
    }
}

/** Retire BUILDING generations whose builder stopped renewing its lease. Safe to repeat. */
async function abandonStaleBuilds(models, now = new Date()) {
    const stale = await models.Generation.find({ state: "BUILDING", leaseUntil: { $lte: now } }).lean();
    let count = 0;
    for (const generation of stale) {
        const retired = await models.Generation.updateOne(
            { _id: generation._id, state: "BUILDING", leaseUntil: { $lte: now } },
            { $set: { state: "ABANDONED", expireAt: new Date(now.getTime() + RETIRED_GRACE_MS) } },
        );
        if (retired.matchedCount === 1) {
            await retireGeneration(models, generation._id, "ABANDONED", now, ["ABANDONED"]);
            count += 1;
        }
    }
    return count;
}

function validateRow(row) {
    if (!GRAINS.includes(row.grain)) throw new Error(`Report row grain must be HOURLY or DAILY, got ${row.grain}`);
    if (!AD_PRODUCTS.includes(row.adProduct)) throw new Error(`Report row adProduct must be SP, SB or SD, got ${row.adProduct}`);
    if (row.grain === "HOURLY" && !(Number.isInteger(row.reportHour) && row.reportHour >= 0 && row.reportHour <= 23)) {
        throw new Error("An HOURLY report row needs reportHour 0-23");
    }
    if (row.grain === "DAILY" && row.reportHour !== null && row.reportHour !== undefined) {
        throw new Error("A DAILY report row must not have a reportHour");
    }
    if (!row.dimensions || typeof row.dimensions !== "object") throw new Error("A report row needs dimensions");
}

function checksumOf(rows) {
    const lines = rows.map((row) => JSON.stringify([
        row.grain, row.reportHour ?? null, row.adProduct, row.dimensions,
        Object.fromEntries(Object.entries(row.metrics || {}).map(([k, v]) => [k, v === null || v === undefined ? null : String(v)])),
    ])).sort();
    return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

/**
 * Rebuild one profile-day and publish it.
 * @param models   { Fact, Generation, ReportRow, Publication }
 * @param options  { owner, project(facts, partition) -> rows, clock?, leaseMs?, chunkSize? }
 * @returns {{ status: "PUBLISHED" | "SUPERSEDED" | "BUSY", generation?, rows? }}
 */
async function rebuildPartition(models, partitionInput, options) {
    const { owner, project, clock = () => new Date(), leaseMs = DEFAULT_LEASE_MS, chunkSize = 1000 } = options;
    if (!owner || typeof project !== "function") throw new Error("rebuildPartition needs an owner and a project function");
    const partition = partitionOf(partitionInput);

    const started = await startGeneration(models, partition, { owner, now: clock(), leaseMs });
    if (started.status !== "STARTED") return { status: started.status };
    const generation = started.generation;

    try {
        const facts = await models.Fact.find({ ...partition, tombstone: false }).lean();
        const rows = await project(facts, partition);
        rows.forEach(validateRow);
        const counts = { hourly: 0, daily: 0 };
        for (let index = 0; index < rows.length; index += chunkSize) {
            if (!(await renewLease(models, generation, owner, clock(), leaseMs))) throw new LeaseLostError();
            const chunk = rows.slice(index, index + chunkSize).map((row) => ({
                generationId: generation._id,
                configId: partition.configId,
                profileId: partition.profileId,
                reportDate: partition.reportDate,
                grain: row.grain,
                reportHour: row.grain === "HOURLY" ? row.reportHour : null,
                startTime: row.grain === "HOURLY" ? (row.startTime ?? null) : null,
                adProduct: row.adProduct,
                dimensions: row.dimensions,
                metrics: row.metrics || {},
                currency: row.currency ?? null,
                expireAt: null,
            }));
            await models.ReportRow.insertMany(chunk, { ordered: true });
            for (const row of chunk) counts[row.grain === "HOURLY" ? "hourly" : "daily"] += 1;
        }
        const completed = await models.Generation.updateOne(
            { _id: generation._id, buildOwner: owner, state: "BUILDING", leaseUntil: { $gt: clock() } },
            { $set: { state: "COMPLETE", completedAt: clock(), rowCounts: counts, checksum: checksumOf(rows), factsAppliedUpTo: generation.startedAt } },
        );
        if (completed.matchedCount !== 1) throw new LeaseLostError();
        const published = await publishGeneration(models, generation._id, { now: clock() });
        return { ...published, generation: generation.generation, rows: rows.length };
    } catch (error) {
        // Never publish a partial build; it is retired and the next rebuild starts fresh.
        await retireGeneration(models, generation._id, "ABANDONED", clock(), ["BUILDING"]).catch(() => {});
        throw error;
    }
}

/** The rows readers should use for one profile-day: always one complete generation, or none. */
async function readPublishedRows({ Publication, ReportRow }, partitionInput, { grain } = {}) {
    const partition = partitionOf(partitionInput);
    const pointer = await Publication.findOne(partition).lean();
    if (!pointer?.generationId) return { generation: null, rows: [] };
    const filter = { generationId: pointer.generationId };
    if (grain) filter.grain = grain;
    const rows = await ReportRow.find(filter).lean();
    return { generation: pointer.generation, rows };
}

module.exports = {
    LeaseLostError,
    partitionOf,
    markPartitionsChanged,
    findDirtyPartitions,
    rebuildPartition,
    publishGeneration,
    abandonStaleBuilds,
    readPublishedRows,
    checksumOf,
};
