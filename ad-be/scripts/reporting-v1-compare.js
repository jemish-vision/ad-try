/**
 * Offline output comparison for ADS-02: a v3 report file against a v1 report file for the same
 * flow, profile and dates. Reads two local GZIP_JSON (or plain JSON) files; calls nothing and
 * writes nothing except the report file. Download the two reports with your usual tooling first.
 *
 * Usage:
 *   node scripts/reporting-v1-compare.js --flow sp-campaigns --account seller --v3 v3.json.gz --v1 v1.json.gz [--out compare.json]
 *   node scripts/reporting-v1-compare.js --list            (flows and what each still needs)
 *   node scripts/reporting-v1-compare.js --flow sp-campaigns --account seller --v3 v3.json.gz --v1 v1.json.gz --partial
 *
 * Refuses to run while any column the importer reads has no verified v1 field, or any report-level
 * requirement (account, ad product, grain, day boundary, currency, v3 attribution) is unresolved
 * (api-server/helper/reportingV1Definitions.js; per-flow gaps in docs/migrations/REPORTING_V1_MAPPING.md). Exit code: 0 = pass, 2 = differences, 1 = error.
 * --partial: for the reviewer's live checks on a flow that is not ready yet. Compares only the columns that have
 * a verified field (the key columns must be among them) and lists the rest. Never a pass: exit code 3 = no
 * differences in the compared columns, 2 = differences.
 */
const fs = require("node:fs");
const zlib = require("node:zlib");
const { FLOWS, consumedColumns, dropOnV1, readyForV1, verifiedV1Field, metricColumns, optionalColumns, KEY_COLUMNS } = require("../api-server/helper/reportingV1Definitions");
const { toImporterRows, compareReportRows, parseReportJson } = require("../api-server/services/adsReportingV1.service");

const arg = (name, fallback = null) => {
    const index = process.argv.indexOf(`--${name}`);
    return index > -1 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const load = (file) => {
    const raw = fs.readFileSync(file);
    const text = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8");
    // Same parser as the production download: IDs past 2^53-1 keep their exact digits (as strings).
    const rows = parseReportJson(text);
    if (!Array.isArray(rows)) throw new Error(`${file} is not a JSON array of rows`);
    return rows;
};

function main() {
    const account = arg("account", "seller");
    if (process.argv.includes("--list")) {
        for (const flow of FLOWS) {
            const { ready, missing } = readyForV1(flow, account);
            const requirements = missing.filter((m) => m.startsWith("requirement:")).length;
            console.log(`${flow.id.padEnd(22)} ${flow.reportTypeId.padEnd(20)} ${ready ? "READY" : `PENDING: no verified v1 field for ${missing.length - requirements} columns, ${requirements} requirements unresolved`}`
                + `  drop on v1: ${dropOnV1(flow).join(", ") || "-"}`);
        }
        return;
    }
    const flow = FLOWS.find((f) => f.id === arg("flow"));
    if (!flow || !arg("v3") || !arg("v1")) throw new Error("Give --flow <id> --v3 <file> --v1 <file> [--account seller|vendor], or --list");
    const { ready, missing } = readyForV1(flow, account);
    const partial = process.argv.includes("--partial");
    if (!ready && !partial) {
        console.log(`${flow.id}: PENDING. Unresolved: ${missing.join(", ")}`);
        process.exitCode = 2;
        return;
    }
    const consumed = consumedColumns(flow, account);
    const columns = consumed.filter((c) => verifiedV1Field(flow, c, account));
    const keyColumns = KEY_COLUMNS.filter((c) => consumed.includes(c));
    const unkeyed = keyColumns.filter((c) => !columns.includes(c));
    if (unkeyed.length) throw new Error(`${flow.id}: key columns without a verified field: ${unkeyed.join(", ")}`);
    if (!ready) console.log(`${flow.id}: PARTIAL comparison (not an enablement result). Not compared: ${missing.join(", ")}`);
    const fieldMap = Object.fromEntries(columns.map((c) => [c, verifiedV1Field(flow, c, account)]));
    const v3Rows = load(arg("v3"));
    const v1Rows = toImporterRows(load(arg("v1")), fieldMap);
    // Tolerance only on declared metrics; IDs, names and statuses must match as exact strings.
    const result = compareReportRows(v3Rows, v1Rows, { keyColumns, columns, metrics: metricColumns(columns), optional: optionalColumns(columns) });
    console.log(`${flow.id}: ${!ready && result.passed ? "NO DIFFERENCES IN COMPARED COLUMNS (partial, not a pass)" : result.status.toUpperCase()}  v3 ${result.v3Rows}  v1 ${result.v1Rows}  matched ${result.matched}  v3-only ${result.v3Only}  v1-only ${result.v1Only}  invalid v3/v1 ${result.invalidRows.v3}/${result.invalidRows.v1}`
        + (Object.keys(result.columnDiffs).length ? `  column diffs ${JSON.stringify(result.columnDiffs)}` : ""));
    // Examples carry entity IDs: keep the output file local.
    fs.writeFileSync(arg("out", `reporting-v1-compare-${flow.id}.json`), JSON.stringify({ flow: flow.id, account, partial: !ready, notCompared: ready ? [] : missing, ...result }, null, 2));
    process.exitCode = !result.passed ? 2 : ready ? 0 : 3;
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { load, KEY_COLUMNS };
