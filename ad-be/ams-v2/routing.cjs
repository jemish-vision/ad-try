"use strict";

/**
 * AMS V2 row routing: which AdvertiseIQ profiles a row belongs to.
 *
 * A row is routed only through ACTIVE account mappings whose advertiser is allowed into V2
 * (v2Allowed). Files hold data for every account on the destination, so rows of accounts that are
 * not mapped or not allowed are skipped (counted, not errors). If a configuration maps the same
 * Global Account and marketplace to more than one profile, that row is ambiguous for that
 * configuration and skipped, never guessed. Two configurations on one account each get the row.
 */

const DEFAULT_TTL_MS = 5 * 60_000;

function createRouter({ AccountMapping, Profile }, { ttlMs = DEFAULT_TTL_MS, clock = () => Date.now() } = {}) {
    let table = null;
    let loadedAt = 0;
    const stats = { ambiguous: 0 };

    async function load() {
        const mappings = await AccountMapping.find({ status: "ACTIVE", v2Allowed: true }).lean();
        const next = new Map();
        for (const mapping of mappings) {
            const profile = await Profile.findOne({ configId: mapping.configId, profileId: mapping.profileId }).lean();
            if (!profile) continue; // profile removed: no routing
            const list = next.get(mapping.advertiserAccountId) || [];
            list.push({
                configId: mapping.configId,
                profileId: mapping.profileId,
                marketplaceId: mapping.marketplaceId || null,
                timezone: profile.timezone || "UTC",
            });
            next.set(mapping.advertiserAccountId, list);
        }
        table = next;
        loadedAt = clock();
    }

    /** @returns {Array<{configId, profileId, timezone}>} */
    async function resolve(advertiserAccountId, marketplaceId = null, alternateProfileId = null) {
        if (!table || clock() - loadedAt > ttlMs) await load();
        const candidates = (table.get(String(advertiserAccountId)) || [])
            .filter((m) => (!alternateProfileId || String(m.profileId) === String(alternateProfileId))
                && (!m.marketplaceId || !marketplaceId || m.marketplaceId === String(marketplaceId)));
        const byConfig = new Map();
        for (const candidate of candidates) {
            const key = String(candidate.configId);
            byConfig.set(key, [...(byConfig.get(key) || []), candidate]);
        }
        const targets = [];
        for (const list of byConfig.values()) {
            // Prefer an exact marketplace match over a mapping without marketplace.
            const exact = marketplaceId ? list.filter((m) => m.marketplaceId === String(marketplaceId)) : [];
            const chosen = exact.length ? exact : list;
            if (chosen.length === 1) targets.push(chosen[0]);
            else stats.ambiguous += 1;
        }
        return targets;
    }

    return { resolve, reload: load, stats };
}

module.exports = { createRouter };
