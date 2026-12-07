/**
 * Amazon Ads reporting v1 client (ADS-02): POST /adsApi/v1/create/reports and /retrieve/reports.
 *
 * Contract source: Amazon Ads API v1 merged OpenAPI spec (ALL), checked 2026-12-07.
 *   create:   body { accessRequestedAccounts: [{ advertiserAccountId } | { managerAccountId }] (1..2000),
 *                    reports: [ { format, periods: [{ datePeriod: { startDate, endDate } }],
 *                                 query: { fields: [..1000], filter? }, currencyOfView? } ] (exactly 1) }
 *   retrieve: body { reportIds: [id] } (exactly 1)
 *   both answer 207 { success: [{ index, report }], error: [{ index, errors: [{ code, message, fieldLocation }] }] }
 *   Report:   { reportId, status: PENDING | PROCESSING | COMPLETED | FAILED, failureCode, failureReason,
 *               completedReportParts: [{ url, urlExpirationDateTime, sizeInBytes }], warnings, ... }
 *   formats:  CSV, GZIP_JSON, PARTITIONED_CSV, PARTITIONED_GZIP_JSON
 *   errors:   400, 401, 403, 404, 413, 429, 500, 502, 503, 504
 *
 * NOT in the spec, and so NOT implemented as fact here: the catalogue of valid query field names
 * and filter fields, and which identifier a profile-scoped caller sends as advertiserAccountId.
 * The documentation pages that carry them render client-side and could not be read. Every writer
 * therefore stays on v3 (see helper/reportingV1Definitions.js). Which API a report uses is decided in
 * services/adsReportRouter.service.js; this module only speaks v1.
 */
const zlib = require("node:zlib");

const CREATE_PATH = "/adsApi/v1/create/reports";
const RETRIEVE_PATH = "/adsApi/v1/retrieve/reports";
const FORMATS = new Set(["CSV", "GZIP_JSON", "PARTITIONED_CSV", "PARTITIONED_GZIP_JSON"]);
const TERMINAL_FAILURES = new Set(["FAILED"]);

class ReportingV1Error extends Error {
    constructor(message, { status, codes = [], retryable = false } = {}) {
        super(message);
        this.name = "ReportingV1Error";
        this.status = status;
        this.codes = codes;
        this.retryable = retryable;
    }
}

const isRetryableStatus = (status) => status === 429 || (status >= 500 && status <= 504);

/** The report status contract existing pollers already understand. */
function toLegacyStatus(report) {
    return report?.status || "PENDING";
}

/**
 * The status a v1 report gets in the report record and in the writers' v3-shaped poll answer. The spec's
 * ReportStatus has exactly PENDING, PROCESSING, COMPLETED and FAILED. Anything else (Amazon's own sample shows
 * DELETED) is not a state any poller can wait on, so it is FAILED: the writers then request a new report.
 */
const V1_STATUSES = new Set(["PENDING", "PROCESSING", "COMPLETED", "FAILED"]);
function recordStatusOf(report) {
    return V1_STATUSES.has(report?.status) ? report.status : "FAILED";
}

/** Absent means v3: every report created before the field existed, and every current writer. */
function adsReportingApiOf(record) {
    return record?.adsReportingApi === "v1" ? "v1" : "v3";
}

function unwrapMultiStatus(body, path) {
    const failure = body?.error?.[0];
    if (failure) {
        const codes = (failure.errors || []).map((e) => e.code).filter(Boolean);
        const message = (failure.errors || []).map((e) => `${e.code}: ${e.message}${e.fieldLocation ? ` (${e.fieldLocation})` : ""}`).join("; ");
        throw new ReportingV1Error(`${path} rejected the report: ${message || "no detail"}`, { status: 207, codes });
    }
    const report = body?.success?.[0]?.report;
    if (!report?.reportId) throw new ReportingV1Error(`${path} returned no report`, { status: 207 });
    return report;
}

async function call(request, options) {
    try {
        return await request(options);
    } catch (error) {
        const status = error?.response?.status;
        const body = error?.response?.data;
        throw new ReportingV1Error(`${options.url} failed${status ? ` with HTTP ${status}` : ""}: ${body?.message || error.message}`,
            { status, codes: body?.code ? [body.code] : [], retryable: !status || isRetryableStatus(status) });
    }
}

