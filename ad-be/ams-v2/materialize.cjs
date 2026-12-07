"use strict";

/**
 * AMS V2 materialization: for hours a profile has moved to V2, put V2's published hourly rows
 * where every report already reads (keywordshourlyperformances, V1's format), and keep V1's own
 * rows for those hours in V1's side collection. So dashboards, analytics, chatbot, consolidation,
 * recommendations and blackout detection need no change, and an hour is never counted twice.
 *
 * - Rows are written with $set by the same identity V1 uses (campaign, ad group, keyword/target,
 *   placement, local start time, ad product), so re-running is harmless.
 * - V2 rows no longer in the current generation (deleted records) are removed, but only for hours
 *   V2 owns.
 * - Campaign-day streaming totals are recalculated from the hourly rows afterwards.
 * - moveV1RowsAside / restoreV1Rows move V1 rows between the two collections on switch / rollback.
 */

const moment = require("moment-timezone");
const { recomputeCampaignTotals } = require("../ams-worker/realtimeBatch.cjs");

const SOURCE = "AMS_V2";
const IDENTITY = ["configId", "profileId", "reportDate", "campaignId", "adGroupId", "keywordId", "placement", "startTime", "type"];

const DEFAULT_PLACEMENTS = {
    TOPOFSEARCH: "Top of Search", TOPOFSEARCHONAMAZON: "Top of Search",
    RESTOFSEARCH: "Rest of Search", OTHERONAMAZON: "Rest of Search", OTHERPLACEMENTS: "Rest of Search", OTHER: "Rest of Search",
    DETAILPAGE: "Product Pages", DETAILPAGEONAMAZON: "Product Pages", PRODUCTPAGES: "Product Pages", PRODUCTPAGE: "Product Pages",
};

const normalize = (value) => String(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
const identityKey = (row) => JSON.stringify(IDENTITY.map((field) => (row[field] === undefined || row[field] === null ? null : String(row[field]))));
const toNumber = (value) => (value === null || value === undefined ? 0 : Number(value.toString()));

function placementName(value, mapping) {
    if (value === null || value === undefined || value === "") return "";
    const table = { ...DEFAULT_PLACEMENTS, ...(mapping?.report?.placementValues || {}) };
    return table[normalize(value)] || String(value);
}

// Same conversion as V1's writer (ams-worker/realtimeBatch.cjs finiteNumber): ids above 2^53 lose
// precision exactly the way V1 stored them, so V2 rows land on the identities V1 used.
function numericId(value, field) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    if (!Number.isFinite(number) || !Number.isInteger(number)) throw new Error(`${field} ${value} cannot be stored as a V1 number`);
    return number;
}

const SUMMED = ["impressions", "clicks", "spends", "sales", "orders", "units"];
const V1_TRAFFIC = ["impressions", "clicks", "spends"];
const V1_CONVERSIONS = ["sales", "orders", "units", "conversionUpdatedAt"];

/** UTC instant of a local "YYYY-MM-DD" + "HH:mm" in the profile's timezone. */
function hourInstant(reportDate, startTime, timezone) {
    return moment.tz(`${reportDate} ${startTime}`, "YYYY-MM-DD HH:mm", timezone || "UTC").toDate();
}

/** A published V2 HOURLY row in V1's hourly shape: { filter (identity), set (values) }. */
function toV1Row(row, { partition, profile, mapping, generationId }) {
    const [h, m] = String(row.startTime).split(":").map(Number);
    const end = `${String((h + 1) % 24).padStart(2, "0")}:${String(m || 0).padStart(2, "0")}`;
    const filter = {
        configId: partition.configId,
        profileId: partition.profileId,
        reportDate: partition.reportDate,
        campaignId: numericId(row.dimensions.campaignId, "campaignId"),
        adGroupId: numericId(row.dimensions.adGroupId, "adGroupId"),
        keywordId: numericId(row.dimensions.targetId, "targetId"),
        placement: placementName(row.dimensions.placement, mapping),
        startTime: row.startTime,
        type: row.adProduct,
    };
    const metrics = row.metrics || {};
    const set = {
        marketplaceId: profile.marketplaceStringId || "",
        endTime: end,
        impressions: toNumber(metrics.impressions),
        clicks: toNumber(metrics.clicks),
        spends: toNumber(metrics.cost),
        sales: toNumber(metrics.sales),
        orders: toNumber(metrics.purchases),
        units: toNumber(metrics.units),
        currency: row.currency || undefined,
        source: SOURCE,
        isHourlyAggregated: true,
        v2GenerationId: generationId,
    };
    if (set.currency === undefined) delete set.currency;
    return { filter, set };
}

