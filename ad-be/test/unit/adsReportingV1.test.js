const { test } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const r = require("../../api-server/services/adsReportingV1.service");
const defs = require("../../api-server/helper/reportingV1Definitions");

const report = (status, extra = {}) => ({ reportId: "rep-1", status, format: "GZIP_JSON", creationDateTime: "x", lastUpdatedDateTime: "x", periods: [], query: { fields: [] }, ...extra });
const ok = (rep) => ({ status: 207, data: { success: [{ index: 0, report: rep }] } });
const httpError = (status, data = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });

test("create sends the documented body and returns the report", async () => {
    const calls = [];
    const request = async (o) => { calls.push(o); return ok(report("PENDING")); };
    const created = await r.createReport({ request, baseUrl: "https://ads.example", headers: { "Amazon-Ads-ClientId": "c" },
        advertiserAccountId: "acct", fields: ["f1", "f2"], startDate: "2026-11-01", endDate: "2026-11-01" });
    assert.equal(created.reportId, "rep-1");
    assert.equal(calls[0].url, "https://ads.example/adsApi/v1/create/reports");
    assert.deepEqual(calls[0].data, { accessRequestedAccounts: [{ advertiserAccountId: "acct" }],
        reports: [{ format: "GZIP_JSON", periods: [{ datePeriod: { startDate: "2026-11-01", endDate: "2026-11-01" } }], query: { fields: ["f1", "f2"] } }] });
    assert.throws(() => r.buildCreateBody({ fields: ["a"], startDate: "2026-11-01", endDate: "2026-11-01" }), /advertiserAccountId/);
    assert.throws(() => r.buildCreateBody({ advertiserAccountId: "a", fields: [], startDate: "2026-11-01", endDate: "2026-11-01" }), /fields/);
});

test("a 207 with an error entry is surfaced with its codes, and HTTP errors carry retryability", async () => {
    const rejected = async () => ({ status: 207, data: { error: [{ index: 0, errors: [{ code: "FIELD_VALUE_IS_INVALID", message: "bad field", fieldLocation: "reports[0].query.fields[1]" }] }] } });
    await assert.rejects(r.retrieveReport({ request: rejected, baseUrl: "", headers: {}, reportId: "x" }),
        (e) => e instanceof r.ReportingV1Error && e.codes[0] === "FIELD_VALUE_IS_INVALID" && /fields\[1\]/.test(e.message));
    await assert.rejects(r.retrieveReport({ request: async () => { throw httpError(429, { code: "TOO_MANY_REQUESTS", message: "slow down" }); }, baseUrl: "", headers: {}, reportId: "x" }),
        (e) => e.status === 429 && e.retryable === true);
    await assert.rejects(r.retrieveReport({ request: async () => { throw httpError(403); }, baseUrl: "", headers: {}, reportId: "x" }),
        (e) => e.status === 403 && e.retryable === false);
});

test("polling waits through PENDING, PROCESSING and throttling, then returns the completed report", async () => {
    const answers = [ok(report("PENDING")), httpError(429), ok(report("PROCESSING")), ok(report("COMPLETED", { completedReportParts: [] }))];
    const sleeps = [];
    let now = 0;
    const request = async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; };
    const result = await r.pollReport({ request, baseUrl: "", headers: {}, reportId: "rep-1", intervalMs: 1000, sleep: async (ms) => { sleeps.push(ms); now += ms; }, clock: () => now });
    assert.equal(result.done, true);
    assert.equal(result.report.status, "COMPLETED");
    assert.deepEqual(sleeps, [1000, 2000, 1000], "429 doubles the wait, a normal answer resets it");
});

test("polling reports FAILED with its reason, stops on non-retryable errors, and gives up at the timeout", async () => {
    const failed = await r.pollReport({ request: async () => ok(report("FAILED", { failureCode: "INTERNAL", failureReason: "boom" })), baseUrl: "", headers: {}, reportId: "x", sleep: async () => {} });
    assert.deepEqual([failed.done, failed.error], [true, "INTERNAL: boom"]);
    await assert.rejects(r.pollReport({ request: async () => { throw httpError(401); }, baseUrl: "", headers: {}, reportId: "x", sleep: async () => {} }), /401/);
    let now = 0;
    const timedOut = await r.pollReport({ request: async () => ok(report("PROCESSING")), baseUrl: "", headers: {}, reportId: "x", intervalMs: 1000, timeoutMs: 2500,
        sleep: async (ms) => { now += ms; }, clock: () => now });
    assert.deepEqual([timedOut.done, timedOut.status], [false, "PROCESSING"]);
});