function buildCreateBody({ advertiserAccountId, managerAccountId, fields, filter, startDate, endDate, format = "GZIP_JSON", currencyOfView }) {
    if (!advertiserAccountId && !managerAccountId) throw new ReportingV1Error("advertiserAccountId or managerAccountId is required");
    if (!Array.isArray(fields) || !fields.length || fields.length > 1000) throw new ReportingV1Error("fields must hold 1 to 1000 names");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || "") || !/^\d{4}-\d{2}-\d{2}$/.test(endDate || "")) throw new ReportingV1Error("startDate and endDate must be YYYY-MM-DD");
    if (!FORMATS.has(format)) throw new ReportingV1Error(`Unknown format: ${format}`);
    return {
        accessRequestedAccounts: [advertiserAccountId ? { advertiserAccountId } : { managerAccountId }],
        reports: [{
            format,
            periods: [{ datePeriod: { startDate, endDate } }],
            query: { fields, ...(filter ? { filter } : {}) },
            ...(currencyOfView ? { currencyOfView } : {}),
        }],
    };
}

async function createReport({ request, baseUrl, headers, ...input }) {
    const response = await call(request, { method: "POST", url: `${baseUrl}${CREATE_PATH}`, headers: { ...headers, "Content-Type": "application/json" }, data: buildCreateBody(input) });
    return unwrapMultiStatus(response?.data, CREATE_PATH);
}

async function retrieveReport({ request, baseUrl, headers, reportId }) {
    if (!reportId) throw new ReportingV1Error("reportId is required");
    const response = await call(request, { method: "POST", url: `${baseUrl}${RETRIEVE_PATH}`, headers: { ...headers, "Content-Type": "application/json" }, data: { reportIds: [String(reportId)] } });
    return unwrapMultiStatus(response?.data, RETRIEVE_PATH);
}

/**
 * Poll until COMPLETED or FAILED. Throttling (429) and 5xx back off and retry; other errors stop.
 * Gives up after `timeoutMs`, reporting the last status so the caller can poll again later.
 */
async function pollReport({ request, baseUrl, headers, reportId, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    clock = () => Date.now(), intervalMs = 30_000, maxIntervalMs = 300_000, timeoutMs = 3 * 60 * 60 * 1000 }) {
    const started = clock();
    let wait = intervalMs;
    let lastStatus = "PENDING";
    for (;;) {
        try {
            const report = await retrieveReport({ request, baseUrl, headers, reportId });
            lastStatus = report.status;
            if (report.status === "COMPLETED") return { done: true, report };
            if (TERMINAL_FAILURES.has(report.status)) {
                return { done: true, report, error: `${report.failureCode || "FAILED"}: ${report.failureReason || "no reason given"}` };
            }
            wait = intervalMs;
        } catch (error) {
            if (!(error instanceof ReportingV1Error) || !error.retryable) throw error;
            wait = Math.min(wait * 2, maxIntervalMs);
        }
        if (clock() - started + wait > timeoutMs) return { done: false, status: lastStatus, reportId };
        await sleep(wait);
    }
}

/** Whether this runtime hands JSON.parse revivers the raw source text of primitives (Node 22+). */
const SOURCE_ACCESS = (() => {
    let seen = false;
    try {
        JSON.parse("[1]", (key, value, context) => {
            if (typeof value === "number" && typeof context?.source === "string") seen = true;
            return value;
        });
    } catch {
        return false;
    }
    return seen;
})();
const INTEGER_LITERAL = /^-?\d+$/;

function findUnsafeInteger(value, path) {
    if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value) ? path : null;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const found = findUnsafeInteger(value[i], `${path}[${i}]`);
            if (found) return found;
        }
    } else if (value && typeof value === "object") {
        for (const key of Object.keys(value)) {
            const found = findUnsafeInteger(value[key], `${path}.${key}`);
            if (found) return found;
        }
    }
    return null;
}

/**
 * Parse report JSON without losing identifier precision. Amazon IDs are 64-bit integers, and JSON.parse
 * turns 9007199254740993 into 9007199254740992, so two different IDs would compare equal. An integer
 * literal beyond Number.MAX_SAFE_INTEGER is returned as its exact source digits (a string); every other
 * number stays a number. Without source-text access (`sourceAccess: false`, or an older runtime) the
 * exact digits cannot be recovered, so any unsafe integer fails the parse instead.
 */
function parseReportJson(text, { sourceAccess } = {}) {
    if (SOURCE_ACCESS && sourceAccess !== false) {
        return JSON.parse(text, (key, value, context) =>
            (typeof value === "number" && !Number.isSafeInteger(value) && typeof context?.source === "string" && INTEGER_LITERAL.test(context.source)
                ? context.source : value));
    }
    const parsed = JSON.parse(text);
    const path = findUnsafeInteger(parsed, "$");
    if (path) throw new ReportingV1Error(`Report JSON has an integer beyond 2^53-1 at ${path}; its exact digits cannot be kept without JSON source-text access`);
    return parsed;
}

