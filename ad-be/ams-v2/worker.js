/**
 * AMS V2 worker (service entry point).
 *
 *   node ams-v2/worker.js                 run continuously (systemd on live)
 *   node ams-v2/worker.js --once          one pass of everything, then exit (local checks)
 *   ...options: --no-capture  --no-files  --no-projector  --no-management
 *
 * Needs AMS_V2_ENABLED=true and the V2 indexes (node scripts/ams-v2-migrate.js --apply).
 * Management polling needs Redis and the configurations' Amazon Ads authorization; disable it
 * with --no-management when those are not available.
 * Stops gracefully on SIGINT/SIGTERM: current work finishes or is safely retried later.
 */

require("dotenv").config();
const os = require("node:os");
const crypto = require("node:crypto");
const { SQSClient } = require("@aws-sdk/client-sqs");
const { S3Client } = require("@aws-sdk/client-s3");
const db = require("./db.cjs");
const { loadAmsV2Config, awsClientOptions, describeAmsV2Config } = require("./config.cjs");
const { assertIndexesReady } = require("./indexPlan.cjs");
const { createService } = require("./service.cjs");
const { flag } = require("./cli.cjs");

const log = (level, message) => {
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [ams-v2] ${message}`;
    (level === "error" ? console.error : console.log)(line);
};

async function main() {
    const config = loadAmsV2Config();
    if (!config.enabled) {
        log("info", "AMS_V2_ENABLED is not true: nothing to do. Set it to true in .env to run the V2 worker.");
        return 0;
    }
    log("info", describeAmsV2Config(config));
    if (config.mode === "shadow") log("info", "Shadow mode: V2 data is collected and compared only; V1 stays the source of every report and action.");
    else log("info", "Live mode: hours switched to V2 (scripts/ams-v2-switch.js) are written into the report collections; profiles not switched still read V1.");

    await db.connect({ poolSize: Math.max(10, config.concurrency * 4) });
    const allModels = require("./models.cjs");
    await assertIndexesReady(allModels);

    const models = {
        Fact: allModels.amsV2Fact,
        FactConflict: allModels.amsV2FactConflict,
        Publication: allModels.amsV2Publication,
        FileTask: allModels.amsV2FileTask,
        Notification: allModels.amsV2Notification,
        Generation: allModels.amsV2Generation,
        ReportRow: allModels.amsV2ReportRow,
        AccountMapping: allModels.amsV2AccountMapping,
        Subscription: allModels.amsV2Subscription,
        Activation: allModels.amsV2Activation,
        Observation: allModels.amsV2ManagementObservation,
        SourceOwnership: allModels.amsV2SourceOwnership,
        Profile: require("../api-server/models/profiles.model"),
        // Report collections, written only in live mode for hours a profile has moved to V2.
        Hourly: require("../api-server/models/keywordsHourlyPerformanceSchema.model"),
        Shadow: allModels.amsV2V1ShadowHourly,
        SP: require("../api-server/models/campaign.model"),
        SB: require("../api-server/models/sbCampaign.model"),
        SD: require("../api-server/models/sdCampaign.model"),
    };
    if (config.mode === "live") await require("./materialize.cjs").assertV1TransferIndexes(models);
    const clients = new Map();
    const clientFor = (kind, realm) => {
        const key = `${kind}:${realm.realm}`;
        if (!clients.has(key)) clients.set(key, kind === "sqs" ? new SQSClient(awsClientOptions(config, realm)) : new S3Client(awsClientOptions(config, realm)));
        return clients.get(key);
    };
    const management = !flag("no-management");
    const service = createService({
        config,
        models,
        sqsFor: (realm) => clientFor("sqs", realm),
        s3For: (realm) => clientFor("s3", realm),
        fetchers: management ? () => require("./management.cjs").defaultFetchers() : null,
        owner: `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`,
        log,
    });
    const parts = { capture: !flag("no-capture"), files: !flag("no-files"), project: !flag("no-projector"), management };

    try {
        if (flag("once")) {
            const summary = await service.runOnce(parts);
            log("info", `one pass done: ${JSON.stringify(summary)}`);
            return summary.management?.failed ? 1 : 0;
        }
        const controller = new AbortController();
        const stop = (signal) => {
            if (controller.signal.aborted) return;
            log("info", `${signal}: stopping; current work finishes or is retried later`);
            controller.abort();
            setTimeout(() => { log("warn", "forced exit after 60s"); process.exit(1); }, 60_000).unref();
        };
        process.on("SIGINT", () => stop("SIGINT"));
        process.on("SIGTERM", () => stop("SIGTERM"));
        log("info", `running: ${Object.entries(parts).filter(([, on]) => on).map(([name]) => name).join(", ")}`);
        await service.start(controller.signal, parts);
        log("info", "stopped");
        return 0;
    } finally {
        for (const client of clients.values()) client.destroy();
        await db.disconnect();
    }
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        log("error", error?.stack || error?.message || String(error));
        process.exit(1);
    });
