"use strict";

const { randomUUID } = require("node:crypto");
const { DEFAULT_DATASET } = require("./subscriptions.cjs");
const { loadMapping } = require("./mapping.cjs");
const { sourceAt } = require("./sourceOwnership.cjs");
const { hourInstant, moveV1RowsAside } = require("./materialize.cjs");
const { AD_PRODUCTS, datesFrom, missingCoverage, inspectPublishedCoverage, switchSource } = require("./switch.cjs");

const HOUR_MS = 3_600_000;
const MAX_DATA_AGE_MS = 6 * HOUR_MS;
const LEASE_MS = 10 * 60_000;
const DATA_CHECK_MS = 30_000;
const MAX_FAILURES = 5;
const OPEN_STATES = ["WAITING_FOR_DATA", "ACTIVATING", "ROLLING_BACK"];
const BUSY = "AMS_ACTIVATION_BUSY";
const busy = () => Object.assign(new Error("An AMS V2 update is already running for this profile. Retry after it finishes."), { code: BUSY });
const freeLease = (now) => ({ $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }] });
const scopeOf = ({ configId, profileId }) => ({ configId, profileId });

/**
 * One lease shared by the worker, projection materialization and operator commands. The unique
 * profile index also serializes first-time Connect against a manual switch with no prior intent.
 */
async function withProfileActivationLease(Activation, scope, callback, { clock = () => new Date() } = {}) {
    const token = randomUUID();
    const now = clock();
    let claimed;
    try {
        claimed = await Activation.findOneAndUpdate(
            { ...scope, ...freeLease(now) },
            { $set: { leaseToken: token, leaseUntil: new Date(+now + LEASE_MS) }, $setOnInsert: { state: "CANCELLED" } },
            { upsert: true, new: true, setDefaultsOnInsert: false },
        ).lean();
    } catch (error) {
        if (error.code === 11000) throw busy();
        throw error;
    }
    if (!claimed) throw busy();
    const owned = { _id: claimed._id, leaseToken: token };
    const assertLease = async () => {
        const current = clock();
        const result = await Activation.updateOne({ ...owned, leaseUntil: { $gt: current } },
            { $set: { leaseUntil: new Date(+current + LEASE_MS) } }, { timestamps: false });
        if (result.matchedCount !== 1) throw busy();
    };
    const timer = setInterval(() => { assertLease().catch(() => {}); }, LEASE_MS / 4);
    timer.unref();
    try {
        return await callback(assertLease, owned);
    } finally {
        clearInterval(timer);
        await Activation.updateOne(owned, { $unset: { leaseToken: "", leaseUntil: "" } }, { timestamps: false });
    }
}

async function cancelActivation(Activation, scope) {
    // A manual switch owns the scope from here. Releasing its lease can't revive this intent.
    await Activation.updateOne(scope, { $set: { state: "CANCELLED", cancelledAt: new Date() }, $unset: { nextCheckAt: "" } });
}

async function requestActivation(Activation, { scope, subscription, requestedBy = null, now = new Date() }) {
    return withProfileActivationLease(Activation, scope, async (assertLease, owned) => {
        await assertLease();
        // An explicit request may initialize an operator placeholder. A repeated click must never
        // re-arm a completed, failed or manually cancelled request.
        await Activation.updateOne({ ...owned, requestedAt: null, cancelledAt: null }, { $set: {
            state: "WAITING_FOR_DATA",
            subscriptionId: subscription._id,
            advertiserAccountId: subscription.advertiserAccountId,
            realm: subscription.realm,
            requestedAt: now,
            requestedBy,
            nextCheckAt: now,
            failures: 0,
        } });
        return Activation.findOne(owned).select("state message subscriptionId").lean();
    });
}

