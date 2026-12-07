"use strict";

const { connectableMapping, resolveConnectMapping } = require("./accounts.cjs");
const { connectProfile, findRemoteSubscription } = require("./connect.cjs");
const { requestActivation } = require("./activation.cjs");
const { DEFAULT_DATASET } = require("./subscriptions.cjs");
const { AD_PRODUCTS, datesFrom, inspectPublishedCoverage, missingCoverage, switchSource } = require("./switch.cjs");
const { SOURCE, hourInstant, planPartition } = require("./materialize.cjs");
const { sourceAt } = require("./sourceOwnership.cjs");
const { PERFORMANCE, planRetirement } = require("./retireV1.cjs");
const V1_PERFORMANCE_DATASETS = Object.keys(PERFORMANCE);

function realmFor(profile, realms) {
    const origin = URL.canParse(profile.amazonUrl) ? new URL(profile.amazonUrl).origin : null;
    return realms.find(realm => realm.apiBaseUrl === origin);
}

function openProducts(documents, now) {
    return AD_PRODUCTS.filter(product => documents.find(doc => doc.adProduct === product)?.intervals
        ?.some(interval => interval.source === "V2" && interval.to == null && new Date(interval.from) <= now));
}

const lookupOwnership = (models, scope) => models.SourceOwnership.find({ ...scope, metricContract: "performance" }).lean();
const reportKey = row => JSON.stringify([row.type, row.startTime, row.campaignId, row.adGroupId, row.keywordId, row.placement]
    .map(value => value == null ? null : String(value)));

async function verifyReports(ctx, { profile, scope, documents, products, boundary, now }) {
    const dates = datesFrom(boundary, profile.timezone, now);
    const ownership = { ownerOf: ({ adProduct, at }) => sourceAt(documents.find(row => row.adProduct === adProduct), at) };
    const plans = new Map();
    const incomplete = new Set();
    const positive = new Set();
    const checkHour = (date, startTime, adProduct) => {
        const at = hourInstant(date, startTime, profile.timezone);
        return at >= boundary && ownership.ownerOf({ adProduct, at }) === "V2";
    };
    for (const reportDate of dates) {
        const partition = { ...scope, reportDate };
        const plan = await planPartition({ ...ctx, profile, ownership }, partition);
        plans.set(reportDate, plan);
        for (const skipped of plan.skippedRows) {
            const [date, product, timeWithSeparator] = skipped.split(" ");
            if (products.includes(product) && checkHour(date, timeWithSeparator.slice(0, -1), product)) incomplete.add(product);
        }
        const stored = await ctx.models.Hourly.find({ ...partition, type: { $in: products } })
            .select("type startTime campaignId adGroupId keywordId placement source v2GenerationId v1TransferPending").lean();
        const actual = new Map();
        for (const row of stored) {
            if (!checkHour(reportDate, row.startTime, row.type)) continue;
            if (row.source !== SOURCE || row.v1TransferPending || String(row.v2GenerationId) !== String(plan.generationId)) {
                incomplete.add(row.type);
            } else {
                actual.set(reportKey(row), row.type);
            }
        }
        for (const { filter } of plan.merged.values()) {
            if (!products.includes(filter.type) || !checkHour(reportDate, filter.startTime, filter.type)) continue;
            if (actual.delete(reportKey(filter))) positive.add(filter.type);
            else incomplete.add(filter.type);
        }
        for (const product of actual.values()) incomplete.add(product);
    }
    const { missing, recent } = await missingCoverage(ctx.models, scope, dates, {
        adProducts: products, boundary, timezone: profile.timezone, now, plans,
    });
    for (const gap of [...missing, ...recent]) {
        const [date, product, startTime] = gap.split(" ");
        if (checkHour(date, startTime, product)) incomplete.add(product);
    }
    return { incomplete, positive };
}

