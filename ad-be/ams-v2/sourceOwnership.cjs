"use strict";

/**
 * AMS V2 source ownership: which source (V1 or V2) owns each hour, per profile and ad product.
 *
 * - No ownership document means V1 for every hour: the live default.
 * - Ownership changes at an hour boundary: "from this hour on, use V2" (or V1 to roll back).
 *   Everything before the boundary keeps its current owner.
 * - Intervals never overlap, so a reader takes each hour from exactly one source and V1 and V2
 *   copies of the same hour are never added together.
 * - Changes are compare-and-set on `revision`: an operator must pass the revision they looked
 *   at, so two changes cannot silently overwrite each other.
 */

const HOUR_MS = 3_600_000;
const SOURCES = ["V1", "V2"];
const DEFAULT_SOURCE = "V1";

class RevisionConflictError extends Error {
    constructor(expected, actual) {
        super(`Source ownership changed meanwhile (expected revision ${expected}, found ${actual}); reload and retry`);
        this.name = "RevisionConflictError";
    }
}

function toTime(value, label) {
    const time = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(time)) throw new Error(`${label} is not a valid time`);
    return time;
}

function assertHourBoundary(time, label) {
    if (time % HOUR_MS !== 0) throw new Error(`${label} must be on a whole UTC hour (e.g. 2026-12-01T05:00:00Z)`);
}

/** Check intervals are on hour boundaries, ordered and non-overlapping; return them sorted. */
function normalizeIntervals(intervals = []) {
    const sorted = intervals.map((interval) => {
        if (!SOURCES.includes(interval.source)) throw new Error(`Unknown source ${interval.source}`);
        const from = toTime(interval.from, "Interval start");
        const to = interval.to === null || interval.to === undefined ? null : toTime(interval.to, "Interval end");
        assertHourBoundary(from, "Interval start");
        if (to !== null) {
            assertHourBoundary(to, "Interval end");
            if (to <= from) throw new Error("Interval end must be after its start");
        }
        return { from, to, source: interval.source };
    }).sort((a, b) => a.from - b.from);
    for (let index = 1; index < sorted.length; index += 1) {
        const previous = sorted[index - 1];
        if (previous.to === null || previous.to > sorted[index].from) throw new Error("Source ownership intervals overlap");
    }
    return sorted;
}

const asStored = (intervals) => intervals.map(({ from, to, source }) => ({
    from: new Date(from),
    to: to === null ? null : new Date(to),
    source,
}));

/** Owner of one instant. */
function sourceAt(doc, at) {
    const time = toTime(at, "Time");
    const hit = normalizeIntervals(doc?.intervals).find((i) => i.from <= time && (i.to === null || time < i.to));
    return hit ? hit.source : DEFAULT_SOURCE;
}

/** Split [from, to) into consecutive pieces, each read from exactly one source. */
function segments(doc, from, to) {
    const start = toTime(from, "Range start");
    const end = toTime(to, "Range end");
    if (end <= start) return [];
    const out = [];
    let cursor = start;
    for (const interval of normalizeIntervals(doc?.intervals)) {
        const intervalEnd = interval.to === null ? Infinity : interval.to;
        if (intervalEnd <= cursor || interval.from >= end) continue;
        if (interval.from > cursor) out.push({ from: cursor, to: Math.min(interval.from, end), source: DEFAULT_SOURCE });
        out.push({ from: Math.max(interval.from, cursor), to: Math.min(intervalEnd, end), source: interval.source });
        cursor = Math.min(intervalEnd, end);
        if (cursor >= end) break;
    }
    if (cursor < end) out.push({ from: cursor, to: end, source: DEFAULT_SOURCE });
    // Merge neighbours with the same source.
    const merged = [];
    for (const piece of out) {
        const last = merged[merged.length - 1];
        if (last && last.source === piece.source && last.to === piece.from) last.to = piece.to;
        else merged.push({ ...piece });
    }
    return merged.map((piece) => ({ from: new Date(piece.from), to: new Date(piece.to), source: piece.source }));
}