test("download reads every part, refreshes an expired URL once, and fails rather than import a partial report", async () => {
    const gz = (rows) => zlib.gzipSync(Buffer.from(JSON.stringify(rows)));
    const now = Date.parse("2026-12-07T10:00:00Z");
    const done = report("COMPLETED", { completedReportParts: [
        { url: "https://dl/1", urlExpirationDateTime: "2026-12-07T11:00:00Z", sizeInBytes: 1 },
        { url: "https://dl/2", urlExpirationDateTime: "2026-12-07T09:00:00Z", sizeInBytes: 1 }] });
    const fresh = report("COMPLETED", { completedReportParts: [
        { url: "https://dl/1b", urlExpirationDateTime: "2026-12-07T11:00:00Z", sizeInBytes: 1 },
        { url: "https://dl/2b", urlExpirationDateTime: "2026-12-07T11:00:00Z", sizeInBytes: 1 }] });
    const got = [];
    const files = { "https://dl/1": gz([{ a: 1 }]), "https://dl/2b": gz([{ a: 2 }]) };
    const http = async ({ url }) => { got.push(url); if (!files[url]) throw httpError(404); return { data: files[url] }; };
    let refreshes = 0;
    const rows = await r.downloadReport({ http, report: done, refresh: async () => { refreshes++; return fresh; }, clock: () => now });
    assert.deepEqual(rows, [{ a: 1 }, { a: 2 }]);
    assert.equal(refreshes, 1);
    assert.deepEqual(got, ["https://dl/1", "https://dl/2b"], "the expired URL is never requested");

    const stillExpired = async () => done;
    await assert.rejects(r.downloadReport({ http, report: done, refresh: stillExpired, clock: () => now }), /URL expired/);
    await assert.rejects(r.downloadReport({ http: async () => { throw httpError(500); }, report: fresh, clock: () => now }), (e) => e.retryable === true && /HTTP 500/.test(e.message));
    await assert.rejects(r.downloadReport({ http, report: report("COMPLETED", { completedReportParts: [] }) }), /no parts/);
});

test("importer rows need a verified field for every column and every row must carry it", () => {
    assert.deepEqual(r.toImporterRows([{ x: 1, y: "2026-11-01" }], { impressions: "x", date: "y" }), [{ impressions: 1, date: "2026-11-01" }]);
    assert.throws(() => r.toImporterRows([{ x: 1 }], { impressions: "x", clicks: null }), /No verified v1 field for: clicks/);
    assert.throws(() => r.toImporterRows([{ x: 1 }, {}], { impressions: "x" }), /Row 1 has no x/);
});

test("a report record without the field is polled through v3; only an explicit v1 goes to v1", () => {
    assert.equal(r.adsReportingApiOf({}), "v3");
    assert.equal(r.adsReportingApiOf({ adsReportingApi: "v3" }), "v3");
    assert.equal(r.adsReportingApiOf({ adsReportingApi: "v1" }), "v1");
    assert.equal(r.adsReportingApiOf(null), "v3");
    const schema = require("../../api-server/models/report.model").schema;
    assert.equal(schema.path("adsReportingApi").defaultValue, undefined, "no default: Seller reports share the collection");
});

test("the 16 flows keep SP 7-day seller / 14-day vendor attribution and drop only unread columns", () => {
    assert.equal(defs.FLOWS.length, 16);
    assert.equal(new Set(defs.FLOWS.map((f) => f.controller)).size, 7);
    const sp = defs.FLOWS.find((f) => f.id === "sp-campaigns");
    assert.ok(defs.consumedColumns(sp, "seller").includes("purchases7d"));
    assert.ok(defs.consumedColumns(sp, "vendor").includes("sales14d"));
    const targeting = defs.FLOWS.find((f) => f.id === "sp-targeting");
    assert.deepEqual(defs.dropOnV1(targeting), ["sales1d", "retailer"]);
    assert.ok(defs.consumedColumns(targeting, "seller").includes("topOfSearchImpressionShare"));
    assert.ok(defs.FLOWS.every((f) => !defs.readyForV1(f, "seller").ready), "no flow may switch without verified v1 fields");
});