function parsePart(buffer, format) {
    if (format === "GZIP_JSON" || format === "PARTITIONED_GZIP_JSON") {
        const rows = parseReportJson(zlib.gunzipSync(buffer).toString("utf8"));
        if (!Array.isArray(rows)) throw new ReportingV1Error("Report part is not a JSON array");
        return rows;
    }
    throw new ReportingV1Error(`Parsing ${format} parts is not implemented; request GZIP_JSON`);
}

const checkParts = (report) => {
    const parts = report?.completedReportParts;
    if (!Array.isArray(parts) || !parts.length) throw new ReportingV1Error("Completed report has no parts");
    parts.forEach((part, index) => {
        if (typeof part?.url !== "string" || !part.url) throw new ReportingV1Error(`Completed report part ${index + 1} has no URL`);
    });
    return parts;
};

/**
 * Download every completed part. A part whose URL has expired (or answers 403) is refreshed once by
 * retrieving the report again; a second failure stops the download so nothing partial is imported.
 * A truncated part fails its gzip or JSON parse and stops the download the same way.
 * With `onRows(rows, partIndex)` each parsed part is handed over instead of collected (the return value is
 * then the row count); an error from `onRows` stops the download as it is.
 */
async function downloadReport({ http, report, refresh, clock = () => Date.now(), onRows }) {
    const parts = checkParts(report);
    let current = report;
    let refreshed = false;
    const rows = [];
    let count = 0;
    for (let index = 0; index < current.completedReportParts.length; index++) {
        const part = current.completedReportParts[index];
        const expired = part.urlExpirationDateTime && Date.parse(part.urlExpirationDateTime) <= clock();
        let partRows;
        try {
            if (expired) throw Object.assign(new Error("URL expired"), { expired: true });
            const response = await http({ method: "GET", url: part.url, responseType: "arraybuffer" });
            partRows = parsePart(Buffer.from(response.data), current.format);
        } catch (error) {
            const status = error?.response?.status;
            if ((error.expired || status === 403) && !refreshed && refresh) {
                refreshed = true;
                current = await refresh();
                if (current?.completedReportParts?.length !== parts.length) throw new ReportingV1Error("Refreshed report has a different number of parts");
                checkParts(current);
                index--; // retry the same part with the fresh URL
                continue;
            }
            if (error instanceof ReportingV1Error) throw error;
            throw new ReportingV1Error(`Downloading report part ${index + 1} failed: ${error.expired ? "URL expired" : status ? `HTTP ${status}` : error.message}`,
                { status, retryable: !status || isRetryableStatus(status) });
        }
        count += partRows.length;
        if (onRows) await onRows(partRows, index);
        else rows.push(...partRows);
    }
    return onRows ? count : rows;
}

/**
 * Rename v1 fields to the v3 column names the importers read. `fieldMap` is { v3Column: v1Field }.
 * Every mapped field must be present on every row; a missing one fails the whole report.
 */
function toImporterRows(rows, fieldMap) {
    const entries = Object.entries(fieldMap || {});
    if (!entries.length) throw new ReportingV1Error("No field map");
    const unverified = entries.filter(([, v1]) => !v1).map(([v3]) => v3);
    if (unverified.length) throw new ReportingV1Error(`No verified v1 field for: ${unverified.join(", ")}`);
    return rows.map((row, index) => {
        const out = {};
        for (const [v3, v1] of entries) {
            if (!(v1 in row)) throw new ReportingV1Error(`Row ${index} has no ${v1} (for ${v3})`);
            out[v3] = row[v1];
        }
        return out;
    });
}

/**
 * Compare v3 rows with v1 rows already renamed to v3 columns. Rows are keyed by the identifier and
 * date columns; numbers must agree within `tolerance`, everything else exactly. Passes only when both
 * sides have rows, keys match one to one, and no column differs.
 */
/**
 * Compare v3 and v1 importer rows.
 *
 * Row validity comes first, on each side separately: every key column must be present (a date key must be
 * YYYY-MM-DD), and every declared metric must be a finite number unless it is listed in `optional`. A row that
 * fails is counted as invalid and never matched, even when the other side is blank in the same way.
 * Then, for valid rows: tolerance applies only to the columns listed in `metrics`; every other column (IDs,
 * names, statuses, dates) is compared as an exact string, so "9007199254740992" never equals
 * "9007199254740993" and "1" never equals "1.0". An optional column may be blank on both sides.
 * A key column holding a Number that is not a safe integer (or a non-metric column holding an integer Number
 * past 2^53-1) is an invalid row: its digits may already be lost, so it cannot prove two IDs equal. Keys are
 * built from String(value), so a safe integer 123 and the string "123" still match.
 */
