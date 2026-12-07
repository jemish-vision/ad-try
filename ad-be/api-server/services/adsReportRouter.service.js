/**
 * Ads report provider routing (ADS-02): the one place that decides whether a report is created, polled,
 * downloaded and imported through reporting v3 (/reporting/reports) or reporting v1 (/adsApi/v1/create|retrieve/reports).
 *
 * The 16 report writers keep their v3 request exactly as it was and hand it to this module as a thunk:
 *
 *   createResp = await phaseRetry(() => adsReportRouter.createReport(route, () => amazonAxios({ ...v3 POST... })));
 *   reportsSchema.create({ ...fields, ...adsReportRouter.recordFields(createResp) });
 *   statusResp = await phaseRetry(() => adsReportRouter.retrieveReport({ ...route, record }, () => amazonAxios({ ...v3 GET... })));
 *   stageDownloadedAdsReport({ report, url: statusResp.data.url, ... })   // or withDownloadedReportFile(...)
 *
 * Create: v1 only when reportingV1Definitions.reportingProviderFor() selects it, which needs the flow listed in
 *   ADS_REPORTING_V1_FLOWS *and* fully mapped and resolved for the account type. Otherwise the v3 thunk runs
 *   unchanged, so with the setting empty (the default) nothing here differs from the v3 writer.
 * Retrieve: by the record's own provider, never by the setting. A record without `adsReportingApi` (every report
 *   created before the field existed) or with "v3" calls the v3 thunk; a "v1" record is retrieved through v1 and
 *   is never sent to the v3 GET. In-flight v1 reports therefore drain through v1 even if the setting is emptied.
 * Download/import: a completed v1 report's `url` is a download source (see helper/reportFile.helper.js) that
 *   downloads every part, renames the verified v1 fields to the v3 columns the importers read, and writes one v3-
 *   shaped JSON array. The importers, their locks and their idempotency are the v3 ones.
 * Retry: the writers' phaseRetry/retryWithBackoff wraps both routes; v1 errors carry the HTTP status, so 401/429/5xx
 *   retry as v3 does and a 207 rejection does not. A failed staging is retried by the writers as for v3.
 *
 * The responses handed back to the writers are v3-shaped ({ status: 200, data: { reportId, status, url, ... } }).
 */
const fs = require("node:fs");
const defs = require("../helper/reportingV1Definitions");
const v1 = require("./adsReportingV1.service");
const { REPORT_DOWNLOAD_SOURCE, downloadSourceOf } = require("../helper/reportFile.helper");

const { ReportingV1Error } = v1;
const V1_FLOW = Symbol("adsReportingV1Flow");
const INTEGER_TEXT = /^(0|[1-9]\d*)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const providerOf = (record) => v1.adsReportingApiOf(record);

function flowOf(flowId) {
    const flow = defs.FLOWS.find((f) => f.id === flowId);
    if (!flow) throw new ReportingV1Error(`Unknown reporting flow ${flowId}`);
    return flow;
}

/** v1 call options: the spec's Amazon-Ads-ClientId header; amazonAxios refreshes the bearer token from meta.configId. */
function v1Call(route) {
    if (typeof route.request !== "function") throw new ReportingV1Error("No request function for reporting v1");
    const request = (options) => route.request({ ...options, meta: { configId: route.configId, profileId: route.profileId, tokenKey: "adsAccessToken" } });
    const headers = { "Amazon-Ads-ClientId": String(route.credentials?.adsClientId ?? ""), Accept: "application/json",
        ...(route.credentials?.adsAccessToken ? { Authorization: `Bearer ${route.credentials.adsAccessToken}` } : {}) };
    const baseUrl = route.account?.amazonUrl;
    if (!baseUrl) throw new ReportingV1Error("The profile has no Amazon Ads API host");
    return { request, headers, baseUrl };
}

const readField = (object, path) => path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), object);

/**
 * Create a report for this flow. `route`: { flowId, account (stored profile), credentials, profileId, configId,
 * startDate, endDate, request (amazonAxios), env? }. `v3` is the writer's unchanged v3 POST.
 */
