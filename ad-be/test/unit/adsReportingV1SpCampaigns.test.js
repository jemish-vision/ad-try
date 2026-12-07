/**
 * sp-campaigns on reporting v1: the documented field mapping (Amazon's reporting v1 field library and its
 * "Migrating from: spCampaigns" page), what is still open, and the importer file a synthetic v1 report becomes.
 * Synthetic data only; no Amazon call is made.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const defs = require("../../api-server/helper/reportingV1Definitions");
const router = require("../../api-server/services/adsReportRouter.service");
const v1 = require("../../api-server/services/adsReportingV1.service");
// The real importer normalizer, loaded with the redis service stubbed (its helper module would otherwise open a
// connection), as the other unit tests do; the stub is removed again once the module is loaded.
const { normalizeReportRow } = (() => {
    const redis = require.resolve("../../api-server/services/redis.service");
    const previous = require.cache[redis];
    require.cache[redis] = { id: redis, filename: redis, loaded: true, exports: {} };
    try {
        return require("../../api-server/helper/reportNormalization.helper");
    } finally {
        if (previous) require.cache[redis] = previous;
        else delete require.cache[redis];
    }
})();
const { withDownloadedReportFile } = require("../../api-server/helper/reportFile.helper");
const fixture = require("../fixtures/reportingV1/mapping");

const FIXTURES = path.join(__dirname, "../fixtures/reportingV1");
const readFixture = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");
const sp = defs.FLOWS.find((f) => f.id === "sp-campaigns");
const START = "2026-11-01", END = "2026-11-02";
const account = (extra = {}) => ({ amazonUrl: "https://ads.test", type: "seller", advertiserId: "ADV-1", currencyCode: "USD", ...extra });
const credentials = { adsClientId: "client-1", adsAccessToken: "token-1" };
const multi = (report) => ({ status: 207, data: { success: [{ index: 0, report }] } });
const v3Never = async () => { throw new Error("the v3 request must not be made"); };
const AMAZON_DOCS = /^https:\/\/advertising\.amazon\.com\/API\/docs\/en-us\/guides\/reporting\/(ads-v1|v3)\/[a-z0-9/-]+(#[a-z0-9-]+)?$/;
const sourcesOf = (entry) => (Array.isArray(entry.source) ? entry.source : [entry.source]);

test("sp-campaigns: every documented entry cites an Amazon reporting documentation page and is claimed for Sponsored Products only", () => {
    const entries = Object.entries(defs.V1_FIELDS);
    assert.ok(entries.length > 0);
    for (const [column, entry] of entries) {
        for (const source of sourcesOf(entry)) assert.match(source, AMAZON_DOCS, column);
        assert.deepEqual(entry.adProducts, ["SPONSORED_PRODUCTS"], column);
    }
    for (const [key, entry] of Object.entries(defs.V1_RESOLVED)) {
        assert.match(key, /^sp-campaigns:(adProduct|grain|currency)$/);
        for (const source of sourcesOf(entry)) assert.match(source, AMAZON_DOCS, key);
    }
    assert.deepEqual(defs.V1_FLOW_FIELDS, {});
    // Not claimed for other ad products, even where the library lists them.
    for (const id of ["sb-campaigns", "sd-campaigns"]) assert.equal(defs.verifiedV1Field(defs.FLOWS.find((f) => f.id === id), "campaignId", "seller"), null, id);
});

test("sp-campaigns: mapped columns per account type, and what keeps it on v3", () => {
    const seller = { campaignId: "campaign.id", campaignName: "campaign.name", campaignBudgetAmount: "campaign.budgetAmount", impressions: "metric.impressions",
        clicks: "metric.clicks", cost: "metric.totalCost", spend: "metric.totalCost", purchases7d: "metric.purchases", sales7d: "metric.sales", date: "date.value" };
    for (const [column, field] of Object.entries(seller)) assert.equal(defs.verifiedV1Field(sp, column, "seller"), field, column);
    assert.equal(defs.verifiedV1Field(sp, "purchases14d", "vendor"), "metric.purchases");
    assert.equal(defs.verifiedV1Field(sp, "sales14d", "vendor"), "metric.sales");
    // metric.purchases is 7d for sellers and 14d for vendors: never the other account type's column.
    assert.equal(defs.verifiedV1Field(sp, "purchases14d", "seller"), null);
    assert.equal(defs.verifiedV1Field(sp, "sales7d", "vendor"), null);
    const adGroups = defs.FLOWS.find((f) => f.id === "sp-adgroups");
    assert.deepEqual(defs.readyForV1(adGroups, "seller").missing.filter((m) => /^(purchases|sales)/.test(m)), ["purchases14d", "sales14d"]);
    assert.deepEqual(defs.readyForV1(adGroups, "vendor").missing.filter((m) => /^(purchases|sales)/.test(m)), ["purchases7d", "sales7d"]);
    assert.equal(defs.verifiedV1Field(sp, "campaignStatus", "seller"), null, "v1 delivery status values are not v3's ENABLED/PAUSED/ARCHIVED");

    for (const accountType of ["seller", "vendor"]) {
        assert.deepEqual(defs.readyForV1(sp, accountType), { ready: false, missing: ["campaignStatus", "requirement:account", "requirement:dayBoundary"] }, accountType);
        const choice = defs.reportingProviderFor("sp-campaigns", accountType, { ADS_REPORTING_V1_FLOWS: "sp-campaigns" });
        assert.equal(choice.provider, "v3");
        assert.match(choice.reason, /campaignStatus, requirement:account, requirement:dayBoundary/);
        assert.throws(() => defs.v1ReportPlan(sp, accountType), /not ready for reporting v1/);
    }
});

test("sp-campaigns: with only the open items filled by placeholders, the request is the documented one", async () => {
    try {
        assert.deepEqual(fixture.fillOpenItems("sp-campaigns"), ["campaignStatus", "requirement:account", "requirement:dayBoundary"]);
        const plan = defs.v1ReportPlan(sp, "seller");
        assert.deepEqual(plan.fields, ["campaign.id", "campaign.name", "fixture.campaignStatus", "campaign.budgetAmount", "metric.impressions", "metric.clicks",
            "metric.totalCost", "metric.purchases", "metric.sales", "date.value", "budgetCurrency.value", "adProduct.value"]);
        assert.deepEqual(defs.v1ReportPlan(sp, "vendor").fields, plan.fields, "the same v1 fields serve both account types");
        assert.deepEqual(plan.keyColumns, ["date", "campaignId"]);
        assert.deepEqual(plan.optionalMetrics, ["campaignBudgetAmount"]);
        assert.deepEqual(plan.notNull, ["campaignBudgetAmount"]);
        assert.deepEqual(plan.rowChecks, [{ field: "adProduct.value", equals: "SPONSORED_PRODUCTS" }, { field: "budgetCurrency.value", profileField: "currencyCode" }]);

        const calls = [];
        const request = async (options) => { calls.push(options); return multi({ reportId: "v1-sp", status: "PENDING" }); };
        const route = { flowId: "sp-campaigns", account: account(), credentials, profileId: 7, configId: "cfg", startDate: START, endDate: END, request,
            env: { ADS_REPORTING_V1_FLOWS: "sp-campaigns" } };
        const created = await router.createReport(route, v3Never);
        assert.equal(created.data.reportId, "v1-sp");
        assert.deepEqual(calls[0].data, { accessRequestedAccounts: [{ advertiserAccountId: "ADV-1" }],
            reports: [{ format: "GZIP_JSON", periods: [{ datePeriod: { startDate: START, endDate: END } }],
                query: { fields: plan.fields, filter: { on: { field: "adProduct.value", comparisonOperator: "EQUALS", not: false, values: ["SPONSORED_PRODUCTS"] } } } }] });
        // A profile without a currency could never pass the row check: no report is requested for it.
        await assert.rejects(router.createReport({ ...route, account: account({ currencyCode: "" }) }, v3Never), /profile has no currencyCode/);
        assert.equal(calls.length, 1);
    } finally {
        fixture.restore();
    }
});

/** Import the synthetic v1 report for `accountType`, with `edit` applied to its rows; resolves to the importer file text. */
async function importSynthetic(accountType, { edit = (rows) => rows, profile = {} } = {}) {
    const rows = edit(JSON.parse(readFixture("sp-campaigns.v1-report.json")));
    const plan = defs.v1ReportPlan(sp, accountType);
    const report = { reportId: "v1-sp", status: "COMPLETED", format: "GZIP_JSON", query: { fields: plan.fields },
        completedReportParts: [{ url: "https://dl/1", urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] };
    const record = { reportId: "v1-sp", adsReportingApi: "v1", adsReportingFlow: "sp-campaigns" };
    const http = async () => ({ data: zlib.gzipSync(Buffer.from(JSON.stringify(rows))) });
    const polled = await router.retrieveReport({ flowId: "sp-campaigns", record, account: account({ type: accountType, ...profile }), credentials,
        profileId: 7, configId: "cfg", http, request: async () => multi(report) }, v3Never);
    return withDownloadedReportFile(polled.data.url, v3Never, (file) => fs.promises.readFile(file, "utf8"));
}

test("sp-campaigns importer fixture: the synthetic v1 report becomes exactly the expected v3 importer rows, for sellers and vendors", async () => {
    fixture.fillOpenItems("sp-campaigns");
    try {
        for (const accountType of ["seller", "vendor"]) {
            const text = await importSynthetic(accountType);
            assert.deepEqual(v1.parseReportJson(text), v1.parseReportJson(readFixture(`sp-campaigns.importer-rows.${accountType}.json`)), accountType);
            assert.match(text, /^\[\{"campaignId":283417665102837,"campaignName":/, "IDs are integer literals, as in v3 files");
            // The real importer normalizer accepts every row and reads the account type's attribution columns.
            const normalized = v1.parseReportJson(text).map((row) => normalizeReportRow(row, { importRunId: "run", entity: "campaign", configId: "cfg", profileId: 7, accountType }));
            assert.deepEqual(normalized.map((n) => [n.campaignId, n.reportDate, n.metrics.spend, n.metrics.purchases, n.metrics.sales, n.campaignBudgetAmount, n.attributionDays]), [
                [283417665102837, "2026-11-01", 18.62, 3, 74.97, 25, accountType === "vendor" ? 14 : 7],
                [283417665102837, "2026-11-02", 0, 0, 0, 25, accountType === "vendor" ? 14 : 7],
                [283417665102838, "2026-11-01", 7.2, 1, 19.99, 10, accountType === "vendor" ? 14 : 7],
            ]);
        }
    } finally {
        fixture.restore();
    }
});

test("sp-campaigns importer guards: other ad products, other currencies, repeated keys, null or non-numeric budgets are refused", async () => {
    fixture.fillOpenItems("sp-campaigns");
    try {
        const refuses = (options, pattern) => assert.rejects(importSynthetic("seller", options), pattern);
        await refuses({ edit: (rows) => { rows[2]["adProduct.value"] = "SPONSORED_BRANDS"; return rows; } },
            /Row 2: adProduct\.value is "SPONSORED_BRANDS", expected "SPONSORED_PRODUCTS"/);
        await refuses({ edit: (rows) => { delete rows[0]["adProduct.value"]; return rows; } }, /Row 0: adProduct\.value is null/);
        await refuses({ edit: (rows) => { rows[1]["budgetCurrency.value"] = "EUR"; return rows; } }, /Row 1: budgetCurrency\.value is "EUR", expected "USD"/);
        await refuses({ profile: { currencyCode: "GBP" } }, /Row 0: budgetCurrency\.value is "USD", expected "GBP"/);
        await refuses({ profile: { currencyCode: undefined } }, /profile has no currencyCode/);
        await refuses({ edit: (rows) => [...rows, { ...rows[0], "metric.impressions": 1 }] }, /Row 3: repeats date\/campaignId/);
        await refuses({ edit: (rows) => { rows[0]["campaign.budgetAmount"] = "n/a"; return rows; } }, /Row 0: campaignBudgetAmount is not a number/);
        await refuses({ edit: (rows) => { rows[0]["campaign.budgetAmount"] = ""; return rows; } }, /Row 0: campaignBudgetAmount is not a number/);
        await refuses({ edit: (rows) => { rows[0]["metric.sales"] = null; return rows; } }, /Row 0: sales7d is missing or not a number/);
        await refuses({ edit: (rows) => { rows[0]["campaign.id"] = "campaign_001"; return rows; } }, /campaignId is not an integer ID/);
        await refuses({ edit: (rows) => { rows[0]["date.value"] = "11/1/2025"; return rows; } }, /date is not YYYY-MM-DD/);
        // A null budget ("no value" in v1) is refused: both importers would store it over the campaign's budget.
        await refuses({ edit: (rows) => { rows[2]["campaign.budgetAmount"] = null; return rows; } },
            /Row 2: campaignBudgetAmount is null; the importer would store it over the existing value/);
        assert.equal(normalizeReportRow({ ...v1.parseReportJson(readFixture("sp-campaigns.importer-rows.seller.json"))[2], campaignBudgetAmount: null },
            { importRunId: "run", entity: "campaign", configId: "cfg", profileId: 7, accountType: "seller" }).campaignBudgetAmount, 0, "why: null becomes budget 0");
        // The same campaign on two dates is two keys, not a repeat.
        assert.equal(v1.parseReportJson(await importSynthetic("seller")).length, 3);
    } finally {
        fixture.restore();
    }
});

test("regression: a blank or whitespace-only budget or metric is refused, never imported as 0 (reviewer finding)", async () => {
    fixture.fillOpenItems("sp-campaigns");
    try {
        // What the real importer normalizer does with a whitespace-only budget: Number("  ") is 0, so it would store 0.
        const seller = v1.parseReportJson(readFixture("sp-campaigns.importer-rows.seller.json"))[0];
        const ctx = { importRunId: "run", entity: "campaign", configId: "cfg", profileId: 7, accountType: "seller" };
        assert.equal(normalizeReportRow({ ...seller, campaignBudgetAmount: "  " }, ctx).campaignBudgetAmount, 0, "why: the normalizer turns blank into 0");

        const refuses = (field, value, pattern) => assert.rejects(importSynthetic("seller", { edit: (rows) => { rows[0][field] = value; return rows; } }), pattern,
            `${field} = ${JSON.stringify(value)}`);
        for (const value of [" ", "   ", "\t", "\n", " 25.00", "25.00 ", "0x19", "1e3", "Infinity", "-", "."]) {
            await refuses("campaign.budgetAmount", value, /Row 0: campaignBudgetAmount is not a number/);
        }
        // Required metrics, one per source field, including the ones the seller and vendor columns share.
        for (const [field, column] of [["metric.impressions", "impressions"], ["metric.clicks", "clicks"], ["metric.totalCost", "(cost|spend)"],
            ["metric.purchases", "purchases7d"], ["metric.sales", "sales7d"]]) {
            for (const value of [" ", "\t", "0x10", "1e2"]) {
                await refuses(field, value, new RegExp(`Row 0: ${column} is missing or not a number`));
            }
        }
        // Plain decimal strings and JSON numbers are still accepted, unchanged.
        const text = await importSynthetic("seller", { edit: (rows) => { rows[0]["campaign.budgetAmount"] = "25.50"; rows[0]["metric.sales"] = "74.97"; rows[1]["metric.clicks"] = -0; return rows; } });
        const row = v1.parseReportJson(text)[0];
        assert.deepEqual([row.campaignBudgetAmount, row.sales7d], ["25.50", "74.97"]);
    } finally {
        fixture.restore();
    }
});

test("reviewer comparison: --partial compares the verified sp-campaigns columns and never reports a pass", (t) => {
    const { spawnSync } = require("node:child_process");
    const os = require("node:os");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reporting-v1-partial-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(__dirname, "../../scripts/reporting-v1-compare.js");
    const run = (v1File, ...extra) => spawnSync(process.execPath, [script, "--flow", "sp-campaigns", "--account", "seller",
        "--v3", path.join(FIXTURES, "sp-campaigns.importer-rows.seller.json"), "--v1", v1File, "--out", path.join(dir, "out.json"), ...extra], { encoding: "utf8" });
    const v1File = path.join(FIXTURES, "sp-campaigns.v1-report.json");
    const same = run(v1File, "--partial");
    assert.equal(same.status, 3, same.stderr);
    assert.match(same.stdout, /PARTIAL comparison \(not an enablement result\)\. Not compared: campaignStatus, requirement:account, requirement:dayBoundary/);
    assert.match(same.stdout, /NO DIFFERENCES IN COMPARED COLUMNS \(partial, not a pass\)  v3 3  v1 3  matched 3/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "out.json"), "utf8")).notCompared, ["campaignStatus", "requirement:account", "requirement:dayBoundary"]);
    const changed = path.join(dir, "v1-changed.json");
    fs.writeFileSync(changed, readFixture("sp-campaigns.v1-report.json").replace('"metric.sales": 74.97', '"metric.sales": 70.97'));
    const differs = run(changed, "--partial");
    assert.equal(differs.status, 2);
    assert.match(differs.stdout, /FAIL .*sales7d/);
    const full = run(v1File);
    assert.equal(full.status, 2);
    assert.match(full.stdout, /PENDING\. Unresolved: campaignStatus, requirement:account, requirement:dayBoundary/);
    // Rows cannot be matched without verified key columns: sp-adgroups has no adGroupId field yet.
    const unkeyed = spawnSync(process.execPath, [script, "--flow", "sp-adgroups", "--v3", v1File, "--v1", v1File, "--partial", "--out", path.join(dir, "x.json")], { encoding: "utf8" });
    assert.equal(unkeyed.status, 1);
    assert.match(unkeyed.stderr, /sp-adgroups: key columns without a verified field: adGroupId/);
});