test("output comparison matches exact keys and fails on any column, key or empty difference", () => {
    const opts = { keyColumns: ["date", "campaignId"], columns: ["impressions", "cost", "campaignName"], metrics: ["impressions", "cost"] };
    const v3 = [{ date: "2026-11-01", campaignId: "1", impressions: 10, cost: 1.23, campaignName: "A" }];
    assert.equal(r.compareReportRows(v3, [{ date: "2026-11-01", campaignId: "1", impressions: "10", cost: 1.2301, campaignName: "A" }], opts).status, "pass");
    const diff = r.compareReportRows(v3, [{ date: "2026-11-01", campaignId: "1", impressions: 11, cost: 1.23, campaignName: "A" }], opts);
    assert.deepEqual([diff.status, diff.columnDiffs], ["fail", { impressions: 1 }]);
    const keys = r.compareReportRows(v3, [{ date: "2026-11-01", campaignId: "10", impressions: 10, cost: 1.23, campaignName: "A" }], opts);
    assert.deepEqual([keys.v3Only, keys.v1Only, keys.passed], [1, 1, false]);
    assert.equal(r.compareReportRows([], [], opts).status, "no-data");
});

test("report comparison: IDs and labels are exact strings; tolerance applies only to declared metrics", () => {
    const defs = require("../../api-server/helper/reportingV1Definitions");
    const columns = ["campaignId", "keywordId", "campaignName", "matchType", "impressions", "cost", "sales7d"];
    const metrics = defs.metricColumns(columns);
    assert.deepEqual(metrics, ["impressions", "cost", "sales7d"]);
    const base = { date: "2026-11-01", campaignId: "9007199254740992", keywordId: "100", campaignName: "0012", matchType: "EXACT", impressions: 10, cost: 1.5, sales7d: 3 };
    const opts = { keyColumns: ["date"], columns, metrics };
    // Regression: 2^53 and 2^53 + 1 collapse to the same Number; as IDs they must differ.
    const big = r.compareReportRows([base], [{ ...base, campaignId: "9007199254740993" }], opts);
    assert.equal(big.passed, false);
    assert.deepEqual(big.columnDiffs, { campaignId: 1 });
    // A label that looks numeric is not normalised: "0012" vs "12", "100" vs "100.0".
    assert.deepEqual(r.compareReportRows([base], [{ ...base, campaignName: "12" }], opts).columnDiffs, { campaignName: 1 });
    assert.deepEqual(r.compareReportRows([base], [{ ...base, keywordId: "100.0" }], opts).columnDiffs, { keywordId: 1 });
    // Metrics still accept string/number and sub-tolerance differences, but a missing metric is not zero.
    assert.equal(r.compareReportRows([base], [{ ...base, impressions: "10", cost: "1.502" }], opts).passed, true);
    const missing = r.compareReportRows([base], [{ ...base, sales7d: undefined }], opts);
    assert.deepEqual([missing.passed, missing.invalidRows, missing.invalidExamples[0].problems], [false, { v3: 0, v1: 1 }, ["sales7d: missing metric"]]);
    assert.deepEqual(r.compareReportRows([{ ...base, sales7d: 0 }], [{ ...base, sales7d: null }], opts).invalidRows, { v3: 0, v1: 1 });
    // With no metrics declared, nothing gets a tolerance.
    assert.deepEqual(r.compareReportRows([base], [{ ...base, cost: 1.501 }], { keyColumns: ["date"], columns }).columnDiffs, { cost: 1 });
    // A metric that is not a compared column is a caller error, not a silent pass.
    assert.throws(() => r.compareReportRows([base], [base], { keyColumns: ["date"], columns: ["cost"], metrics: ["clicks"] }), /not in the compared columns/);
    assert.equal(defs.isMetricColumn("campaignId"), false);
    assert.equal(defs.isMetricColumn("purchases14d"), true);
});

// ---- provider persistence and the v1 setting --------------------------------------------------

const runSaveHooks = (doc) => new Promise((resolve, reject) =>
    doc.constructor.schema.s.hooks.execPre("save", doc, [], (err) => (err ? reject(err) : resolve(doc))));

