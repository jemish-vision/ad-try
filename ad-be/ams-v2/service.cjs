"use strict";

/**
 * AMS V2 service: wires capture, file processing, projection, sweeping and management polling.
 * ams-v2/worker.js runs it; tests drive runOnce() with stand-in clients.
 *
 * In shadow mode (and in this release generally) it only writes V2 collections: no V1 data,
 * no reports, no automatic actions and no customer alerts are touched.
 */

const { captureOnce, runCapture } = require("./capture.cjs");
const { processNextTask } = require("./processor.cjs");
const { projectOnce, retryPendingReports } = require("./projection.cjs");
const { abandonStaleBuilds } = require("./generations.cjs");
const { pollAllowedProfiles } = require("./management.cjs");
const { createRouter } = require("./routing.cjs");
const { s3File } = require("./parquetSource.cjs");
const { createOwnershipCache } = require("./ownershipCache.cjs");
const { materializePartition } = require("./materialize.cjs");

const FILE_LEASE_MS = 5 * 60_000;
const PROJECT_EVERY_MS = 30_000;
const SWEEP_EVERY_MS = 60_000;
const MANAGEMENT_EVERY_MS = 60 * 60_000;
const IDLE_MS = 5_000;

const sleep = (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * @param deps {
 *   config,                       // loadAmsV2Config()
 *   models: { Fact, FactConflict, Publication, FileTask, Notification, Generation, ReportRow, AccountMapping, Observation, Profile },
 *   sqsFor(realm), s3For(realm),  // AWS SDK clients per realm
 *   fetchers?: () => management fetchers (lazy; needs Redis + Ads authorization),
 *   owner, log(level, message), clock?, mappingFor?
 * }
 */
function createService(deps) {
    const { config, models, sqsFor, s3For, owner, log = () => {}, clock = () => new Date(), mappingFor } = deps;
    const realms = config.realms;
    const realmNames = realms.map((r) => r.realm);
    const router = createRouter({ AccountMapping: models.AccountMapping, Profile: models.Profile });
    const realmByName = new Map(realms.map((r) => [r.realm, r]));
    const openFile = deps.openFile || ((task) => s3File({ s3: s3For(realmByName.get(task.realm)), bucket: task.bucket, key: task.key, versionId: task.versionId }));
    const fileDeps = {
        models,
        openFile,
        route: router.resolve,
        owner,
        leaseMs: FILE_LEASE_MS,
        realms: realmNames,
        clock,
        log,
        ...(mappingFor ? { mappingFor } : {}),
    };

    async function drainFiles(signal, limit = Infinity) {
        let handled = 0;
        while (!signal?.aborted && handled < limit) {
            const result = await processNextTask(fileDeps);
            if (!result) break;
            handled += 1;
        }
        return handled;
    }

    // Live mode: after a day is published, hours the profile has moved to V2 are written where the
    // reports read (V1's rows for those hours sit in V1's side collection). Never in shadow mode.
    const ownership = deps.ownership || (models.SourceOwnership ? createOwnershipCache(models.SourceOwnership) : null);
    async function afterPublish(partition, mapping) {
        if (config.mode !== "live" || !ownership || !models.Hourly) return;
        if (!(await ownership.profileHasV2(partition.configId, partition.profileId))) return;
        const profile = await models.Profile.findOne({ configId: partition.configId, profileId: partition.profileId }).lean();
        if (!profile) return;
        // strict: if any owned row cannot be written in V1's format, nothing is written, the day
        // stays pending with the error recorded, and reports keep their last complete state.
        const result = await materializePartition({ models, ownership, profile, mapping }, partition, { strict: true });
        log("info", `reports updated for ${partition.reportDate} profile ${partition.profileId}: ${result.written} V2 rows, ${result.removed} removed`);
    }

    // Only live mode updates the report collection (and keeps reportsPending marks).
    const reportUpdater = config.mode === "live" ? afterPublish : null;
    async function retryReports() {
        const result = await retryPendingReports(models, { afterPublish: reportUpdater, log, clock, ...(mappingFor ? { mappingFor } : {}) });
        if (result.updated || result.failed) log(result.failed ? "warn" : "info", `pending report updates: ${result.updated} done, ${result.failed} failed`);
        return result;
    }

    async function projectAll(signal) {
        let total = 0;
        for (let round = 0; round < 50 && !signal?.aborted; round += 1) {
            const result = await projectOnce(models, { owner, clock, log, afterPublish: reportUpdater, ...(mappingFor ? { mappingFor } : {}) });
            if (result.skipped) {
                log("warn", `projector waiting: ${result.skipped}`);
                break;
            }
            total += result.rebuilt;
            if (!result.rebuilt) break;
        }
        return total;
    }

    async function pollManagement() {
        if (!deps.fetchers) return null;
        const sinks = ownership && models.SP
            ? require("./management.cjs").createAppSinks({ ownership, campaignModels: { SP: models.SP, SB: models.SB, SD: models.SD } })
            : null;
        return pollAllowedProfiles(models, deps.fetchers(), { now: clock(), log, sinks });
    }

    /** One pass of everything, then return (local checks: node ams-v2/worker.js --once). */
    async function runOnce({ capture = true, files = true, project = true, management = false } = {}) {
        const summary = { captured: 0, files: 0, published: 0, abandoned: 0, management: null };
        if (capture) {
            for (const realm of realms) {
                const counts = await captureOnce({ sqs: sqsFor(realm), models, realm, config, log, clock });
                summary.captured += counts.accounted;
                if (counts.received) log("info", `[${realm.realm}] received ${counts.received}, accounted ${counts.accounted}, rejected ${counts.rejected}`);
            }
        }
        if (files) summary.files = await drainFiles();
        summary.abandoned = await abandonStaleBuilds(models, clock());
        if (project) {
            summary.published = await projectAll();
            summary.reportsRetried = (await retryReports()).updated;
        }
        if (management) summary.management = await pollManagement();
        return summary;
    }

    /** Run until `signal` aborts. */
    async function start(signal, { capture = true, files = true, project = true, management = true } = {}) {
        const loops = [];
        if (capture) {
            for (const realm of realms) loops.push(runCapture({ sqs: sqsFor(realm), models, realm, config, log, clock, signal }));
        }
        if (files) {
            for (let i = 0; i < config.concurrency; i += 1) {
                loops.push((async () => {
                    while (!signal.aborted) {
                        try {
                            if (!(await drainFiles(signal))) await sleep(IDLE_MS, signal);
                        } catch (error) {
                            log("error", `file worker error: ${error.message}`);
                            await sleep(IDLE_MS, signal);
                        }
                    }
                })());
            }
        }
        const every = (ms, label, fn) => loops.push((async () => {
            while (!signal.aborted) {
                try {
                    await fn();
                } catch (error) {
                    log("error", `${label} error: ${error.message}`);
                }
                await sleep(ms, signal);
            }
        })());
        if (project) every(PROJECT_EVERY_MS, "projector", async () => { await projectAll(signal); await retryReports(); });
        every(SWEEP_EVERY_MS, "sweeper", async () => {
            const abandoned = await abandonStaleBuilds(models, clock());
            if (abandoned) log("warn", `retired ${abandoned} stalled generation build(s)`);
        });
        if (management && deps.fetchers) every(MANAGEMENT_EVERY_MS, "management poll", pollManagement);
        await Promise.allSettled(loops);
    }

    return { runOnce, start, router };
}

module.exports = { createService, FILE_LEASE_MS };