async function createReport(route, v3) {
    const accountType = route.account?.type;
    const { provider } = defs.reportingProviderFor(route.flowId, accountType, route.env || process.env);
    if (provider !== "v1") return v3();

    const flow = flowOf(route.flowId);
    const plan = defs.v1ReportPlan(flow, accountType);
    const accountId = readField(route.account, plan.account.profileField);
    if (accountId === undefined || accountId === null || accountId === "") {
        throw new ReportingV1Error(`${flow.id}: the profile has no ${plan.account.profileField} for ${plan.account.accountType}`);
    }
    const currencyOfView = plan.currencyOfView === "profile" ? route.account?.currencyCode : undefined;
    if (plan.currencyOfView === "profile" && !currencyOfView) throw new ReportingV1Error(`${flow.id}: the profile has no currencyCode`);
    rowCheckValues(plan, route.account); // a report whose rows could never be checked is not requested
    const report = await v1.createReport({ ...v1Call(route), [plan.account.accountType]: String(accountId),
        fields: plan.fields, filter: plan.filter, startDate: route.startDate, endDate: route.endDate, format: "GZIP_JSON", currencyOfView });
    const response = { status: 200, data: { reportId: report.reportId, status: v1.recordStatusOf(report), startDate: route.startDate, endDate: route.endDate,
        configuration: { adProduct: flow.adProduct, reportTypeId: flow.reportTypeId } } };
    Object.defineProperty(response, V1_FLOW, { value: flow.id });
    return response;
}

/**
 * Fields a writer adds to the report record it creates or re-points from `response`: the v1 provider and flow
 * for a v1 report, and nothing for a v3 report (the model stamps new Ads records "v3"), so v3 records are saved
 * exactly as before. When a v3 report replaces the request on a record that was v1, the record goes back to v3.
 */
function recordFields(response, existingRecord) {
    const flowId = response?.[V1_FLOW];
    if (flowId) return { adsReportingApi: "v1", adsReportingFlow: flowId };
    if (existingRecord && providerOf(existingRecord) === "v1") return { adsReportingApi: "v3" };
    return {};
}

/**
 * Poll a report. `route` as for createReport plus `record` (the stored report). `v3` is the writer's unchanged v3 GET.
 * Only a record stamped "v1" leaves the v3 path.
 */
async function retrieveReport(route, v3) {
    const record = route.record;
    if (providerOf(record) !== "v1") return v3();

    if (record.adsReportingFlow && record.adsReportingFlow !== route.flowId) {
        throw new ReportingV1Error(`Report ${record.reportId} was created for ${record.adsReportingFlow}, not ${route.flowId}`);
    }
    const call = v1Call(route);
    const report = await v1.retrieveReport({ ...call, reportId: record.reportId });
    const status = v1.recordStatusOf(report);
    const data = { reportId: report.reportId, status };
    if (status === "FAILED") data.failureReason = `${report.failureCode || report.status || "FAILED"}: ${report.failureReason || "no reason given"}`;
    if (status === "COMPLETED") data.url = v1DownloadSource({ ...route, flowId: record.adsReportingFlow || route.flowId }, report, call);
    return { status: 200, data };
}

/**
 * One importer row as v3 writes it: IDs as JSON integer literals with their exact digits, the date as YYYY-MM-DD.
 * A null ID stays null: v3 rows can omit an ID too (auto-target rows; the stager fills those from stored targets),
 * and the importer decides what a missing ID means, exactly as for v3.
 */
function importerRowJson(row, idColumns, index) {
    return `{${Object.entries(row).map(([column, value]) => {
        let text;
        if (idColumns.includes(column) && (value === null || value === undefined)) {
            text = "null";
        } else if (idColumns.includes(column)) {
            const digits = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
            if (typeof digits !== "string" || !INTEGER_TEXT.test(digits)) throw new ReportingV1Error(`Row ${index}: ${column} is not an integer ID (${JSON.stringify(value)})`);
            text = digits;
        } else if (column === "date") {
            if (typeof value !== "string" || !DATE.test(value)) throw new ReportingV1Error(`Row ${index}: date is not YYYY-MM-DD (${JSON.stringify(value)})`);
            text = JSON.stringify(value);
        } else {
            text = JSON.stringify(value === undefined ? null : value);
        }
        return `${JSON.stringify(column)}:${text}`;
    }).join(",")}}`;
}

/** The value each of the plan's row checks expects: a fixed value, or a field of the stored profile (which must exist). */
function rowCheckValues(plan, account) {
    return plan.rowChecks.map((check) => {
        const expected = check.profileField !== undefined ? readField(account, check.profileField) : check.equals;
        if (expected === undefined || expected === null || expected === "") {
            throw new ReportingV1Error(`${plan.flowId}: the profile has no ${check.profileField || "value"} to check ${check.field} against`);
        }
        return { field: check.field, expected: String(expected) };
    });
}

// A metric or budget value: a finite JSON number, or a plain decimal string. Number() is not used on strings,
// because it reads "", " ", "\t", "0x1F" and "1e3" as numbers ("  " becomes 0), and the importer would then store
// a blank budget or metric as 0.
const NUMBER_TEXT = /^-?\d+(\.\d+)?$/;
const isNumberValue = (value) => (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && NUMBER_TEXT.test(value));

/**
 * Write a completed v1 report to `filePath` as the v3-shaped JSON array the importers read. The field list the
 * report was created with must contain every field the current plan reads; nothing is written that the plan
 * does not map. Any failure (a part, a missing field, a malformed ID or date, a row outside the flow's ad
 * product or the profile's currency, a repeated row key) throws, and the caller's temporary file is discarded
 * with it, so a partial report is never imported.
 */
