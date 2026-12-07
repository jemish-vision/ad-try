"use strict";

/**
 * AMS V2 dataset column mapping.
 *
 * Which Parquet columns are the version, the Global Account, the hour, the dimensions (record
 * identity) and the metrics is recorded in ams-v2/datasets/<datasetId>.mapping.json.
 *
 * A mapping is proposed from a real file by scripts/ams-v2-inspect.js (column names matched
 * against known spellings), then reviewed by a person who sets "confirmed": true. Files are only
 * processed when the mapping is confirmed AND the file has exactly the columns and types the
 * mapping was made for. Otherwise the file is quarantined with the reason, never guessed at:
 * a new dimension column would change record identity, a missing metric would look like a deletion.
 */

const fs = require("node:fs");
const path = require("node:path");

const DATASET_DIR = path.join(__dirname, "datasets");
const NUMERIC = new Set(["INT32", "INT64", "FLOAT", "DOUBLE"]);
const DELIVERY_METADATA = new Set(["streamSubscription.id", "streamDataset.id"]);

const FIELD_CANDIDATES = {
    version: ["streambatchversion", "batchversion", "streamversion", "recordversion", "version"],
    advertiserAccountId: ["advertiseraccountid", "globaladvertiseraccountid", "globalaccountid", "accountid", "advertiserid"],
    hourStart: ["timewindowstart", "hourstart", "hourstarttime", "starttime", "datehour", "eventhour", "eventtime", "timestamp"],
    date: ["reportdate", "date", "datevalue", "day", "eventdate"],
    adProduct: ["adproduct", "adproductvalue", "advertisingproduct", "advertisingproducttype", "adprogram", "adtype", "program"],
    marketplace: ["marketplaceid", "marketplace"],
    currency: ["currencycode", "currency", "budgetcurrencyvalue"],
};

const REPORT_CANDIDATES = {
    campaignId: ["campaignid"],
    adGroupId: ["adgroupid"],
    targetId: ["targetid", "keywordid", "targetingid", "targetingclauseid"],
    placement: ["placement", "placementclassification", "placementclassificationvalue", "placementtype", "placementname"],
    impressions: ["impressions"],
    clicks: ["clicks"],
    cost: ["cost", "spend", "totalcost"],
    sales: ["sales", "sales14d", "attributedsales14d", "sales7d", "attributedsales7d", "totalsales"],
    purchases: ["purchases", "purchases14d", "orders", "conversions", "purchases7d", "attributedconversions14d"],
    units: ["unitssold", "units", "unitssold14d", "unitsordered", "attributedunitsordered14d"],
};

const DEFAULT_AD_PRODUCT_VALUES = {
    SPONSOREDPRODUCTS: "SP", SP: "SP",
    SPONSOREDBRANDS: "SB", SB: "SB",
    SPONSOREDDISPLAY: "SD", SD: "SD",
};

class SchemaError extends Error {
    constructor(message) {
        super(message);
        this.name = "SchemaError";
        this.permanent = true;
    }
}

const normalize = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, "");
const typeOf = (column) => `${column.physicalType}${column.logicalType ? `/${column.logicalType}` : ""}`;

function findColumn(columns, candidates, exclude = new Set(), allowSuffix = true) {
    const byName = new Map(columns.filter((c) => !exclude.has(c.name)).map((c) => [normalize(c.name), c.name]));
    for (const candidate of candidates) {
        if (byName.has(candidate)) return byName.get(candidate);
        if (byName.has("metric" + candidate)) return byName.get("metric" + candidate);
    }
    // e.g. "streamBatch.version" normalizes to "streambatchversion"; also accept a suffix match.
    for (const candidate of allowSuffix ? candidates : []) {
        for (const [normalized, name] of byName) if (normalized.endsWith(candidate) && candidate.length >= 6) return name;
    }
    return null;
}

const isMetricColumn = (column) => (NUMERIC.has(column.physicalType) || /^DECIMAL/.test(column.logicalType || ""))
    && !/^(TIMESTAMP|DATE|TIME)/.test(column.logicalType || "")
    && !/id$/.test(normalize(column.name));

