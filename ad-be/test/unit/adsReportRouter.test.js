const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const moment = require("moment-timezone");
const defs = require("../../api-server/helper/reportingV1Definitions");
const router = require("../../api-server/services/adsReportRouter.service");
const v1 = require("../../api-server/services/adsReportingV1.service");
const { withDownloadedReportFile, downloadSourceOf } = require("../../api-server/helper/reportFile.helper");
const fixture = require("../fixtures/reportingV1/mapping");

const START = "2026-11-01", END = "2026-11-03";
const account = (extra = {}) => ({ amazonUrl: "https://ads.test", type: "seller", advertiserId: "ADV-1", currencyCode: "USD", ...extra });
const credentials = { adsClientId: "client-1", adsAccessToken: "token-1" };
const route = (extra = {}) => ({ flowId: "sd-adgroups", account: account(), credentials, profileId: 7, configId: "cfg", startDate: START, endDate: END, ...extra });
const multi = (report) => ({ status: 207, data: { success: [{ index: 0, report }] } });
const httpError = (status, data = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });
const sdFields = () => [...new Set(defs.consumedColumns(defs.FLOWS.find((f) => f.id === "sd-adgroups"), "seller").map(fixture.v1FieldFor))];
const v1Report = (status, extra = {}) => ({ reportId: "v1-rep", status, format: "GZIP_JSON", creationDateTime: "2026-11-04T00:00:00Z",
    lastUpdatedDateTime: "2026-11-04T00:00:00Z", periods: [{ datePeriod: { startDate: START, endDate: END } }], query: { fields: sdFields() }, ...extra });
const v3Never = async () => { throw new Error("the v3 request must not be made"); };
const v1Never = async (options) => { throw new Error(`no v1 call expected: ${options.url}`); };
const gz = (text) => zlib.gzipSync(Buffer.from(text));

/** v1 rows as JSON text; `{{id:N}}` placeholders become bare integer literals so IDs past 2^53 are exact. */
const rowsText = (rows) => JSON.stringify(rows).replace(/"\{\{id:(\d+)\}\}"/g, "$1");
const sdRow = (campaignId, adGroupId, date = "2026-11-01", extra = {}) => fixture.v1RowFor({ campaignId, adGroupId, adGroupName: "AG", impressions: 10, clicks: 2,
    cost: 1.5, sales: 3, purchases: 1, date, ...extra });

function withEnv(value, fn) {
    const before = process.env.ADS_REPORTING_V1_FLOWS;
    if (value === undefined) delete process.env.ADS_REPORTING_V1_FLOWS;
    else process.env.ADS_REPORTING_V1_FLOWS = value;
    const restoreEnv = () => { if (before === undefined) delete process.env.ADS_REPORTING_V1_FLOWS; else process.env.ADS_REPORTING_V1_FLOWS = before; };
    return Promise.resolve().then(fn).finally(restoreEnv);
}

async function readSource(url) {
    let consumed = false;
    const text = await withDownloadedReportFile(url, async () => { throw new Error("a v1 source must not use the v3 downloader"); },
        async (file) => { consumed = true; return fs.promises.readFile(file, "utf8"); });
    assert.equal(consumed, true);
    return text;
}

test("default setting: no flow, account type or record makes a v1 call; v3 requests run unchanged", async () => {
    await withEnv(undefined, async () => {
        for (const flow of defs.FLOWS) {
            for (const type of ["seller", "vendor"]) {
                for (const env of [undefined, {}, { ADS_REPORTING_V1_FLOWS: defs.FLOWS.map((f) => f.id).join(",") }]) {
                    let v3Calls = 0;
                    const v3Response = { status: 200, data: { reportId: "v3-rep", status: "PENDING" } };
                    const created = await router.createReport(route({ flowId: flow.id, account: account({ type }), request: v1Never, env }),
                        async () => { v3Calls++; return v3Response; });
                    assert.equal(created, v3Response, "the v3 response is handed back as it is");
                    assert.equal(v3Calls, 1);
                    assert.deepEqual(router.recordFields(created), {}, "a v3 record is saved exactly as before");
                }
                for (const record of [{ reportId: "legacy" }, { reportId: "v3", adsReportingApi: "v3" }, null]) {
                    const answer = { status: 200, data: { status: "IN_PROGRESS" } };
                    assert.equal(await router.retrieveReport(route({ flowId: flow.id, record, request: v1Never }), async () => answer), answer,
                        "provider-less and v3 records poll through v3");
                }
            }
        }
    });
});

