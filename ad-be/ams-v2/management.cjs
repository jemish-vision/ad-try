"use strict";

/**
 * AMS V2 management polling: campaign state and budget, observed through the Amazon Ads API.
 *
 * V2 performance files do not carry the V1 budget-usage or campaign-change messages, so this polls
 * campaign lists and the campaign budget-usage APIs for SP, SB and SD. Campaign observations track
 * changed state. Budget observations keep Amazon's source timestamp. Polling can miss changes
 * between observations, and the account mapping records errors for visibility.
 *
 * Once a profile's budget tracking is switched to V2 (scripts/ams-v2-switch.js --contract
 * management), each poll also feeds what the app already reads, as V1's budget-usage and
 * campaign-management messages did: campaign status history (observeCampaignStatus: STATE,
 * DELIVERY, IN_BUDGET) and the campaign-day budgetTracking flags. Out of budget is taken from the
 * campaign's serving status (extended data fields).
 */

const crypto = require("node:crypto");
const { waitForRedisReady } = require("./adsApi.cjs");

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 396;
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (value) => (value === null || value === undefined || value === "" ? null : String(value));
const upper = (value) => (text(value) ? String(value).toUpperCase() : null);

function budgetUsageState(item) {
    const at = new Date(item.usageUpdatedTimestamp || NaN);
    if (!item.campaignId || !Number.isFinite(at.getTime()) ||
        !Number.isFinite(item.budgetUsagePercent) || item.budgetUsagePercent < 0 ||
        !Number.isFinite(item.budget) || item.budget <= 0) return null;
    return { campaignId: String(item.campaignId), percentage: item.budgetUsagePercent, budget: item.budget, at };
}

/** Normalise one campaign from the SP v3, SB v4 or SD list responses. */
function campaignState(adProduct, item) {
    const budgetObject = item.budget && typeof item.budget === "object" ? item.budget : null;
    return {
        state: upper(item.state),
        deliveryStatus: upper(item.servingStatus || item.deliveryStatus || item.extendedData?.servingStatus),
        budget: text(budgetObject ? budgetObject.budget : item.budget),
        budgetType: upper(budgetObject ? budgetObject.budgetType : item.budgetType),
        name: text(item.name),
        adProduct,
    };
}

/** Default fetchers: the app's existing campaign list calls through amazonAxios. */
function defaultFetchers() {
    const amazonAxios = require("../api-server/helper/amazonAxios");
    const { getAccessToken } = require("../api-server/helper/common");
    const { redisClient } = require("../api-server/services/redis.service");
    const headers = async (profile, accept) => {
        // Standalone AMS workers load Redis at the first poll, while it may still be connecting.
        await waitForRedisReady(redisClient);
        const ads = await getAccessToken(profile.configId);
        if (!ads?.adsClientId) throw new Error(`Configuration ${profile.configId} has no Amazon Ads authorization`);
        return {
            "Amazon-Advertising-API-ClientId": ads.adsClientId,
            "Amazon-Advertising-API-Scope": profile.profileId,
            Authorization: `Bearer ${ads.adsAccessToken}`,
            Accept: accept,
            "Content-Type": accept,
        };
    };
    const meta = (profile) => ({ configId: profile.configId, profileId: profile.profileId, tokenKey: "adsAccessToken", isBackgroundWorker: true });

    async function pagedPost(profile, path, accept, listKey, extraBody = {}) {
        const out = [];
        let nextToken;
        do {
            const response = await amazonAxios({
                method: "POST",
                url: `${profile.amazonUrl}${path}`,
                headers: await headers(profile, accept),
                data: { maxResults: 100, ...extraBody, ...(nextToken ? { nextToken } : {}) },
                meta: meta(profile),
            });
            out.push(...(response.data?.[listKey] || []));
            nextToken = response.data?.nextToken;
        } while (nextToken);
        return out;
    }

    return {
        SP: (profile) => pagedPost(profile, "/sp/campaigns/list", "application/vnd.spCampaign.v3+json", "campaigns", { includeExtendedDataFields: true }),
        SB: (profile) => pagedPost(profile, "/sb/v4/campaigns/list", "application/vnd.sbcampaignresource.v4+json", "campaigns", { includeExtendedDataFields: true }),
        SD: async (profile) => {
            const out = [];
            for (let startIndex = 0; ; startIndex += 100) {
                const response = await amazonAxios({
                    method: "GET",
                    url: `${profile.amazonUrl}/sd/campaigns/extended?startIndex=${startIndex}&count=100`,
                    headers: await headers(profile, "application/json"),
                    meta: meta(profile),
                });
                const page = Array.isArray(response.data) ? response.data : [];
                out.push(...page);
                if (page.length < 100) break;
            }
            return out;
        },
        budgetUsage: async (profile, adProduct, campaignIds) => {
            const product = adProduct.toLowerCase();
            const accept = `application/vnd.${product}campaignbudgetusage.v1+json`;
            const result = { observations: [], rejected: 0 };
            for (let start = 0; start < campaignIds.length; start += 100) {
                const batch = campaignIds.slice(start, start + 100);
                const response = await amazonAxios({
                    method: "POST",
                    url: `${profile.amazonUrl}/${product}/campaigns/budget/usage`,
                    headers: await headers(profile, accept),
                    data: { campaignIds: batch },
                    meta: meta(profile),
                });
                if (!Array.isArray(response.data?.success)) throw new Error("Invalid Amazon budget usage response");
                const requested = new Set(batch);
                const accepted = new Map();
                for (const item of response.data.success) {
                    const usage = budgetUsageState(item);
                    if (usage && requested.has(usage.campaignId)) accepted.set(usage.campaignId, usage);
                }
                result.observations.push(...accepted.values());
                result.rejected += batch.length - accepted.size;
            }
            return result;
        },
    };
}

