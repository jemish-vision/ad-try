/**
 * AMS V1 retirement for one profile: archive the V1 stream subscriptions whose data V2 now owns.
 * Dry run unless --apply. Calls Amazon (V1 subscription API) with the profile's authorization;
 * needs Redis like the app. V1 history in the database is kept.
 *
 * Usage:
 *   node scripts/ams-v2-retire-v1.js --config <configId> --profile <profileId> [--apply]
 */

require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { loadAmsV2Config } = require("../ams-v2/config.cjs");
const { planRetirement } = require("../ams-v2/retireV1.cjs");
const { arg, flag, run } = require("../ams-v2/cli.cjs");

run(async () => {
    const config = loadAmsV2Config();
    if (config.mode !== "live") throw new Error("AMS_V2_MODE is shadow: V1 cannot be retired while V2 only runs in shadow mode");
    const configIdText = arg("config");
    const profileId = Number(arg("profile"));
    if (!configIdText || !profileId) throw new Error("Give --config <configId> --profile <profileId>");
    await db.connect();
    try {
        const configId = new db.mongoose.Types.ObjectId(configIdText);
        const AmsSubscription = require("../api-server/models/amsSubscription.model");
        const Profile = require("../api-server/models/profiles.model");
        const { amsV2SourceOwnership } = require("../ams-v2/models.cjs");
        const profile = await Profile.findOne({ configId, profileId }).lean();
        if (!profile) throw new Error(`No profile ${profileId} under configuration ${configIdText}`);
        const subscriptions = await AmsSubscription.find({ configId, profileId, status: "ACTIVE" }).lean();
        const ownershipDocs = await amsV2SourceOwnership.find({ configId, profileId }).lean();
        const { archivable, blocked } = planRetirement(ownershipDocs, subscriptions);

        console.log(`Profile ${profileId}: ${subscriptions.length} active V1 subscription(s)`);
        archivable.forEach((s) => console.log(`  can archive  ${s.dataset}`));
        blocked.forEach((b) => console.log(`  keep         ${b.dataset}: ${b.reason}`));
        if (!archivable.length) return;
        if (!flag("apply")) {
            console.log("\nDry run: add --apply to archive the ones marked 'can archive'.");
            return;
        }

        const { archiveAmsSubscription } = require("../api-server/services/amazonAms.service");
        const { getAccessToken } = require("../api-server/helper/common");
        const checkConfigAds = await getAccessToken(configId);
        for (const sub of archivable) {
            try {
                if (sub.subscriptionId) {
                    const result = await archiveAmsSubscription({ subscriptionId: sub.subscriptionId, profile, checkConfigAds });
                    if (!result.success) throw new Error(typeof result.error === "string" ? result.error : JSON.stringify(result.error));
                }
                await AmsSubscription.updateOne({ _id: sub._id, status: "ACTIVE" }, { $set: { status: "ARCHIVED", lastError: null } });
                console.log(`  archived     ${sub.dataset}`);
            } catch (error) {
                await AmsSubscription.updateOne({ _id: sub._id }, { $set: { lastError: `V1 retirement: ${error.message}`.slice(0, 1000) } });
                console.log(`  FAILED       ${sub.dataset}: ${error.message}`);
                process.exitCode = 1;
            }
        }
        console.log("\nWhen every profile is retired, the V1 SQS worker and staged queue worker can be stopped (see the runbook).");
    } finally {
        await db.disconnect();
    }
}, { exit: true });
