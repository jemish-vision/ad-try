const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const moment = require("moment-timezone");
const { SYNC_TASKS } = require("../../queue-service/queues/queueNames");
const errors = require("../../queue-service/contracts/errors");

function load(file, dependencies) {
    const context = { module: { exports: {} }, process, console, setInterval, clearInterval, require(name) {
        if (!Object.hasOwn(dependencies, name)) throw new Error(`Unexpected require ${name}`);
        return dependencies[name];
    } };
    vm.runInNewContext(fs.readFileSync(require.resolve(file), "utf8"), context);
    return context.module.exports;
}

test("hourly v1 submit and polls reuse the saved date window, including after disabling v1 creation", async () => {
    const history = new Map(), calls = [], runs = [];
    let enabled = true;
    const { runHourlySyncForProfile } = load("../../api-server/services/automation/hourlySync.service.js", {
        "moment-timezone": moment,
        "./profileEligibility.service": { getEligibleProfile: async () => ({ type: "seller", timezone: "Asia/Kolkata" }) },
        "../../../shared/automationMode": { isShadowModeEnabled: () => false },
        "./syncRun.service": {
            checkPrerequisiteStatus: async () => ({ ready: true }),
            claimSyncRun: async ({ jobId }) => ({ shouldExecute: true, record: { _id: jobId } }),
            markSyncRunWaiting: async () => runs.push("WAITING"),
            markSyncRunCompleted: async () => runs.push("COMPLETED"),
        },
        "../../models/synchronizeDetails.model": { findOne: () => ({ select: () => ({ lean: async () => ({ groupId: "CAMPAIGNS" }) }) }) },
        "../../../winston/cronAutomation/logger": { cron_logs() {} },
        "../../../queue-service/queues/queueNames": { SYNC_TASKS },
        "../../../queue-service/contracts/errors": errors,
        "../../controllers/campaign.controller": { cronGenerateCampaignReport: async (_weekly, _biweekly, scope) => {
            calls.push(scope);
            if (!scope.reportPhase) return "LEGACY";
            const row = history.get(scope.cronjobid);
            row.details.reportPhase = scope.reportPhase;
            const count = calls.filter(call => call.cronjobid === scope.cronjobid).length;
            row.status = count < 3 ? "PENDING" : "COMPLETED";
            return row.status;
        } },
        "../../controllers/adGroups.controller": {}, "../../controllers/targeting.controller": {},
        "../../controllers/productAds.controller": {}, "../../controllers/placement.controller": {},
        "../../controllers/searchTerm.controller": {}, "./periodicReportSync.service": {},
        "../../helper/reportingV1Definitions": { FLOWS: [{ id: "sp-campaigns", controller: "campaign.controller.js" }],
            reportingProviderFor: () => ({ provider: enabled ? "v1" : "v3" }) },
        "../../models/cronJobHistory.model": { findOneAndUpdate: ({ _id }, update) => ({ lean: async () => {
            if (!history.has(_id)) history.set(_id, { _id, ...update.$setOnInsert });
            return history.get(_id);
        } }) },
    });
    const scope = { task: SYNC_TASKS.CAMPAIGN_REPORT, configId: "config", profileId: 1, timeBlock: "20261209T17Z",
        scheduledFor: "2026-12-09T17:45:00Z", jobId: "same-sync-run" };
    const waiting = error => error instanceof errors.ReportImportPendingError && error.details.scheduledReportingV1;
    await assert.rejects(runHourlySyncForProfile(scope), waiting);
    enabled = false;
    const continuation = { ...scope, scheduledReportingV1: true };
    await assert.rejects(runHourlySyncForProfile(continuation), waiting);
    assert.equal((await runHourlySyncForProfile(continuation)).result, "COMPLETED");
    assert.deepEqual(calls.map(call => [call.reportPhase, call.startDate, call.endDate]), [
        ["submit", "2026-12-06", "2026-12-09"], ["poll", "2026-12-06", "2026-12-09"], ["poll", "2026-12-06", "2026-12-09"],
    ]);
    assert.equal(history.size, 1);
    assert.deepEqual(runs, ["WAITING", "WAITING", "COMPLETED"]);
    await assert.rejects(runHourlySyncForProfile({ ...scope, jobId: "v3-job" }), waiting);
    assert.equal(calls.at(-1).reportPhase, "submit");
    assert.equal(history.size, 2);
});