const isOutOfBudget = (deliveryStatus) => (deliveryStatus ? /OUT_OF_BUDGET/.test(deliveryStatus) : null);

/**
 * What the app already reads, fed from a poll (used once budget tracking is switched to V2).
 * @param deps { ownership (cache), campaignModels: { SP, SB, SD }, observe?: observeCampaignStatus }
 */
function createAppSinks({ ownership, campaignModels, observe }) {
    const record = observe || ((params) => require("../api-server/services/campaignStatusHistory.service").observeCampaignStatus(params));
    return {
        managementOwned: async (profile, adProduct, at) => (await ownership.ownerOf({
            configId: profile.configId, profileId: profile.profileId, adProduct, at, contract: "management",
        })) === "V2",
        async apply(profile, adProduct, campaignId, state, at) {
            const common = { configId: profile.configId, profileId: profile.profileId, campaignId, adType: adProduct, timestamp: at };
            if (state.state) await record({ ...common, dimension: "STATE", value: state.state });
            if (state.deliveryStatus) await record({ ...common, dimension: "DELIVERY", value: state.deliveryStatus });
            const out = isOutOfBudget(state.deliveryStatus);
            if (out === null) return;
            await record({ ...common, dimension: "IN_BUDGET", value: out ? "OUT_OF_BUDGET" : "IN_BUDGET" });
            const reportDate = require("moment-timezone")(at).tz(profile.timezone || "UTC").format("YYYY-MM-DD");
            const filter = {
                configId: profile.configId, profileId: Number(profile.profileId), campaignId: Number(campaignId), reportDate,
                $or: [{ "budgetTracking.lastUpdated": { $lte: at } }, { "budgetTracking.lastUpdated": { $exists: false } }],
            };
            const model = campaignModels[adProduct];
            await model.updateMany(filter, { $set: { "budgetTracking.isOutOfBudget": out, "budgetTracking.lastUpdated": at } });
        },
        async applyBudget(profile, adProduct, usage) {
            const model = campaignModels[adProduct];
            const reportDate = require("moment-timezone")(usage.at).tz(profile.timezone || "UTC").format("YYYY-MM-DD");
            await model.updateMany({
                configId: profile.configId, profileId: Number(profile.profileId),
                campaignId: Number(usage.campaignId), reportDate,
                $or: [
                    { "budgetTracking.usageUpdatedAt": { $lte: usage.at } },
                    { "budgetTracking.usageUpdatedAt": null, "budgetTracking.lastUpdated": { $lte: usage.at } },
                    { "budgetTracking.usageUpdatedAt": null, "budgetTracking.lastUpdated": null },
                ],
            }, { $set: {
                "budgetTracking.lastUsagePercentage": usage.percentage,
                "budgetTracking.estimatedSpend": Number((usage.percentage * usage.budget / 100).toFixed(2)),
                "budgetTracking.usageUpdatedAt": usage.at,
            } });
        },
    };
}

async function saveObservation(Observation, { scope, adProduct, state, now, sourceUpdatedAt = null }) {
    const stateHash = hash(state);
    const latest = await Observation.findOne(scope).sort({ observedAt: -1 }).lean();
    if (latest && latest.stateHash === stateHash && (!sourceUpdatedAt || +new Date(latest.sourceUpdatedAt) === +sourceUpdatedAt)) return 0;
    if (sourceUpdatedAt && latest?.sourceUpdatedAt && new Date(latest.sourceUpdatedAt) > sourceUpdatedAt) return 0;
    const observationKey = hash([scope.entityType, scope.entityId, stateHash, (sourceUpdatedAt || now).toISOString()]);
    try {
        await Observation.create({
            ...scope, observationKey, adProduct, observedAt: now, sourceUpdatedAt,
            provenance: "API_POLL", state, stateHash, expireAt: new Date(now.getTime() + RETENTION_DAYS * DAY_MS),
        });
        return 1;
    } catch (error) {
        if (error?.code !== 11000) throw error;
        return 0;
    }
}