test("new Ads report records are stamped v3; Seller records and in-flight legacy records are not touched", async () => {
    const Report = require("../../api-server/models/report.model");
    const ads = await runSaveHooks(new Report({ profileId: 1, reportId: "r-1", reportTypeId: "spCampaigns", reportName: "CAMPAIGNS", status: "PENDING" }));
    assert.equal(ads.adsReportingApi, "v3");
    const seller = await runSaveHooks(new Report({ reportId: "r-2", reportTypeId: "BUSINESS_SALES", status: "PENDING" }));
    assert.equal(seller.adsReportingApi, undefined, "Seller reports share the collection and never get the field");
    const explicit = await runSaveHooks(new Report({ reportId: "r-3", reportTypeId: "sbTargeting", status: "PENDING", adsReportingApi: "v1" }));
    assert.equal(explicit.adsReportingApi, "v1", "an explicit provider is kept");
    // An in-flight v3 job created before the field existed: loaded from the database, saved again, still absent.
    const legacy = Report.hydrate({ _id: "64b000000000000000000001", reportId: "r-4", reportTypeId: "sdCampaigns", status: "IN_PROGRESS" });
    await runSaveHooks(legacy);
    assert.equal(legacy.adsReportingApi, undefined);
    assert.equal(r.adsReportingApiOf(legacy.toObject()), "v3", "and it keeps being polled through v3");
    assert.equal(Report.isAdsReportType("sdAdvertisedProduct"), true);
    assert.equal(Report.isAdsReportType("FBA_RETURNS"), false);
});

test("ADS_REPORTING_V1_FLOWS defaults to v3 and cannot move a flow that is not fully mapped", () => {
    assert.deepEqual(defs.enabledV1Flows({}), []);
    assert.equal(defs.reportingProviderFor("sp-campaigns", "seller", {}).provider, "v3");
    const enabled = defs.reportingProviderFor("sp-campaigns", "seller", { ADS_REPORTING_V1_FLOWS: " sp-campaigns , sb-campaigns" });
    assert.equal(enabled.provider, "v3");
    assert.match(enabled.reason, /not fully mapped: .*campaignStatus/);
    assert.equal(defs.reportingProviderFor("nope", "seller", { ADS_REPORTING_V1_FLOWS: "nope" }).provider, "v3");
    // Every flow is still unmapped in this checkout (V1_FIELDS is empty), so nothing is wired to v1.
    const status = defs.flowStatus({ ADS_REPORTING_V1_FLOWS: "sp-campaigns" });
    assert.equal(status.length, 16);
    assert.equal(status.filter((s) => s.mapped).length, 0);
    assert.equal(status.find((s) => s.id === "sp-campaigns").enabled, true);
    // Once a flow's columns are all mapped, the same setting selects v1 (fixture map, not a claim about Amazon's catalogue).
    const flow = defs.FLOWS.find((f) => f.id === "sd-adgroups");
    for (const c of defs.consumedColumns(flow, "seller")) defs.V1_FIELDS[c] = `fixture.${c}`;
    try {
        assert.equal(defs.reportingProviderFor("sd-adgroups", "seller", { ADS_REPORTING_V1_FLOWS: "sd-adgroups" }).provider, "v1");
        assert.equal(defs.reportingProviderFor("sd-adgroups", "seller", {}).provider, "v3", "mapped but not enabled stays v3");
    } finally {
        for (const key of Object.keys(defs.V1_FIELDS)) delete defs.V1_FIELDS[key];
    }
});

test("incomplete v1 data is refused, never filled with zero", () => {
    const map = { date: "date.value", campaignId: "campaign.id", impressions: "metric.impressions" };
    assert.throws(() => r.toImporterRows([{ "date.value": "2026-11-01", "campaign.id": "1" }], map), /Row 0 has no metric\.impressions/);
    const rows = r.toImporterRows([{ "date.value": "2026-11-01", "campaign.id": "1", "metric.impressions": 0 }], map);
    assert.deepEqual(rows, [{ date: "2026-11-01", campaignId: "1", impressions: 0 }], "a real zero is kept");
});