async function writeImporterFile({ route, report, call, filePath, http }) {
    const flow = flowOf(route.flowId);
    const plan = defs.v1ReportPlan(flow, route.account?.type);
    const requested = new Set(report?.query?.fields || []);
    const absent = plan.fields.filter((field) => !requested.has(field));
    if (absent.length) throw new ReportingV1Error(`Report ${report?.reportId} was not created with ${absent.join(", ")}`);
    if (report.format !== "GZIP_JSON" && report.format !== "PARTITIONED_GZIP_JSON") throw new ReportingV1Error(`Report ${report.reportId} is ${report.format}, not GZIP_JSON`);
    // Spec ReportWarning: DATE_LIMITED = no data for part of the period, NO_PERMISSION = values redacted for some
    // accounts. Either on a field the importer reads would import incomplete numbers, so the report is refused.
    const blocking = (report.warnings || []).filter((w) => plan.fields.includes(w?.field) && (w.warningCodes || []).some((code) => code !== "PENDING_DEPRECATION"));
    if (blocking.length) throw new ReportingV1Error(`Report ${report.reportId} has incomplete fields: ${blocking.map((w) => `${w.field} (${w.warningCodes.join("/")})`).join(", ")}`);
    const checks = rowCheckValues(plan, route.account);
    const seenKeys = new Set();
    const out = await fs.promises.open(filePath, "w");
    try {
        let written = 0;
        await out.write("[");
        await v1.downloadReport({ http, report,
            refresh: () => v1.retrieveReport({ ...call, reportId: report.reportId }),
            onRows: async (rows) => {
                rows.forEach((row, i) => {
                    for (const { field, expected } of checks) {
                        const value = row?.[field];
                        if (value === undefined || value === null || String(value) !== expected) {
                            throw new ReportingV1Error(`Row ${written + i}: ${field} is ${JSON.stringify(value ?? null)}, expected ${JSON.stringify(expected)}`);
                        }
                    }
                });
                const mapped = v1.toImporterRows(rows, plan.fieldMap);
                if (!mapped.length) return;
                mapped.forEach((row, i) => {
                    for (const column of plan.requiredMetrics) {
                        const value = row[column];
                        if (!isNumberValue(value)) {
                            throw new ReportingV1Error(`Row ${written + i}: ${column} is missing or not a number (${JSON.stringify(value)}); a missing metric is never imported as 0`);
                        }
                    }
                    for (const column of plan.optionalMetrics) {
                        const value = row[column];
                        if (value !== null && !isNumberValue(value)) throw new ReportingV1Error(`Row ${written + i}: ${column} is not a number (${JSON.stringify(value)})`);
                    }
                    for (const column of plan.notNull) {
                        if (row[column] === null) throw new ReportingV1Error(`Row ${written + i}: ${column} is null; the importer would store it over the existing value`);
                    }
                    // The importers upsert on these columns: a repeated key would overwrite a row with another.
                    const key = JSON.stringify(plan.keyColumns.map((c) => (row[c] === null || row[c] === undefined ? null : String(row[c]))));
                    if (seenKeys.has(key)) throw new ReportingV1Error(`Row ${written + i}: repeats ${plan.keyColumns.join("/")} ${key}; the report is not one row per key`);
                    seenKeys.add(key);
                });
                await out.write(mapped.map((row, i) => `${written + i ? "," : ""}${importerRowJson(row, plan.idColumns, written + i)}`).join(""));
                written += mapped.length;
            } });
        await out.write("]");
        return written;
    } finally {
        await out.close();
    }
}

const defaultHttp = (options) => require("axios")(options);

function v1DownloadSource(route, report, call) {
    return {
        adsReportingApi: "v1",
        reportId: report.reportId,
        [REPORT_DOWNLOAD_SOURCE]: (filePath) => writeImporterFile({ route, report, call, filePath, http: route.http || defaultHttp }),
        toString: () => `adsApi/v1 report ${report.reportId}`,
    };
}

/**
 * Importer guard: a v1 record is imported only from a v1 download source, and a v3 (or provider-less) record
 * only from a v3 URL. Returns null when they agree, else the reason.
 */
function importMismatch(record, url) {
    const isV1Source = Boolean(downloadSourceOf(url));
    if (providerOf(record) === "v1" && !isV1Source) return `Report ${record?.reportId} is a reporting v1 report; it is imported only through the v1 route`;
    if (providerOf(record) !== "v1" && isV1Source) return `Report ${record?.reportId} is a reporting v3 report; a v1 download cannot be imported for it`;
    return null;
}

module.exports = { createReport, retrieveReport, recordFields, importMismatch, providerOf, writeImporterFile, importerRowJson };
