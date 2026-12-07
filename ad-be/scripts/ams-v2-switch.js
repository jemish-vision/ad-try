/**
 * AMS V2: switch one profile's reports from V1 to V2 from a whole UTC hour on, or roll back.
 * Dry run unless --apply. Needs AMS_V2_MODE=live for a switch to V2, and Redis (cache refresh).
 *
 * Usage:
 *   node scripts/ams-v2-switch.js status --config <configId> --profile <profileId>
 *   node scripts/ams-v2-switch.js to-v2  --config <configId> --profile <profileId> --from 2026-12-01T00:00:00Z [--ad-product SP|SB|SD] [--apply] [--force]
 *   node scripts/ams-v2-switch.js to-v1  --config <configId> --profile <profileId> --from 2026-12-01T00:00:00Z [--ad-product SP|SB|SD] [--apply]
 *
 *   ...add --contract management to switch only budget and campaign-state tracking (V2 polling
 *   instead of V1 budget-usage messages); no report rows move.
 *
 * --from must be a whole UTC hour. Without --ad-product all of SP, SB and SD switch.
 * to-v2 refuses when a day from the boundary has no published V2 data (use --force to accept).
 * If the command stops halfway, run it again with the same arguments.
 */

require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { loadAmsV2Config } = require("../ams-v2/config.cjs");
const { loadMapping } = require("../ams-v2/mapping.cjs");
const { createOwnershipCache } = require("../ams-v2/ownershipCache.cjs");
const { loadOwnership, segments } = require("../ams-v2/sourceOwnership.cjs");
const { switchSource, missingCoverage, inspectPublishedCoverage, datesFrom, AD_PRODUCTS, WRITER_REFRESH_WAIT_MS } = require("../ams-v2/switch.cjs");
const { invalidateProfileCaches } = require("../ams-v2/caches.cjs");
const { withProfileActivationLease, cancelActivation } = require("../ams-v2/activation.cjs");
const { assertIndexesReady } = require("../ams-v2/indexPlan.cjs");
const { arg, flag, command, run } = require("../ams-v2/cli.cjs");

const cmd = command();
const log = (level, message) => console.log(`${new Date().toISOString()} ${level.toUpperCase()} ${message}`);