test("default setting: all 16 writers only call v3 and save the record without provider routing fields", async () => {
    const controllers = ["campaign", "adGroups", "targeting", "searchTerm", "placement", "keyword", "productAds"];
    let writers = 0;
    await withEnv(undefined, async () => {
        for (const controller of controllers) {
            const source = fs.readFileSync(require.resolve(`../../api-server/controllers/${controller}.controller`), "utf8");
            for (const match of source.matchAll(/^async function ((?:sp|sb|sd)GenerateReport)\(/gm)) {
                const name = match[1], start = match.index;
                const next = [...source.slice(start + match[0].length).matchAll(/\n(?:async function |exports\.)/g)][0];
                const code = source.slice(start, next ? start + match[0].length + next.index : source.length);
                const names = code.slice(code.indexOf("(") + 1, code.indexOf(")")).split(",").map((v) => v.trim().split(/\s*=/)[0]).filter(Boolean);
                const urls = [], saved = [];
                function Report(data) { Object.assign(this, data); this.save = async () => saved.push(data); }
                Report.create = async (data) => { saved.push(data); return data; };
                const context = { getProfile: async () => account(), reportsSchema: Report, moment, cron_logs() {}, getAxiosErrorMessage: (e) => e.message,
                    adsReportRouter: router, setTimeout() { throw new Error("Unexpected report wait"); },
                    amazonAxios: async (options) => {
                        urls.push(options.url);
                        return { status: 200, data: options.method.toUpperCase() === "POST"
                            ? { reportId: "amazon-report", status: "PENDING", startDate: START, endDate: END, configuration: options.data.configuration }
                            : { status: "PENDING" } };
                    } };
                const fn = vm.runInNewContext(`${code}\n${name}`, context);
                const args = (phase) => names.map((key) => ({ profileId: 7, configId: "cfg", startDate: START, endDate: END, timezone: "UTC", currencyCode: "USD",
                    recurring: false, forceRefresh: false, requestedAfter: null, checkConfigAds: credentials, historicalPhase: phase })[key]);
                assert.equal(await fn(...args({ phase: "submit", creationLocked: true })), "PENDING");
                assert.equal(await fn(...args({ phase: "poll", report: { ...saved[0], _id: "row" } })), "PENDING");
                assert.deepEqual(urls, ["https://ads.test/reporting/reports", "https://ads.test/reporting/reports/amazon-report"], `${controller}/${name}`);
                assert.equal(saved.length, 1);
                assert.ok(!("adsReportingApi" in saved[0]) && !("adsReportingFlow" in saved[0]), `${controller}/${name} record unchanged`);
                writers++;
            }
        }
    });
    assert.equal(writers, 16);
});

test("v3 pollers skip v1 jobs: a v1 record is retrieved through v1 only, even with the setting empty", async () => {
    const calls = [];
    const request = async (options) => { calls.push(options); return multi(v1Report("PROCESSING")); };
    const record = { _id: "row", reportId: "v1-rep", adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" };
    await withEnv(undefined, async () => {
        const polled = await router.retrieveReport(route({ record, request }), v3Never);
        assert.deepEqual(polled, { status: 200, data: { reportId: "v1-rep", status: "PROCESSING" } });
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "https://ads.test/adsApi/v1/retrieve/reports");
    assert.deepEqual(calls[0].data, { reportIds: ["v1-rep"] });
    assert.equal(calls[0].headers["Amazon-Ads-ClientId"], "client-1");
    assert.equal(calls[0].headers["Amazon-Advertising-API-Scope"], undefined, "the v1 report operations take no scope header");
    assert.deepEqual(calls[0].meta, { configId: "cfg", profileId: 7, tokenKey: "adsAccessToken" });
    await assert.rejects(router.retrieveReport(route({ flowId: "sp-campaigns", record, request }), v3Never), /created for sd-adgroups, not sp-campaigns/);
});

test("v1 statuses: waiting states pass through, FAILED keeps its reason, unknown states fail, COMPLETED hands over a v1 download", async () => {
    const record = { reportId: "v1-rep", adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" };
    const poll = (report) => router.retrieveReport(route({ record, request: async () => multi(report) }), v3Never);
    assert.equal((await poll(v1Report("PENDING"))).data.status, "PENDING");
    assert.equal((await poll(v1Report("PROCESSING"))).data.status, "PROCESSING");
    const failed = await poll(v1Report("FAILED", { failureCode: "INTERNAL_ERROR", failureReason: "boom" }));
    assert.deepEqual([failed.data.status, failed.data.failureReason, failed.data.url], ["FAILED", "INTERNAL_ERROR: boom", undefined]);
    const deleted = await poll(v1Report("DELETED"));
    assert.equal(deleted.data.status, "FAILED", "a status outside the spec's ReportStatus enum is never waited on");
    const done = await poll(v1Report("COMPLETED", { completedReportParts: [{ url: "https://dl/1", urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] }));
    assert.equal(done.data.status, "COMPLETED");
    assert.ok(downloadSourceOf(done.data.url), "the url is a v1 download source");
    assert.equal(String(done.data.url), "adsApi/v1 report v1-rep");
});

test("create goes to v1 only when the flow is enabled and fully mapped; the record is stamped v1 with its flow", async () => {
    fixture.applyFixtureMapping(["sd-adgroups"]);
    try {
        const calls = [];
        const request = async (options) => { calls.push(options); return multi(v1Report("PENDING")); };
        const created = await router.createReport(route({ request, env: { ADS_REPORTING_V1_FLOWS: "sd-adgroups" } }), v3Never);
        assert.equal(calls[0].url, "https://ads.test/adsApi/v1/create/reports");
        assert.deepEqual(calls[0].data, { accessRequestedAccounts: [{ advertiserAccountId: "ADV-1" }],
            reports: [{ format: "GZIP_JSON", periods: [{ datePeriod: { startDate: START, endDate: END } }],
                query: { fields: sdFields(), filter: { on: { field: "fixture.adProduct", comparisonOperator: "EQUALS", not: false, values: ["SPONSORED_DISPLAY"] } } } }] });
        assert.deepEqual(created.data, { reportId: "v1-rep", status: "PENDING", startDate: START, endDate: END,
            configuration: { adProduct: "SPONSORED_DISPLAY", reportTypeId: "sdAdGroup" } });
        assert.deepEqual(router.recordFields(created), { adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" });
        assert.deepEqual(router.recordFields({ data: {} }, { adsReportingApi: "v1" }), { adsReportingApi: "v3" }, "a v3 request replacing a v1 one re-stamps the record");

        // Same mapping, not enabled, or enabled for another flow: v3.
        for (const env of [{}, { ADS_REPORTING_V1_FLOWS: "sd-campaigns" }]) {
            const response = { data: { reportId: "v3" } };
            assert.equal(await router.createReport(route({ request: v1Never, env }), async () => response), response);
        }
        // The profile has no account ID for the resolved field: refused before any call.
        await assert.rejects(router.createReport(route({ account: account({ advertiserId: undefined }), request: v1Never, env: { ADS_REPORTING_V1_FLOWS: "sd-adgroups" } }), v3Never),
            /has no advertiserId/);
    } finally {
        fixture.restore();
    }
});

test("enablement is refused while any requirement or field is unresolved or unsourced (code-enforced, not only documented)", async () => {
    const sd = defs.FLOWS.find((f) => f.id === "sd-adgroups");
    try {
        for (const requirement of Object.keys(defs.V1_REQUIREMENTS)) {
            fixture.applyFixtureMapping(["sd-adgroups"], { skip: [`requirement:${requirement}`] });
            const { ready, missing } = defs.readyForV1(sd, "seller");
            assert.equal(ready, false, requirement);
            assert.ok(missing.includes(`requirement:${requirement}`), requirement);
            assert.equal(defs.reportingProviderFor("sd-adgroups", "seller", { ADS_REPORTING_V1_FLOWS: "sd-adgroups" }).provider, "v3");
            assert.throws(() => defs.v1ReportPlan(sd, "seller"), /not ready for reporting v1/);
            assert.equal(await router.createReport(route({ request: v1Never, env: { ADS_REPORTING_V1_FLOWS: "sd-adgroups" } }), async () => "v3"), "v3");
            fixture.restore();
        }
        fixture.applyFixtureMapping(["sd-adgroups"]);
        assert.equal(defs.readyForV1(sd, "seller").ready, true);
        const entry = defs.V1_FLOW_FIELDS["sd-adgroups"].impressions;
        // A name seen only in Amazon's sample collection is a candidate, not a source.
        entry.source = "https://github.com/amzn/ads-advanced-tools-docs/blob/main/postman/Amazon_Ads_Unified_API.postman_collection.json";
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"]);
        entry.source = "spec:AmazonAdsAPIALLMerged_prod_3p.json#/components/schemas/Report";
        assert.equal(defs.readyForV1(sd, "seller").ready, true, "a spec reference is a documented source");
        entry.field = "impressions";
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "not a v1 field name");
        entry.field = "fixture.impressions";
        // Several sources: every one must be documented.
        entry.source = [fixture.FIXTURE_SOURCE, "https://github.com/amzn/ads-advanced-tools-docs"];
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "one undocumented source in a list");
        entry.source = [];
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "an empty source list");
        entry.source = [fixture.FIXTURE_SOURCE, "spec:AmazonAdsAPIALLMerged_prod_3p.json#/components/schemas/Report"];
        assert.equal(defs.readyForV1(sd, "seller").ready, true);
        // An entry is claimed only for the ad products it was checked for.
        entry.adProducts = ["SPONSORED_PRODUCTS"];
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "checked for another ad product");
        delete entry.adProducts;
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "no ad product stated");
        entry.adProducts = ["SPONSORED_DISPLAY"];
        // Companion fields ("Required fields") must be v1 field names.
        entry.requires = ["budgetCurrency"];
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "a companion that is not a v1 field name");
        entry.requires = "budgetCurrency.value";
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["impressions"], "companions must be a list");
        entry.requires = ["budgetCurrency.value"];
        assert.equal(defs.readyForV1(sd, "seller").ready, true);
        assert.ok(defs.v1ReportPlan(sd, "seller").fields.includes("budgetCurrency.value"), "a companion is requested with the report");
        // Attribution: SD's unsuffixed sales is 14d in this fixture, so a 7d field does not map it.
        defs.V1_FLOW_FIELDS["sd-adgroups"].sales.attributionWindow = { seller: "7d", vendor: "7d" };
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["sales"]);
        defs.V1_FLOW_FIELDS["sd-adgroups"].sales.attributionWindow = "14d";
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["sales"], "the window is stated per account type");
        defs.V1_FLOW_FIELDS["sd-adgroups"].sales.attributionWindow = { vendor: "14d" };
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["sales"], "a vendor window says nothing about sellers");
        delete defs.V1_FLOW_FIELDS["sd-adgroups"].sales.attributionWindow;
        assert.deepEqual(defs.readyForV1(sd, "seller").missing, ["sales"], "an attributed column needs a stated window");
        defs.V1_FLOW_FIELDS["sd-adgroups"].sales.attributionWindow = { seller: "14d" };
        // The resolved ad product filter must select exactly this flow's product.
        const filter = defs.V1_RESOLVED["sd-adgroups:adProduct"].value.filter;
        for (const [change, undo] of [
            [() => { filter.on.values = ["SPONSORED_PRODUCTS"]; }, () => { filter.on.values = ["SPONSORED_DISPLAY"]; }],
            [() => { filter.on.values = ["SPONSORED_DISPLAY", "SPONSORED_BRANDS"]; }, () => { filter.on.values = ["SPONSORED_DISPLAY"]; }],
            [() => { filter.on.not = true; }, () => { filter.on.not = false; }],
            [() => { filter.on.comparisonOperator = "IN"; }, () => { filter.on.comparisonOperator = "EQUALS"; }],
        ]) {
            change();
            assert.throws(() => defs.v1ReportPlan(sd, "seller"), /does not select exactly SPONSORED_DISPLAY/);
            undo();
        }
        assert.ok(defs.v1ReportPlan(sd, "seller"));
        // A resolved row check must name a v1 field (and a profile field, when it reads the profile).
        const currency = defs.V1_RESOLVED["sd-adgroups:currency"];
        for (const value of [{ currencyOfView: null, rowField: "budgetCurrency" }, { currencyOfView: null, profileField: "currencyCode" },
            { currencyOfView: null, rowField: "budgetCurrency.value", profileField: 3 }]) {
            currency.value = value;
            assert.throws(() => defs.v1ReportPlan(sd, "seller"), /resolved row check has no valid field\/profileField/, JSON.stringify(value));
        }
        currency.value = { currencyOfView: null, rowField: "budgetCurrency.value", profileField: "currencyCode" };
        assert.deepEqual(defs.v1ReportPlan(sd, "seller").rowChecks, [{ field: "budgetCurrency.value", profileField: "currencyCode" }]);
    } finally {
        fixture.restore();
    }
    assert.ok(!defs.requirementsFor(defs.FLOWS.find((f) => f.id === "sp-campaigns"), "seller").includes("v3Attribution"), "SP columns carry their window in the name");
    assert.ok(defs.requirementsFor(defs.FLOWS.find((f) => f.id === "sb-campaigns"), "seller").includes("v3Attribution"));
    // This checkout: no flow is mapped for both account types; sp-campaigns is the only flow with documented entries.
    for (const status of defs.flowStatus({ ADS_REPORTING_V1_FLOWS: defs.FLOWS.map((f) => f.id).join(",") })) {
        assert.equal(status.mapped, false, status.id);
        if (status.id === "sp-campaigns") {
            assert.deepEqual(status.unmapped, ["campaignStatus"]);
            assert.deepEqual(status.requirements, ["account", "dayBoundary"]);
        } else {
            assert.ok(status.requirements.length >= 5, status.id);
        }
    }
});