async function findBoundary(models, scope, profile, requestedAt, now, adProducts) {
    const timezone = profile.timezone || "UTC";
    const earliest = Math.max(Math.floor(+requestedAt / HOUR_MS) * HOUR_MS, +now - MAX_DATA_AGE_MS);
    const dates = datesFrom(new Date(earliest), timezone, now);
    let first = Infinity;
    for (const reportDate of dates) {
        const pointer = await models.Publication.findOne({ ...scope, reportDate }).lean();
        if (!pointer?.generationId) continue;
        const rows = await models.ReportRow.find({
            ...scope, reportDate, generationId: pointer.generationId, grain: "HOURLY", adProduct: { $in: adProducts },
        }).select("startTime").lean();
        for (const { startTime } of rows) {
            if (!startTime) continue;
            const at = +hourInstant(reportDate, startTime, timezone);
            if (at >= earliest && at + HOUR_MS <= +now) first = Math.min(first, at);
        }
    }
    // Ownership explicitly uses whole UTC hours, including profiles with half-hour offsets.
    return Number.isFinite(first) ? new Date(Math.floor(first / HOUR_MS) * HOUR_MS) : null;
}

async function verifyConnection(models, config, job) {
    const scope = scopeOf(job);
    const realm = config.realms.find(entry => entry.realm === job.realm);
    if (!realm) return null;
    const [profile, mappings, subscription] = await Promise.all([
        models.Profile.findOne(scope).lean(),
        models.AccountMapping.find({ ...scope, status: "ACTIVE", v2Allowed: true }).lean(),
        models.Subscription.findOne({
            _id: job.subscriptionId, advertiserAccountId: job.advertiserAccountId, realm: job.realm,
            "destination.bucketArn": realm.bucketArn, "destination.queueArn": realm.queueArn,
            datasetId: DEFAULT_DATASET, isCurrent: true, localState: "ACTIVE", remoteSubscriptionId: { $type: "string" },
        }).lean(),
    ]);
    const origin = URL.canParse(profile?.amazonUrl) ? new URL(profile.amazonUrl).origin : null;
    if (!profile || origin !== realm.apiBaseUrl || mappings.length !== 1
        || mappings[0].advertiserAccountId !== job.advertiserAccountId || mappings[0].realm !== job.realm
        || !subscription?.remoteSubscriptionId || /^(ARCHIVED|DELETED|SUSPENDED)$/i.test(subscription.remoteStatus || "")) return null;
    return profile;
}

/** Finish any forward row freezes before asking the normal switch engine to roll them back. */
async function finishPendingMoves(models, scope, profile, boundary, products, now, assertLease) {
    for (const reportDate of datesFrom(boundary, profile.timezone, now)) {
        const partition = { ...scope, reportDate };
        const pending = await models.Hourly.find({ ...partition, type: { $in: products }, v1TransferPending: true })
            .select("startTime type").lean();
        const hours = new Set(pending.map(row => {
            const at = +hourInstant(reportDate, row.startTime, profile.timezone);
            return at >= +boundary ? `${row.type}|${at}` : null;
        }).filter(Boolean));
        if (!hours.size) continue;
        await assertLease();
        const ownership = { ownerOf: ({ adProduct, at }) => hours.has(`${adProduct}|${+at}`) ? "V2" : "V1" };
        await moveV1RowsAside({ models, ownership, profile }, partition);
    }
}

