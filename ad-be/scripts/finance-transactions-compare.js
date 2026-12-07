/**
 * Finance v0 vs Finances 2024-06-19 comparison for one seller profile and date range (SP-02).
 *
 * Read-only: it reads the profile, marketplace and seller credentials from MongoDB, calls both
 * Amazon read operations for the same posted-date windows, and writes a JSON report file.
 * It writes nothing to MongoDB and does not touch the production Finance writer.
 *
 * The report holds order IDs and amounts. Keep it local and delete it when done.
 *
 * Usage:
 *   node scripts/finance-transactions-compare.js --config <configId> --profile <profileId> --from 2026-11-01 --to 2026-11-07 [--out report.json] [--details]
 *
 * Exit code: 0 = every order matches and every SAFE-T claim was found, 2 = differences found.
 */

require("dotenv").config();
const fs = require("node:fs");
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const { compareWindow, fetchTransactions, mergeV0Pages } = require("../api-server/services/financeTransactions.service");

const arg = (name, fallback = null) => {
    const index = process.argv.indexOf(`--${name}`);
    return index > -1 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

async function fetchV0(request, { endpoint, accessToken, meta, postedAfter, postedBefore }) {
    const pages = [];
    const seen = new Set();
    let nextToken = null;
    do {
        const url = nextToken
            ? `${endpoint}/finances/v0/financialEvents?NextToken=${encodeURIComponent(nextToken)}`
            : `${endpoint}/finances/v0/financialEvents?PostedAfter=${encodeURIComponent(postedAfter)}&PostedBefore=${encodeURIComponent(postedBefore)}`;
        const response = await request({ method: "GET", url, headers: { "x-amz-access-token": accessToken, "Content-Type": "application/json" }, meta });
        const payload = response?.data?.payload;
        if (!payload?.FinancialEvents) throw new Error("financialEvents returned no FinancialEvents");
        pages.push(payload.FinancialEvents);
        nextToken = payload.NextToken || null;
        if (nextToken && seen.has(nextToken)) throw new Error("financialEvents returned a repeated NextToken");
        if (nextToken) seen.add(nextToken);
    } while (nextToken);
    return mergeV0Pages(pages);
}

async function main() {
    const configId = arg("config");
    const profileId = Number(arg("profile"));
    const from = arg("from");
    const to = arg("to", from);
    if (!configId || !profileId || !/^\d{4}-\d{2}-\d{2}$/.test(from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(to || "")) {
        throw new Error("Give --config <id> --profile <id> --from YYYY-MM-DD [--to YYYY-MM-DD]");
    }
    const uri = process.env.MONGO_URI || process.env.DB_URL;
    if (!uri) throw new Error("MONGO_URI is not set");
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
    try {
        const profileSchema = require("../api-server/models/profiles.model");
        const marketPlaceConfigSchema = require("../api-server/models/marketPlaceConfig.model");
        const { getSPAccessToken } = require("../api-server/helper/common");
        const amazonAxios = require("../api-server/helper/amazonAxios");
        const { retryWithBackoff } = require("../api-server/helper/retryHelper");

        const profile = await profileSchema.findOne({ configId: new mongoose.Types.ObjectId(configId), profileId }).lean();
        if (!profile) throw new Error("Profile not found");
        const marketplace = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();
        if (!marketplace?.endPoint) throw new Error("Marketplace configuration not found");
        const token = await getSPAccessToken(profile.configId, profile.profileId);
        if (!token?.spAccessToken) throw new Error("Seller Central account is not connected");

        const timezone = profile.timezone || "UTC";
        const request = (options) => retryWithBackoff(() => amazonAxios(options));
        const meta = { configId: profile.configId, tokenKey: "spAccessToken", sp: true, profileId: profile.profileId };
        const days = [];
        for (let day = moment.tz(from, timezone); day.format("YYYY-MM-DD") <= to; day.add(1, "day")) {
            const reportDate = day.format("YYYY-MM-DD");
            // The same window the production writer uses for this report date.
            const postedAfter = moment.tz(reportDate, timezone).startOf("day").utc().format("YYYY-MM-DDTHH:mm:ss[Z]");
            const postedBefore = moment.tz(reportDate, timezone).endOf("day").utc().format("YYYY-MM-DDTHH:mm:ss[Z]");
            if (moment.utc(postedBefore).isAfter(moment.utc().subtract(3, "minutes"))) {
                console.log(`${reportDate}: skipped, the window has not closed yet`);
                continue;
            }
            const window = { endpoint: marketplace.endPoint, accessToken: token.spAccessToken, meta, postedAfter, postedBefore };
            const v0Events = await fetchV0(request, window);
            const transactions = await fetchTransactions({ request, ...window });
            const result = compareWindow(v0Events, transactions);
            days.push({ reportDate, postedAfter, postedBefore, ...result });
            const s = result.summary;
            console.log(`${reportDate}: orders v0 ${s.v0Orders} / v2024 ${s.v2024Orders}  match ${s.match}  differ ${s.amountDiffers}  v0-only ${s.v0Only}  v2024-only ${s.v2024Only}`
                + `  SAFE-T ${s.safetClaimsFound}/${s.safetClaims}  order item IDs found ${s.v0OrderItemIdsFoundInV2024}/${s.v0OrderItemIds}`);
            if (flag("details")) {
                for (const order of result.orders.filter((o) => o.status !== "match")) {
                    console.log(`    ${order.orderId}  ${order.status}  v0 ${order.v0Net}  v2024 ${order.v2024Net}  diff ${order.diff}`);
                }
                for (const claim of result.safetClaims.filter((c) => !c.foundInV2024)) console.log(`    SAFE-T claim ${claim.claimId} (${claim.amount} ${claim.currencyCode}) not in v2024`);
            }
        }

        const out = arg("out", `finance-compare-${profileId}-${from}-${to}.json`);
        fs.writeFileSync(out, JSON.stringify({ profileId, configId, from, to, generatedAt: new Date().toISOString(), days }, null, 2));
        console.log(`\nReport written to ${out}. It contains order IDs and amounts: keep it local and delete it when done.`);

        const clean = days.every((d) => d.summary.amountDiffers === 0 && d.summary.v0Only === 0 && d.summary.v2024Only === 0
            && d.summary.safetClaimsFound === d.summary.safetClaims && d.summary.v2024MissingAmounts === 0);
        process.exitCode = clean ? 0 : 2;
    } finally {
        await mongoose.disconnect();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
