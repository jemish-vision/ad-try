"use strict";

/**
 * AMS V2 file processor: one claimed file task -> facts.
 *
 *   1. Find the dataset's mapping and check the file's columns against it (mismatch = permanent:
 *      the task is quarantined with the reason; nothing is written).
 *   2. Check every row first (no writes). If any row is invalid the whole file is quarantined
 *      with a count and an example: a file is applied completely or not at all.
 *   3. Read one row group at a time, decode rows, route them to profiles, write facts.
 *   4. After each batch is stored, mark its profile-days as changed (they will be rebuilt).
 *   5. Renew the task lease between batches; stop if the lease was lost.
 *
 * Every write is safe to repeat, so a crash anywhere means the file is simply processed again.
 */

const { openParquet, readRowGroup } = require("./parquetSource.cjs");
const { checkSchema, loadMapping, SchemaError } = require("./mapping.cjs");
const { decodeRows } = require("./decoder.cjs");
const { applyFacts } = require("./factStore.cjs");
const { markPartitionsChanged } = require("./generations.cjs");
const inbox = require("./inbox.cjs");

class LeaseLostError extends Error {
    constructor() {
        super("File task lease lost to another worker");
        this.name = "LeaseLostError";
    }
}

const datasetFromKey = (key) => /streamDatasetId=([^/]+)/.exec(key || "")?.[1] || null;

/**
 * @param task  claimed amsV2FileTask document
 * @param deps  {
 *   models: { Fact, FactConflict, Publication, FileTask },
 *   openFile(task) -> AsyncBuffer,      // S3 range reader in production
 *   route(accountId, marketplace),     // routing.createRouter().resolve
 *   owner, leaseMs, clock?, batchSize?, mappingFor?(datasetId), log?
 * }
 * @returns summary counts
 */
async function processFile(task, deps) {
    const { models, openFile, route, owner, leaseMs, clock = () => new Date(), batchSize = 1000, log = () => {} } = deps;
    const mappingFor = deps.mappingFor || ((datasetId) => loadMapping(datasetId));
    const datasetId = task.datasetId || datasetFromKey(task.key);
    if (!datasetId) throw new SchemaError(`Cannot tell the dataset of ${task.key}`);
    const mapping = mappingFor(datasetId);
    if (!mapping) throw new SchemaError(`No mapping for dataset ${datasetId}; run: node scripts/ams-v2-inspect.js --realm ${task.realm} --key "${task.key}" --write`);

    const file = await openFile(task);
    try {
        let opened;
        try {
            opened = await openParquet(file);
        } catch (error) {
            if (error.permanent) throw new SchemaError(error.message);
            throw error;
        }
        const problems = checkSchema(mapping, opened.columns);
        if (problems.length) throw new SchemaError(`File ${task.key} does not match the ${datasetId} mapping: ${problems.join("; ")}`);

        // Pass 1: validate every row (all accounts) before writing anything.
        const everyRow = async () => [{ configId: "validation", profileId: 0, timezone: "UTC" }];
        let invalidRows = 0;
        let example = null;
        for (let group = 0; group < opened.rowGroups.length; group += 1) {
            const { stats } = await decodeRows(await readRowGroup(file, opened, group), { mapping, datasetId, route: everyRow });
            invalidRows += stats.invalid;
            example ||= stats.invalidSamples[0] || null;
            if (!(await inbox.renewTask(models, task, owner, clock(), leaseMs))) throw new LeaseLostError();
        }
        if (invalidRows) {
            throw new SchemaError(`${invalidRows} of ${opened.numRows} row(s) in ${task.key} are invalid (e.g. ${example}); `
                + "nothing from this file was written. Check the mapping fields, then reprocess.");
        }

        const summary = { rowsRead: 0, records: 0, applied: 0, duplicates: 0, stale: 0, conflicts: 0, unrouted: 0, invalid: 0, otherProducts: 0, partitions: 0 };
        for (let group = 0; group < opened.rowGroups.length; group += 1) {
            const rows = await readRowGroup(file, opened, group);
            for (let index = 0; index < rows.length; index += batchSize) {
                const { records, stats } = await decodeRows(rows.slice(index, index + batchSize), { mapping, datasetId, route });
                summary.rowsRead += stats.rows;
                summary.unrouted += stats.unrouted;
                summary.invalid += stats.invalid;
                summary.otherProducts += stats.otherProducts;
                if (stats.invalidSamples.length) log("warn", `${task.key}: ${stats.invalid} invalid row(s), e.g. ${stats.invalidSamples[0]}`);
                if (records.length) {
                    const result = await applyFacts(models, records, { sourceTaskKey: task.taskKey, now: clock() });
                    if (result.failed.length) throw new Error(`${result.failed.length} fact write(s) failed, e.g. ${result.failed[0].error}`);
                    summary.records += records.length;
                    summary.applied += result.applied;
                    summary.duplicates += result.duplicates;
                    summary.stale += result.stale;
                    summary.conflicts += result.conflicts;
                    // After the facts are stored: their days need a rebuild (also for duplicates).
                    summary.partitions += await markPartitionsChanged(models.Publication, records, clock());
                }
                if (!(await inbox.renewTask(models, task, owner, clock(), leaseMs))) throw new LeaseLostError();
            }
        }
        return summary;
    } finally {
        await file.close?.();
    }
}

/**
 * Claim one task, process it, and record the outcome. Returns null when there was nothing to do.
 */
async function processNextTask(deps) {
    const { models, owner, leaseMs, realms, clock = () => new Date(), log = () => {} } = deps;
    const task = await inbox.claimTask(models, { owner, realms, now: clock(), leaseMs });
    if (!task) return null;
    try {
        const summary = await processFile(task, deps);
        await inbox.completeTask(models, task, owner, { rowsRead: summary.rowsRead, rowsApplied: summary.applied, now: clock() });
        log("info", `done ${task.taskKey}: ${summary.rowsRead} rows, ${summary.applied} new/updated, ${summary.duplicates} repeats, `
            + `${summary.stale} older, ${summary.conflicts} conflicts, ${summary.unrouted} not for allowed accounts`);
        return { task, outcome: "DONE", summary };
    } catch (error) {
        if (error instanceof LeaseLostError) {
            log("warn", `${task.taskKey}: lease lost, another worker continues`);
            return { task, outcome: "LEASE_LOST" };
        }
        const outcome = await inbox.failTask(models, task, owner, error, { now: clock(), permanent: Boolean(error.permanent) });
        log(outcome === "QUARANTINED" ? "error" : "warn", `${task.taskKey}: ${outcome}: ${error.message}`);
        return { task, outcome, error };
    }
}

module.exports = { processFile, processNextTask, LeaseLostError, datasetFromKey };