async function inspectProfile(ctx, profile, options) {
    const { models, config, mapping } = ctx;
    const { boundary, now, connectMissing } = options;
    const scope = { configId: profile.configId, profileId: profile.profileId };
    if (!scope.configId || !Number.isSafeInteger(scope.profileId) || scope.profileId <= 0) {
        return { blocked: "An exact AdvertiseIQ profile ID and configuration are required." };
    }
    const realm = realmFor(profile, config.realms);
    if (!realm) return { blocked: "The profile does not have a configured V2 destination." };
    const accounts = await models.AccountMapping.find(scope).lean();
    const account = connectableMapping(accounts, realm, scope.configId);
    if (!account) {
        if (connectMissing && !accounts.length && profile.marketplaceStringId?.trim() && profile.countryCode?.trim()) {
            return { scope, realm, accounts, needsConnection: true };
        }
        return { blocked: "A single approved V2 account mapping is required for this profile." };
    }
    const identity = { realm: realm.realm, advertiserAccountId: account.advertiserAccountId, datasetId: DEFAULT_DATASET,
        isCurrent: true, "destination.bucketArn": realm.bucketArn };
    const subscription = await models.Subscription.findOne(identity).lean();
    if (subscription?.localState !== "ACTIVE" || subscription.remoteStatus !== "ACTIVE"
        || !subscription.remoteSubscriptionId || subscription.destination?.queueArn !== realm.queueArn) {
        if (connectMissing && (!subscription || (subscription.localState === "ACTIVE" && subscription.remoteSubscriptionId
            && !subscription.remoteStatus && subscription.destination?.queueArn === realm.queueArn))) {
            return { scope, realm, accounts, needsConnection: true };
        }
        return { blocked: "No confirmed active Amazon V2 subscription on the configured destination. Reconcile any pending or unknown subscription before retrying." };
    }
    const subscriptionFilter = { ...identity, localState: "ACTIVE", remoteStatus: "ACTIVE", "destination.queueArn": realm.queueArn };

    const documents = await lookupOwnership(models, scope);
    const already = openProducts(documents, now);
    const currentlyOwned = AD_PRODUCTS.filter(product => sourceAt(documents.find(doc => doc.adProduct === product), now) === "V2");
    if (currentlyOwned.some(product => !already.includes(product))) {
        return { blocked: "The profile has a scheduled end to its V2 ownership. Review it before bulk switching." };
    }
    const verification = already.length ? await verifyReports(ctx, { profile, scope, documents, products: already, boundary, now }) : null;
    if (already.some(product => verification.incomplete.has(product)
        && !documents.find(doc => doc.adProduct === product)?.intervals
            ?.some(interval => interval.source === "V2" && interval.to == null && +new Date(interval.from) === +boundary))) {
        return { blocked: "An earlier V2 switch needs recovery. Use its original boundary before retrying." };
    }
    const adProducts = AD_PRODUCTS.filter(product => !already.includes(product) || verification.incomplete.has(product));
    if (!adProducts.length) return { scope, subscriptionFilter, adProducts };
    const dates = datesFrom(boundary, profile.timezone, now);
    const { missing, recent } = await missingCoverage(models, scope, dates, { adProducts, boundary, timezone: profile.timezone, now });
    const gaps = [...missing, ...recent];
    if (gaps.length) return { subscription, scope, waiting: true, blocked: `V2 is missing ${gaps.length} hour(s) with V1 traffic. First gaps: ${gaps.slice(0, 5).join(", ")}.` };
    const { bad, publishable } = await inspectPublishedCoverage(models, scope, dates, { adProducts, boundary, profile, mapping });
    if (bad.length) return { blocked: `${bad.length} V2 row(s) cannot be written to reports. First error: ${bad[0]}` };
    if (!publishable) return { subscription, scope, waiting: true, blocked: "No usable V2 hourly report rows are published from the selected hour." };
    return { scope, subscriptionFilter, adProducts };
}

