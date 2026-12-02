"use strict";

/**
 * AMS V1 retirement for one profile: which V1 subscriptions may be archived now.
 *
 * A V1 dataset may be archived only when its replacement owns the data from now on:
 *   - sp/sb/sd traffic and conversion -> V2 owns that ad product's performance hours (to-v2 done);
 * budget-usage is always kept: V2 polling gives the in/out-of-budget state, but the budget usage
 * percentage (near-limit alerts, recommendations, chatbot budget insights) still comes from it.
 * The campaign, ad group and target management feeds are always kept: V2 polling reads campaign
 * state and budget status only, while these feeds also keep ad group and target updates and the
 * full campaign/ad group/target change records (bid data). They have no V2 replacement yet.
 * Anything else is kept and reported too.
 */

const { sourceAt } = require("./sourceOwnership.cjs");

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
function planRetirement(ownershipDocs, subscriptions, now = new Date()) {
    const docFor = (adProduct, contract) => ownershipDocs.find((d) => d.adProduct === adProduct && (d.metricContract || "performance") === contract);
    const owner = (adProduct, contract) => sourceAt(docFor(adProduct, contract), now);
    const archivable = [];
    const blocked = [];
    for (const sub of subscriptions) {
        if (PERFORMANCE[sub.dataset]) {
            const adProduct = PERFORMANCE[sub.dataset];
            if (owner(adProduct, "performance") === "V2") archivable.push(sub);
            else blocked.push({ dataset: sub.dataset, reason: `${adProduct} performance is still read from V1 (run to-v2 first)` });
        } else if (NO_REPLACEMENT_YET.has(sub.dataset)) {
            blocked.push({ dataset: sub.dataset, reason: sub.dataset === "budget-usage"
                ? "the budget usage percentage has no V2 replacement yet: keep this V1 feed"
                : "campaign/ad group/target change records have no V2 replacement yet: keep this V1 feed" });
        } else {
            blocked.push({ dataset: sub.dataset, reason: "no V2 replacement is defined for this dataset" });
        }
    }
    return { archivable, blocked };
}

module.exports = { planRetirement, PERFORMANCE, NO_REPLACEMENT_YET };