test("a completed v1 report becomes the v3-shaped importer file, with exact int64 IDs and only mapped columns", async () => {
    fixture.applyFixtureMapping(["sd-adgroups"]);
    try {
        const parts = {
            "https://dl/1": gz(rowsText([sdRow("{{id:9007199254740993}}", "{{id:12345}}", "2026-11-01", { "fixture.unmapped": "dropped" })])),
            "https://dl/2": gz(rowsText([sdRow("9007199254740992", 12346, "2026-11-02")])),
        };
        const http = async ({ url }) => ({ data: parts[url] });
        const report = v1Report("COMPLETED", { completedReportParts: Object.keys(parts).map((url) => ({ url, urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 })) });
        const record = { reportId: "v1-rep", adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" };
        const polled = await router.retrieveReport(route({ record, http, request: async () => multi(report) }), v3Never);
        const text = await readSource(polled.data.url);
        assert.match(text, /"campaignId":9007199254740993,"adGroupId":12345,/);
        assert.match(text, /"campaignId":9007199254740992,"adGroupId":12346,/);
        const rows = v1.parseReportJson(text);
        assert.deepEqual(rows.map((r) => r.campaignId), ["9007199254740993", "9007199254740992"], "adjacent IDs past 2^53 stay distinct");
        assert.deepEqual(Object.keys(rows[0]), defs.consumedColumns(defs.FLOWS.find((f) => f.id === "sd-adgroups"), "seller"));
        assert.deepEqual(rows[1], { campaignId: "9007199254740992", adGroupId: 12346, adGroupName: "AG", impressions: 10, clicks: 2, cost: 1.5, sales: 3, purchases: 1, date: "2026-11-02" });
    } finally {
        fixture.restore();
    }
});

test("incomplete or inconsistent v1 reports are never imported", async () => {
    fixture.applyFixtureMapping(["sd-adgroups"]);
    try {
        const record = { reportId: "v1-rep", adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" };
        const part = (url) => ({ url, urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 });
        const sourceFor = async (report, files = {}) => (await router.retrieveReport(route({ record, http: async ({ url }) => {
            if (!files[url]) throw httpError(500);
            return { data: files[url] };
        }, request: async () => multi(report) }), v3Never)).data.url;
        const refuses = async (report, files, pattern) => {
            let consumed = false;
            await assert.rejects(withDownloadedReportFile(await sourceFor(report, files), v3Never, async () => { consumed = true; }), pattern);
            assert.equal(consumed, false, `nothing consumed for ${pattern}`);
        };
        const good = gz(rowsText([sdRow(1, 2)]));
        await refuses(v1Report("COMPLETED", { completedReportParts: [] }), {}, /Completed report has no parts/);
        await refuses(v1Report("COMPLETED", { completedReportParts: null }), {}, /Completed report has no parts/);
        await refuses(v1Report("COMPLETED", { completedReportParts: [{ urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] }), {}, /part 1 has no URL/);
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1"), part("https://dl/2")] }),
            { "https://dl/1": good, "https://dl/2": good.subarray(0, good.length - 6) }, /part 2 failed: .*unexpected end of file/i);
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1"), part("https://dl/2")] }),
            { "https://dl/1": good }, /part 2 failed: HTTP 500/);
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] }),
            { "https://dl/1": gz(rowsText([sdRow(1, 2)]).slice(0, -1)) }, /JSON|Unexpected end/);
        const missingMetric = sdRow(1, 2);
        delete missingMetric["fixture.impressions"];
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] }), { "https://dl/1": gz(rowsText([missingMetric])) },
            /Row 0 has no fixture\.impressions/);
        for (const bad of [null, "", "n/a", true]) {
            await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] }), { "https://dl/1": gz(rowsText([sdRow(1, 2, "2026-11-01", { sales: bad })])) },
                /Row 0: sales is missing or not a number/);
        }
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] }), { "https://dl/1": gz(rowsText([sdRow("12a", 2)])) },
            /campaignId is not an integer ID/);
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] }), { "https://dl/1": gz(rowsText([sdRow("0123", 2)])) },
            /campaignId is not an integer ID/);
        await refuses(v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] }), { "https://dl/1": gz(rowsText([sdRow(1, 2, "11/01/2026")])) },
            /date is not YYYY-MM-DD/);
        await refuses(v1Report("COMPLETED", { query: { fields: sdFields().slice(1) }, completedReportParts: [part("https://dl/1")] }), { "https://dl/1": good },
            /was not created with fixture\.campaignId/);
        await refuses(v1Report("COMPLETED", { format: "CSV", completedReportParts: [part("https://dl/1")] }), { "https://dl/1": good }, /is CSV, not GZIP_JSON/);
        for (const code of ["DATE_LIMITED", "NO_PERMISSION"]) {
            await refuses(v1Report("COMPLETED", { warnings: [{ field: "fixture.sales", warningCodes: [code] }], completedReportParts: [part("https://dl/1")] }),
                { "https://dl/1": good }, new RegExp(`incomplete fields: fixture\\.sales \\(${code}\\)`));
        }
        // A deprecation notice, or a warning on a field the importer does not read, does not block the import.
        const warned = v1Report("COMPLETED", { warnings: [{ field: "fixture.clicks", warningCodes: ["PENDING_DEPRECATION"] }, { field: "metric.other", warningCodes: ["NO_PERMISSION"] }],
            completedReportParts: [part("https://dl/1")] });
        assert.match(await readSource(await sourceFor(warned, { "https://dl/1": good })), /^\[\{"campaignId":1,/);
        // Once the mapping is withdrawn, a completed v1 report is not imported with a partial map.
        const completed = v1Report("COMPLETED", { completedReportParts: [part("https://dl/1")] });
        const source = await sourceFor(completed, { "https://dl/1": good });
        delete defs.V1_RESOLVED["sd-adgroups:grain"];
        await assert.rejects(withDownloadedReportFile(source, v3Never, async () => {}), /not ready for reporting v1: requirement:grain/);
    } finally {
        fixture.restore();
    }
});

