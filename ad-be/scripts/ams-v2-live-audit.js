"use strict";

// Intentionally does not load .env, start a worker or construct AWS/Redis clients.
const { MongoClient } = require("mongoose").mongo;
const { sourceAt } = require("../ams-v2/sourceOwnership.cjs");
const { REALMS } = require("../ams-v2/config.cjs");

const AD_PRODUCTS = ["SP", "SB", "SD"];
const RETAINED = {
    budget: ["budget-usage"],
    campaigns: ["ads-campaign-management-campaigns", "campaigns"],
    adGroups: ["ads-campaign-management-adgroups", "adgroups"],
    targets: ["ads-campaign-management-targets", "targets"],
};

const key = ({ configId, profileId }) => `${configId}/${profileId}`;
const scopedTo = (rows, scope) => rows.filter(row => key(row) === key(scope));

async function main() {
    const uri = process.env.AMS_LIVE_AUDIT_MONGO_URI;
    if (!uri || !/^mongodb(?:\+srv)?:\/\//.test(uri)) {
        throw Object.assign(new Error("Set AMS_LIVE_AUDIT_MONGO_URI to an explicit read-only MongoDB connection URI."), { safe: true });
    }
    const client = new MongoClient(uri, { appName: "ams-v2-live-read-only-audit", serverSelectionTimeoutMS: 8000, maxPoolSize: 5 });
    const now = new Date();
    const recentDate = new Date(+now - 48 * 3600000).toISOString().slice(0, 10);
    const maxTimeMS = 12000;
    try {
        await client.connect();
        const db = client.db();
        if (["admin", "config", "local", "test"].includes(db.databaseName)) {
            throw Object.assign(new Error("Include the application database name in AMS_LIVE_AUDIT_MONGO_URI."), { safe: true });
        }
        const find = (name, filter, projection) => db.collection(name).find(filter, { maxTimeMS, projection }).toArray();
        const [profiles, v1, mappings, subscriptions, ownership, fileStates] = await Promise.all([
            find("profiles", {}, { name: 1, profileId: 1, configId: 1, countryCode: 1, amazonUrl: 1, isActive: 1, isAdsSyncEnabled: 1 }),
            find("amssubscriptions", { status: "ACTIVE" }, { profileId: 1, configId: 1, dataset: 1 }),
            find("amsv2accountmappings", { status: "ACTIVE", v2Allowed: true }, { profileId: 1, configId: 1, advertiserAccountId: 1, realm: 1 }),
            find("amsv2subscriptions", { isCurrent: true, datasetId: "ads-performance-v1" }, { advertiserAccountId: 1, realm: 1, localState: 1, remoteStatus: 1 }),
            find("amsv2sourceownerships", {}, { profileId: 1, configId: 1, adProduct: 1, metricContract: 1, intervals: 1 }),
            db.collection("amsv2filetasks").aggregate([
                { $group: { _id: { realm: "$realm", state: "$state" }, files: { $sum: 1 }, oldestCreatedAt: { $min: "$createdAt" } } },
            ], { maxTimeMS }).toArray(),
        ]);
        const output = [];
        for (const profile of profiles) {
            const scope = { profileId: profile.profileId, configId: profile.configId };
            const host = URL.canParse(profile.amazonUrl) ? new URL(profile.amazonUrl).hostname : null;
            const realm = Object.keys(REALMS).find(value => REALMS[value].apiHost === host) || null;
            const scopedMappings = scopedTo(mappings, scope).filter(mapping => mapping.realm === realm);
            const attached = subscriptions.filter(sub => scopedMappings.some(mapping => mapping.advertiserAccountId === sub.advertiserAccountId && mapping.realm === sub.realm));
            const legacy = new Set(scopedTo(v1, scope).map(row => row.dataset));
            const owned = scopedTo(ownership, scope);
            const products = {};
            const v2Products = [];
            for (const product of AD_PRODUCTS) {
                const source = (contract) => sourceAt(owned.find(row => row.adProduct === product && (row.metricContract || "performance") === contract), now);
                products[product] = { performance: source("performance"), management: source("management") };
                if (products[product].performance === "V2") v2Products.push(product);
            }
            const latestPublished = scopedMappings.length ? await db.collection("amsv2publications").findOne(
                { ...scope, generationId: { $ne: null } }, { sort: { reportDate: -1 }, projection: { reportDate: 1 }, maxTimeMS },
            ) : null;
            if (v2Products.length) {
                const covered = await db.collection("keywordshourlyperformances").distinct("type",
                    { ...scope, source: "AMS_V2", reportDate: { $gte: recentDate }, type: { $in: v2Products } }, { maxTimeMS },
                );
                for (const product of v2Products) products[product].recentV2ReportRows = covered.includes(product);
            }
            const retainedV1 = Object.fromEntries(Object.entries(RETAINED).map(([feed, aliases]) => [feed, aliases.some(alias => legacy.has(alias))]));
            output.push({
                ...scope, name: profile.name, country: profile.countryCode, realm, active: profile.isActive === true, adsSync: profile.isAdsSyncEnabled === true,
                localMappingCount: scopedMappings.length,
                v2Subscriptions: attached.map(({ localState, remoteStatus }) => ({ localState, remoteStatus })),
                lastPublishedV2Day: latestPublished?.reportDate || null, products, retainedV1,
                v1PerformanceFeeds: [...legacy].filter(name => /^(sp|sb|sd)-(traffic|conversion)$/.test(name)).sort(),
            });
        }
        console.log(JSON.stringify({
            database: db.databaseName, auditedAt: now, v2ReportRowsCheckedFrom: recentDate, profileCount: output.length,
            profilesReadingAnyV2Performance: output.filter(row => Object.values(row.products).some(product => product.performance === "V2")).length,
            fileStates, profiles: output,
        }, null, 2));
    } finally {
        await client.close();
    }
}

main().catch(error => {
    console.error(error.safe ? error.message : `Audit failed (${error.codeName || error.name}). Check the read-only connection and indexes.`);
    process.exitCode = 1;
});