async function bulk(model, ops) {
    if (!ops.length) return;
    await model.bulkWrite(ops, { ordered: false });
}

async function assertV1TransferIndexes({ Hourly, Shadow }) {
    const expected = JSON.stringify(IDENTITY.map((field) => [field, 1]));
    for (const model of [Hourly, Shadow]) {
        const indexes = await model.collection.listIndexes().toArray();
        if (!indexes.some((index) => index.unique && !index.sparse && !index.partialFilterExpression
            && JSON.stringify(Object.entries(index.key)) === expected)) {
            throw new Error(`Missing unique V1 hourly identity index on ${model.collection.collectionName}; resolve duplicate rows and apply the migration before switching`);
        }
    }
}

/**
 * Freeze the source before merging into the destination. The destination records the source row
 * ID in the same update as the metrics, so retrying after a crash before deletion cannot add them
 * twice. A revision check preserves writes that land on the destination during the merge.
 */
async function transferV1Row(from, to, row) {
    const source = await from.findOneAndUpdate(
        { _id: row._id, source: { $ne: SOURCE } },
        { $set: { v1TransferPending: true } },
        { new: true },
    ).select("+streamMessageIds").lean();
    if (!source) return;
    const transferId = String(source._id);
    const identity = Object.fromEntries(IDENTITY.map((field) => [field, source[field] ?? null]));
    const sourceIds = source.streamMessageIds || [];
    const copy = { ...source, source: null, v2GenerationId: null, v1TransferIds: [transferId], v1WriteRevision: 1 };
    delete copy._id;
    delete copy.v1TransferPending;
    delete copy.updatedAt;

    let saved = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const dest = await to.findOne(identity).select("+streamMessageIds +v1TransferIds").lean();
        if (!dest) {
            try {
                await to.create(copy);
                saved = true;
                break;
            } catch (error) {
                if (error?.code !== 11000) throw error;
                continue;
            }
        }
        if (dest.source === SOURCE || dest.v1TransferPending) throw new Error(`Destination is unavailable for V1 row transfer ${transferId}; retry`);
        if (dest.v1TransferIds?.includes(transferId)) {
            saved = true;
            break;
        }
        const destIds = new Set(dest.streamMessageIds || []);
        if (sourceIds.some((id) => destIds.has(id))) {
            throw new Error(`V1 row transfer ${transferId} has overlapping traffic message IDs; both copies retained for reconciliation`);
        }

        const set = {};
        for (const key of ["marketplaceId", "endTime", "keywordText", "matchType", "currency"]) {
            if (dest[key] == null && source[key] != null) set[key] = source[key];
        }
        // Conversion metrics are snapshots. Prefer the newer version, never add them.
        const newerConversion = source.conversionUpdatedAt != null
            ? dest.conversionUpdatedAt == null || source.conversionUpdatedAt > dest.conversionUpdatedAt
            : dest.conversionUpdatedAt == null && V1_CONVERSIONS.some((key) => !dest[key] && source[key]);
        if (newerConversion) {
            for (const key of V1_CONVERSIONS) if (source[key] != null) set[key] = source[key];
        }
        const result = await to.updateOne(
            { _id: dest._id, v1WriteRevision: dest.v1WriteRevision ?? null, v1TransferPending: { $ne: true }, source: { $ne: SOURCE } },
            {
                $set: set,
                $inc: { ...Object.fromEntries(V1_TRAFFIC.map((key) => [key, source[key] || 0])), v1WriteRevision: 1 },
                $addToSet: { streamMessageIds: { $each: sourceIds }, v1TransferIds: transferId },
            },
        );
        if (result.matchedCount === 1) {
            saved = true;
            break;
        }
    }
    if (!saved) throw new Error(`V1 row transfer ${transferId} could not be saved; retry`);
    await from.deleteOne({ _id: source._id, v1TransferPending: true });
}

