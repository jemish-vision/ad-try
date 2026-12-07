/**
 * Read-only parity: legacy Ads list endpoints vs the Unified (adsApi/v1) read adapter, for one
 * advertising profile (ADS-05/06/07).
 *
 * Read-only by construction:
 *   - MongoDB: two findOne reads through the native driver (no models, no writes), then the
 *     connection is closed before Amazon is called. Point UNIFIED_PARITY_MONGO_URI at a read-only
 *     user when you can.
 *   - Amazon: the refresh token is exchanged for an access token in memory. The production auth
 *     helper is not used, so no token, Redis entry or account status is written. Only list/query
 *     calls are made; nothing is created, updated or archived.
 *   - Output: a JSON report. IDs and names are replaced by salted hashes unless --raw-ids is given.
 *
 * Usage:
 *   node scripts/unified-ads-read-parity.js --config <configId> --profile <profileId> [--slices SP.campaigns,SB.adGroups] [--out report.json] [--raw-ids]
 *
 * Slices: portfolios, SP.campaigns, SB.campaigns, SD.campaigns, SP.adGroups, SB.adGroups, SD.adGroups,
 *         SP.ads, SB.ads, SD.ads, SP.productTargets, SD.productTargets
 *
 * Exit code: 0 = every slice run passed, 2 = a slice failed, had no data or could not run, 1 = error.
 */

require("dotenv").config();
const fs = require("node:fs");
const crypto = require("node:crypto");
const axios = require("axios");
const { MongoClient, ObjectId } = require("mongoose").mongo;
const { decrypt } = require("../api-server/helper/crypto.helper");
const unified = require("../api-server/services/unifiedAdsRead.service");
const { SLICES, compareSlice, redactSlice, inProductTargetSlice, createReadOnlyAdsReader } = require("../api-server/services/unifiedAdsParity.service");

const arg = (name, fallback = null) => {
    const index = process.argv.indexOf(`--${name}`);
    return index > -1 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);
const safeDecrypt = (value) => { try { return value ? decrypt(value) : value; } catch { return value; } };

const PAGE = 100;

