/**
 * AMS V2 stream subscriptions (V1 subscriptions are never touched).
 *
 * Usage:
 *   node scripts/ams-v2-subscriptions.js list
 *   node scripts/ams-v2-subscriptions.js create  --account amzn1.ads-account.g.XXX --realm EU [--dataset ads-performance-v1] [--apply]
 *   node scripts/ams-v2-subscriptions.js query   --realm EU --config <configId> --account <advertiserAccountId> [--next-token <token>]
 *   node scripts/ams-v2-subscriptions.js reconcile --realm EU
 *   node scripts/ams-v2-subscriptions.js adopt   --account amzn1.ads-account.g.XXX --realm EU --remote-id <streamSubscriptionId>   (record an existing one; no Amazon call)
 *   node scripts/ams-v2-subscriptions.js archive --realm EU --id <local record id> [--apply]
 *
 * create and archive are dry runs unless --apply is given. Calls to Amazon need Redis and the
 * configuration's Amazon Ads authorization (the same as the app).
 */

require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { loadAmsV2Config } = require("../ams-v2/config.cjs");
const subs = require("../ams-v2/subscriptions.cjs");
const { arg, flag, command, run } = require("../ams-v2/cli.cjs");

const cmd = command();
const show = (value) => JSON.stringify(value, null, 2);

run(async () => {
    await db.connect();
    try {
        const models = require("../ams-v2/models.cjs");
        const store = { Subscription: models.amsV2Subscription, AccountMapping: models.amsV2AccountMapping };
        const realmOf = () => {
            const config = loadAmsV2Config({ requireComplete: true });
            const realm = config.realms.find((r) => r.realm === String(arg("realm", "")).toUpperCase());
            if (!realm) throw new Error("--realm NA|EU|FE is required and must be configured in .env");
            return realm;
        };
        const api = () => require("../ams-v2/adsApi.cjs").createAdsApi();

        if (cmd === "list") {
            const rows = await store.Subscription.find({}).sort({ createdAt: -1 }).lean();
            console.log(`${rows.length} V2 subscription record(s)`);
            for (const r of rows) {
                console.log(`  ${r._id}  ${r.realm}  ${r.advertiserAccountId}  ${r.datasetId}  ${r.localState}${r.isCurrent ? "" : " (history)"}  remote ${r.remoteSubscriptionId || "-"} ${r.remoteStatus || ""}${r.lastError ? `\n      last error: ${String(r.lastError).slice(0, 300)}` : ""}`);
            }
        } else if (cmd === "create") {
            const realm = realmOf();
            const advertiserAccountId = arg("account");
            const datasetId = arg("dataset", subs.DEFAULT_DATASET);
            const request = subs.createRequestBody({ advertiserAccountId, realm, datasetId });
            if (!flag("apply")) {
                console.log(`Dry run. Would send POST ${realm.apiBaseUrl}/adsApi/v1/create/streamSubscriptions:\n${show(request)}`);
                console.log("\nAdd --apply to create it.");
                return;
            }
            const result = await subs.createSubscription(store, api(), { realm, advertiserAccountId, datasetId });
            console.log(`Result: ${result.status}`);
            if (result.response) console.log(`Amazon answered HTTP ${result.response.status}:\n${show(result.response.data)}`);
            console.log(`Record: ${show({ id: result.subscription?._id, localState: result.subscription?.localState, remoteSubscriptionId: result.subscription?.remoteSubscriptionId, lastError: result.subscription?.lastError })}`);
            if (result.status === "UNKNOWN") console.log("\nThe outcome is unknown. Do NOT create again: run reconcile first.");
        } else if (cmd === "adopt") {
            const result = await subs.adoptSubscription(store, { realm: realmOf(), advertiserAccountId: arg("account"), remoteSubscriptionId: arg("remote-id"), datasetId: arg("dataset", subs.DEFAULT_DATASET) });
            console.log(`${result.status}: record ${result.subscription._id} for remote ${result.subscription.remoteSubscriptionId}`);
        } else if (cmd === "query") {
            const realm = realmOf();
            const [configId, advertiserAccountId] = [arg("config"), arg("account")];
            if (!configId || !advertiserAccountId) throw new Error("query requires --config and --account");
            const response = await subs.querySubscriptionPage(api(), realm, configId, advertiserAccountId, arg("next-token"));
            console.log(`HTTP ${response.status}\n${show(response.data)}`);
            if (response.status !== 200) process.exitCode = 1;
        } else if (cmd === "reconcile") {
            const report = await subs.reconcile(store, api(), { realm: realmOf() });
            console.log(show(report));
        } else if (cmd === "archive") {
            const realm = realmOf();
            const id = arg("id");
            if (!flag("apply")) {
                console.log(`Dry run: would ask Amazon to delete V2 subscription record ${id}. Add --apply to do it.`);
                return;
            }
            const result = await subs.archiveSubscription(store, api(), { realm, id });
            console.log(`Result: ${result.status}`);
            if (result.response) console.log(`Amazon answered HTTP ${result.response.status}:\n${show(result.response.data)}`);
            if (result.status !== "ARCHIVED") console.log("The record stays ACTIVE. Check the answer above, then run reconcile.");
        } else {
            console.log("Commands: list | create | adopt | query | reconcile | archive  (see the top of this file)");
        }
    } finally {
        await db.disconnect();
    }
}, { exit: ["create", "query", "reconcile", "archive"].includes(cmd) });
