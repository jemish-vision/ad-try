"use strict";

/**
 * AMS V2 account mapping: Global Advertiser Account -> AdvertiseIQ profile, plus the per-advertiser
 * V2 switch (v2Allowed). Rows of an account reach a profile only through an ACTIVE, allowed mapping.
 */

const GLOBAL_ACCOUNT = /^amzn1\.ads-account\.[a-z]\.[A-Za-z0-9._-]+$/;

function connectableMapping(mappings, realm, configId) {
    if (mappings.length !== 1) return null;
    const [mapping] = mappings;
    return mapping.status === "ACTIVE" && mapping.v2Allowed === true && mapping.realm === realm.realm
        && String(mapping.grantConfigId) === String(configId) ? mapping : null;
}

function profileCountry(value) {
    const country = String(value || "").trim().toUpperCase();
    return country === "UK" ? "GB" : country;
}

async function discoverProfileAccount(api, realm, configId, profile) {
    const matches = new Map();
    const seenTokens = new Set();
    const country = profileCountry(profile.countryCode);
    let nextToken;
    do {
        const { status, data } = await api.queryAdvertiserAccounts(realm, configId, nextToken ? { nextToken } : {});
        if (status === 401 || status === 403) return { status: "ADS_ACCESS_REQUIRED" };
        if (status !== 200 || !Array.isArray(data?.advertiserAccounts)) throw new Error(`Amazon account discovery returned an unexpected response (HTTP ${status}).`);

        for (const account of data.advertiserAccounts) {
            const id = account?.advertiserAccountId;
            if (account?.isGlobalAccount !== true || typeof id !== "string" || !/^amzn1\.ads-account\.g\.[A-Za-z0-9._-]+$/.test(id)
                || !Array.isArray(account.alternateIds)) continue;
            const alternates = account.alternateIds.filter((alternate) => String(alternate?.profileId) === String(profile.profileId));
            if (!alternates.length) continue;
            const verified = account.status?.statusCode === "APPROVED" && alternates.every((alternate) =>
                (!alternate.region || alternate.region === realm.realm)
                && (!alternate.countryCode || profileCountry(alternate.countryCode) === country));
            matches.set(id, verified && matches.get(id) !== false);
        }
        nextToken = data.nextToken;
        if (nextToken && (typeof nextToken !== "string" || seenTokens.has(nextToken) || seenTokens.size >= 100)) {
            throw new Error("Amazon account discovery could not finish pagination.");
        }
        seenTokens.add(nextToken);
    } while (nextToken);

    if (matches.size > 1) return { status: "AMBIGUOUS_ACCOUNT" };
    const [match] = matches;
    if (!match?.[1]) return { status: "NO_MATCH" };
    return { status: "VERIFIED", advertiserAccountId: match[0] };
}

async function resolveConnectMapping(AccountMapping, api, { realm, configId, profile, mappings }) {
    if (mappings.length) {
        const mapping = connectableMapping(mappings, realm, configId);
        return mapping ? { status: "VERIFIED", mapping } : { status: "MAPPING_REVIEW" };
    }
    const marketplaceId = profile.marketplaceStringId?.trim();
    if (!marketplaceId || !profileCountry(profile.countryCode)) return { status: "PROFILE_INCOMPLETE" };
    const result = await discoverProfileAccount(api, realm, configId, profile);
    if (result.status !== "VERIFIED") return result;

    const { advertiserAccountId } = result;
    const scope = { configId, profileId: profile.profileId };
    const now = new Date();
    try {
        // Insert only. A concurrent admin block or revocation must survive this request.
        await AccountMapping.updateOne({ ...scope, advertiserAccountId }, { $setOnInsert: {
            realm: realm.realm, grantConfigId: configId, marketplaceId, countryCode: profile.countryCode,
            status: "ACTIVE", v2Allowed: true, discoveredAt: now, lastVerifiedAt: now, createdAt: now, updatedAt: now,
        } }, { upsert: true, timestamps: false });
    } catch (error) {
        if (error?.code !== 11000) throw error;
    }
    const mapping = connectableMapping(await AccountMapping.find(scope).lean(), realm, configId);
    if (mapping?.advertiserAccountId !== advertiserAccountId) return { status: "MAPPING_REVIEW" };
    return { status: "VERIFIED", mapping };
}

/**
 * Create or update one mapping. The configuration whose Amazon authorization is used for this
 * account's subscription calls (grantConfigId) is the mapping's own configuration.
 */
async function mapAccount({ AccountMapping, Profile, Config }, { advertiserAccountId, realm, configId, profileId, marketplaceId = null, allow }) {
    if (!GLOBAL_ACCOUNT.test(advertiserAccountId || "")) {
        throw new Error(`"${advertiserAccountId}" is not a Global Account id (amzn1.ads-account.g.…). Do not use a profile id, Seller id or the V1 advertiserId.`);
    }
    if (!["NA", "EU", "FE"].includes(realm)) throw new Error("realm must be NA, EU or FE");
    const profile = await Profile.findOne({ configId, profileId: Number(profileId) }).lean();
    if (!profile) throw new Error(`No profile ${profileId} under configuration ${configId} in this database`);
    if (Config && !(await Config.findOne({ _id: configId }).lean())) throw new Error(`No configuration ${configId} in this database`);

    const identity = { advertiserAccountId, configId, profileId: Number(profileId) };
    const set = { realm, marketplaceId: marketplaceId || null, countryCode: profile.countryCode || null, grantConfigId: configId, status: "ACTIVE", lastVerifiedAt: new Date() };
    if (allow !== undefined) set.v2Allowed = Boolean(allow);
    await AccountMapping.updateOne(identity, { $set: set, $setOnInsert: { discoveredAt: new Date(), ...(allow === undefined ? { v2Allowed: false } : {}) } }, { upsert: true });
    return AccountMapping.findOne(identity).lean();
}

async function setAllowed({ AccountMapping }, { advertiserAccountId, configId = null, profileId = null }, allowed) {
    const filter = { advertiserAccountId };
    if (configId) filter.configId = configId;
    if (profileId !== null && profileId !== undefined) filter.profileId = Number(profileId);
    const result = await AccountMapping.updateMany(filter, { $set: { v2Allowed: Boolean(allowed) } });
    return result.matchedCount ?? result.modifiedCount ?? 0;
}

module.exports = { GLOBAL_ACCOUNT, mapAccount, setAllowed, connectableMapping, resolveConnectMapping };
