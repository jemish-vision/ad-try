/**
 * AMS V2: create file tasks by listing the V2 data bucket(s). Read-only on S3; never touches SQS.
 * Dry run by default (only counts); --apply creates the tasks.
 *
 * Usage:
 *   node scripts/ams-v2-scan.js [--realm NA|EU|FE] [--prefix streamDatasetId=ads-performance-v1/] [--limit 100] [--all-files] [--apply]
 */

require("dotenv").config();
const { S3Client } = require("@aws-sdk/client-s3");
const { loadAmsV2Config, awsClientOptions } = require("../ams-v2/config.cjs");
const { scanBucket } = require("../ams-v2/scan.cjs");
const db = require("../ams-v2/db.cjs");
const { arg, flag, run } = require("../ams-v2/cli.cjs");

run(async () => {
    const config = loadAmsV2Config({ requireComplete: true });
    const only = arg("realm");
    const realms = config.realms.filter((realm) => !only || realm.realm === only.toUpperCase());
    if (!realms.length) throw new Error(`No configured realm matches --realm ${only}`);
    const apply = flag("apply");
    const limit = arg("limit") ? Number(arg("limit")) : Infinity;

    if (apply) await db.connect();
    const models = apply ? require("../ams-v2/models.cjs") : null;
    try {
        for (const realm of realms) {
            const s3 = new S3Client(awsClientOptions(config, realm));
            try {
                const counts = await scanBucket({
                    s3,
                    models: models && { FileTask: models.amsV2FileTask },
                    realm,
                    prefix: arg("prefix", ""),
                    onlyParquet: !flag("all-files"),
                    dryRun: !apply,
                    limit,
                });
                console.log(`[${realm.realm}] listed ${counts.listed}, matched ${counts.matched}`
                    + (apply ? `, new tasks ${counts.created}, reset ${counts.reset}` : " (dry run: add --apply to create tasks)"));
            } finally {
                s3.destroy();
            }
        }
    } finally {
        if (apply) await db.disconnect();
    }
});