test("v3 Campaign and Ad Group jobs import six already-accepted reports without submitting replacements", async () => {
    const configId = "64b000000000000000000001", profileId = 123456789;
    const endDate = "2026-12-13";
    const groups = [
        { task: SYNC_TASKS.CAMPAIGN_REPORT, reportName: "CAMPAIGNS", startDate: "2026-12-10",
            types: ["spCampaigns", "sbCampaigns", "sdCampaigns"] },
        { task: SYNC_TASKS.ADGROUP_REPORT, reportName: "AD_GROUPS", startDate: endDate,
            types: ["spCampaigns", "sbAdGroup", "sdAdGroup"] },
    ];
    const rows = groups.flatMap(group => group.types.map((type, index) => ({
        _id: `${group.reportName}-${index}`, reportId: `accepted-${group.reportName}-${index}`,
        configId, profileId, reportName: group.reportName, reportTypeId: type,
        startDate: group.startDate, endDate, status: "PENDING",
        createdAt: new Date("2026-12-14T04:12:44Z"),
    })));
    const originalIds = rows.map(row => row.reportId);
    const history = new Map(), completed = new Set(), locks = new Set(), polls = [], submissions = [];
    let providerReady = false;
    const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
        if (key === "$or") return value.some(branch => matches(row, branch));
        if (value?.$in) return value.$in.includes(row[key]);
        if (value?.$gte) return row[key] >= value.$gte;
        return row[key] === value;
    });
    const reports = { findOne: filter => ({
        sort: () => ({ lean: async () => rows.find(row => matches(row, filter)) }),
    }) };
    const leases = {
        acquireImportLock: async key => {
            if (locks.has(key)) return null;
            locks.add(key);
            return key;
        },
        renewImportLock: async () => true,
        checkImportLock: async () => true,
        releaseImportLock: async key => locks.delete(key),
    };
    const historyModel = {
        findOneAndUpdate: ({ _id }, update) => ({ lean: async () => {
            if (!history.has(_id)) history.set(_id, { _id, ...update.$setOnInsert });
            return history.get(_id);
        } }),
        findById: id => ({ select: () => ({ lean: async () => history.get(id) }) }),
        findByIdAndUpdate: async (id, { $set }) => {
            const row = history.get(id);
            row.status = $set.status;
            row.details.reportPhase = $set["details.reportPhase"];
            row.details.reportTypeStatuses = $set["details.reportTypeStatuses"];
        },
    };
    const reportRequest = load("../../api-server/services/reportRequest.service.js", {
        "../models/report.model": reports, "./reportStaging.service": leases,
        "../../winston/utility/logger": { cron_logs() {} },
    });
    const { runHistoricalAdsReportPhase } = load("../../api-server/services/historicalAdsReportPhase.service.js", {
        "../models/report.model": reports, "../models/cronJobHistory.model": historyModel,
        "../models/profiles.model": { findOne: () => ({ lean: async () => ({ configId, profileId }) }) },
        "./reportRequest.service": reportRequest, "./reportStaging.service": leases,
        "./reportBatchWriter.service": { processStagedReportBatches: async () => {} },
        "./reportHistoryCompletion.service": { linkReportHistory: async () => {} },
    });
    const delegate = group => (_weekly, _biweekly, scope) => runHistoricalAdsReportPhase(scope, {
        group: "CAMPAIGNS", reportName: group.reportName,
        getAllowedSyncProfiles: async () => [{ configId, profileId }],
        getAccessToken: async () => ({ adsAccessToken: "fixture" }),
        types: group.types.map(reportTypeId => ({
            reportTypeId, entity: group.reportName,
            run: async (_profile, _credentials, phase) => {
                if (phase.phase === "submit") submissions.push(reportTypeId);
                assert.equal(phase.phase, "poll", "An accepted report must never be submitted again");
                const row = phase.report;
                polls.push(row.reportId);
                if (!providerReady) return "PENDING";
                phase.onProviderStatus("COMPLETED");
                row.status = "STAGED";
                return row.status;
            },
        })),
    });
    const { runHourlySyncForProfile } = load("../../api-server/services/automation/hourlySync.service.js", {
        "moment-timezone": moment,
        "./profileEligibility.service": { getEligibleProfile: async () => ({ type: "seller", timezone: "America/Los_Angeles" }) },
        "../../../shared/automationMode": { isShadowModeEnabled: () => false },
        "./syncRun.service": {
            checkPrerequisiteStatus: async () => ({ ready: true }),
            claimSyncRun: async ({ jobId }) => ({ shouldExecute: !completed.has(jobId), record: { _id: jobId } }),
            markSyncRunWaiting: async () => {},
            markSyncRunCompleted: async id => completed.add(id),
            markSyncRunFailed: async () => assert.fail("The report job should not fail"),
        },
        "../../models/synchronizeDetails.model": { findOne: () => ({ select: () => ({ lean: async () => ({ groupId: "CAMPAIGNS" }) }) }) },
        "../../../winston/cronAutomation/logger": { cron_logs() {} },
        "../../../queue-service/queues/queueNames": { SYNC_TASKS },
        "../../../queue-service/contracts/errors": errors,
        "../../controllers/campaign.controller": { cronGenerateCampaignReport: delegate(groups[0]) },
        "../../controllers/adGroups.controller": { cronGenerateAdGroupReport: delegate(groups[1]) },
        "../../controllers/targeting.controller": {}, "../../controllers/productAds.controller": {},
        "../../controllers/placement.controller": {}, "../../controllers/searchTerm.controller": {},
        "./periodicReportSync.service": {}, "../../helper/reportingV1Definitions": { FLOWS: [] },
        "../../models/cronJobHistory.model": historyModel,
    });
    const run = group => runHourlySyncForProfile({
        task: group.task, configId, profileId, jobId: group.task, timeBlock: "20261214T05Z",
        scheduledFor: "2026-12-14T05:00:00Z",
    });
    const waiting = error => error instanceof errors.ReportImportPendingError;
    for (const group of groups) await assert.rejects(run(group), waiting);
    assert.deepEqual(polls, []);
    for (const group of groups) await assert.rejects(run(group), waiting);
    assert.deepEqual([...polls].sort(), [...originalIds].sort());
    providerReady = true;
    for (const group of groups) await assert.rejects(run(group), waiting);
    assert.equal(completed.size, 0, "Amazon completion and staging are not confirmed imports");
    assert.ok(rows.every(row => row.status === "STAGED"));
    for (const row of rows) {
        row.status = "COMPLETED";
        row.completedAt = new Date("2026-12-14T05:10:00Z");
    }
    for (const group of groups) {
        assert.equal((await run(group)).result, "COMPLETED");
        assert.equal((await run(group)).skipped, true);
    }
    assert.deepEqual([...completed], groups.map(group => group.task));
    assert.deepEqual(submissions, []);
    assert.deepEqual(rows.map(row => row.reportId), originalIds);
    assert.deepEqual([...polls].sort(), [...originalIds, ...originalIds].sort());
});