test("regression: a row with a null key part and a null required metric on BOTH sides never passes", () => {
    const opts = { keyColumns: ["date", "campaignId"], columns: ["campaignName", "impressions", "clicks"], metrics: ["impressions", "clicks"] };
    const row = { date: "2026-11-01", campaignId: null, campaignName: "A", impressions: 10, clicks: null };
    const result = r.compareReportRows([row], [{ ...row }], opts);
    assert.equal(result.passed, false);
    assert.equal(result.status, "fail");
    assert.deepEqual(result.invalidRows, { v3: 1, v1: 1 });
    assert.deepEqual(result.invalidExamples[0].problems, ["campaignId: missing key", "clicks: missing metric"]);
    assert.equal(result.matched, 0);
    // Each problem alone is enough; an empty string, a bad date and a non-number count too.
    const ok = { date: "2026-11-01", campaignId: "1", campaignName: "A", impressions: 10, clicks: 2 };
    for (const bad of [{ campaignId: "" }, { date: "11/01/2026" }, { clicks: "n/a" }, { impressions: true }, { clicks: "   " }]) {
        const one = r.compareReportRows([{ ...ok, ...bad }], [{ ...ok, ...bad }], opts);
        assert.equal(one.passed, false, JSON.stringify(bad));
    }
    assert.equal(r.compareReportRows([ok], [{ ...ok }], opts).passed, true);
});

test("an optional column the importer accepts blank may be blank on both sides; one-sided blanks still differ", () => {
    const defs = require("../../api-server/helper/reportingV1Definitions");
    const flow = defs.FLOWS.find((f) => f.id === "sp-targeting");
    const columns = defs.consumedColumns(flow, "seller");
    assert.deepEqual(defs.optionalColumns(columns), ["campaignBudgetAmount", "keywordBid", "topOfSearchImpressionShare"]);
    const opts = { keyColumns: ["date", "campaignId", "targeting"], columns: ["impressions", "clicks", "keywordBid", "topOfSearchImpressionShare"],
        metrics: ["impressions", "clicks", "keywordBid", "topOfSearchImpressionShare"], optional: ["keywordBid", "topOfSearchImpressionShare"] };
    // An auto-targeting clause has no keyword bid, and a row with no top-of-search impressions has no share.
    const auto = { date: "2026-11-01", campaignId: "1", targeting: "close-match", impressions: 4, clicks: 0, keywordBid: null, topOfSearchImpressionShare: undefined };
    assert.equal(r.compareReportRows([auto], [{ ...auto }], opts).passed, true);
    assert.deepEqual(r.compareReportRows([auto], [{ ...auto, keywordBid: 0.75 }], opts).columnDiffs, { keywordBid: 1 });
    // Optional does not mean any value: a present optional metric must still be a number.
    assert.deepEqual(r.compareReportRows([auto], [{ ...auto, keywordBid: "high" }], opts).invalidRows, { v3: 0, v1: 1 });
    // A required metric is never optional, and a key column cannot be declared optional.
    assert.equal(r.compareReportRows([{ ...auto, clicks: null }], [{ ...auto, clicks: null }], opts).passed, false);
    assert.throws(() => r.compareReportRows([auto], [auto], { ...opts, optional: ["campaignId"] }), /Key columns cannot be optional/);
});

// ---- identifier precision: 64-bit IDs past 2^53-1 ----------------------------------------------

// Raw JSON text, never JSON.stringify of a Number: that would already have lost the last digit.
const bigIdRow = (id) => `[{"date":"2026-11-01","campaignId":${id},"campaignName":"A","impressions":10,"cost":1.5}]`;
const bigIdOpts = { keyColumns: ["date", "campaignId"], columns: ["campaignName", "impressions", "cost"], metrics: ["impressions", "cost"] };

