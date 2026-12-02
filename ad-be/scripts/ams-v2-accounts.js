/**
 * AMS V2: map Global Advertiser Accounts to AdvertiseIQ profiles and allow them into V2.
 *
 * Usage:
 *   node scripts/ams-v2-accounts.js list
 *   node scripts/ams-v2-accounts.js map --account amzn1.ads-account.g.XXX --realm EU --config <configId> --profile <profileId> [--marketplace <marketplaceId>] [--allow]
 *   node scripts/ams-v2-accounts.js allow    --account amzn1.ads-account.g.XXX [--config <configId>] [--profile <profileId>]
 *   node scripts/ams-v2-accounts.js disallow --account amzn1.ads-account.g.XXX [--config <configId>] [--profile <profileId>]
 *   node scripts/ams-v2-accounts.js discover --realm EU --config <configId>    (prints Amazon's raw answer; needs Redis + the config's Ads authorization)
 */

require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { mapAccount, setAllowed } = require("../ams-v2/accounts.cjs");
const { arg, flag, command, run } = require("../ams-v2/cli.cjs");

const cmd = command();
run(async () => {
    await db.connect();
    try {
        const { amsV2AccountMapping: AccountMapping } = require("../ams-v2/models.cjs");
        const Profile = require("../api-server/models/profiles.model");
        const Config = require("../api-server/models/config.model");

        if (cmd === "list") {
            const rows = await AccountMapping.find({}).sort({ advertiserAccountId: 1 }).lean();
            console.log(`${rows.length} mapping(s)`);
            for (const r of rows) {
                console.log(`  ${r.advertiserAccountId}  ${r.realm}  config ${r.configId}  profile ${r.profileId}  marketplace ${r.marketplaceId || "-"}  ${r.status}  V2 ${r.v2Allowed ? "ALLOWED" : "not allowed"}`);
            }
        } else if (cmd === "map") {
            const mapping = await mapAccount({ AccountMapping, Profile, Config }, {
                advertiserAccountId: arg("account"),
                realm: String(arg("realm", "")).toUpperCase(),
                configId: arg("config"),
                profileId: arg("profile"),
                marketplaceId: arg("marketplace", null),
                allow: flag("allow") ? true : undefined,
            });
            console.log(`Mapped ${mapping.advertiserAccountId} -> config ${mapping.configId} profile ${mapping.profileId} (${mapping.realm}), V2 ${mapping.v2Allowed ? "ALLOWED" : "not allowed (add --allow or run allow)"}`);
        } else if (cmd === "allow" || cmd === "disallow") {
            const count = await setAllowed({ AccountMapping }, { advertiserAccountId: arg("account"), configId: arg("config", null), profileId: arg("profile", null) }, cmd === "allow");
            console.log(`${cmd === "allow" ? "Allowed" : "Disallowed"} ${count} mapping(s) for ${arg("account")}`);
        } else if (cmd === "discover") {
            const { loadAmsV2Config } = require("../ams-v2/config.cjs");
            const { createAdsApi, ENDPOINTS } = require("../ams-v2/adsApi.cjs");
            const config = loadAmsV2Config({ requireComplete: true });
            const realm = config.realms.find((r) => r.realm === String(arg("realm", "")).toUpperCase());
            if (!realm) throw new Error("--realm NA|EU|FE is required and must be configured");
            const response = await createAdsApi().queryAdvertiserAccounts(realm, arg("config"), {});
            console.log(`POST ${realm.apiBaseUrl}${ENDPOINTS.queryAdvertiserAccounts} -> HTTP ${response.status}`);
            console.log(JSON.stringify(response.data, null, 2));
            console.log("\nFind the amzn1.ads-account.g.… id of the advertiser above, then run the map command.");
        } else {
            console.log("Commands: list | map | allow | disallow | discover  (see the top of this file)");
        }
    } finally {
        await db.disconnect();
    }
}, { exit: cmd === "discover" });