function compareReportRows(v3Rows, v1Rows, { keyColumns, columns, metrics = [], optional = [], tolerance = 0.005 }) {
    const metricSet = new Set(metrics);
    const optionalSet = new Set(optional);
    const unknown = [...metricSet, ...optionalSet].filter((c) => !columns.includes(c) && !keyColumns.includes(c));
    if (unknown.length) throw new Error(`Metric or optional columns not in the compared columns: ${unknown.join(", ")}`);
    const optionalKeys = keyColumns.filter((c) => optionalSet.has(c));
    if (optionalKeys.length) throw new Error(`Key columns cannot be optional: ${optionalKeys.join(", ")}`);
    const blank = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
    const finite = (v) => !blank(v) && typeof v !== "boolean" && typeof v !== "object" && Number.isFinite(Number(v));
    const problemsOf = (row) => {
        const problems = [];
        for (const c of keyColumns) {
            if (blank(row?.[c])) problems.push(`${c}: missing key`);
            else if (typeof row[c] === "number" && !Number.isSafeInteger(row[c])) problems.push(`unsafe numeric ${c}`);
            else if (c === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(String(row[c]))) problems.push(`date: not YYYY-MM-DD`);
        }
        // A non-metric column is compared as an exact string; an integer Number past 2^53-1 has already lost its digits.
        for (const c of columns) {
            if (metricSet.has(c) || keyColumns.includes(c)) continue;
            const v = row?.[c];
            if (typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v)) problems.push(`unsafe numeric ${c}`);
        }
        for (const c of metricSet) {
            if (optionalSet.has(c) && blank(row?.[c])) continue;
            if (!finite(row?.[c])) problems.push(`${c}: ${blank(row?.[c]) ? "missing metric" : "not a number"}`);
        }
        return problems;
    };
    const keyOf = (row) => keyColumns.map((c) => String(row[c])).join("|");
    const invalidExamples = [];
    const index = (rows, side) => {
        const map = new Map();
        let duplicates = 0;
        let invalid = 0;
        (rows || []).forEach((row, i) => {
            const problems = problemsOf(row);
            if (problems.length) {
                invalid++;
                if (invalidExamples.length < 5) invalidExamples.push({ side, row: i, problems });
                return;
            }
            const key = keyOf(row);
            if (map.has(key)) duplicates++;
            map.set(key, row);
        });
        return { map, duplicates, invalid };
    };
    const exact = (x, y) => String(x ?? "") === String(y ?? "");
    const metricEqual = (x, y) => {
        if (blank(x) || blank(y)) return blank(x) && blank(y); // only reachable for optional metrics
        return Math.abs(Number(x) - Number(y)) <= tolerance;
    };
    const a = index(v3Rows, "v3");
    const b = index(v1Rows, "v1");
    const columnDiffs = {};
    const examples = [];
    let matched = 0;
    let v3Only = 0;
    for (const [key, row] of a.map) {
        const twin = b.map.get(key);
        if (!twin) { v3Only++; continue; }
        let clean = true;
        for (const column of columns) {
            const x = row[column];
            const y = twin[column];
            const equal = metricSet.has(column) ? metricEqual(x, y) : exact(x, y);
            if (!equal) {
                clean = false;
                columnDiffs[column] = (columnDiffs[column] || 0) + 1;
                if (examples.length < 5) examples.push({ key, column, v3: x, v1: y });
            }
        }
        if (clean) matched++;
    }
    const v1Only = [...b.map.keys()].filter((key) => !a.map.has(key)).length;
    const empty = a.map.size === 0 && b.map.size === 0 && a.invalid === 0 && b.invalid === 0;
    const passed = !empty && a.invalid === 0 && b.invalid === 0 && v3Only === 0 && v1Only === 0 && a.duplicates === 0 && b.duplicates === 0
        && Object.keys(columnDiffs).length === 0;
    return { status: empty ? "no-data" : passed ? "pass" : "fail", passed, v3Rows: a.map.size, v1Rows: b.map.size, matched, v3Only, v1Only,
        invalidRows: { v3: a.invalid, v1: b.invalid }, invalidExamples,
        duplicateKeys: { v3: a.duplicates, v1: b.duplicates }, columnDiffs, examples };
}

module.exports = {
    CREATE_PATH, RETRIEVE_PATH, ReportingV1Error,
    buildCreateBody, createReport, retrieveReport, pollReport, downloadReport, toImporterRows,
    toLegacyStatus, adsReportingApiOf, compareReportRows, parseReportJson, recordStatusOf, V1_STATUSES,
};
