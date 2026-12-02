"use strict";

/**
 * AMS V2 management polling: campaign state and budget, observed through the Amazon Ads API.
 *
 * V2 performance files do not carry the V1 budget-usage or campaign-change messages, so this polls
 * the same campaign list endpoints the app already uses (SP v3, SB v4, SD). An observation is saved
 * only when an entity's state or budget differs from its latest observation. Observations say what
 * was seen at a time; they do not prove nothing changed in between. The last poll time and error
 * are recorded on the account mapping so gaps are visible.
 */

const crypto = require("node:crypto");

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 396;
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (value) => (value === null || value === undefined || value === "" ? null : String(value));
const upper = (value) => (text(value) ? String(value).toUpperCase() : null);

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
    const headers = async (profile, accept) => {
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

    async function pagedPost(profile, path, accept, listKey) {
        const out = [];
        let nextToken;
        do {
            const response = await amazonAxios({
                method: "POST",
                url: `${profile.amazonUrl}${path}`,
                headers: await headers(profile, accept),
                data: { maxResults: 100, ...(nextToken ? { nextToken } : {}) },
                meta: meta(profile),
            });
            out.push(...(response.data?.[listKey] || []));
            nextToken = response.data?.nextToken;
        } while (nextToken);
        return out;
    }

    return {
        SP: (profile) => pagedPost(profile, "/sp/campaigns/list", "application/vnd.spCampaign.v3+json", "campaigns"),
        SB: (profile) => pagedPost(profile, "/sb/v4/campaigns/list", "application/vnd.sbcampaignresource.v4+json", "campaigns"),
        SD: async (profile) => {
            const out = [];
            for (let startIndex = 0; ; startIndex += 100) {
                const response = await amazonAxios({
                    method: "GET",
                    url: `${profile.amazonUrl}/sd/campaigns?startIndex=${startIndex}&count=100`,
                    headers: await headers(profile, "application/json"),
                    meta: meta(profile),
                });
                const page = Array.isArray(response.data) ? response.data : [];
                out.push(...page);
                if (page.length < 100) break;
            }
            return out;
        },
    };
}

/**
 * Poll one profile. Saves an observation for every campaign whose state or budget changed.
 * @returns {{ seen, changed, failedProducts: string[] }}
 */
async function pollProfile({ Observation }, fetchers, profile, { now = new Date() } = {}) {
    const counts = { seen: 0, changed: 0, failedProducts: [], errors: [] };
    for (const adProduct of ["SP", "SB", "SD"]) {
        let items;
        try {
            items = await fetchers[adProduct](profile);
        } catch (error) {
            counts.failedProducts.push(adProduct);
            counts.errors.push(`${adProduct}: ${error?.response?.status ? `HTTP ${error.response.status}` : error.message}`);
            continue;
        }
        for (const item of items) {
            if (item.campaignId === undefined || item.campaignId === null) continue;
            counts.seen += 1;
            const entityId = String(item.campaignId);
            const state = campaignState(adProduct, item);
            const stateHash = hash(state);
            const scope = { configId: profile.configId, profileId: profile.profileId, entityType: "CAMPAIGN", entityId };
            const latest = await Observation.findOne(scope).sort({ observedAt: -1 }).lean();
            if (latest && latest.stateHash === stateHash) continue;
            const observationKey = hash(["CAMPAIGN", entityId, stateHash, now.toISOString()]);
            try {
                await Observation.create({
                    ...scope,
                    observationKey,
                    adProduct,
                    observedAt: now,
                    sourceUpdatedAt: null,
                    provenance: "API_POLL",
                    state,
                    stateHash,
                    expireAt: new Date(now.getTime() + RETENTION_DAYS * DAY_MS),
                });
                counts.changed += 1;
            } catch (error) {
                if (error?.code !== 11000) throw error; // same observation saved twice: harmless
            }
        }
    }
    return counts;
}

/** Poll every profile that is mapped and allowed into V2; record success or the error per mapping. */
async function pollAllowedProfiles({ AccountMapping, Profile, Observation }, fetchers, { now = new Date(), log = () => {} } = {}) {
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
            const counts = await pollProfile({ Observation }, fetchers, profile, { now });
            summary.changed += counts.changed;
            if (counts.errors.length) error = counts.errors.join("; ");
            log(error ? "warn" : "info", `management poll profile ${profile.profileId}: ${counts.seen} campaigns, ${counts.changed} changed${error ? `, errors: ${error}` : ""}`);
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

module.exports = { campaignState, pollProfile, pollAllowedProfiles, defaultFetchers };
