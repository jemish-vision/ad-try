"use strict";

/**
 * AMS V2 shadow comparison: V1 hourly data vs the published V2 hourly rows for one profile-day,
 * summed per ad product, campaign and hour (finer levels differ between V1 and V2 by design).
 *
 * Traffic (impressions, clicks, cost) should match. Conversions (sales, purchases/orders, units)
 * are shown for information: V1 used 7-day (SP) / 14-day attribution and V2 follows Amazon's
 * current attribution, so they are expected to differ.
 */

const { toDecimalText, sumDecimals } = require("./decimal.cjs");

const TRAFFIC = ["impressions", "clicks", "cost"];
const CONVERSIONS = ["sales", "orders", "units"];
const METRICS = [...TRAFFIC, ...CONVERSIONS];

function addTo(map, key, values) {
    const entry = map.get(key) || Object.fromEntries(METRICS.map((m) => [m, []]));
    for (const metric of METRICS) if (values[metric] !== undefined && values[metric] !== null) entry[metric].push(toDecimalText(values[metric]));
    map.set(key, entry);
}

const total = (entry) => Object.fromEntries(METRICS.map((m) => [m, entry ? sumDecimals(entry[m]) : "0"]));
const diff = (a, b) => Number(sumDecimals([b, a.startsWith("-") ? a.slice(1) : `-${a}`]));

/**
 * @param v1Rows keywordsHourlyPerformance documents (type, campaignId, startTime, impressions, clicks, spends, sales, orders, units)
 * @param v2Rows published V2 HOURLY rows (adProduct, dimensions.campaignId, startTime, metrics.{impressions, clicks, cost, sales, purchases, units})
 * @param tolerance { impressions, clicks, cost } absolute differences allowed per campaign-hour
 */
function compareDay(v1Rows, v2Rows, tolerance = { impressions: 0, clicks: 0, cost: 0.01 }) {
    const v1 = new Map();
    const v2 = new Map();
    for (const row of v1Rows) {
        addTo(v1, `${row.type}|${row.campaignId}|${row.startTime}`, {
            impressions: row.impressions, clicks: row.clicks, cost: row.spends, sales: row.sales, orders: row.orders, units: row.units,
        });
    }
    for (const row of v2Rows) {
        if (row.grain && row.grain !== "HOURLY") continue;
        const m = row.metrics || {};
        addTo(v2, `${row.adProduct}|${row.dimensions?.campaignId}|${row.startTime}`, {
            impressions: m.impressions, clicks: m.clicks, cost: m.cost, sales: m.sales, orders: m.purchases, units: m.units,
        });
    }

    const keys = [...new Set([...v1.keys(), ...v2.keys()])].sort();
    const lines = [];
    const summary = { campaignHours: keys.length, onlyV1: 0, onlyV2: 0, trafficMatch: 0, trafficMismatch: 0 };
    for (const key of keys) {
        const a = total(v1.get(key));
        const b = total(v2.get(key));
        const [adProduct, campaignId, startTime] = key.split("|");
        const differences = Object.fromEntries(METRICS.map((m) => [m, diff(a[m], b[m])]));
        const trafficOk = TRAFFIC.every((m) => Math.abs(differences[m]) <= (tolerance[m] ?? 0));
        const where = !v1.has(key) ? "only V2" : !v2.has(key) ? "only V1" : trafficOk ? "match" : "DIFFERENT";
        if (where === "only V1") summary.onlyV1 += 1;
        else if (where === "only V2") summary.onlyV2 += 1;
        else if (trafficOk) summary.trafficMatch += 1;
        else summary.trafficMismatch += 1;
        lines.push({ adProduct, campaignId, startTime, where, v1: a, v2: b, differences });
    }
    const allV1 = total([...v1.values()].reduce((acc, e) => { METRICS.forEach((m) => acc[m].push(...e[m])); return acc; }, Object.fromEntries(METRICS.map((m) => [m, []]))));
    const allV2 = total([...v2.values()].reduce((acc, e) => { METRICS.forEach((m) => acc[m].push(...e[m])); return acc; }, Object.fromEntries(METRICS.map((m) => [m, []]))));
    summary.ok = summary.onlyV1 === 0 && summary.onlyV2 === 0 && summary.trafficMismatch === 0;
    return { summary, totals: { v1: allV1, v2: allV2 }, lines };
}

const V1_FIELDS = "type campaignId startTime impressions clicks spends sales orders units";

/**
 * V1 baseline for one profile-day: V1 rows still in the report collection, plus V1 rows kept in
 * V1's side collection for hours switched to V2 (the report collection then holds V2 rows,
 * marked source "AMS_V2", which must not be compared with themselves).
 */
async function loadV1Baseline({ Hourly, Shadow }, { configId, profileId, reportDate }) {
    const scope = { configId, profileId, reportDate };
    const [inReports, aside] = await Promise.all([
        Hourly.find({ ...scope, source: { $ne: "AMS_V2" } }).select(V1_FIELDS).lean(),
        Shadow.find(scope).select(V1_FIELDS).lean(),
    ]);
    return inReports.concat(aside);
}

module.exports = { compareDay, loadV1Baseline, TRAFFIC, CONVERSIONS };