/**
 * Poll one profile. Saves an observation for every campaign whose state or budget changed, and,
 * for ad products whose budget tracking is switched to V2, feeds the app's own records (sinks).
 * @returns {{ seen, changed, applied, failedProducts: string[] }}
 */
async function pollProfile({ Observation }, fetchers, profile, { now = new Date(), sinks = null } = {}) {
    const counts = { seen: 0, changed: 0, applied: 0, failedProducts: [], errors: [] };
    for (const adProduct of ["SP", "SB", "SD"]) {
        let items;
        try {
            items = await fetchers[adProduct](profile);
        } catch (error) {
            counts.failedProducts.push(adProduct);
            counts.errors.push(`${adProduct}: ${error?.response?.status ? `HTTP ${error.response.status}` : error.message}`);
            continue;
        }
        const feedApp = sinks ? await sinks.managementOwned(profile, adProduct, now) : false;
        const budgetCampaignIds = [...new Set(items.filter(item => item.campaignId != null && upper(item.state) === "ENABLED")
            .map(item => String(item.campaignId)))];
        if (fetchers.budgetUsage && budgetCampaignIds.length) {
            let usage;
            try {
                usage = await fetchers.budgetUsage(profile, adProduct, budgetCampaignIds);
            } catch (error) {
                counts.errors.push(`${adProduct} budget usage: ${error.message}`);
            }
            if (usage?.rejected) counts.errors.push(`${adProduct} budget usage missing for ${usage.rejected} campaigns`);
            for (const sample of usage?.observations || []) {
                const scope = { configId: profile.configId, profileId: profile.profileId, entityType: "BUDGET", entityId: sample.campaignId };
                const state = { budgetUsagePercentage: sample.percentage, budget: sample.budget };
                counts.changed += await saveObservation(Observation, { scope, adProduct, state, now, sourceUpdatedAt: sample.at });
                if (feedApp && await sinks.managementOwned(profile, adProduct, sample.at)) {
                    await sinks.applyBudget(profile, adProduct, sample);
                }
            }
        }
        for (const item of items) {
            if (item.campaignId === undefined || item.campaignId === null) continue;
            counts.seen += 1;
            const entityId = String(item.campaignId);
            const state = campaignState(adProduct, item);
            if (feedApp) {
                await sinks.apply(profile, adProduct, entityId, state, now);
                counts.applied += 1;
            }
            const scope = { configId: profile.configId, profileId: profile.profileId, entityType: "CAMPAIGN", entityId };
            counts.changed += await saveObservation(Observation, { scope, adProduct, state, now });
        }
    }
    return counts;
}

/** Poll every profile that is mapped and allowed into V2; record success or the error per mapping. */
async function pollAllowedProfiles({ AccountMapping, Profile, Observation }, fetchers, { now = new Date(), log = () => {}, sinks = null } = {}) {
    const mappings = await AccountMapping.find({ status: "ACTIVE", v2Allowed: true }).lean();
    const seen = new Set();
    const summary = { profiles: 0, changed: 0, failed: 0 };
    for (const mapping of mappings) {
        const key = `${String(mapping.configId)}|${mapping.profileId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const profile = await Profile.findOne({ configId: mapping.configId, profileId: mapping.profileId }).lean();
        if (!profile) continue;
        summary.profiles += 1;
        let error = null;
        try {
            const counts = await pollProfile({ Observation }, fetchers, profile, { now, sinks });
            summary.changed += counts.changed;
            if (counts.errors.length) error = counts.errors.join("; ");
            log(error ? "warn" : "info", `management poll profile ${profile.profileId}: ${counts.seen} campaigns, ${counts.changed} changed`
                + `${counts.applied ? `, ${counts.applied} fed to status history and budget tracking` : ""}${error ? `, errors: ${error}` : ""}`);
        } catch (failure) {
            error = failure.message;
            log("error", `management poll profile ${profile.profileId} failed: ${error}`);
        }
        if (error) summary.failed += 1;
        await AccountMapping.updateMany(
            { configId: mapping.configId, profileId: mapping.profileId },
            { $set: error ? { lastManagementPollError: error.slice(0, 1000) } : { lastManagementPollAt: now, lastManagementPollError: null } },
        );
    }
    return summary;
}

module.exports = { campaignState, pollProfile, pollAllowedProfiles, defaultFetchers, createAppSinks, waitForRedisReady };
