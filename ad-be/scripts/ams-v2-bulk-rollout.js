/**
 * One operation for all active profiles with confirmed AMS V2 performance. Dry run by default.
 * node scripts/ams-v2-bulk-rollout.js --from 2026-12-04T00:00:00Z [--realm NA|EU|FE] [--connect-missing] [--apply]
 * Add --retire-v1-performance-now to preview or enact same-day retirement of verified performance.
 * Run with the same boundary to resume after a failure. Do not combine with concurrent manual switches.
 */
require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { arg, flag, run } = require("../ams-v2/cli.cjs");
const { loadAmsV2Config } = require("../ams-v2/config.cjs");
const { loadMapping } = require("../ams-v2/mapping.cjs");
const { assertIndexesReady } = require("../ams-v2/indexPlan.cjs");
const { assertV1TransferIndexes } = require("../ams-v2/materialize.cjs");
const { createOwnershipCache } = require("../ams-v2/ownershipCache.cjs");
const { invalidateProfileCaches } = require("../ams-v2/caches.cjs");
const { runBulkRollout } = require("../ams-v2/bulkRollout.cjs");
const { archivePerformanceSubscriptions, PERFORMANCE } = require("../ams-v2/retireV1.cjs");

const apply = flag("apply");
run(async () => {
    if (flag("force")) throw new Error("Bulk rollout requires complete V2 coverage. --force is unavailable.");
    const config = loadAmsV2Config({ requireComplete: true });
    if (!config.enabled || config.mode !== "live") throw new Error("Bulk rollout needs AMS_V2_ENABLED=true and AMS_V2_MODE=live.");
    const connectMissing = flag("connect-missing");
    if (apply && connectMissing && !config.autoActivateEnabled) {
        throw new Error("Set AMS_V2_AUTO_ACTIVATE_ENABLED=true in the backend and on the V2 worker before applying --connect-missing.");
    }
    const boundary = new Date(arg("from"));
    if (!Number.isFinite(+boundary) || +boundary % 3600000 || boundary > new Date()) {
        throw new Error("--from must be a whole UTC hour at or before the current time, such as 2026-12-04T00:00:00Z.");
    }
    const realmFilter = arg("realm")?.toUpperCase();
    if (realmFilter && !config.realms.some(realm => realm.realm === realmFilter)) throw new Error("--realm must be a configured V2 realm.");
    const mapping = loadMapping("ads-performance-v1");
    if (!mapping?.confirmed) throw new Error("The ads-performance-v1 mapping is not confirmed.");
    const retireNow = flag("retire-v1-performance-now");
    if (retireNow) console.warn("Same-day retirement stops V1 performance capture. A later rollback can leave missing hours. V1 budget and change history are kept.");

    await db.connect();
    try {
        const v2 = require("../ams-v2/models.cjs");
        const models = {
            SourceOwnership: v2.amsV2SourceOwnership,
            AccountMapping: v2.amsV2AccountMapping,
            Subscription: v2.amsV2Subscription,
            Activation: v2.amsV2Activation,
            Publication: v2.amsV2Publication,
            ReportRow: v2.amsV2ReportRow,
            Shadow: v2.amsV2V1ShadowHourly,
            Hourly: require("../api-server/models/keywordsHourlyPerformanceSchema.model"),
            SP: require("../api-server/models/campaign.model"),
            SB: require("../api-server/models/sbCampaign.model"),
            SD: require("../api-server/models/sdCampaign.model"),
            Profile: require("../api-server/models/profiles.model"),
            V1Subscription: require("../api-server/models/amsSubscription.model"),
        };
        if (apply) {
            await assertIndexesReady(v2);
            await assertV1TransferIndexes(models);
        }
        const profiles = await models.Profile.find({ isActive: true }).sort({ profileId: 1, configId: 1 }).lean();
        const results = await runBulkRollout({
            models, config, mapping,
            ownership: createOwnershipCache(models.SourceOwnership, { ttlMs: 0 }),
            invalidate: invalidateProfileCaches,
            log: (level, message) => console.error(`${level}: ${message}`),
            adsApi: () => require("../ams-v2/adsApi.cjs").createAdsApi(),
            withProfileLease(scope, callback) {
                return require("../ams-v2/activation.cjs").withProfileActivationLease(v2.amsV2Activation, scope, callback);
            },
            cancelActivation(scope) {
                return require("../ams-v2/activation.cjs").cancelActivation(v2.amsV2Activation, scope);
            },
            archive(args) {
                if (!args.subscriptions.length) return [];
                return archivePerformanceSubscriptions({
                    V1Subscription: models.V1Subscription,
                    getAccessToken: require("../api-server/helper/common").getAccessToken,
                    archiveAmsSubscription: require("../api-server/services/amazonAms.service").archiveAmsSubscription,
                    checkBeforeArchive: args.checkBeforeArchive,
                }, args);
            },
        }, { profiles, boundary, apply, retireNow, connectMissing, realmFilter });
        console.log(JSON.stringify({ dryRun: !apply, boundary, connectMissing, sameDayV1PerformanceRetirement: retireNow, profiles: results }, null, 2));
        const actionNeeded = results.some(row => ["blocked", "failed", "busy"].includes(row.status)
            || row.retirement?.error || row.retirement?.results?.some(item => item.status !== "archived")
            || row.retirement?.keep?.some(item => PERFORMANCE[item.dataset]));
        if (actionNeeded) process.exitCode = 2;
    } finally {
        await db.disconnect();
    }
}, { exit: true });