async function prepareConnection(ctx, profile, { scope, realm, accounts }) {
    const { models } = ctx;
    const api = ctx.adsApi();
    const { mapping, status } = await resolveConnectMapping(models.AccountMapping, api, { ...scope, realm, profile, mappings: accounts });
    if (!mapping) return { connection: status, reason: "Amazon Ads account mapping could not be verified." };
    const result = await connectProfile(models, api, { ...scope, realm, mapping });
    const { subscription } = result;
    if (subscription?.localState !== "ACTIVE" || !subscription.remoteSubscriptionId || result.status === "NEEDS_REVIEW") {
        return { connection: subscription?.localState || result.status, reason: "Amazon has not confirmed an active V2 subscription. Reconcile pending or unknown records before retrying." };
    }
    if (!subscription.remoteStatus) {
        const { match } = await findRemoteSubscription(api, realm, scope, mapping.advertiserAccountId);
        if (match?.streamSubscriptionId !== subscription.remoteSubscriptionId) {
            return { connection: result.status, reason: "Amazon has not confirmed the subscription status yet." };
        }
        await models.Subscription.updateOne({ _id: subscription._id, isCurrent: true, localState: "ACTIVE",
            remoteSubscriptionId: subscription.remoteSubscriptionId, remoteStatus: null }, { $set: { remoteStatus: "ACTIVE" } });
    }
    return { connection: result.status };
}

async function retirementPlan(ctx, profile, candidate, options) {
    const { models } = ctx;
    const { scope, subscriptionFilter } = candidate;
    if (!await models.Subscription.exists(subscriptionFilter)) throw new Error("The V2 subscription changed during rollout.");
    const documents = await lookupOwnership(models, scope);
    const products = openProducts(documents, options.now);
    const { incomplete, positive } = await verifyReports(ctx, { ...options, profile, scope, documents, products });
    const verified = new Set(products.filter(product => positive.has(product) && !incomplete.has(product)));
    const v1 = await models.V1Subscription.find({ ...scope, status: "ACTIVE" }).lean();
    const { archivable, blocked } = planRetirement(documents, v1, options.now, { sameDayVerifiedProducts: verified });
    return {
        archivable: archivable.filter(sub => verified.has(PERFORMANCE[sub.dataset])),
        blocked: [
            ...blocked.map(row => (PERFORMANCE[row.dataset] && !verified.has(PERFORMANCE[row.dataset])
                ? { ...row, reason: "Current V2 report rows and complete V1-hour coverage could not be verified." } : row)),
            ...archivable.filter(sub => !verified.has(PERFORMANCE[sub.dataset]))
                .map(sub => ({ dataset: sub.dataset, reason: "Current V2 report rows and complete V1-hour coverage could not be verified." })),
        ],
    };
}