test("an expired part URL is refreshed once through v1 retrieve", async () => {
    fixture.applyFixtureMapping(["sd-adgroups"]);
    try {
        const record = { reportId: "v1-rep", adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" };
        const stale = v1Report("COMPLETED", { completedReportParts: [{ url: "https://dl/old", urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] });
        const fresh = v1Report("COMPLETED", { completedReportParts: [{ url: "https://dl/new", urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] });
        const answers = [stale, fresh];
        const requests = [];
        const http = async ({ url }) => { if (url === "https://dl/old") throw httpError(403); return { data: gz(rowsText([sdRow(1, 2)])) }; };
        const polled = await router.retrieveReport(route({ record, http, request: async (o) => { requests.push(o.url); return multi(answers.shift()); } }), v3Never);
        assert.match(await readSource(polled.data.url), /^\[\{"campaignId":1,/);
        assert.deepEqual(requests, ["https://ads.test/adsApi/v1/retrieve/reports", "https://ads.test/adsApi/v1/retrieve/reports"]);
    } finally {
        fixture.restore();
    }
});

test("retry: v1 throttling and server errors carry their status to the writers' retry; a 207 rejection does not", async () => {
    const { retryWithBackoff } = require("../../api-server/helper/retryHelper");
    fixture.applyFixtureMapping(["sd-adgroups"]);
    try {
        const env = { ADS_REPORTING_V1_FLOWS: "sd-adgroups" };
        const answers = [httpError(429), httpError(503), multi(v1Report("PENDING"))];
        let calls = 0;
        const request = async () => { calls++; const a = answers.shift(); if (a instanceof Error) throw a; return a; };
        const created = await retryWithBackoff(() => router.createReport(route({ request, env }), v3Never), 3, 1);
        assert.equal(created.data.reportId, "v1-rep");
        assert.equal(calls, 3);
        let rejectedCalls = 0;
        const rejected = async () => { rejectedCalls++; return { status: 207, data: { error: [{ index: 0, errors: [{ code: "BAD_REQUEST", message: "bad field" }] }] } }; };
        await assert.rejects(retryWithBackoff(() => router.createReport(route({ request: rejected, env }), v3Never), 3, 1), /BAD_REQUEST: bad field/);
        assert.equal(rejectedCalls, 1);
    } finally {
        fixture.restore();
    }
});

test("an enabled flow runs create, record, poll and import through v1 in the real writer (adGroups SD)", async () => {
    fixture.applyFixtureMapping(["sd-adgroups"]);
    const source = fs.readFileSync(require.resolve("../../api-server/controllers/adGroups.controller"), "utf8");
    const start = source.indexOf("async function sdGenerateReport(");
    const next = source.slice(start + 1).search(/\n(?:async function |exports\.)/);
    const code = source.slice(start, next > -1 ? start + 1 + next : source.length);
    const requests = [], saved = [], staged = [];
    const context = { getProfile: async () => account(), moment, cron_logs() {}, getAxiosErrorMessage: (e) => e.message, adsReportRouter: router,
        reportsSchema: { create: async (data) => { saved.push(data); return data; } },
        processStagedReportBatches: async () => {},
        downloadFile: v3Never,
        stageDownloadedAdsReport: async (input) => { staged.push(input); return "STAGED"; },
        amazonAxios: async (options) => {
            requests.push(options.url);
            if (options.url.endsWith("/adsApi/v1/create/reports")) return multi(v1Report("PENDING"));
            if (options.url.endsWith("/adsApi/v1/retrieve/reports")) {
                return multi(v1Report("COMPLETED", { completedReportParts: [{ url: "https://dl/1", urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] }));
            }
            throw new Error(`unexpected request ${options.url}`);
        } };
    try {
        await withEnv("sd-adgroups", async () => {
            const fn = vm.runInNewContext(`${code}\nsdGenerateReport`, context);
            assert.equal(await fn(7, "cfg", START, END, credentials, "UTC", false, { phase: "submit", creationLocked: true }), "PENDING");
            assert.equal(saved.length, 1);
            assert.equal(saved[0].adsReportingApi, "v1");
            assert.equal(saved[0].adsReportingFlow, "sd-adgroups");
            assert.equal(saved[0].reportId, "v1-rep");
            assert.equal(saved[0].reportTypeId, "sdAdGroup");
            // A poll after the switch is emptied still drains the v1 report through v1.
            process.env.ADS_REPORTING_V1_FLOWS = "";
            const polled = await fn(7, "cfg", START, END, credentials, "UTC", false, { phase: "poll", report: { ...saved[0], _id: "row" } });
            assert.equal(polled, "STAGED");
        });
        assert.equal(staged.length, 1);
        assert.equal(staged[0].report.adsReportingApi, "v1");
        assert.equal(router.importMismatch(staged[0].report, staged[0].url), null);
        // The writer's v3 downloader is not the one used: the url is a v1 download source (its file is tested above).
        assert.ok(downloadSourceOf(staged[0].url));
        assert.equal(staged[0].downloadFile, v3Never);
        assert.deepEqual(requests.filter((u) => /reporting\/reports/.test(u)), [], "no v3 request for an enabled v1 flow");
        assert.deepEqual(requests, ["https://ads.test/adsApi/v1/create/reports", "https://ads.test/adsApi/v1/retrieve/reports"]);
    } finally {
        fixture.restore();
    }
});

test("the importer row writer keeps exact digits and refuses anything that is not an ID or a date", () => {
    assert.equal(router.importerRowJson({ campaignId: "9007199254740993", date: "2026-11-01", x: null, y: undefined, n: 1.5 }, ["campaignId"], 0),
        '{"campaignId":9007199254740993,"date":"2026-11-01","x":null,"y":null,"n":1.5}');
    assert.equal(router.importerRowJson({ campaignId: 42 }, ["campaignId"], 0), '{"campaignId":42}');
    assert.equal(router.importerRowJson({ targetingId: null }, ["targetingId"], 0), '{"targetingId":null}', "a missing ID stays missing, as in v3 rows");
    for (const bad of [-1, 1.5, "1e3", "", 2 ** 53 + 2, "007", true, {}]) {
        assert.throws(() => router.importerRowJson({ campaignId: bad }, ["campaignId"], 3), /Row 3: campaignId is not an integer ID/, String(bad));
    }
});
