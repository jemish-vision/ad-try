/**
 * AMS V2 status (read-only): settings, queues and dead-letter queues, inbox, facts, generations,
 * account mappings, subscriptions and the V1/V2 switch.
 *
 * Usage:
 *   node scripts/ams-v2-status.js [--no-aws]
 * Exit code 0 = healthy, 1 = something needs attention (listed as ATTENTION lines).
 */

require("dotenv").config();
const { SQSClient, GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");
const db = require("../ams-v2/db.cjs");
const { loadAmsV2Config, awsClientOptions, describeAmsV2Config } = require("../ams-v2/config.cjs");
const { flag, run } = require("../ams-v2/cli.cjs");

let attention = 0;
const ok = (message) => console.log(`  ok         ${message}`);
const warn = (message) => { attention += 1; console.log(`  ATTENTION  ${message}`); };
const age = (date) => (date ? `${Math.round((Date.now() - new Date(date).getTime()) / 60000)} min ago` : "never");

run(async () => {
    const config = loadAmsV2Config({ requireComplete: true });
    console.log(`Settings\n  ${describeAmsV2Config(config)}`);
    if (!config.enabled) console.log("  (AMS_V2_ENABLED=false: the V2 worker does nothing)");

    if (!flag("no-aws")) {
        console.log("\nQueues");
        for (const realm of config.realms) {
            const sqs = new SQSClient(awsClientOptions(config, realm));
            try {
                const attr = async (url) => (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"] }))).Attributes;
                const queue = await attr(realm.queueUrl);
                const dlq = await attr(realm.dlqUrl);
                ok(`[${realm.realm}] queue: ${queue.ApproximateNumberOfMessages} waiting, ${queue.ApproximateNumberOfMessagesNotVisible} in flight`);
                if (Number(dlq.ApproximateNumberOfMessages) > 0) warn(`[${realm.realm}] dead-letter queue holds ${dlq.ApproximateNumberOfMessages} message(s)`);
                else ok(`[${realm.realm}] dead-letter queue empty`);
            } catch (error) {
                warn(`[${realm.realm}] cannot read queue attributes: ${error.message}`);
            } finally {
                sqs.destroy();
            }
        }
    }

    await db.connect();
    try {
        const m = require("../ams-v2/models.cjs");
        const countBy = async (model, field) => Object.fromEntries((await model.aggregate([{ $group: { _id: `$${field}`, n: { $sum: 1 } } }])).map((r) => [r._id, r.n]));

        console.log("\nInbox");
        const notes = await countBy(m.amsV2Notification, "state");
        ok(`notifications: ${JSON.stringify(notes)}`);
        if (notes.REJECTED) warn(`${notes.REJECTED} notification(s) REJECTED (no usable file); see amsv2notifications.rejectReason`);
        const tasks = await countBy(m.amsV2FileTask, "state");
        ok(`file tasks: ${JSON.stringify(tasks)}`);
        const oldest = await m.amsV2FileTask.findOne({ state: { $in: ["PENDING", "PROCESSING"] } }).sort({ createdAt: 1 }).lean();
        if (oldest) ok(`oldest unfinished file task: created ${age(oldest.createdAt)}`);
        if (tasks.QUARANTINED) {
            warn(`${tasks.QUARANTINED} file task(s) QUARANTINED:`);
            const samples = await m.amsV2FileTask.find({ state: "QUARANTINED" }).sort({ updatedAt: -1 }).limit(3).lean();
            samples.forEach((t) => console.log(`             ${t.taskKey}\n             ${String(t.lastError).slice(0, 400)}`));
        }

        console.log("\nFacts and reports");
        const facts = await m.amsV2Fact.countDocuments({});
        const latest = await m.amsV2Fact.findOne({}).sort({ appliedAt: -1 }).select("appliedAt").lean();
        ok(`${facts} fact(s); last written ${age(latest?.appliedAt)}`);
        const conflicts = await m.amsV2FactConflict.countDocuments({});
        if (conflicts) warn(`${conflicts} same-version conflict(s) kept in amsv2factconflicts`);
        const dirty = await m.amsV2Publication.countDocuments({ dirty: true });
        const reportsPending = await m.amsV2Publication.countDocuments({ reportsPending: true, updatedAt: { $lt: new Date(Date.now() - 30 * 60000) } });
        const reportErrors = await m.amsV2Publication.find({ reportsPending: true, reportsError: { $nin: [null, ""] } }).limit(5).lean();
        for (const p of reportErrors) warn(`reports not updated for profile ${p.profileId} on ${p.reportDate} (retried ${p.reportsRetryAt ? `at ${new Date(p.reportsRetryAt).toISOString()}` : "next pass"}): ${p.reportsError}`);
        if (reportsPending) warn(`${reportsPending} published profile-day(s) waiting more than 30 min for the report collection update (worker log: "report update … failed")`);
        const published = await m.amsV2Publication.countDocuments({ generationId: { $ne: null } });
        ok(`${published} profile-day(s) published; ${dirty} waiting for a rebuild`);
        const building = await m.amsV2Generation.countDocuments({ state: "BUILDING" });
        if (building) ok(`${building} generation(s) building now`);

        console.log("\nAccounts and subscriptions");
        const mappings = await m.amsV2AccountMapping.find({}).lean();
        ok(`${mappings.length} account mapping(s), ${mappings.filter((x) => x.v2Allowed).length} allowed into V2`);
        for (const x of mappings.filter((y) => y.v2Allowed)) {
            const line = `${x.advertiserAccountId} -> profile ${x.profileId}: management poll ${age(x.lastManagementPollAt)}`;
            if (x.lastManagementPollError) warn(`${line}; last error: ${x.lastManagementPollError}`);
            else ok(line);
        }
        const subs = await m.amsV2Subscription.find({ isCurrent: true }).lean();
        ok(`${subs.length} current V2 subscription(s): ${JSON.stringify(subs.reduce((a, s) => ({ ...a, [s.localState]: (a[s.localState] || 0) + 1 }), {}))}`);
        for (const s of subs.filter((x) => x.localState === "CREATE_UNKNOWN")) warn(`subscription ${s._id} is CREATE_UNKNOWN: run node scripts/ams-v2-subscriptions.js reconcile --realm ${s.realm}`);
        const Config = require("../api-server/models/config.model");
        for (const s of subs) {
            if (!(await Config.exists({ _id: s.grantConfigId }))) {
                warn(`subscription ${s._id} (${s.realm} ${s.advertiserAccountId}) uses the authorization of configuration ${s.grantConfigId}, which no longer exists: archive it or re-create it under another configuration`);
            }
        }

        console.log("\nSource switch");
        const switched = await m.amsV2SourceOwnership.countDocuments({ "intervals.source": "V2" });
        if (config.mode === "shadow" && switched) warn(`${switched} profile/ad product(s) read from V2 although AMS_V2_MODE=shadow`);
        else ok(`${switched} profile/ad product(s) read from V2 (shadow mode expects 0)`);
    } finally {
        await db.disconnect();
    }
    console.log(attention ? `\n${attention} item(s) need attention.` : "\nAll healthy.");
    process.exitCode = attention ? 1 : 0;
});
