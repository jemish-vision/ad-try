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
const { materializePartition, moveV1RowsAside, restoreV1Rows } = require("./materialize.cjs");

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

/**
 * Days from the boundary without a published V2 generation (a switch would leave them empty).
 */
async function missingCoverage({ Publication }, { configId, profileId }, dates) {
    const missing = [];
    for (const reportDate of dates) {
        const pointer = await Publication.findOne({ configId, profileId, reportDate }).lean();
        if (!pointer?.generationId) missing.push(reportDate);
    }
    return missing;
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

module.exports = { switchSource, missingCoverage, datesFrom, AD_PRODUCTS, WRITER_REFRESH_WAIT_MS };