test("regression: distinct IDs past 2^53 stay distinct through the production download and never pass", async () => {
    const v3Text = bigIdRow("9007199254740992");
    const v1Text = bigIdRow("9007199254740993");
    assert.equal(JSON.parse(v3Text)[0].campaignId, JSON.parse(v1Text)[0].campaignId, "fixture: plain JSON.parse collapses the two IDs");
    const files = { "https://dl/v3": zlib.gzipSync(Buffer.from(v3Text)), "https://dl/v1": zlib.gzipSync(Buffer.from(v1Text)) };
    const http = async ({ url }) => ({ data: files[url] });
    const part = (url) => report("COMPLETED", { completedReportParts: [{ url, urlExpirationDateTime: "2026-12-07T11:00:00Z", sizeInBytes: 1 }] });
    const clock = () => Date.parse("2026-12-07T10:00:00Z");
    const v3Rows = await r.downloadReport({ http, report: part("https://dl/v3"), clock });
    const v1Rows = await r.downloadReport({ http, report: part("https://dl/v1"), clock });
    assert.equal(v3Rows[0].campaignId, "9007199254740992");
    assert.equal(v1Rows[0].campaignId, "9007199254740993");
    assert.equal(v3Rows[0].impressions, 10, "safe numbers stay numbers");
    const result = r.compareReportRows(v3Rows, v1Rows, bigIdOpts);
    assert.equal(result.passed, false);
    assert.deepEqual([result.v3Only, result.v1Only, result.matched], [1, 1, 0]);
    // The same exact IDs on both sides still match.
    assert.equal(r.compareReportRows(v3Rows, await r.downloadReport({ http, report: part("https://dl/v3"), clock }), bigIdOpts).passed, true);
});

test("regression: the compare script loads gzipped and plain files with exact IDs and the comparison fails", (t) => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reporting-v1-compare-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const v3File = path.join(dir, "v3.json.gz");
    const v1File = path.join(dir, "v1.json");
    fs.writeFileSync(v3File, zlib.gzipSync(Buffer.from(bigIdRow("9007199254740992"))));
    fs.writeFileSync(v1File, bigIdRow("9007199254740993"));
    const script = require("../../scripts/reporting-v1-compare");
    const v3Rows = script.load(v3File);
    const v1Rows = script.load(v1File);
    assert.equal(v3Rows[0].campaignId, "9007199254740992");
    assert.equal(v1Rows[0].campaignId, "9007199254740993");
    const result = r.compareReportRows(v3Rows, v1Rows, bigIdOpts);
    assert.equal(result.passed, false);
    assert.deepEqual([result.v3Only, result.v1Only], [1, 1]);
});

test("without JSON source-text access the parser refuses unsafe integers and parses safe ones", () => {
    assert.throws(() => r.parseReportJson('[{"campaignId":9007199254740993}]', { sourceAccess: false }),
        (e) => e instanceof r.ReportingV1Error && /\$\[0\]\.campaignId/.test(e.message));
    assert.throws(() => r.parseReportJson('{"rows":[{"x":-9007199254740993}]}', { sourceAccess: false }), /\$\.rows\[0\]\.x/);
    assert.deepEqual(r.parseReportJson('[{"campaignId":9007199254740991,"cost":1.5,"name":"9007199254740993"}]', { sourceAccess: false }),
        [{ campaignId: 9007199254740991, cost: 1.5, name: "9007199254740993" }]);
    // With source access (this runtime), only unsafe integer literals become strings.
    assert.deepEqual(r.parseReportJson('[{"a":9007199254740993,"b":-9007199254740993,"c":123,"d":1.5}]'),
        [{ a: "9007199254740993", b: "-9007199254740993", c: 123, d: 1.5 }]);
});

test("comparison refuses a numeric ID that is not a safe integer, and still matches 123 with \"123\"", () => {
    const row = { date: "2026-11-01", campaignId: 2 ** 53 + 2, campaignName: "A", impressions: 10, cost: 1.5 };
    const result = r.compareReportRows([row], [{ ...row }], bigIdOpts);
    assert.equal(result.passed, false);
    assert.deepEqual(result.invalidRows, { v3: 1, v1: 1 });
    assert.deepEqual(result.invalidExamples[0].problems, ["unsafe numeric campaignId"]);
    assert.deepEqual(r.compareReportRows([{ ...row, campaignId: 1.5 }], [{ ...row, campaignId: 1.5 }], bigIdOpts).invalidRows, { v3: 1, v1: 1 });
    // An ID compared as a column rather than a key is refused the same way.
    const asColumn = r.compareReportRows([row], [{ ...row }], { keyColumns: ["date"], columns: ["campaignId", "impressions"], metrics: ["impressions"] });
    assert.deepEqual([asColumn.passed, asColumn.invalidExamples[0].problems], [false, ["unsafe numeric campaignId"]]);
    // Safe integers are type-stable: a v3 Number and a v1 string with the same digits match.
    const safe = r.compareReportRows([{ ...row, campaignId: 123 }], [{ ...row, campaignId: "123" }], bigIdOpts);
    assert.deepEqual([safe.passed, safe.matched], [true, 1]);
});
