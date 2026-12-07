"use strict";

/**
 * AMS V2 decoder: flat Parquet rows -> fact records for factStore.applyFacts().
 *
 * Uses a confirmed dataset mapping (mapping.cjs). Each row is routed to its profiles; for each
 * profile the record gets that profile's report date and hour from the row's time window.
 * Dimension values become exact strings; metrics exact decimal text.
 */

const moment = require("moment-timezone");
const { toDecimalText } = require("./decimal.cjs");
const { adProductOf } = require("./mapping.cjs");

function dimensionValue(value) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") return Number.isInteger(value) ? BigInt(value).toString() : String(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "string") return value;
    if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
    return JSON.stringify(value, (k, v) => (typeof v === "bigint" ? v.toString() : v));
}

function versionText(value) {
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
    return null;
}

function toInstant(value, utc) {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
    if (typeof value === "bigint" || typeof value === "number") {
        const ms = Number(value);
        return Number.isFinite(ms) ? new Date(ms) : null;
    }
    if (typeof value === "string") {
        const parsed = utc ? moment.utc(value, moment.ISO_8601, true) : moment.parseZone(value, moment.ISO_8601, true);
        return parsed.isValid() ? parsed.toDate() : null;
    }
    return null;
}

function splitHourInstant(date, rawHour, zone) {
    if (rawHour === null || rawHour === undefined || !/^\d{1,2}$/.test(String(rawHour))) return null;
    const hour = Number(rawHour);
    if (hour > 23 || typeof zone !== "string" || !moment.tz.zone(zone)) return null;
    const dateHour = `${date} ${String(hour).padStart(2, "0")}`;
    const parsed = moment.tz(dateHour, "YYYY-MM-DD HH", true, zone);
    return parsed.isValid() && parsed.format("YYYY-MM-DD HH") === dateHour ? parsed.toDate() : null;
}

/**
 * @param rows   flat rows from parquetSource.readRowGroup
 * @param ctx    { mapping, datasetId, route(accountId, marketplace, alternateProfileId) -> targets }
 * @returns {{ records, stats: { rows, unrouted, invalid, otherProducts, invalidSamples } }}
 */
async function decodeRows(rows, { mapping, datasetId, route }) {
    const f = mapping.fields;
    const stats = { rows: rows.length, unrouted: 0, invalid: 0, otherProducts: 0, invalidSamples: [] };
    const records = [];
    const invalid = (reason) => {
        stats.invalid += 1;
        if (stats.invalidSamples.length < 5) stats.invalidSamples.push(reason);
    };

    for (const row of rows) {
        const accountId = row[f.advertiserAccountId];
        if (accountId === null || accountId === undefined || accountId === "") { invalid("row without advertiser account"); continue; }
        const marketplace = f.marketplace ? row[f.marketplace] : null;
        const targets = await route(String(accountId), marketplace == null ? null : String(marketplace), f.profileId ? row[f.profileId] : null);
        if (!targets.length) { stats.unrouted += 1; continue; }

        const version = versionText(row[f.version]);
        if (version === null) { invalid(`row with invalid version ${String(row[f.version])}`); continue; }

        let instant = null;
        let dateOnly = null;
        if (f.hourStart) {
            instant = toInstant(row[f.hourStart], mapping.hourStartIsUtc !== false);
            if (!instant) { invalid(`row with invalid ${f.hourStart}`); continue; }
        } else {
            const raw = row[f.date];
            dateOnly = raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw || "").slice(0, 10);
            if (!moment.utc(dateOnly, "YYYY-MM-DD", true).isValid()) { invalid(`row with invalid ${f.date}`); continue; }
            if (f.hour && row[f.hour] !== null && row[f.hour] !== undefined) {
                instant = splitHourInstant(dateOnly, row[f.hour], row[f.timeZone]);
                if (!instant) { invalid(`row with invalid ${f.date}, ${f.hour}, or ${f.timeZone}`); continue; }
            }
        }

        let dimensions;
        let metrics;
        try {
            dimensions = Object.fromEntries(mapping.dimensions.map((name) => [name, dimensionValue(row[name])]));
            metrics = Object.fromEntries(mapping.metrics.map((name) => [name, toDecimalText(row[name])]));
        } catch (error) {
            invalid(error.message);
            continue;
        }
        const adProduct = f.adProduct ? adProductOf(mapping, row[f.adProduct]) : null;
        if (!adProduct) stats.otherProducts += 1;

        for (const target of targets) {
            let reportDate = dateOnly;
            let reportHour = null;
            let reportStartTime = null;
            if (instant) {
                const local = moment(instant).tz(target.timezone || "UTC");
                reportDate = local.format("YYYY-MM-DD");
                reportHour = local.hour();
                reportStartTime = local.format("HH:mm");
            }
            records.push({
                configId: target.configId,
                profileId: target.profileId,
                datasetId,
                advertiserAccountId: String(accountId),
                dimensions,
                version,
                metrics,
                reportDate,
                reportHour,
                reportStartTime,
                adProduct,
            });
        }
    }
    return { records, stats };
}

module.exports = { decodeRows, dimensionValue };
