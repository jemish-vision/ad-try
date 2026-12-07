const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { checkAmsV2Health } = require("../../monitoring/checks/amsV2Health");
const { checkV2Queues } = require("../../ams-v2/sqsMonitor.cjs");
const { planRetirement } = require("../../ams-v2/retireV1.cjs");

const NOW = new Date("2026-12-01T12:00:00Z");
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60000);

// ---------------------------------------------------------------- monitoring check

function fakeDb(data = {}) {
    const matches = (doc, filter) => Object.entries(filter).every(([k, v]) => {
        if (k === "$or") return v.some((f) => matches(doc, f));
        if (v && typeof v === "object" && !(v instanceof Date)) {
            if ("$in" in v) return v.$in.includes(doc[k]);
            if ("$nin" in v) return !v.$nin.includes(doc[k] ?? null);
            if ("$gte" in v) return doc[k] >= v.$gte;
            if ("$lt" in v) return doc[k] !== undefined && doc[k] !== null && doc[k] < v.$lt;
        }
        return doc[k] === v;
    });
    return {
        collection: (name) => ({
            countDocuments: async (filter) => (data[name] || []).filter((d) => matches(d, filter)).length,
            findOne: async (filter, { sort } = {}) => {
                const [[field]] = Object.entries(sort || { _id: 1 });
                return (data[name] || []).filter((d) => matches(d, filter)).sort((a, b) => a[field] - b[field])[0] || null;
            },
        }),
    };
}

test("the V2 health check is OK when V2 is off and when the pipeline is current", async () => {
    assert.equal((await checkAmsV2Health({ db: fakeDb(), enabled: false, now: NOW })).status, "OK");
    const healthy = await checkAmsV2Health({
        db: fakeDb({
            amsv2filetasks: [{ state: "PENDING", createdAt: minutesAgo(10) }, { state: "DONE", createdAt: minutesAgo(900) }],
            amsv2accountmappings: [{ status: "ACTIVE", v2Allowed: true, lastManagementPollAt: minutesAgo(30), lastManagementPollError: null }],
        }),
        enabled: true,
        now: NOW,
    });
    assert.equal(healthy.status, "OK", healthy.summary);
    assert.equal(healthy.name, "ams_v2");
});

test("the V2 health check warns on quarantine, rejections, stalled rebuilds, unknown subscriptions and polling, and is critical on stuck files", async () => {
    const result = await checkAmsV2Health({
        db: fakeDb({
            amsv2filetasks: [{ state: "PROCESSING", createdAt: minutesAgo(7 * 60) }, { state: "QUARANTINED", createdAt: minutesAgo(5) }],
            amsv2notifications: [{ state: "REJECTED", receivedAt: minutesAgo(60) }],
            amsv2publications: [{ dirty: true, factsChangedAt: minutesAgo(180) }, { reportsPending: true, updatedAt: minutesAgo(45) }, { reportsPending: true, updatedAt: minutesAgo(2), reportsError: "1 V2 row(s) cannot be written" }],
            amsv2subscriptions: [{ isCurrent: true, localState: "CREATE_UNKNOWN" }],
            amsv2accountmappings: [{ status: "ACTIVE", v2Allowed: true, lastManagementPollAt: minutesAgo(600), lastManagementPollError: null }],
        }),
        enabled: true,
        now: NOW,
    });
    assert.equal(result.status, "CRITICAL");
    for (const text of ["file work waiting", "quarantined", "rejected notification", "report rebuild waiting", "unknown state", "polling"]) {
        assert.match(result.summary, new RegExp(text));
    }
    assert.equal(result.details.pendingReportUpdates, 1, "only updates owed for more than 30 min count");
    assert.equal(result.details.failedReportUpdates, 1, "a recorded failure warns at once");
});

