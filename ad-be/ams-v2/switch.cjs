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
const { loadOwnership, setSourceFrom } = require("./sourceOwnership.cjs");
const { materializePartition, moveV1RowsAside, restoreV1Rows, hourInstant, toV1Row, SOURCE } = require("./materialize.cjs");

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
    const { adProducts = AD_PRODUCTS, boundary, timezone, now = new Date(), graceHours = RECENT_GRACE_HOURS } = options;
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
        const v1 = await models.Hourly.find({
            configId, profileId, reportDate, type: { $in: adProducts }, source: { $ne: SOURCE },
        }).select("type startTime").lean();
        const needed = new Map(); // `${adProduct}|HH:00` -> instant
        for (const row of v1) {
            const startTime = hourOf(row.startTime);
            const at = hourInstant(reportDate, startTime, timezone);
            if (boundary && at < boundary) continue;
            needed.set(`${row.type}|${startTime}`, at);
        }
        if (!needed.size) continue;
        const pointer = await Publication.findOne({ configId, profileId, reportDate }).lean();
        const covered = new Set();
        if (pointer?.generationId) {
            const rows = await models.ReportRow.find({ generationId: pointer.generationId, grain: "HOURLY", adProduct: { $in: adProducts } })
                .select("adProduct startTime").lean();
            for (const row of rows) covered.add(`${row.adProduct}|${hourOf(row.startTime)}`);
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
 * Published V2 hourly rows from the boundary that cannot be written in V1's report format (an id
 * that is not a number at all, a missing campaign). A switch would move V1's rows for those
 * hours aside and leave them without data, so switchSource refuses unless forced.
 * @returns string[] "YYYY-MM-DD SP 10:00: reason"
 */
async function unconvertibleRows(models, { configId, profileId }, dates, { adProducts = AD_PRODUCTS, boundary, profile, mapping }) {
    const found = [];
    for (const reportDate of dates) {
        const pointer = await models.Publication.findOne({ configId, profileId, reportDate }).lean();
        if (!pointer?.generationId) continue;
        const rows = await models.ReportRow.find({ generationId: pointer.generationId, grain: "HOURLY", adProduct: { $in: adProducts } }).lean();
        for (const row of rows) {
            if (boundary && hourInstant(reportDate, row.startTime, profile.timezone) < boundary) continue;
            try {
                toV1Row(row, { partition: { configId, profileId, reportDate }, profile, mapping, generationId: pointer.generationId });
            } catch (error) {
                found.push(`${reportDate} ${row.adProduct} ${row.startTime}: ${error.message}`);
            }
        }
    }
    return found;
}

/**
 * @param ctx { models: { SourceOwnership, Publication, ReportRow, Hourly, Shadow, SP, SB, SD, Profile },
 *              ownership (cache to refresh), mapping, invalidate(profile)?, sleep?, log? }
 * @param request { configId, profileId, adProducts, boundary, source: "V1"|"V2", updatedBy?, note?, waitMs?, now? }
 */
async function switchSource(ctx, request) {
    const { models, ownership, mapping, invalidate = async () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = ctx;
    const { configId, profileId, boundary, source, updatedBy = null, note = null, waitMs = WRITER_REFRESH_WAIT_MS, now = new Date(), contract = "performance" } = request;
    if (!["performance", "management"].includes(contract)) throw new Error("contract must be performance or management");
    const adProducts = request.adProducts || AD_PRODUCTS;
    const profile = await models.Profile.findOne({ configId, profileId }).lean();
    if (!profile) throw new Error(`No profile ${profileId} under configuration ${configId}`);

    if (source === "V2" && contract === "performance") {
        const bad = await unconvertibleRows(models, { configId, profileId }, datesFrom(boundary, profile.timezone, now), { adProducts, boundary, profile, mapping });
        if (bad.length && !request.force) {
            throw new Error(`${bad.length} published V2 row(s) cannot be written in V1's report format, so their hours would show no data `
                + `(${bad.slice(0, 5).join("; ")}${bad.length > 5 ? "; …" : ""}). Nothing was switched.`);
        }
    }

    const recorded = [];
    for (const adProduct of adProducts) {
        const scope = { configId, profileId, adProduct, metricContract: contract };
        const current = await loadOwnership(models.SourceOwnership, scope);
        const result = await setSourceFrom(models.SourceOwnership, scope, {
            boundary, source, expectedRevision: current?.revision || 0, updatedBy, note,
        });
        recorded.push({ adProduct, revision: result.revision });
    }
    log("info", `ownership recorded (${source} from ${new Date(boundary).toISOString()}); waiting ${Math.round(waitMs / 1000)} s for every V1 writer to see it`);
    await sleep(waitMs);
    await ownership.refresh();

    if (contract === "management") {
        await invalidate(profile);
        return { recorded, days: [] };
    }

    const step = { models, ownership, profile, mapping };
    const days = [];
    for (const reportDate of datesFrom(boundary, profile.timezone, now)) {
        const partition = { configId, profileId, reportDate };
        if (source === "V2") {
            const movedAside = await moveV1RowsAside(step, partition);
            const written = await materializePartition(step, partition);
            days.push({ reportDate, movedAside, written: written.written, removed: written.removed, skipped: written.skipped });
        } else {
            const restored = await restoreV1Rows(step, partition);
            days.push({ reportDate, ...restored });
        }
        log("info", `${reportDate}: ${JSON.stringify(days[days.length - 1])}`);
    }
    await invalidate(profile);
    return { recorded, days };
}

module.exports = { switchSource, missingCoverage, unconvertibleRows, datesFrom, AD_PRODUCTS, WRITER_REFRESH_WAIT_MS, RECENT_GRACE_HOURS };