/**
 * Read the published V2 generation of one profile-day and convert its rows for the hours V2 owns
 * into V1's report shape. Writes nothing.
 * @returns plan { generationId, generation, merged: Map(identity -> { filter, set }), touched, skippedRows: string[], isOwned }
 */
async function planPartition(ctx, partition) {
    const { models, ownership, profile, mapping } = ctx;
    const pointer = await models.Publication.findOne(partition).lean();
    const owned = new Map(); // `${adProduct}|${startTime}` -> boolean
    const isOwned = async (adProduct, startTime) => {
        const key = `${adProduct}|${startTime}`;
        if (!owned.has(key)) {
            const at = hourInstant(partition.reportDate, startTime, profile.timezone);
            owned.set(key, (await ownership.ownerOf({ configId: partition.configId, profileId: partition.profileId, adProduct, at })) === "V2");
        }
        return owned.get(key);
    };
    const plan = { generationId: pointer?.generationId || null, generation: pointer?.generation ?? null, merged: new Map(), touched: new Map(), skippedRows: [], isOwned };
    if (!plan.generationId) return plan;
    const rows = await models.ReportRow.find({ generationId: plan.generationId, grain: "HOURLY" }).lean();

    // V2 rows that land on one V1 identity (ids V1 stored with lost precision, or V2 placements
    // V1 names the same way) are added together, as V1's own writer would have done.
    for (const row of rows) {
        if (!(await isOwned(row.adProduct, row.startTime))) continue;
        let v1;
        try {
            v1 = toV1Row(row, { partition, profile, mapping, generationId: plan.generationId });
        } catch (error) {
            plan.skippedRows.push(`${partition.reportDate} ${row.adProduct} ${row.startTime}: ${error.message}`);
            continue;
        }
        const key = identityKey(v1.filter);
        const prior = plan.merged.get(key);
        if (prior) for (const metric of SUMMED) prior.set[metric] = (prior.set[metric] || 0) + (v1.set[metric] || 0);
        else plan.merged.set(key, v1);
        plan.touched.set(`${row.adProduct}|${v1.filter.campaignId}`, { configId: partition.configId, profileId: partition.profileId, campaignId: v1.filter.campaignId, reportDate: partition.reportDate, type: row.adProduct });
    }
    return plan;
}

/**
 * Write a plan: first move V1's rows for owned hours aside (so a V2 row never overwrites one),
 * then write exactly the planned generation's rows and remove V2 rows it no longer has.
 */
async function applyPlan(ctx, partition, plan) {
    const { models } = ctx;
    if (!plan.generationId) return { movedAside: 0, written: 0, removed: 0, skipped: 0, generation: null };
    const movedAside = await moveV1RowsAside(ctx, partition);
    const ops = [...plan.merged.values()].map((v1) => ({
        updateOne: { filter: { ...v1.filter, source: SOURCE }, update: { $set: v1.set }, upsert: true },
    }));
    await bulk(models.Hourly, ops);

    // V2 rows of owned hours that this generation no longer has (deleted records).
    const touched = new Map(plan.touched);
    const existing = await models.Hourly.find({ ...partition, source: SOURCE }).lean();
    const stale = [];
    for (const doc of existing) {
        if (plan.merged.has(identityKey(doc))) continue;
        if (!(await plan.isOwned(doc.type, doc.startTime))) continue;
        stale.push(doc._id);
        touched.set(`${doc.type}|${doc.campaignId}`, { configId: partition.configId, profileId: partition.profileId, campaignId: doc.campaignId, reportDate: partition.reportDate, type: doc.type });
    }
    if (stale.length) await models.Hourly.deleteMany({ _id: { $in: stale }, source: SOURCE });

    if (touched.size) {
        const { failed } = await recomputeCampaignTotals(models.Hourly, { SP: models.SP, SB: models.SB, SD: models.SD }, [...touched.values()]);
        if (failed.size) throw new Error(`campaign totals could not be recalculated: ${[...failed.values()][0].message}`);
    }
    return { movedAside, written: ops.length, removed: stale.length, skipped: plan.skippedRows.length, generation: plan.generation };
}

