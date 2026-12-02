"use strict";

/**
 * AMS V2 projection: facts of one profile-day -> report rows (the shape AdvertiseIQ reports use).
 *
 *   HOURLY rows: per ad product, campaign, ad group, target, placement and hour.
 *   DAILY rows:  per ad product and campaign (includes daily-only facts).
 *
 * Columns come from the confirmed mapping's `report` section. Sums are exact (decimal text),
 * stored as Decimal128. Deleted records (tombstones) are not read. Rows of other ad products
 * (e.g. DSP) are not part of these reports. Ratios (ACoS, CTR, ...) are left to readers, computed
 * from these sums.
 */

const { sumDecimals } = require("./decimal.cjs");
const { exactDecimal } = require("./keys.cjs");
const { loadMapping } = require("./mapping.cjs");
const gen = require("./generations.cjs");

const METRICS = ["impressions", "clicks", "cost", "sales", "purchases", "units"];
const AD_PRODUCTS = new Set(["SP", "SB", "SD"]);

const text = (value) => (value === null || value === undefined ? null : String(value));

function createProjection(mapping) {
    const report = mapping.report || {};
    if (!report.campaignId) throw new Error(`Mapping for ${mapping.datasetId} has no report.campaignId column`);
    const currencyColumn = mapping.fields?.currency || null;

    return function project(facts) {
        const hourly = new Map();
        const daily = new Map();
        const add = (groups, key, base, fact) => {
            const group = groups.get(key) || { ...base, values: Object.fromEntries(METRICS.map((m) => [m, []])), currency: null };
            for (const metric of METRICS) {
                const column = report[metric];
                if (column) group.values[metric].push(text(fact.metrics?.[column]));
            }
            group.currency ||= currencyColumn ? text(fact.dimensions?.[currencyColumn]) : null;
            groups.set(key, group);
        };

        for (const fact of facts) {
            if (fact.datasetId !== mapping.datasetId || fact.tombstone || !AD_PRODUCTS.has(fact.adProduct)) continue;
            const d = fact.dimensions || {};
            const campaignId = text(d[report.campaignId]);
            if (!campaignId) continue;
            add(daily, `${fact.adProduct}|${campaignId}`, { grain: "DAILY", adProduct: fact.adProduct, dimensions: { campaignId } }, fact);
            if (fact.reportHour === null || fact.reportHour === undefined) continue;
            const dimensions = {
                campaignId,
                adGroupId: report.adGroupId ? text(d[report.adGroupId]) : null,
                targetId: report.targetId ? text(d[report.targetId]) : null,
                placement: report.placement ? text(d[report.placement]) : null,
            };
            const key = [fact.adProduct, campaignId, dimensions.adGroupId, dimensions.targetId, dimensions.placement, fact.reportHour, fact.reportStartTime].join("|");
            add(hourly, key, { grain: "HOURLY", adProduct: fact.adProduct, reportHour: fact.reportHour, startTime: fact.reportStartTime, dimensions }, fact);
        }

        const finish = (group) => ({
            grain: group.grain,
            adProduct: group.adProduct,
            reportHour: group.grain === "HOURLY" ? group.reportHour : null,
            startTime: group.grain === "HOURLY" ? group.startTime : null,
            dimensions: group.dimensions,
            currency: group.currency,
            metrics: Object.fromEntries(METRICS.filter((m) => report[m]).map((m) => [m, exactDecimal(sumDecimals(group.values[m]))])),
        });
        return [...hourly.values(), ...daily.values()].map(finish);
    };
}

/**
 * Update the report collection from the published generation of one profile-day (afterPublish),
 * then clear its reportsPending mark, but only if the publication did not change meanwhile: a
 * newer generation keeps the mark and is updated on the next pass.
 */
const REPORT_RETRY_MS = 10 * 60_000;

async function updateReports(models, partition, afterPublish, mapping, { clock = () => new Date() } = {}) {
    const key = gen.partitionOf(partition);
    const before = await models.Publication.findOne(key).select("generationId").lean();
    try {
        await afterPublish(key, mapping);
    } catch (error) {
        // Stays pending; the error is recorded (status and health show it) and retried later.
        await models.Publication.updateOne(key, {
            $set: { reportsError: String(error?.message || error).slice(0, 1000), reportsRetryAt: new Date(clock().getTime() + REPORT_RETRY_MS) },
        }).catch(() => {});
        throw error;
    }
    await models.Publication.updateOne(
        { ...key, generationId: before?.generationId ?? null, reportsPending: true },
        { $set: { reportsPending: false, reportsError: null, reportsRetryAt: null } },
    );
}

/**
 * Retry report updates left pending (a failed or interrupted update after publishing).
 * @returns {{ updated: number, failed: number }}
 */
async function retryPendingReports(models, { afterPublish, datasetId = "ads-performance-v1", limit = 20, mappingFor = loadMapping, log = () => {}, clock = () => new Date() }) {
    const counts = { updated: 0, failed: 0 };
    if (!afterPublish) return counts;
    const mapping = mappingFor(datasetId);
    if (!mapping || mapping.confirmed !== true) return counts;
    const pending = await models.Publication.find({
        reportsPending: true,
        generationId: { $ne: null },
        $or: [{ reportsRetryAt: null }, { reportsRetryAt: { $exists: false } }, { reportsRetryAt: { $lte: clock() } }],
    }, null, { sort: { reportDate: 1 } }).limit(limit).lean();
    for (const doc of pending) {
        try {
            await updateReports(models, doc, afterPublish, mapping, { clock });
            counts.updated += 1;
        } catch (error) {
            counts.failed += 1;
            log("error", `report update ${doc.reportDate} profile ${doc.profileId} failed (retried later): ${error.message}`);
        }
    }
    return counts;
}

/**
 * Rebuild the profile-days marked as changed. A dataset without a confirmed mapping is skipped
 * (its days stay marked until the mapping is confirmed).
 */
async function projectOnce(models, { owner, datasetId = "ads-performance-v1", limit = 20, mappingFor = loadMapping, clock, log = () => {}, afterPublish = null }) {
    const mapping = mappingFor(datasetId);
    if (!mapping || mapping.confirmed !== true) {
        return { skipped: `no confirmed mapping for ${datasetId}`, rebuilt: 0 };
    }
    const project = createProjection(mapping);
    const partitions = await gen.findDirtyPartitions(models.Publication, limit);
    const counts = { rebuilt: 0, busy: 0, superseded: 0, failed: 0 };
    for (const partition of partitions) {
        try {
            // Mark before rebuilding: if the report update after publishing fails or the process
            // stops, retryPendingReports() picks the day up again.
            if (afterPublish) await models.Publication.updateOne(gen.partitionOf(partition), { $set: { reportsPending: true, reportsRetryAt: null } });
            const result = await gen.rebuildPartition(models, partition, { owner, project, clock });
            if (result.status === "PUBLISHED") counts.rebuilt += 1;
            else if (result.status === "BUSY") counts.busy += 1;
            else counts.superseded += 1;
            if (result.status === "PUBLISHED") {
                log("info", `published ${partition.reportDate} profile ${partition.profileId}: generation ${result.generation}, ${result.rows} rows`);
                if (afterPublish) await updateReports(models, partition, afterPublish, mapping, { clock: clock || (() => new Date()) });
            }
        } catch (error) {
            counts.failed += 1;
            log("error", `rebuild ${partition.reportDate} profile ${partition.profileId} failed: ${error.message}`);
        }
    }
    return counts;
}

module.exports = { createProjection, projectOnce, retryPendingReports, updateReports, REPORT_RETRY_MS, METRICS };
