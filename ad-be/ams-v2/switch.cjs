"use strict";

/**
 * AMS V2 switch and rollback for one profile, from a whole UTC hour on.
 *
 *   to V2: record ownership -> wait until every V1 writer has seen it -> for each day from the
 *          boundary: move V1's rows for V2-owned hours aside, write V2's rows in their place,
 *          recalculate campaign totals -> refresh caches.
 *   to V1: record ownership -> wait -> for each day: remove V2's rows for V1-owned hours, put
 *          V1's rows back, recalculate -> refresh caches.
 *
 * contract "management" switches only budget and campaign-state tracking (polled by V2 instead of
 * V1's budget-usage messages); no report rows move.
 *
 * Every step is safe to repeat; if the command stops halfway, run it again with the same
 * arguments (ownership is already recorded, the moves pick up where they stopped).
 * Readers can briefly miss an hour while a day is being swapped, never count it twice.
 */

const moment = require("moment-timezone");
const { loadOwnership, setSourceFrom, restoreIntervals } = require("./sourceOwnership.cjs");
const { planPartition, applyPlan, restoreV1Rows, hourInstant, toV1Row, SOURCE } = require("./materialize.cjs");

const AD_PRODUCTS = ["SP", "SB", "SD"];
const WRITER_REFRESH_WAIT_MS = 75_000; // ownership caches refresh every 60 s

/** Local report dates from the boundary's day to today, in the profile's timezone. */
function datesFrom(boundary, timezone, now = new Date()) {
    const tz = timezone || "UTC";
    const dates = [];
    const last = moment(now).tz(tz).format("YYYY-MM-DD");
    for (let day = moment(boundary).tz(tz).startOf("day"); day.format("YYYY-MM-DD") <= last; day.add(1, "day")) {
        dates.push(day.format("YYYY-MM-DD"));
        if (dates.length > 400) break;
    }
    return dates;
}

const RECENT_GRACE_HOURS = 3; // V2 files for the latest hours may still be on their way

/**
 * What a switch to V2 would leave without data.
 *
 * Without `options`: the days that have no published V2 generation.
 * With `options` ({ adProducts, boundary, timezone, now, graceHours }): every hour from the
 * boundary for which V1 has rows of a requested ad product but the published V2 generation has
 * no HOURLY row of that ad product and hour (a day without a generation, or an empty or partial
 * one). Hours newer than `graceHours` before `now` are returned separately in `recent`: V2 rows
 * for them normally follow within the hour and are written after the switch.
 *
 * @returns string[] (days) without options; { missing: string[], recent: string[] } with options
 */
