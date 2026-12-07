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
    const opts = { keyColumns: ["date", "campaignId"], columns: ["impressions", "cost", "campaignName"] };
    const v3 = [{ date: "2026-11-01", campaignId: "1", impressions: 10, cost: 1.23, campaignName: "A" }];
    assert.equal(r.compareReportRows(v3, [{ date: "2026-11-01", campaignId: "1", impressions: "10", cost: 1.2301, campaignName: "A" }], opts).status, "pass");
    const diff = r.compareReportRows(v3, [{ date: "2026-11-01", campaignId: "1", impressions: 11, cost: 1.23, campaignName: "A" }], opts);
    assert.deepEqual([diff.status, diff.columnDiffs], ["fail", { impressions: 1 }]);
    const keys = r.compareReportRows(v3, [{ date: "2026-11-01", campaignId: "10", impressions: 10, cost: 1.23, campaignName: "A" }], opts);
    assert.deepEqual([keys.v3Only, keys.v1Only, keys.passed], [1, 1, false]);
    assert.equal(r.compareReportRows([], [], opts).status, "no-data");
});
