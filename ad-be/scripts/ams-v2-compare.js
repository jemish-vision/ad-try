/**
 * AMS V2 shadow comparison for one profile and day: V1 hourly data vs published V2 rows.
 * Read-only. Exit code 0 = traffic matches, 2 = differences found.
 *
 * Usage:
 *   node scripts/ams-v2-compare.js --config <configId> --profile <profileId> --date 2026-11-30 [--details] [--cost-tolerance 0.01]
 */

require("dotenv").config();
const db = require("../ams-v2/db.cjs");
const { compareDay } = require("../ams-v2/compare.cjs");
const { readPublishedRows } = require("../ams-v2/generations.cjs");
const { arg, flag, run } = require("../ams-v2/cli.cjs");

run(async () => {
    const configId = arg("config");
    const profileId = Number(arg("profile"));
    const reportDate = arg("date");
    if (!configId || !profileId || !/^\d{4}-\d{2}-\d{2}$/.test(reportDate || "")) throw new Error("Give --config <id> --profile <id> --date YYYY-MM-DD");
    await db.connect();
    try {
        const models = require("../ams-v2/models.cjs");
        const V1Hourly = require("../api-server/models/keywordsHourlyPerformanceSchema.model");
        const partition = { configId: new db.mongoose.Types.ObjectId(configId), profileId, reportDate };
        const v1Rows = await V1Hourly.find({ configId: partition.configId, profileId, reportDate })
            .select("type campaignId startTime impressions clicks spends sales orders units").lean();
        const published = await readPublishedRows({ Publication: models.amsV2Publication, ReportRow: models.amsV2ReportRow }, partition, { grain: "HOURLY" });
        if (published.generation === null) {
            console.log(`No published V2 data for profile ${profileId} on ${reportDate} yet (V1 has ${v1Rows.length} hourly rows).`);
            process.exitCode = 2;
            return;
        }
        const result = compareDay(v1Rows, published.rows, { impressions: 0, clicks: 0, cost: Number(arg("cost-tolerance", "0.01")) });
        const { summary, totals } = result;
        console.log(`Profile ${profileId}, ${reportDate}: V1 ${v1Rows.length} hourly rows, V2 generation ${published.generation} with ${published.rows.length} hourly rows\n`);
        console.log("Totals          V1                     V2");
        for (const metric of ["impressions", "clicks", "cost", "sales", "orders", "units"]) {
            console.log(`  ${metric.padEnd(12)}  ${String(totals.v1[metric]).padEnd(22)} ${totals.v2[metric]}${["sales", "orders", "units"].includes(metric) ? "   (attribution differs; information only)" : ""}`);
        }
        console.log(`\nCampaign-hours: ${summary.campaignHours}  match ${summary.trafficMatch}  DIFFERENT ${summary.trafficMismatch}  only V1 ${summary.onlyV1}  only V2 ${summary.onlyV2}`);
        const shown = result.lines.filter((l) => flag("details") || l.where !== "match");
        for (const line of shown.slice(0, flag("details") ? Infinity : 50)) {
            console.log(`  ${line.where.padEnd(9)} ${line.adProduct} campaign ${line.campaignId} ${line.startTime}: `
                + `impressions ${line.v1.impressions}/${line.v2.impressions}, clicks ${line.v1.clicks}/${line.v2.clicks}, cost ${line.v1.cost}/${line.v2.cost}`);
        }
        console.log(summary.ok ? "\nOK: traffic matches." : "\nDIFFERENCES: investigate before any switch to V2 (see the runbook).");
        process.exitCode = summary.ok ? 0 : 2;
    } finally {
        await db.disconnect();
    }
});