class UnconvertibleRowsError extends Error {
    constructor(rows) {
        super(`${rows.length} V2 row(s) cannot be written in V1's report format (${rows.slice(0, 5).join("; ")}${rows.length > 5 ? "; …" : ""})`);
        this.rows = rows;
    }
}

/**
 * Put the published V2 rows of one profile-day into the report collection for the hours V2 owns.
 * strict: when any owned row cannot be converted, nothing is written and UnconvertibleRowsError
 * is thrown (the report keeps its last complete state).
 * @param ctx { models: { Publication, ReportRow, Hourly, Shadow, SP, SB, SD }, ownership, profile, mapping }
 * @returns {{ movedAside, written, removed, skipped, generation }}
 */
async function materializePartition(ctx, partition, { strict = false } = {}) {
    const plan = await planPartition(ctx, partition);
    if (strict && plan.skippedRows.length) throw new UnconvertibleRowsError(plan.skippedRows);
    return applyPlan(ctx, partition, plan);
}

/**
 * Move V1's rows for the hours V2 now owns out of the report collection (into the side collection).
 * Safe to repeat: copies by identity, then deletes the moved originals.
 */
async function moveV1RowsAside(ctx, partition) {
    const { models, ownership, profile } = ctx;
    // +streamMessageIds: V1's applied-message ids travel with the row, so a redelivered message
    // is still recognised after a rollback.
    const rows = await models.Hourly.find({ ...partition, source: { $ne: SOURCE } }).select("+streamMessageIds").lean();
    const moving = [];
    for (const row of rows) {
        const at = hourInstant(partition.reportDate, row.startTime, profile.timezone);
        if ((await ownership.ownerOf({ configId: partition.configId, profileId: partition.profileId, adProduct: row.type, at })) === "V2") moving.push(row);
    }
    for (const row of moving) await transferV1Row(models.Hourly, models.Shadow, row);
    return moving.length;
}

/**
 * Roll back: for hours V1 owns again, remove V2's rows from the report collection and put V1's
 * rows back from the side collection, then recalculate campaign totals.
 */
async function restoreV1Rows(ctx, partition) {
    const { models, ownership, profile } = ctx;
    const ownedByV1 = async (type, startTime) => (await ownership.ownerOf({
        configId: partition.configId, profileId: partition.profileId, adProduct: type, at: hourInstant(partition.reportDate, startTime, profile.timezone),
    })) === "V1";
    const touched = new Map();
    const v2Rows = await models.Hourly.find({ ...partition, source: SOURCE }).lean();
    const removing = [];
    for (const row of v2Rows) {
        if (!(await ownedByV1(row.type, row.startTime))) continue;
        removing.push(row._id);
        touched.set(`${row.type}|${row.campaignId}`, { ...partition, campaignId: row.campaignId, type: row.type });
    }
    if (removing.length) await models.Hourly.deleteMany({ _id: { $in: removing }, source: SOURCE });

    const asideRows = await models.Shadow.find(partition).select("+streamMessageIds").lean();
    const returning = [];
    for (const row of asideRows) if (await ownedByV1(row.type, row.startTime)) returning.push(row);
    for (const row of returning) {
        await transferV1Row(models.Shadow, models.Hourly, row);
        touched.set(`${row.type}|${row.campaignId}`, { ...partition, campaignId: row.campaignId, type: row.type });
    }

    if (touched.size) {
        const { failed } = await recomputeCampaignTotals(models.Hourly, { SP: models.SP, SB: models.SB, SD: models.SD }, [...touched.values()]);
        if (failed.size) throw new Error(`campaign totals could not be recalculated: ${[...failed.values()][0].message}`);
    }
    return { removedV2: removing.length, restoredV1: returning.length };
}

module.exports = { SOURCE, assertV1TransferIndexes, materializePartition, planPartition, applyPlan, UnconvertibleRowsError, moveV1RowsAside, restoreV1Rows, toV1Row, placementName, hourInstant };