// Legacy reads, with the same paths, media types and bodies the production sync sends.
const V3 = {
    "SP.campaigns": { path: "/sp/campaigns/list", media: "application/vnd.spCampaign.v3+json", list: "campaigns" },
    "SP.adGroups": { path: "/sp/adGroups/list", media: "application/vnd.spAdGroup.v3+json", list: "adGroups" },
    "SP.ads": { path: "/sp/productAds/list", media: "application/vnd.spProductAd.v3+json", list: "productAds" },
    "SP.productTargets": { path: "/sp/targets/list", media: "application/vnd.sptargetingClause.v3+json", list: "targetingClauses" },
    "SB.campaigns": { path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json", list: "campaigns" },
    "SB.adGroups": { path: "/sb/v4/adGroups/list", media: "application/vnd.sbadgroupresource.v4+json", list: "adGroups" },
    "SB.ads": { path: "/sb/v4/ads/list", media: "application/json", accept: "application/vnd.sbAdCreativeResource.v4+json", list: "ads" },
    portfolios: { path: "/portfolios/list", media: "application/json", accept: "application/vnd.spPortfolio.v3+json", list: "portfolios" },
};
const SD_GET = { "SD.campaigns": "/sd/campaigns", "SD.adGroups": "/sd/adGroups", "SD.ads": "/sd/productAds", "SD.productTargets": "/sd/targets" };

async function legacyList(request, baseUrl, headers, slice) {
    const items = [];
    if (V3[slice]) {
        const { path, media, accept, list } = V3[slice];
        const seen = new Set();
        let nextToken;
        do {
            const response = await request({ method: "POST", url: `${baseUrl}${path}`, data: { ...(slice === "portfolios" ? {} : { maxResults: PAGE }),
                // Ad Blackout Diagnostics asks for extended data; without it the serving fields would be blank on both sides.
                ...(slice === "SB.ads" ? { includeExtendedDataFields: true } : {}), ...(nextToken ? { nextToken } : {}) },
                headers: { ...headers, "Content-Type": media, Accept: accept || media } });
            const page = response?.data?.[list];
            if (!Array.isArray(page)) throw new Error(`${path} returned no ${list} array`);
            items.push(...page);
            nextToken = response.data.nextToken || undefined;
            if (nextToken && seen.has(nextToken)) throw new Error(`${path} returned a repeated nextToken`);
            if (nextToken) seen.add(nextToken);
        } while (nextToken);
        return items;
    }
    const path = SD_GET[slice];
    for (let startIndex = 0; ; startIndex += PAGE) {
        const response = await request({ method: "GET", url: `${baseUrl}${path}?startIndex=${startIndex}&count=${PAGE}`, headers: { ...headers, "Content-Type": "application/json" } });
        if (!Array.isArray(response?.data)) throw new Error(`${path} returned no array`);
        items.push(...response.data);
        if (response.data.length < PAGE) return items;
    }
}

async function unifiedList(request, baseUrl, headers, slice) {
    const [product, entity] = slice === "portfolios" ? [null, "portfolios"] : slice.split(".");
    const query = (name) => unified.queryAll({ request, baseUrl, headers, entity: name, adProduct: product && unified.AD_PRODUCT[product] });
    if (entity === "portfolios") return { items: (await query("portfolios")).map(unified.toLegacyPortfolio), outOfSlice: 0 };
    if (entity === "campaigns") return { items: (await query("campaigns")).map((c) => unified.toLegacyCampaign(product, c)), outOfSlice: 0 };
    if (entity === "adGroups") return { items: (await query("adGroups")).map((g) => unified.toLegacyAdGroup(product, g)), outOfSlice: 0 };
    if (entity === "ads") {
        const ads = await query("ads");
        // SP/SD legacy lists hold product ads only.
        const kept = product === "SB" ? ads : ads.filter((a) => a.adType === "PRODUCT_AD");
        return { items: kept.map((a) => unified.toLegacyAd(product, a)), outOfSlice: ads.length - kept.length };
    }
    if (entity === "productTargets") {
        const targets = await query("targets");
        const mapped = targets.map((t) => unified.toLegacyProductTarget(product, t));
        return { items: mapped.filter(Boolean), outOfSlice: mapped.filter((m) => !m).length };
    }
    throw new Error(`Unknown slice: ${slice}`);
}

async function main() {
    const configId = arg("config");
    const profileId = Number(arg("profile"));
    const slices = (arg("slices") || Object.keys(SLICES).join(",")).split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = slices.filter((s) => !SLICES[s]);
    if (!configId || !ObjectId.isValid(configId) || !profileId || unknown.length) {
        throw new Error(`Give --config <id> --profile <id> [--slices ${Object.keys(SLICES).join(",")}]${unknown.length ? `; unknown: ${unknown.join(",")}` : ""}`);
    }
    const uri = process.env.UNIFIED_PARITY_MONGO_URI || process.env.MONGO_URI || process.env.DB_URL;
    if (!uri) throw new Error("Set UNIFIED_PARITY_MONGO_URI (preferably a read-only user) or MONGO_URI");

    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000, readPreference: "secondaryPreferred" });
    await client.connect();
    let profile, config;
    try {
        const db = client.db();
        profile = await db.collection("profiles").findOne({ configId: new ObjectId(configId), profileId }, { projection: { amazonUrl: 1 } });
        config = await db.collection("configs").findOne({ _id: new ObjectId(configId) }, { projection: { adsClientId: 1, adsClientSeceret: 1, adsRefressToken: 1, isActive: 1 } });
    } finally {
        await client.close();
    }
    if (!profile?.amazonUrl) throw new Error("Profile not found or has no Ads API URL");
    if (!config?.adsRefressToken) throw new Error("Ads account is not connected");

    const clientId = config.adsClientId || process.env.AMAZON_ADS_CLIENT_ID;
    const request = createReadOnlyAdsReader({
        http: (options) => axios({ ...options, timeout: 60_000 }),
        authUrl: process.env.AUTH_LINK || "https://api.amazon.com/auth/o2/token",
        credentials: { clientId, clientSecret: safeDecrypt(config.adsClientSeceret) || process.env.AMAZON_ADS_CLIENT_SECRET, refreshToken: safeDecrypt(config.adsRefressToken) },
    });
    const legacyHeaders = { "Amazon-Advertising-API-ClientId": clientId, "Amazon-Advertising-API-Scope": String(profileId) };
    const unifiedHeaders = unified.buildHeaders({ clientId, profileId });
    delete unifiedHeaders.Authorization; // the reader adds the in-memory token

    const salt = crypto.randomBytes(8).toString("hex");
    const results = [];
    for (const slice of slices) {
        try {
            const product = slice.split(".")[0];
            let legacy = await legacyList(request, profile.amazonUrl, legacyHeaders, slice);
            let legacyOutOfSlice = 0;
            if (slice.endsWith(".productTargets")) {
                const kept = legacy.filter((t) => inProductTargetSlice(product, t));
                legacyOutOfSlice = legacy.length - kept.length;
                legacy = kept;
            }
            const { items, outOfSlice } = await unifiedList(request, profile.amazonUrl, unifiedHeaders, slice);
            const result = { ...compareSlice(slice, legacy, items), outOfSlice: { legacy: legacyOutOfSlice, unified: outOfSlice } };
            results.push(result);
            console.log(`${slice.padEnd(18)} ${result.status.toUpperCase().padEnd(8)} legacy ${result.legacyCount}  unified ${result.unifiedCount}  matched ${result.matched}`
                + `  legacy-only ${result.legacyOnly}  unified-only ${result.unifiedOnly}`
                + (Object.keys(result.fieldDiffs).length ? `  field diffs ${JSON.stringify(result.fieldDiffs)}` : "")
                + (legacyOutOfSlice || outOfSlice ? `  out of slice legacy ${legacyOutOfSlice} / unified ${outOfSlice}` : ""));
        } catch (error) {
            const status = error?.response?.status;
            results.push({ slice, status: "incomplete", passed: false, error: `${status ? `HTTP ${status}: ` : ""}${error.message}` });
            console.log(`${slice.padEnd(18)} INCOMPLETE ${status ? `HTTP ${status}: ` : ""}${error.message}`);
        }
    }

    const shown = flag("raw-ids") ? results : results.map((r) => (r.examples ? redactSlice(r, salt) : r));
    const out = arg("out", `unified-ads-parity-${profileId}.json`);
    fs.writeFileSync(out, JSON.stringify({ profile: `#${crypto.createHash("sha256").update(`${salt}:${profileId}`).digest("hex").slice(0, 10)}`,
        redacted: !flag("raw-ids"), generatedAt: new Date().toISOString(), slices: shown }, null, 2));
    console.log(`\nReport written to ${out}${flag("raw-ids") ? " WITH RAW IDS: keep it local and delete it when done" : " (IDs and names redacted)"}.`);
    process.exitCode = results.length && results.every((r) => r.passed) ? 0 : 2;
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
