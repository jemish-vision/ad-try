"use strict";

/**
 * AMS V2 account mapping: Global Advertiser Account -> AdvertiseIQ profile, plus the per-advertiser
 * V2 switch (v2Allowed). Rows of an account reach a profile only through an ACTIVE, allowed mapping.
 */

const GLOBAL_ACCOUNT = /^amzn1\.ads-account\.[a-z]\.[A-Za-z0-9._-]+$/;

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

module.exports = { GLOBAL_ACCOUNT, mapAccount, setAllowed };