/** Propose a mapping from a file's columns. Always unconfirmed: a person must review it. */
function proposeMapping(datasetId, columns) {
    const fields = {};
    const used = new Set();
    for (const [field, candidates] of Object.entries(FIELD_CANDIDATES)) {
        fields[field] = findColumn(columns, candidates, used);
        if (fields[field]) used.add(fields[field]);
    }
    const names = new Set(columns.map((column) => column.name));
    if (names.has("hour.value")) fields.hour = "hour.value";
    if (names.has("timeZone.value")) fields.timeZone = "timeZone.value";
    if (names.has("advertiserAccountAlternateProfileId.value")) fields.profileId = "advertiserAccountAlternateProfileId.value";

    const nestedMetrics = columns.some((column) => column.name.startsWith("metric."));
    const metadata = columns.filter((c) => DELIVERY_METADATA.has(c.name)).map((c) => c.name);
    const metrics = columns.filter((c) => c.name !== fields.version && isMetricColumn(c)
        && (!nestedMetrics || c.name.startsWith("metric."))).map((c) => c.name);
    const dimensions = columns.filter((c) => c.name !== fields.version && !metrics.includes(c.name)
        && !DELIVERY_METADATA.has(c.name)).map((c) => c.name);
    const report = {};
    for (const [field, candidates] of Object.entries(REPORT_CANDIDATES)) {
        const metric = ["impressions", "clicks", "cost", "sales", "purchases", "units"].includes(field);
        report[field] = findColumn(columns, candidates, new Set(), !nestedMetrics || !metric);
    }
    return {
        datasetId,
        confirmed: false,
        note: "Proposed by scripts/ams-v2-inspect.js. Review every field, dimension and metric, then set confirmed to true.",
        columns: Object.fromEntries(columns.map((c) => [c.name, typeOf(c)])),
        fields,
        hourStartIsUtc: true,
        dimensions,
        metrics,
        ...(metadata.length ? { metadata } : {}),
        report,
        adProductValues: DEFAULT_AD_PRODUCT_VALUES,
    };
}

/** Problems that stop a file from being processed with this mapping (empty = OK). */
function checkSchema(mapping, columns) {
    const problems = [];
    if (!mapping) return ["no mapping for this dataset"];
    if (mapping.confirmed !== true) problems.push(`mapping for ${mapping.datasetId} is not confirmed (review it, then set "confirmed": true)`);
    for (const field of ["version", "advertiserAccountId"]) {
        if (!mapping.fields?.[field]) problems.push(`mapping has no ${field} column`);
    }
    if (!mapping.fields?.hourStart && !mapping.fields?.date) problems.push("mapping has neither an hourStart nor a date column");
    if (mapping.fields?.hour && (!mapping.fields.date || !mapping.fields.timeZone)) {
        problems.push("a split hour needs both date and timeZone columns");
    }
    if (mapping.fields?.version && (mapping.dimensions || []).includes(mapping.fields.version)) {
        problems.push("the version column must not be a dimension");
    }
    const overlap = (mapping.dimensions || []).filter((name) => (mapping.metrics || []).includes(name));
    if (overlap.length) problems.push(`columns are both dimension and metric: ${overlap.join(", ")}`);

    const expected = mapping.columns || {};
    const actual = Object.fromEntries(columns.map((c) => [c.name, typeOf(c)]));
    const added = Object.keys(actual).filter((name) => !(name in expected));
    const missing = Object.keys(expected).filter((name) => !(name in actual));
    const changed = Object.keys(actual).filter((name) => name in expected && expected[name] !== actual[name]);
    if (added.length) problems.push(`file has columns the mapping does not know: ${added.join(", ")}`);
    if (missing.length) problems.push(`file is missing mapped columns: ${missing.join(", ")}`);
    if (changed.length) problems.push(`column types changed: ${changed.map((n) => `${n} ${expected[n]} -> ${actual[n]}`).join(", ")}`);
    const metadata = mapping.metadata || [];
    if (metadata.some((name) => !DELIVERY_METADATA.has(name) || mapping.dimensions?.includes(name) || mapping.metrics?.includes(name))) {
        problems.push("delivery metadata contains a dimension, metric, or unrecognized column");
    }
    const classified = new Set([mapping.fields?.version, ...(mapping.dimensions || []), ...(mapping.metrics || []), ...metadata]);
    const unclassified = Object.keys(expected).filter((name) => !classified.has(name));
    if (unclassified.length) problems.push(`mapped columns are neither dimension nor metric: ${unclassified.join(", ")}`);
    return problems;
}

const mappingPath = (datasetId, dir = DATASET_DIR) => path.join(dir, `${datasetId}.mapping.json`);

function loadMapping(datasetId, dir = DATASET_DIR) {
    const file = mappingPath(datasetId, dir);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeMapping(mapping, { dir = DATASET_DIR, force = false } = {}) {
    const file = mappingPath(mapping.datasetId, dir);
    const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    if (existing?.confirmed && !force) throw new Error(`${file} is already confirmed; pass --force to replace it`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(mapping, null, 2)}\n`);
    return file;
}

function adProductOf(mapping, value) {
    if (value === null || value === undefined) return null;
    const table = mapping.adProductValues || DEFAULT_AD_PRODUCT_VALUES;
    return table[normalize(value).toUpperCase()] || null;
}

module.exports = {
    DATASET_DIR,
    SchemaError,
    normalize,
    proposeMapping,
    checkSchema,
    loadMapping,
    writeMapping,
    mappingPath,
    adProductOf,
};