async function runBulkRollout(ctx, { profiles, boundary, apply = false, retireNow = false, connectMissing = false, realmFilter, clock = () => new Date() }) {
    if (apply && connectMissing && !ctx.config.autoActivateEnabled) {
        throw new Error("--apply --connect-missing requires AMS_V2_AUTO_ACTIVATE_ENABLED=true on the API and V2 worker.");
    }
    const results = [];
    for (const profile of profiles) {
        if (realmFilter && realmFor(profile, ctx.config.realms)?.realm !== realmFilter) continue;
        const { configId, profileId, name } = profile;
        const row = { configId, profileId, name };
        try {
            const options = { boundary, now: clock(), connectMissing };
            if (connectMissing && (!profile.isActive || !await ctx.models.V1Subscription.exists({
                configId, profileId, status: "ACTIVE", dataset: { $in: V1_PERFORMANCE_DATASETS },
            }))) {
                results.push({ ...row, status: "skipped", reason: "The profile has no active V1 performance subscription or is inactive." });
                continue;
            }
            let preview = await inspectProfile(ctx, profile, options);
            if (preview.needsConnection) {
                if (!apply) {
                    results.push({ ...row, status: "needs-connection" });
                    continue;
                }
                const connection = await ctx.withProfileLease(preview.scope, async (assertLease) => {
                    const latest = await ctx.models.Profile.findOne(preview.scope).lean();
                    if (!latest?.isActive || !await ctx.models.V1Subscription.exists({
                        ...preview.scope, status: "ACTIVE", dataset: { $in: V1_PERFORMANCE_DATASETS },
                    })) return { reason: "The profile is no longer active on V1 performance." };
                    const current = await inspectProfile(ctx, latest, options);
                    if (!current.needsConnection) return {};
                    await assertLease();
                    return prepareConnection(ctx, latest, current);
                });
                row.connection = connection.connection;
                if (connection.reason) {
                    results.push({ ...row, status: "blocked", reason: connection.reason });
                    continue;
                }
                preview = await inspectProfile(ctx, profile, { ...options, connectMissing: false });
            }
            if (connectMissing && preview.waiting) {
                if (!apply) {
                    results.push({ ...row, status: "waiting-for-data", reason: preview.blocked });
                    continue;
                }
                const activation = await requestActivation(ctx.models.Activation, {
                    scope: preview.scope, subscription: preview.subscription, now: clock(),
                });
                const pending = String(activation?.subscriptionId) === String(preview.subscription._id)
                    && ["WAITING_FOR_DATA", "ACTIVATING"].includes(activation?.state);
                results.push({ ...row, status: pending ? "activation-queued" : "blocked",
                    activation: activation?.state, reason: pending ? preview.blocked : activation?.message || "Automatic activation is not pending. Review the current activation and report sources." });
                continue;
            }
            if (preview.blocked) {
                results.push({ ...row, status: "blocked", reason: preview.blocked });
                continue;
            }
            if (!apply) {
                let retirement;
                if (retireNow && preview.adProducts.length) {
                    const subscriptions = await ctx.models.V1Subscription.find({ ...preview.scope, status: "ACTIVE" }).lean();
                    retirement = {
                        verifyAfterSwitch: subscriptions.filter(sub => PERFORMANCE[sub.dataset]).map(sub => sub.dataset),
                        keep: subscriptions.filter(sub => !PERFORMANCE[sub.dataset]).map(sub => ({ dataset: sub.dataset })),
                    };
                } else if (retireNow) {
                    const plan = await retirementPlan(ctx, profile, preview, options);
                    retirement = { canArchive: plan.archivable.map(sub => sub.dataset), keep: plan.blocked };
                }
                results.push({ ...row, status: preview.adProducts.length ? "ready" : "already-v2", products: preview.adProducts,
                    ...(retirement ? { retirement } : {}) });
                continue;
            }
            const result = await ctx.withProfileLease(preview.scope, async (assertActivationLease) => {
                const current = await inspectProfile(ctx, profile, { boundary, now: clock() });
                if (current.blocked) return { status: "blocked", reason: current.blocked };
                const { scope, adProducts } = current;
                if (adProducts.length) {
                    await switchSource({ ...ctx, assertActivationLease }, {
                        ...scope, boundary, source: "V2", adProducts, now: clock(), requireCompleteCoverage: true,
                        note: "Bulk AMS V2 performance rollout",
                    });
                }
                if (ctx.cancelActivation) {
                    await assertActivationLease();
                    await ctx.cancelActivation(scope);
                }
                if (!retireNow) return { status: adProducts.length ? "switched" : "already-v2", products: adProducts };
                try {
                    const retirement = await retirementPlan(ctx, profile, current, { boundary, now: clock() });
                    const archived = await ctx.archive({ profile, subscriptions: retirement.archivable, checkBeforeArchive: async sub => {
                        await assertActivationLease();
                        if (!await ctx.models.Subscription.exists(current.subscriptionFilter)) throw new Error("The V2 subscription changed during retirement.");
                        const currentOwnership = await lookupOwnership(ctx.models, scope);
                        if (!openProducts(currentOwnership, clock()).includes(PERFORMANCE[sub.dataset])) throw new Error("Performance ownership changed during retirement.");
                    } });
                    return { status: adProducts.length ? "switched" : "already-v2", products: adProducts,
                        retirement: { results: archived, keep: retirement.blocked } };
                } catch (error) {
                    return { status: adProducts.length ? "switched" : "already-v2", products: adProducts, retirement: { error: error.message } };
                }
            });
            results.push({ ...row, ...result });
        } catch (error) {
            results.push({ ...row, status: error.code === "AMS_ACTIVATION_BUSY" ? "busy" : "failed", reason: error.message });
        }
    }
    return results;
}

module.exports = { runBulkRollout };
