"use strict";

/**
 * Report caches to clear when a profile's data changes source (switch or rollback), so the next
 * request reads the new rows at once. Only caches built from AMS hourly data, campaign streaming
 * totals or budget tracking are listed (everything else is unaffected by the switch):
 *   - dashboard time analytics (hourly rows)      time_analytics:<profileId>:<configId|all>:...
 *   - waste and scaling (budget tracking)          waste_spend:<profileId>:<configId|all>:...
 *   - latest campaign history (status/budget)      latest_camp_history:<configId|all>_<profileId>_...
 *   - performance decline (budget history)         perf_decline_all:<configId>:<profileId>:...
 */

function cachePatterns(profile) {
    const configId = String(profile.configId);
    const profileId = String(profile.profileId);
    return [
        `time_analytics:${profileId}:${configId}:*`,
        `time_analytics:${profileId}:all:*`,
        `waste_spend:${profileId}:${configId}:*`,
        `waste_spend:${profileId}:all:*`,
        `latest_camp_history:${configId}_${profileId}_*`,
        `latest_camp_history:all_${profileId}_*`,
        `perf_decline_all:${configId}:${profileId}:*`,
    ];
}

async function invalidateProfileCaches(profile, { deletePattern } = {}) {
    const remove = deletePattern || require("../api-server/services/redis.service").deletePatternWithLog;
    const patterns = cachePatterns(profile);
    for (const pattern of patterns) await remove(pattern);
    return patterns;
}

module.exports = { cachePatterns, invalidateProfileCaches };
