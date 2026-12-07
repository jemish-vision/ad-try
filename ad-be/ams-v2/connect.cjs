"use strict";

const { DEFAULT_DATASET, createSubscription, adoptSubscription, querySubscriptionPage } = require("./subscriptions.cjs");

async function findRemoteSubscription(api, realm, scope, advertiserAccountId) {
    const seenTokens = new Set();
    let nextToken;
    let match;
    do {
        const { status, data } = await querySubscriptionPage(api, realm, scope.configId, advertiserAccountId, nextToken);
        if (status !== 200 || !Array.isArray(data?.streamSubscriptions)) {
            throw new Error(`Amazon subscription query returned an unexpected response (HTTP ${status}).`);
        }
        for (const item of data.streamSubscriptions) {
            const destination = item.destination?.s3Destination;
            if (item.configuration?.dataset?.datasetId !== DEFAULT_DATASET || destination?.bucketArn !== realm.bucketArn
                || /^(ARCHIVED|DELETED)$/i.test(item.status)) continue;
            if (item.advertiserAccountId && item.advertiserAccountId !== advertiserAccountId) continue;
            if (match || destination.notification?.queueArn !== realm.queueArn
                || item.status !== "ACTIVE" || !item.streamSubscriptionId) return { needsReview: true };
            match = item;
        }
        nextToken = data.nextToken;
        if (nextToken && (typeof nextToken !== "string" || seenTokens.has(nextToken) || seenTokens.size >= 100)) {
            throw new Error("Amazon subscription query could not finish pagination.");
        }
        seenTokens.add(nextToken);
    } while (nextToken);
    return { match };
}

async function connectProfile(models, api, { realm, mapping, profileId, configId, requestedBy }) {
    const { advertiserAccountId } = mapping;
    const scope = { configId, profileId, grantConfigId: configId };
    const identity = { advertiserAccountId, realm: realm.realm, datasetId: DEFAULT_DATASET,
        "destination.bucketArn": realm.bucketArn, isCurrent: true };
    const current = await models.Subscription.findOne(identity).lean();
    if (current) {
        if (current.destination.queueArn !== realm.queueArn || /^(ARCHIVED|DELETED|SUSPENDED)$/i.test(current.remoteStatus)) {
            return { status: "NEEDS_REVIEW" };
        }
        return { status: "EXISTS", subscription: current };
    }

    const { match, needsReview } = await findRemoteSubscription(api, realm, scope, advertiserAccountId);
    if (needsReview) return { status: "NEEDS_REVIEW" };
    const options = { realm, advertiserAccountId, scope };
    if (!match) return createSubscription(models, api, { ...options, requestedBy });

    try {
        return await adoptSubscription(models, { ...options, remoteSubscriptionId: match.streamSubscriptionId, remoteStatus: match.status });
    } catch (error) {
        if (error?.code !== 11000) throw error;
        return { status: "EXISTS", subscription: await models.Subscription.findOne(identity).lean() };
    }
}

module.exports = { connectProfile, findRemoteSubscription };