async function missingCoverage(models, { configId, profileId }, dates, options = null) {
    const { Publication } = models;
    if (!options) {
        const missing = [];
        for (const reportDate of dates) {
            const pointer = await Publication.findOne({ configId, profileId, reportDate }).lean();
            if (!pointer?.generationId) missing.push(reportDate);
        }
        return missing;
    }
    const { adProducts = AD_PRODUCTS, boundary, timezone, now = new Date(), graceHours = RECENT_GRACE_HOURS, plans } = options;
    const recentFrom = new Date(now.getTime() - graceHours * 3_600_000);
    const missing = [];
    const recent = [];
    // Hours start at the profile's local time of a UTC hour: "10:30" in India, "10:45" in Nepal.
    // Keep the minutes; rounding them would move an hour to the wrong side of the boundary.
    const hourOf = (startTime) => {
        const [h = "0", m = "0"] = String(startTime || "00:00").split(":");
        return `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
    };
    for (const reportDate of dates) {
        const scope = { configId, profileId, reportDate, type: { $in: adProducts } };
        const v1 = await models.Hourly.find({ ...scope, source: { $ne: SOURCE } }).select("type startTime").lean();
        // During the wait, V1 can already route late messages to its side collection.
        const shadow = plans ? await models.Shadow.find(scope).select("type startTime").lean() : [];
        const needed = new Map(); // `${adProduct}|HH:00` -> instant
        for (const row of [...v1, ...shadow]) {
            const startTime = hourOf(row.startTime);
            const at = hourInstant(reportDate, startTime, timezone);
            if (boundary && at < boundary) continue;
            needed.set(`${row.type}|${startTime}`, at);
        }
        if (!needed.size) continue;
        const covered = new Set();
        if (plans) {
            for (const { filter } of plans.get(reportDate).merged.values()) {
                covered.add(`${filter.type}|${hourOf(filter.startTime)}`);
            }
        } else {
            const pointer = await Publication.findOne({ configId, profileId, reportDate }).lean();
            if (pointer?.generationId) {
                const rows = await models.ReportRow.find({ generationId: pointer.generationId, grain: "HOURLY", adProduct: { $in: adProducts } })
                    .select("adProduct startTime").lean();
                for (const row of rows) covered.add(`${row.adProduct}|${hourOf(row.startTime)}`);
            }
        }
        for (const [key, at] of [...needed.entries()].sort()) {
            if (covered.has(key)) continue;
            const [adProduct, startTime] = key.split("|");
            (at >= recentFrom ? recent : missing).push(`${reportDate} ${adProduct} ${startTime}`);
        }
    }
    return { missing, recent };
}

/**
 * Inspect whether the requested cutover window has any usable V2 performance rows and
 * identify published rows that cannot be written in the report collection.
 */
async function inspectPublishedCoverage(models, { configId, profileId }, dates, { adProducts = AD_PRODUCTS, boundary, profile, mapping }) {
    const bad = [];
    let publishable = 0;
    for (const reportDate of dates) {
        const pointer = await models.Publication.findOne({ configId, profileId, reportDate }).lean();
        if (!pointer?.generationId) continue;
        const rows = await models.ReportRow.find({ generationId: pointer.generationId, grain: "HOURLY", adProduct: { $in: adProducts } }).lean();
        for (const row of rows) {
            if (boundary && hourInstant(reportDate, row.startTime, profile.timezone) < boundary) continue;
            try {
                toV1Row(row, { partition: { configId, profileId, reportDate }, profile, mapping, generationId: pointer.generationId });
                publishable++;
            } catch (error) {
                bad.push(`${reportDate} ${row.adProduct} ${row.startTime}: ${error.message}`);
            }
        }
    }
    return { bad, publishable };
}

/**
 * @param ctx { models: { SourceOwnership, Publication, ReportRow, Hourly, Shadow, SP, SB, SD, Profile },
 *              ownership (cache to refresh), mapping, invalidate(profile)?, assertActivationLease?, sleep?, log? }
 * @param request { configId, profileId, adProducts, boundary, source: "V1"|"V2", updatedBy?, note?, waitMs?, now?, requireCompleteCoverage? }
 */
async function switchSource(ctx, request) {
    const { models, ownership, mapping, invalidate = async () => {}, assertActivationLease = async () => {},
        sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = ctx;
    const { configId, profileId, boundary, source, updatedBy = null, note = null, waitMs = WRITER_REFRESH_WAIT_MS, now = new Date(), contract = "performance" } = request;
    if (!["performance", "management"].includes(contract)) throw new Error("contract must be performance or management");
    const adProducts = request.adProducts || AD_PRODUCTS;
    const profile = await models.Profile.findOne({ configId, profileId }).lean();
    if (!profile) throw new Error(`No profile ${profileId} under configuration ${configId}`);
    const dates = datesFrom(boundary, profile.timezone, now);
    const toV2Reports = source === "V2" && contract === "performance";

    if (contract === "performance") {
        // Finish an interrupted transfer before reversing direction. Its source still exists
        // until the destination confirms the merge and must never move back into itself.
        const priorSource = toV2Reports ? models.Shadow : models.Hourly;
        const pending = await priorSource.find({
            configId, profileId, reportDate: { $in: dates }, type: { $in: adProducts }, v1TransferPending: true,
        }).select("reportDate startTime").lean();
        if (pending.some((row) => hourInstant(row.reportDate, row.startTime, profile.timezone) >= new Date(boundary))) {
            throw new Error("An earlier V1 row transfer is incomplete. Resume the previous switch before reversing it.");
        }
    }

    if (toV2Reports) {
        const { bad, publishable } = await inspectPublishedCoverage(models, { configId, profileId }, dates, { adProducts, boundary, profile, mapping });
        if (bad.length && !request.force) {
            throw new Error(`${bad.length} published V2 row(s) cannot be written in V1's report format, so their hours would show no data `
                + `(${bad.slice(0, 5).join("; ")}${bad.length > 5 ? "; …" : ""}). Nothing was switched.`);
        }
        if (!publishable && !request.force) throw new Error("No published V2 hourly rows are available for the requested cutover. Nothing was switched.");
        if (request.requireCompleteCoverage && !request.force) {
            const { missing, recent } = await missingCoverage(models, { configId, profileId }, dates, {
                adProducts, boundary, timezone: profile.timezone, now,
            });
            const gaps = missing.concat(recent);
            if (gaps.length) throw new Error(`V2 coverage is missing for ${gaps.length} hour(s) with V1 data (${gaps.slice(0, 5).join("; ")}). Nothing was switched.`);
        }
    }

    const recorded = [];
    const previous = [];
    for (const adProduct of adProducts) {
        const scope = { configId, profileId, adProduct, metricContract: contract };
        const current = await loadOwnership(models.SourceOwnership, scope);
        await assertActivationLease();
        const result = await setSourceFrom(models.SourceOwnership, scope, {
            boundary, source, expectedRevision: current?.revision || 0, updatedBy, note,
        });
        recorded.push({ adProduct, revision: result.revision });
        previous.push({ scope, intervals: current?.intervals || [], revision: result.revision });
    }
    log("info", `ownership recorded (${source} from ${new Date(boundary).toISOString()}); waiting ${Math.round(waitMs / 1000)} s for every V1 writer to see it`);
    await sleep(waitMs);
    await assertActivationLease();
    await ownership.refresh();

    if (contract === "management") {
        await invalidate(profile);
        return { recorded, days: [] };
    }

    const step = { models, ownership, profile, mapping };
    const days = [];
    if (!toV2Reports) {
        for (const reportDate of dates) {
            await assertActivationLease();
            const restored = await restoreV1Rows(step, { configId, profileId, reportDate });
            days.push({ reportDate, ...restored });
            log("info", `${reportDate}: ${JSON.stringify(days[days.length - 1])}`);
        }
        await assertActivationLease();
        await invalidate(profile);
        return { recorded, days };
    }

    // Plan every day from the generation published now, and check it, before any row moves.
    // A generation published during the wait may differ from the one checked above.
    const plans = [];
    for (const reportDate of dates) {
        const partition = { configId, profileId, reportDate };
        plans.push({ partition, plan: await planPartition(step, partition) });
    }
    const bad = plans.flatMap(({ plan }) => plan.skippedRows);
    const { missing, recent } = await missingCoverage(models, { configId, profileId }, dates, {
        adProducts, boundary, timezone: profile.timezone, now,
        plans: new Map(plans.map(({ partition, plan }) => [partition.reportDate, plan])),
    });
    const problems = [];
    if (bad.length) problems.push(`${bad.length} published V2 row(s) cannot be written in V1's report format (${bad.slice(0, 5).join("; ")})`);
    const uncovered = request.requireCompleteCoverage ? missing.concat(recent) : missing;
    if (uncovered.length) problems.push(`V2 coverage is missing for ${uncovered.length} hour(s) with V1 data (${uncovered.slice(0, 5).join("; ")})`);
    const hasPublishedRows = plans.some(({ partition, plan }) => [...plan.merged.values()].some(({ filter }) =>
        adProducts.includes(filter.type) && hourInstant(partition.reportDate, filter.startTime, profile.timezone) >= boundary));
    if (!hasPublishedRows && !problems.length) problems.push("No published V2 hourly rows are available for the requested cutover");
    if (problems.length && !request.force) {
        // Undo: earlier ownership back, wait for the writers again, and put back any V1 rows the
        // writers or the V2 worker moved meanwhile.
        log("warn", `${problems.join(". ")}. Switching back.`);
        for (const p of previous) {
            await assertActivationLease();
            await restoreIntervals(models.SourceOwnership, p.scope, { intervals: p.intervals, expectedRevision: p.revision, updatedBy, note: "undo: V2 report validation failed" });
        }
        await sleep(waitMs);
        await assertActivationLease();
        await ownership.refresh();
        for (const { partition } of plans) {
            await assertActivationLease();
            await restoreV1Rows(step, partition);
        }
        await assertActivationLease();
        await invalidate(profile);
        throw new Error(`${problems.join(". ")}. The switch was undone: previous report ownership was restored.`);
    }

    for (const { partition, plan } of plans) {
        // Writes exactly the generation that was checked. If a newer one was published meanwhile,
        // the day is marked so the V2 worker writes the newest one (with the same check).
        await assertActivationLease();
        const result = await applyPlan(step, partition, plan);
        const pointer = await models.Publication.findOne(partition).select("generationId").lean();
        const newer = String(pointer?.generationId || "") !== String(plan.generationId || "");
        await assertActivationLease();
        if (newer) await models.Publication.updateOne(partition, { $set: { reportsPending: true, reportsRetryAt: null } });
        days.push({ reportDate: partition.reportDate, movedAside: result.movedAside, written: result.written, removed: result.removed, skipped: result.skipped, ...(newer ? { newerGenerationPending: true } : {}) });
        log("info", `${partition.reportDate}: ${JSON.stringify(days[days.length - 1])}`);
    }
    await assertActivationLease();
    await invalidate(profile);
    return { recorded, days };
}

module.exports = { switchSource, missingCoverage, inspectPublishedCoverage, datesFrom, AD_PRODUCTS, WRITER_REFRESH_WAIT_MS, RECENT_GRACE_HOURS };
