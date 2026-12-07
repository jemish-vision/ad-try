"use strict";

/**
 * AMS V1 retirement for one profile: which V1 subscriptions may be archived now.
 *
 * A V1 dataset may be archived only when its replacement owns the data from now on:
 *   - sp/sb/sd traffic and conversion -> V2 owns that ad product's performance hours (to-v2 done);
 * budget-usage stays active while campaign-level budget polling is being validated. Polling
 * provides usage snapshots and can miss events between polls.
 * The campaign, ad group and target management feeds are always kept: V2 polling reads campaign
 * state and budget status only, while these feeds also keep ad group and target updates and the
 * full campaign/ad group/target change records (bid data). They have no V2 replacement yet.
 * Anything else is kept and reported too.
 */

const { segments, sourceAt } = require("./sourceOwnership.cjs");
const ROLLBACK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const PERFORMANCE = {
    "sp-traffic": "SP", "sp-conversion": "SP",
    "sb-traffic": "SB", "sb-conversion": "SB",
    "sd-traffic": "SD", "sd-conversion": "SD",
};
const NO_REPLACEMENT_YET = new Set([
    "budget-usage", "campaigns", "adgroups", "targets",
    "ads-campaign-management-campaigns", "ads-campaign-management-adgroups", "ads-campaign-management-targets",
]);

/**
 * @param ownershipDocs amsV2SourceOwnership documents of the profile
 * @param subscriptions ACTIVE amssubscriptions of the profile
 * @returns {{ archivable: Array, blocked: Array<{ dataset, reason }> }}
 */
function planRetirement(ownershipDocs, subscriptions, now = new Date(), { sameDayVerifiedProducts = new Set() } = {}) {
    const docFor = (adProduct, contract) => ownershipDocs.find((d) => d.adProduct === adProduct && (d.metricContract || "performance") === contract);
    const windowStart = new Date(now.getTime() - ROLLBACK_WINDOW_MS);
    const archivable = [];
    const blocked = [];
    for (const sub of subscriptions) {
        if (PERFORMANCE[sub.dataset]) {
            const adProduct = PERFORMANCE[sub.dataset];
            const ownership = docFor(adProduct, "performance");
            const openV2 = ownership?.intervals?.some(interval => interval.source === "V2"
                && interval.to == null && new Date(interval.from) <= now);
            if (sourceAt(ownership, now) !== "V2" || !openV2) {
                blocked.push({ dataset: sub.dataset, reason: `${adProduct} performance is still read from V1 (run to-v2 first)` });
            } else if (!sameDayVerifiedProducts.has(adProduct) && ((ownership.updatedAt && new Date(ownership.updatedAt) > windowStart)
                || segments(ownership, windowStart, now).some((interval) => interval.source !== "V2"))) {
                blocked.push({ dataset: sub.dataset, reason: `${adProduct} must complete 14 days of V2 ownership before archiving` });
            } else if (!sub.subscriptionId) {
                blocked.push({ dataset: sub.dataset, reason: "missing Amazon subscription ID; reconcile before archiving" });
            } else {
                archivable.push(sub);
            }
        } else if (NO_REPLACEMENT_YET.has(sub.dataset)) {
            blocked.push({ dataset: sub.dataset, reason: sub.dataset === "budget-usage"
                ? "budget polling has no V2 replacement yet for the full V1 event coverage: keep this V1 feed"
                : "campaign/ad group/target change records have no V2 replacement yet: keep this V1 feed" });
        } else {
            blocked.push({ dataset: sub.dataset, reason: "no V2 replacement is defined for this dataset" });
        }
    }
    return { archivable, blocked };
}

async function archivePerformanceSubscriptions({ V1Subscription, getAccessToken, archiveAmsSubscription, checkBeforeArchive = async () => {} },
    { profile, subscriptions }) {
    if (!subscriptions.length) return [];
    const checkConfigAds = await getAccessToken(profile.configId);
    if (!checkConfigAds?.adsClientId || !checkConfigAds?.adsAccessToken) throw new Error("Amazon Ads authorization is unavailable");
    const results = [];
    for (const sub of subscriptions) {
        if (!PERFORMANCE[sub.dataset] || !sub.subscriptionId) throw new Error("Invalid V1 performance retirement selection");
        const filter = { _id: sub._id, configId: profile.configId, profileId: profile.profileId,
            dataset: sub.dataset, subscriptionId: sub.subscriptionId, status: "ACTIVE" };
        try {
            if (!await V1Subscription.exists(filter)) {
                results.push({ dataset: sub.dataset, status: "skipped", reason: "V1 subscription changed meanwhile" });
                continue;
            }
            await checkBeforeArchive(sub);
            const result = await archiveAmsSubscription({ subscriptionId: sub.subscriptionId, profile, checkConfigAds });
            if (!result.success) throw new Error(typeof result.error === "string" ? result.error : JSON.stringify(result.error || "Archive failed"));
            const saved = await V1Subscription.updateOne(filter, { $set: { status: "ARCHIVED", lastError: null } });
            if (saved.matchedCount !== 1) throw new Error("Amazon archived the subscription, but its local record changed. Reconcile before retrying.");
            results.push({ dataset: sub.dataset, status: "archived" });
        } catch (error) {
            try {
                await V1Subscription.updateOne(filter, { $set: { lastError: `V1 retirement: ${error.message}`.slice(0, 1000) } });
            } catch (saveError) {
                results.push({ dataset: sub.dataset, status: "failed", reason: `${error.message}. Could not record failure: ${saveError.message}` });
                continue;
            }
            results.push({ dataset: sub.dataset, status: "failed", reason: error.message });
        }
    }
    return results;
}

module.exports = { planRetirement, archivePerformanceSubscriptions, PERFORMANCE, NO_REPLACEMENT_YET };