test("the pre-live and daily runners include the V2 check only when V2 is on", () => {
    for (const file of ["runPreLive.js", "runDaily.js"]) {
        const source = fs.readFileSync(path.resolve(__dirname, "../../monitoring", file), "utf8");
        assert.match(source, /if \(process\.env\.AMS_V2_ENABLED === "true"\) results\.push\(await checkAmsV2Health/);
    }
});

// ---------------------------------------------------------------- SQS monitor

test("the SQS monitor alerts on a V2 backlog and on anything in a V2 dead-letter queue", async () => {
    const sizes = { q: [12000, 0, 0], d: [3, 0, 0], q2: [5, 1, 0], d2: [0, 0, 0] };
    const realms = [
        { realm: "EU", queueUrl: "q", dlqUrl: "d" },
        { realm: "NA", queueUrl: "q2", dlqUrl: "d2" },
    ];
    const sqs = { send: async (cmd) => { const [a, b, c] = sizes[cmd.input.QueueUrl]; return { Attributes: { ApproximateNumberOfMessages: a, ApproximateNumberOfMessagesNotVisible: b, ApproximateNumberOfMessagesDelayed: c } }; } };
    const alerts = [];
    const report = await checkV2Queues({ config: { realms }, sqsFor: () => sqs, alert: async (a) => alerts.push(a.queueName) });
    assert.deepEqual(alerts, ["EU AMS V2 queue", "EU AMS V2 dead-letter queue"]);
    assert.deepEqual(report.map((r) => r.alerted), [["backlog", "dead-letter"], []]);
});

test("the scheduled SQS monitor checks V2 only when V2 is on, separately from V1", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/controllers/campaign.controller.js"), "utf8");
    const monitor = source.slice(source.indexOf("exports.cronMonitorSQSMessageCount ="));
    assert.match(monitor.slice(0, 4000), /if \(process\.env\.AMS_V2_ENABLED === "true"\) \{\s+try \{[\s\S]*checkV2Queues/);
});

// ---------------------------------------------------------------- account cleanup

test("account cleanup removes every per-customer V2 store and reports shared subscriptions", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../api-server/services/accountDataCleanup.service.js"), "utf8");
    for (const name of ["amsV2Fact", "amsV2FactConflict", "amsV2Generation", "amsV2ReportRow", "amsV2Publication", "amsV2SourceOwnership", "amsV2ManagementObservation", "amsV2V1ShadowHourly", "amsV2AccountMapping"]) {
        assert.match(source, new RegExp(`require\\("\\.\\./models/${name}\\.model"\\)`), name);
    }
    assert.match(source, /amsV2Subscription\.model"\)\s*\.find\(\{ grantConfigId: configId, isCurrent: true \}\)/);
    assert.doesNotMatch(source, /amsV2Subscription\.model"\)\.deleteMany/);
});

// ---------------------------------------------------------------- V1 retirement

const sub = (dataset) => ({ dataset, status: "ACTIVE", subscriptionId: `sub-${dataset}` });
const own = (adProduct, metricContract, source) => ({ adProduct, metricContract, intervals: [{ from: new Date("2026-11-01T00:00:00Z"), to: null, source }] });

test("V1 datasets are archived only once their V2 replacement owns the data", () => {
    const subs = [sub("sp-traffic"), sub("sp-conversion"), sub("sb-traffic"), sub("budget-usage"), sub("ads-campaign-management-campaigns"),
        sub("adgroups"), sub("ads-campaign-management-targets")];
    const partial = planRetirement([own("SP", "performance", "V2")], subs, NOW);
    assert.deepEqual(partial.archivable.map((s) => s.dataset), ["sp-traffic", "sp-conversion"]);
    assert.deepEqual(partial.blocked.map((b) => b.dataset), ["sb-traffic", "budget-usage", "ads-campaign-management-campaigns", "adgroups", "ads-campaign-management-targets"]);
    assert.match(partial.blocked[1].reason, /budget polling.*full V1 event coverage/);

    const all = planRetirement([
        own("SP", "performance", "V2"), own("SB", "performance", "V2"),
        own("SP", "management", "V2"), own("SB", "management", "V2"), own("SD", "management", "V2"),
    ], subs, NOW);
    assert.deepEqual(all.archivable.map((s) => s.dataset), ["sp-traffic", "sp-conversion", "sb-traffic"]);
    assert.deepEqual(all.blocked.map((b) => b.dataset), ["budget-usage", "ads-campaign-management-campaigns", "adgroups", "ads-campaign-management-targets"],
        "budget usage, campaign, ad group and target feeds are never archived on ownership alone: V2 polling does not replace them");
    assert.ok(all.blocked.every((b) => /no V2 replacement yet/.test(b.reason)));
});

test("a rollback to V1 makes the dataset not archivable again", () => {
    const rolledBack = { adProduct: "SP", metricContract: "performance", intervals: [
        { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-20T00:00:00Z"), source: "V2" },
        { from: new Date("2026-11-20T00:00:00Z"), to: null, source: "V1" },
    ] };
    assert.equal(planRetirement([rolledBack], [sub("sp-traffic")], NOW).archivable.length, 0);
});

test("retirement requires the Amazon subscription ID even after V2 owns performance", () => {
    const plan = planRetirement([own("SP", "performance", "V2")],
        [{ ...sub("sp-traffic"), subscriptionId: null }], NOW);
    assert.equal(plan.archivable.length, 0);
    assert.match(plan.blocked[0].reason, /missing Amazon subscription ID/);
});

test("retirement preserves V1 throughout the rollback window, including a backdated cutover", () => {
    const subscription = sub("sp-traffic");
    const ownership = own("SP", "performance", "V2");
    for (const recent of [
        { ...ownership, updatedAt: new Date("2026-12-01T09:00:00Z") },
        { ...ownership, intervals: [{ from: new Date("2026-11-30T09:00:00Z"), to: null, source: "V2" }] },
    ]) {
        const plan = planRetirement([recent], [subscription], NOW);
        assert.deepEqual(plan.archivable, []);
        assert.match(plan.blocked[0].reason, /14 days/);
    }
    assert.deepEqual(planRetirement([ownership], [subscription], NOW).archivable, [subscription]);
});