/** Intervals after "from `boundary` on, `source` owns everything". Earlier hours are unchanged. */
function withBoundary(intervals, boundary, source) {
    const kept = [];
    for (const interval of normalizeIntervals(intervals)) {
        if (interval.from >= boundary) continue;
        const to = interval.to === null || interval.to > boundary ? boundary : interval.to;
        kept.push({ ...interval, to });
    }
    kept.push({ from: boundary, to: null, source });
    const merged = [];
    for (const interval of kept) {
        const last = merged[merged.length - 1];
        if (last && last.source === interval.source && last.to === interval.from) last.to = interval.to;
        else merged.push({ ...interval });
    }
    return merged;
}

function identityOf({ configId, profileId, adProduct, metricContract = "performance" }) {
    if (!configId || profileId === undefined || profileId === null) throw new Error("Ownership needs configId and profileId");
    if (!["SP", "SB", "SD"].includes(adProduct)) throw new Error("Ownership adProduct must be SP, SB or SD");
    return { configId, profileId, adProduct, metricContract };
}

async function loadOwnership(SourceOwnership, scope) {
    return SourceOwnership.findOne(identityOf(scope)).lean();
}

/**
 * Make `source` the owner from `boundary` (a whole UTC hour) onward.
 * Pass the revision you read (0 when there is no document yet).
 * @returns {{ revision, intervals }}
 */
async function setSourceFrom(SourceOwnership, scope, { boundary, source, expectedRevision, updatedBy = null, note = null }) {
    if (!SOURCES.includes(source)) throw new Error(`source must be V1 or V2, got ${source}`);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error("expectedRevision must be the revision you read (0 if none)");
    const boundaryTime = toTime(boundary, "Boundary");
    assertHourBoundary(boundaryTime, "Boundary");

    const identity = identityOf(scope);
    const current = await SourceOwnership.findOne(identity).lean();
    const actual = current?.revision || 0;
    if (actual !== expectedRevision) throw new RevisionConflictError(expectedRevision, actual);
    const intervals = asStored(withBoundary(current?.intervals || [], boundaryTime, source));

    if (!current) {
        try {
            await SourceOwnership.create({ ...identity, intervals, revision: 1, updatedBy, note });
        } catch (error) {
            if (error?.code === 11000 || error?.code === 11001) throw new RevisionConflictError(expectedRevision, "a newer one");
            throw error;
        }
        return { revision: 1, intervals };
    }
    const result = await SourceOwnership.updateOne(
        { _id: current._id, revision: expectedRevision },
        { $set: { intervals, updatedBy, note }, $inc: { revision: 1 } },
    );
    if (result.matchedCount !== 1) throw new RevisionConflictError(expectedRevision, "a newer one");
    return { revision: expectedRevision + 1, intervals };
}

/**
 * Put back intervals read earlier (undo of a switch that could not finish). Same revision check
 * as setSourceFrom; the revision still goes up, so every cache sees the change.
 */
async function restoreIntervals(SourceOwnership, scope, { intervals, expectedRevision, updatedBy = null, note = null }) {
    const identity = identityOf(scope);
    const result = await SourceOwnership.updateOne(
        { ...identity, revision: expectedRevision },
        { $set: { intervals: asStored(normalizeIntervals(intervals || [])), updatedBy, note }, $inc: { revision: 1 } },
    );
    if (result.matchedCount !== 1) throw new RevisionConflictError(expectedRevision, "a newer one");
    return { revision: expectedRevision + 1 };
}

module.exports = {
    DEFAULT_SOURCE,
    restoreIntervals,
    RevisionConflictError,
    normalizeIntervals,
    sourceAt,
    segments,
    withBoundary,
    loadOwnership,
    setSourceFrom,
};