run(async () => {
    const config = loadAmsV2Config({ requireComplete: true });
    const configIdText = arg("config");
    const profileId = Number(arg("profile"));
    if (!configIdText || !profileId) throw new Error("Give --config <configId> --profile <profileId>");
    await db.connect();
    try {
        const v2 = require("../ams-v2/models.cjs");
        const models = {
            SourceOwnership: v2.amsV2SourceOwnership,
            Publication: v2.amsV2Publication,
            ReportRow: v2.amsV2ReportRow,
            Shadow: v2.amsV2V1ShadowHourly,
            Hourly: require("../api-server/models/keywordsHourlyPerformanceSchema.model"),
            SP: require("../api-server/models/campaign.model"),
            SB: require("../api-server/models/sbCampaign.model"),
            SD: require("../api-server/models/sdCampaign.model"),
            Profile: require("../api-server/models/profiles.model"),
        };
        const configId = new db.mongoose.Types.ObjectId(configIdText);
        const adProducts = arg("ad-product") ? [arg("ad-product").toUpperCase()] : AD_PRODUCTS;
        if (adProducts.some((p) => !AD_PRODUCTS.includes(p))) throw new Error("--ad-product must be SP, SB or SD");

        const contract = arg("contract", "performance");
        if (!["performance", "management"].includes(contract)) throw new Error("--contract must be performance or management");
        if (cmd === "status") {
            const now = new Date();
            for (const metricContract of ["performance", "management"]) {
                for (const adProduct of AD_PRODUCTS) {
                    const doc = await loadOwnership(models.SourceOwnership, { configId, profileId, adProduct, metricContract });
                    const pieces = segments(doc, new Date(now.getTime() - 30 * 86_400_000), now)
                        .map((p) => `${p.source} ${p.from.toISOString().slice(0, 13)}h → ${p.to.toISOString().slice(0, 13)}h`);
                    console.log(`${metricContract.padEnd(11)} ${adProduct}: revision ${doc?.revision || 0}; last 30 days: ${pieces.join(" | ")}`);
                }
            }
            const onV2 = await createOwnershipCache(models.SourceOwnership, { ttlMs: 0 }).profileHasV2(configId, profileId);
            const paused = (name) => (onV2 && String(process.env[name] || "").trim().toLowerCase() !== "true" ? `paused (${name} is not true)` : "running");
            console.log(`\nProfile on V2: ${onV2 ? "yes" : "no"}. Automatic rules: ${paused("AMS_V2_AUTOMATION_ENABLED")}. Customer alerts: ${paused("AMS_V2_CUSTOMER_ALERTS_ENABLED")}.`);
            return;
        }
        if (!["to-v2", "to-v1"].includes(cmd)) {
            console.log("Commands: status | to-v2 | to-v1  (see the top of this file)");
            return;
        }

        const source = cmd === "to-v2" ? "V2" : "V1";
        const boundary = new Date(arg("from"));
        if (!Number.isFinite(boundary.getTime()) || boundary.getTime() % 3_600_000 !== 0) throw new Error("--from must be a whole UTC hour, e.g. 2026-12-01T05:00:00Z");
        if (boundary > new Date()) throw new Error("--from must not be in the future");
        const profile = await models.Profile.findOne({ configId, profileId }).lean();
        if (!profile) throw new Error(`No profile ${profileId} under configuration ${configIdText}`);
        const dates = datesFrom(boundary, profile.timezone);

        if (source === "V2") {
            if (config.mode !== "live") throw new Error("AMS_V2_MODE is shadow: set AMS_V2_MODE=live before switching any profile to V2");
            const allowed = await v2.amsV2AccountMapping.findOne({ configId, profileId, status: "ACTIVE", v2Allowed: true }).lean();
            if (!allowed) throw new Error("This profile has no ACTIVE, V2-allowed account mapping");
            const mapping = loadMapping("ads-performance-v1");
            if (!mapping?.confirmed) throw new Error("The ads-performance-v1 mapping is not confirmed");
            if (contract === "performance") {
                const { missing, recent } = await missingCoverage(models, { configId, profileId }, dates, {
                    adProducts, boundary, timezone: profile.timezone, now: new Date(),
                });
                const show = (list) => list.slice(0, 30).join(", ") + (list.length > 30 ? ` … and ${list.length - 30} more` : "");
                if (recent.length) console.log(`Latest hours V2 has not published yet (normal; written when they arrive): ${show(recent)}`);
                if (missing.length) {
                    console.log(`Hours with V1 data but no published V2 data (${missing.length}): ${show(missing)}`);
                    if (!flag("force")) throw new Error("Refusing to switch: those hours would show no data. Wait for V2 to publish them (check the worker and node scripts/ams-v2-status.js), or add --force");
                }
                const { bad, publishable } = await inspectPublishedCoverage(models, { configId, profileId }, dates, { adProducts, boundary, profile, mapping });
                if (bad.length) {
                    console.log(`V2 rows that cannot be written in V1's report format (${bad.length}): ${show(bad)}`);
                    if (!flag("force")) throw new Error("Refusing to switch: those hours would show no data. Report the rows above before switching, or add --force");
                }
                if (!publishable) {
                    const message = "No published V2 hourly rows are available for the requested cutover.";
                    if (!flag("force")) throw new Error(message);
                    console.log(message);
                }
            }
        }

        console.log(`${flag("apply") ? "Switching" : "Dry run:"} profile ${profileId} ${adProducts.join("/")} ${contract} to ${source} from ${boundary.toISOString()}`
            + (contract === "performance" ? `; days affected: ${dates.join(", ")}` : " (no report rows move)"));
        if (!flag("apply")) {
            const v1Rows = await models.Hourly.countDocuments({ configId, profileId, reportDate: { $in: dates }, source: { $ne: "AMS_V2" } });
            const asideRows = await models.Shadow.countDocuments({ configId, profileId, reportDate: { $in: dates } });
            console.log(`Report rows on those days: ${v1Rows} V1 row(s) in reports, ${asideRows} in V1's side collection. Add --apply to switch.`);
            return;
        }
        if (contract === "performance") {
            await assertIndexesReady({ Activation: v2.amsV2Activation });
            await require("../ams-v2/materialize.cjs").assertV1TransferIndexes(models);
        }
        const context = {
            models,
            ownership: createOwnershipCache(models.SourceOwnership, { ttlMs: 0 }),
            mapping: loadMapping("ads-performance-v1") || { report: {} },
            invalidate: (p) => invalidateProfileCaches(p),
            log,
        };
        const request = {
            configId, profileId, adProducts, boundary, source, contract, force: flag("force"),
            note: `${cmd} via scripts/ams-v2-switch.js`,
            waitMs: Number(arg("wait-seconds", String(WRITER_REFRESH_WAIT_MS / 1000))) * 1000,
        };
        const result = contract === "performance"
            ? await withProfileActivationLease(v2.amsV2Activation, { configId, profileId }, async (assertActivationLease) => {
                await assertActivationLease();
                await cancelActivation(v2.amsV2Activation, { configId, profileId });
                return switchSource({ ...context, assertActivationLease }, request);
            })
            : await switchSource(context, request);
        console.log(`Done. Ownership revisions: ${JSON.stringify(result.recorded)}`);
    } finally {
        await db.disconnect();
    }
}, { exit: ["to-v2", "to-v1"].includes(cmd) });