test("BullMQ persists the v1 continuation marker before delaying a report job", async () => {
    const seen = [];
    const { DelayedError } = require("bullmq");
    const { createHourlySyncProcessor } = load("../../queue-service/processors/hourlySync.processor.js", {
        bullmq: { DelayedError }, "moment-timezone": moment,
        "../contracts/jobPayload": { validateJobPayload: data => data },
        "../queues/queueNames": { SYNC_TASKS }, "../contracts/errors": errors,
        "../../winston/cronAutomation/logger": { cron_logs() {} },
        "../../api-server/services/automation/hourlySync.service": { runHourlySyncForProfile: async scope => {
            seen.push(scope.scheduledReportingV1);
            if (!scope.scheduledReportingV1) throw new errors.ReportImportPendingError("waiting", { scheduledReportingV1: true });
            return { success: true };
        } },
    });
    const job = { id: "job", data: { task: SYNC_TASKS.CAMPAIGN_REPORT, configId: "config", profileId: 1, scheduledFor: new Date().toISOString() },
        async updateData(data) { assert.equal(data._scheduledReportingV1, true); seen.push("saved"); },
        async moveToDelayed(_when, token) { assert.equal(token, "token"); seen.push("delayed"); } };
    const run = createHourlySyncProcessor();
    await assert.rejects(run(job, "token"), DelayedError);
    assert.equal((await run(job, "token")).success, true);
    assert.deepEqual(seen, [undefined, "saved", "delayed", true]);
});