async function activateNext({ models, config, ownership, invalidate, clock = () => new Date(), switchReports = switchSource, sleep, log = () => {}, mappingFor = loadMapping }) {
    const { Activation } = models;
    if (!config.enabled || config.mode !== "live" || !config.autoActivateEnabled || !Activation) return null;
    const now = clock();
    const ready = { state: { $in: OPEN_STATES }, nextCheckAt: { $lte: now } };
    const candidate = await Activation.findOne({ ...ready, ...freeLease(now) }).sort({ nextCheckAt: 1 }).lean();
    if (!candidate) return null;
    const scope = scopeOf(candidate);
    try {
        return await withProfileActivationLease(Activation, scope, async (assertActivationLease, owned) => {
            const job = await Activation.findOne({ ...owned, ...ready }).lean();
            if (!job) return null;
            const update = async (set) => {
                await assertActivationLease();
                await Activation.updateOne(owned, { $set: set });
                return set.state;
            };
            const attention = message => update({ state: "NEEDS_ATTENTION", message });
            const delay = (state, failures = 0, ms = DATA_CHECK_MS) => update({ state, failures, nextCheckAt: new Date(+clock() + ms) });
            const switchContext = { models, ownership, invalidate, sleep, log, assertActivationLease };
            let { boundary, adProducts } = job;
            let started = Boolean(boundary && adProducts?.length);
            const rollback = async () => {
                const profile = await models.Profile.findOne(scope).lean();
                if (!profile) return await attention("The profile was removed during the V2 switch.");
                try {
                    await finishPendingMoves(models, scope, profile, boundary, adProducts, clock(), assertActivationLease);
                    await switchReports(switchContext, {
                        ...scope, source: "V1", boundary, adProducts, now: clock(), updatedBy: job.requestedBy,
                        note: "Automatic V2 activation failed and restored V1",
                    });
                } catch (error) {
                    if (error.code === BUSY) throw error;
                    log("warn", `AMS V2 activation rollback for profile ${scope.profileId} needs retry: ${error.message}`);
                    const failures = (job.state === "ROLLING_BACK" ? job.failures || 0 : 0) + 1;
                    if (failures >= MAX_FAILURES) return await attention("The V2 switch could not finish and automatic rollback is incomplete. Ask an administrator to resume recovery.");
                    return await delay("ROLLING_BACK", failures, DATA_CHECK_MS * 2 ** failures);
                }
                return await attention("The V2 switch could not finish. The previous V1 report source was restored.");
            };
            const startRollback = async () => {
                await update({ state: "ROLLING_BACK", failures: 0 });
                return rollback();
            };
            if (job.state === "ROLLING_BACK") return rollback();
            try {
                const profile = await verifyConnection(models, config, job);
                if (!profile) return await (started ? startRollback() : attention("The account or V2 destination changed. Ask an administrator to review the connection."));
                const mapping = mappingFor(DEFAULT_DATASET);
                if (!mapping?.confirmed) return await (started ? startRollback() : attention("The V2 dataset mapping needs administrator review."));
                if (!started) {
                    const already = await models.SourceOwnership.find({ ...scope, metricContract: "performance" }).lean();
                    // Existing manual V2 intervals keep their original boundary.
                    adProducts = AD_PRODUCTS.filter(adProduct => sourceAt(already.find(row => row.adProduct === adProduct), now) !== "V2");
                    if (!adProducts.length) return await update({ state: "ACTIVE", message: null });
                    boundary = await findBoundary(models, scope, profile, job.requestedAt, now, adProducts);
                    if (!boundary) return await delay("WAITING_FOR_DATA");
                    const dates = datesFrom(boundary, profile.timezone, now);
                    const coverage = await missingCoverage(models, scope, dates, { adProducts, boundary, timezone: profile.timezone, now });
                    if (coverage.missing.length || coverage.recent.length) return await delay("WAITING_FOR_DATA");
                    const inspected = await inspectPublishedCoverage(models, scope, dates, { adProducts, boundary, profile, mapping });
                    if (inspected.bad.length) return await attention("Amazon delivered hourly data that cannot be used for this profile. Ask an administrator to review it.");
                    if (!inspected.publishable) return await delay("WAITING_FOR_DATA");
                    // Persist the exact boundary before the first switch write. A restarted worker
                    // resumes this same operation even when some ownership writes already landed.
                    await update({ state: "ACTIVATING", boundary, adProducts });
                    started = true;
                }
                await switchReports({ ...switchContext, mapping }, {
                    ...scope, source: "V2", boundary, adProducts, now: clock(), updatedBy: job.requestedBy, requireCompleteCoverage: true,
                    note: "Automatic V2 activation after Connect",
                });
                return await update({ state: "ACTIVE", failures: 0, message: null });
            } catch (error) {
                if (error.code === BUSY) throw error;
                const failures = (job.failures || 0) + 1;
                log("warn", `AMS V2 activation for profile ${scope.profileId} needs retry: ${error.message}`);
                if (failures >= MAX_FAILURES) {
                    if (started) return await startRollback();
                    return await update({ state: "NEEDS_ATTENTION", failures, message: "The V2 switch could not finish. Ask an administrator to review it." });
                }
                return await delay(started ? "ACTIVATING" : "WAITING_FOR_DATA", failures, DATA_CHECK_MS * 2 ** failures);
            }
        }, { clock });
    } catch (error) {
        if (error.code !== BUSY) throw error;
        return null;
    }
}

module.exports = { withProfileActivationLease, cancelActivation, requestActivation, activateNext };
