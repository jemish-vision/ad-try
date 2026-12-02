"use strict";

/**
 * AMS V1 retirement for one profile: which V1 subscriptions may be archived now.
 *
 * A V1 dataset may be archived only when its replacement owns the data from now on:
 *   - sp/sb/sd traffic and conversion -> V2 owns that ad product's performance hours (to-v2 done);
 *   - budget-usage and campaign/ad group/target management -> V2 polling owns budget and state
 *     tracking for SP, SB and SD (to-v2 --contract management done).
 * Anything else is kept and reported.
 */

const { sourceAt } = require("./sourceOwnership.cjs");

const PERFORMANCE = {
    "sp-traffic": "SP", "sp-conversion": "SP",
    "sb-traffic": "SB", "sb-conversion": "SB",
    "sd-traffic": "SD", "sd-conversion": "SD",
};
const MANAGEMENT = new Set([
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
        } else if (MANAGEMENT.has(sub.dataset)) {
            const stillV1 = ["SP", "SB", "SD"].filter((p) => owner(p, "management") !== "V2");
            if (!stillV1.length) archivable.push(sub);
            else blocked.push({ dataset: sub.dataset, reason: `budget/state tracking is still V1 for ${stillV1.join(", ")} (run to-v2 --contract management first)` });
        } else {
            blocked.push({ dataset: sub.dataset, reason: "no V2 replacement is defined for this dataset" });
        }
    }
    return { archivable, blocked };
}

module.exports = { planRetirement, PERFORMANCE, MANAGEMENT };
