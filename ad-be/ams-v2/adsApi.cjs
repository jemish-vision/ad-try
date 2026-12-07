"use strict";

const { once } = require("node:events");

/**
 * AMS V2: Amazon Ads API calls for Global Accounts and stream subscriptions.
 *
 * ENDPOINTS: the create path and request body follow AdvertiseIQ's V2 migration runbook
 * (POST /adsApi/v1/create/streamSubscriptions). The other paths follow the same pattern and must
 * be checked against Amazon's API reference before relying on them; every script prints Amazon's
 * raw response so a mismatch is visible immediately.
 *
 * Requests go through the app's amazonAxios (token refresh, rate limits, demo-mode guard), so
 * the configuration's Ads authorization and Redis must be available.
 */

const ENDPOINTS = {
    createSubscriptions: "/adsApi/v1/create/streamSubscriptions",
    querySubscriptions: "/adsApi/v1/query/streamSubscriptions",
    deleteSubscriptions: "/adsApi/v1/delete/streamSubscriptions",
    queryAdvertiserAccounts: "/adsApi/v1/query/advertiserAccounts",
};

async function waitForRedisReady(redisClient) {
    if (redisClient.isReady) return;
    try {
        await once(redisClient, "ready", { signal: AbortSignal.timeout(10_000) });
    } catch (error) {
        throw new Error("Redis was not ready for Amazon Ads authentication", { cause: error });
    }
}

/** Default HTTP sender: the app's amazonAxios with the configuration's client id and token. */
async function defaultSend({ configId, url, body }) {
    const amazonAxios = require("../api-server/helper/amazonAxios");
    const { getAccessToken } = require("../api-server/helper/common");
    const { redisClient } = require("../api-server/services/redis.service");
    await waitForRedisReady(redisClient);
    const ads = await getAccessToken(configId);
    if (!ads?.adsClientId) throw new Error(`Configuration ${configId} has no Amazon Ads authorization`);
    try {
        const response = await amazonAxios({
            method: "POST",
            url,
            headers: {
                "Amazon-Advertising-API-ClientId": ads.adsClientId,
                "Amazon-Ads-ClientId": ads.adsClientId,
                Authorization: `Bearer ${ads.adsAccessToken}`,
                "Content-Type": "application/json",
                Accept: "application/json",
            },
            data: body,
            meta: { configId, tokenKey: "adsAccessToken", isBackgroundWorker: true },
        });
        return { status: response.status, data: response.data };
    } catch (error) {
        if (error?.response) return { status: error.response.status, data: error.response.data };
        throw error; // network failure or timeout: the outcome is unknown
    }
}

function createAdsApi({ send = defaultSend } = {}) {
    const call = (realm, configId, path, body) => send({ configId, url: `${realm.apiBaseUrl}${path}`, body });
    return {
        createSubscriptions: (realm, configId, body) => call(realm, configId, ENDPOINTS.createSubscriptions, body),
        querySubscriptions: (realm, configId, body = {}) => call(realm, configId, ENDPOINTS.querySubscriptions, body),
        deleteSubscriptions: (realm, configId, body) => call(realm, configId, ENDPOINTS.deleteSubscriptions, body),
        queryAdvertiserAccounts: (realm, configId, body = {}) => call(realm, configId, ENDPOINTS.queryAdvertiserAccounts, body),
    };
}

module.exports = { ENDPOINTS, createAdsApi, waitForRedisReady };
