const { ObjectId } = require("mongoose").Types;
const profileSchema = require("../models/profiles.model");
const profileBasedPermissionSchema = require("../models/profileBasedPermission.model");
const { ROLES } = require("../constants/roles");
const { write_logs } = require("../../winston/utility/logger");
const { AmsV2ConfigError, loadAmsV2Config } = require("../../ams-v2/config.cjs");
const { connectProfile } = require("../../ams-v2/connect.cjs");
const { createAdsApi } = require("../../ams-v2/adsApi.cjs");
const { assertIndexesReady } = require("../../ams-v2/indexPlan.cjs");
const { connectableMapping, resolveConnectMapping } = require("../../ams-v2/accounts.cjs");
const { DEFAULT_DATASET } = require("../../ams-v2/subscriptions.cjs");
const { requestActivation } = require("../../ams-v2/activation.cjs");

/**
 * AMS V2 status for one Ads profile (read-only), shown in the subscription screen next to the V1
 * datasets: whether V2 is connected for the profile's Global Account, its subscription state, when
 * data last arrived, and whether reports and budget tracking read V1 or V2.
 * Same access rule as manageSubscribeAMS: super admin, or a user with access to the profile.
 */

const AD_PRODUCTS = ["SP", "SB", "SD"];
const CONNECT_MESSAGES = {
  ADS_ACCESS_REQUIRED: "Amazon did not grant access to look up this account. Check the Amazon Ads connection for this profile.",
  AMBIGUOUS_ACCOUNT: "Amazon returned more than one Global Account for this profile. Ask an administrator to verify the account.",
  NO_MATCH: "Amazon did not return a verified Global Account for this profile. Ask an administrator to check the account.",
  MAPPING_REVIEW: "The existing Global Account mapping needs administrator review before this profile can connect.",
  PROFILE_INCOMPLETE: "This profile is missing marketplace information. Sync the Amazon Ads profile and try again.",
  REGION_UNAVAILABLE: "AMS V2 is unavailable for this profile's region.",
};

function v2Settings() {
  try {
    return loadAmsV2Config();
  } catch (error) {
    if (!(error instanceof AmsV2ConfigError)) throw error;
    return undefined;
  }
}

function configuredRealm(profile, settings) {
  const origin = URL.canParse(profile?.amazonUrl) ? new URL(profile.amazonUrl).origin : null;
  return settings?.realms.find((realm) => realm.apiBaseUrl === origin);
}

async function hasProfileAccess(req, configId, profileId) {
  const userId = req.user?._id || req.user?.id;
  return req.role?.roleName === ROLES.SUPER_ADMIN || Boolean(userId && await profileBasedPermissionSchema.exists({
    configId, profileId, userId, hasAccess: true,
  }));
}

function demoStatus() {
  const now = Date.now();
  return {
    enabled: true,
    canConnect: false,
    mode: "shadow",
    accounts: [{ advertiserAccountId: "amzn1.ads-account.g.demo", realm: "NA", v2Allowed: true, lastManagementPollAt: new Date(now - 40 * 60000), lastManagementPollError: null }],
    subscriptions: [{ advertiserAccountId: "amzn1.ads-account.g.demo", realm: "NA", datasetId: "ads-performance-v1", localState: "ACTIVE", remoteStatus: "ACTIVE" }],
    lastDataAt: new Date(now - 25 * 60000),
    latestPublishedDate: new Date(now).toISOString().slice(0, 10),
    sources: AD_PRODUCTS.map((adProduct) => ({ adProduct, performance: "V1", management: "V1" })),
  };
}

async function buildStatus({ configId, profileId, profile, now = new Date() }) {
  const v2 = require("../../ams-v2/models.cjs");
  const { sourceAt } = require("../../ams-v2/sourceOwnership.cjs");
  const scope = { configId: new ObjectId(String(configId)), profileId };

  const mappings = await v2.amsV2AccountMapping.find(scope).lean();
  const activeMappings = mappings.filter((mapping) => mapping.status === "ACTIVE");
  const accountIds = activeMappings.map((m) => m.advertiserAccountId);
  const settings = v2Settings();
  const realm = configuredRealm(profile, settings);
  const [subscriptions, lastFact, lastPublication, ownership, activationRequest] = await Promise.all([
    accountIds.length ? v2.amsV2Subscription.find({ advertiserAccountId: { $in: accountIds }, isCurrent: true,
      ...(realm ? { realm: realm.realm, "destination.bucketArn": realm.bucketArn } : {}),
    }).lean() : [],
    v2.amsV2Fact.findOne(scope).sort({ appliedAt: -1 }).select("appliedAt").lean(),
    v2.amsV2Publication.findOne({ ...scope, generationId: { $ne: null } }).sort({ reportDate: -1 }).select("reportDate").lean(),
    v2.amsV2SourceOwnership.find(scope).lean(),
    settings?.autoActivateEnabled ? v2.amsV2Activation.findOne(scope).lean() : null,
  ]);
  const ownerOf = (adProduct, contract) => sourceAt(ownership.find((d) => d.adProduct === adProduct && (d.metricContract || "performance") === contract), now);
  const enabled = String(process.env.AMS_V2_ENABLED || "").trim().toLowerCase() === "true";
  const mapping = realm && connectableMapping(mappings, realm, configId);
  let unavailableReason = null;
  if (enabled && !realm) unavailableReason = CONNECT_MESSAGES.REGION_UNAVAILABLE;
  else if (enabled && mappings.length && !mapping) unavailableReason = CONNECT_MESSAGES.MAPPING_REVIEW;
  else if (enabled && !mapping && (!profile?.marketplaceStringId?.trim() || !profile.countryCode?.trim())) {
    unavailableReason = CONNECT_MESSAGES.PROFILE_INCOMPLETE;
  }

  const hasSubscription = subscriptions.some((s) => s.advertiserAccountId === mapping?.advertiserAccountId && s.datasetId === DEFAULT_DATASET);
  const canRequestActivation = settings?.autoActivateEnabled && !activationRequest?.requestedAt && !activationRequest?.cancelledAt
    && AD_PRODUCTS.some((adProduct) => ownerOf(adProduct, "performance") === "V1")
    && subscriptions.some((s) => s.advertiserAccountId === mapping?.advertiserAccountId && s.datasetId === DEFAULT_DATASET
      && s.localState === "ACTIVE" && s.remoteSubscriptionId && !/^(ARCHIVED|DELETED|SUSPENDED)$/i.test(s.remoteStatus || ""));
  const activation = activationRequest && activationRequest.state !== "CANCELLED" ? {
    state: activationRequest.state === "ROLLING_BACK" ? "ACTIVATING" : activationRequest.state,
    updatedAt: activationRequest.updatedAt,
    ...(activationRequest.message ? { message: activationRequest.message } : {}),
  } : null;
  return {
    enabled,
    autoActivationEnabled: Boolean(settings?.autoActivateEnabled),
    canConnect: Boolean(realm && !unavailableReason && (!hasSubscription || canRequestActivation)),
    connectUnavailableReason: unavailableReason,
    mode: String(process.env.AMS_V2_MODE || "shadow").toLowerCase(),
    accounts: activeMappings.map((m) => ({
      advertiserAccountId: m.advertiserAccountId,
      realm: m.realm,
      v2Allowed: Boolean(m.v2Allowed),
      lastManagementPollAt: m.lastManagementPollAt || null,
      lastManagementPollError: m.lastManagementPollError || null,
    })),
    subscriptions: subscriptions.map((s) => ({
      advertiserAccountId: s.advertiserAccountId,
      realm: s.realm,
      datasetId: s.datasetId,
      localState: s.localState,
      remoteStatus: s.remoteStatus || null,
    })),
    lastDataAt: lastFact?.appliedAt || null,
    latestPublishedDate: lastPublication?.reportDate || null,
    ...(activation ? { activation } : {}),
    sources: AD_PRODUCTS.map((adProduct) => ({
      adProduct,
      performance: ownerOf(adProduct, "performance"),
      management: ownerOf(adProduct, "management"),
    })),
  };
}

exports.getAmsV2Status = async (req, res) => {
  try {
    const body = req.body || {};
    const configId = body.configId ?? req.query?.configId;
    const profileId = Number(body.profileId);
    const respond = (message) => res.status(203).json({ isSuccess: false, message });
    if (!ObjectId.isValid(configId) || !Number.isSafeInteger(profileId) || profileId <= 0) {
      return respond("A valid configId and profileId are required.");
    }
    if (req.isMockTestingUser || req.user?.isMockUser) return res.status(200).json({ isSuccess: true, data: demoStatus() });

    if (!await hasProfileAccess(req, configId, profileId)) {
      return respond("You do not have permission to view this Ads profile.");
    }
    const profile = await profileSchema.findOne({ configId, profileId }).select("amazonUrl profileId countryCode marketplaceStringId").lean();
    if (!profile) return respond("Amazon Ads profile not found for this configuration.");

    return res.status(200).json({ isSuccess: true, data: await buildStatus({ configId, profileId, profile }) });
  } catch (error) {
    write_logs({ message: `[getAmsV2Status] ${error?.message || error}`, log_type: "error" });
    return res.status(500).json({ isSuccess: false, message: "Could not load the AMS V2 status." });
  }
};

exports.connectAmsV2 = async (req, res) => {
  const respond = (message, data) => res.status(203).json({ isSuccess: false, message, ...(data ? { data } : {}) });
  try {
    const { configId, profileId: rawProfileId } = req.body || {};
    const profileId = Number(typeof rawProfileId === "string" || typeof rawProfileId === "number" ? rawProfileId : NaN);
    if (typeof configId !== "string" || !ObjectId.isValid(configId) || !Number.isSafeInteger(profileId) || profileId <= 0) {
      return respond("A valid configId and profileId are required.");
    }
    if (req.isMockTestingUser || req.user?.isMockUser) return respond("Connecting AMS V2 is unavailable in demo mode.");
    if (!await hasProfileAccess(req, configId, profileId)) return respond("You do not have permission to connect this Ads profile.");
    const profile = await profileSchema.findOne({ configId, profileId }).select("amazonUrl profileId countryCode marketplaceStringId").lean();
    if (!profile) return respond("Amazon Ads profile not found for this configuration.");
    const settings = v2Settings();
    const realm = configuredRealm(profile, settings);
    if (!realm) return respond(CONNECT_MESSAGES.REGION_UNAVAILABLE);

    const { amsV2AccountMapping: AccountMapping, amsV2Subscription: Subscription, amsV2Activation: Activation } = require("../../ams-v2/models.cjs");
    const mappings = await AccountMapping.find({ configId, profileId }).lean();
    await assertIndexesReady({ AccountMapping, Subscription, ...(settings.autoActivateEnabled ? { Activation } : {}) });
    const api = createAdsApi();
    const { status: mappingStatus, mapping } = await resolveConnectMapping(AccountMapping, api, { realm, configId, profile, mappings });
    if (!mapping) return respond(CONNECT_MESSAGES[mappingStatus]);
    const { status, subscription } = await connectProfile({ AccountMapping, Subscription }, api, {
      realm, mapping, configId, profileId, requestedBy: req.user?._id || req.user?.id,
    });
    if (status === "NEEDS_REVIEW" || subscription?.localState === "CREATE_UNKNOWN") {
      return respond("An administrator needs to verify this subscription with Amazon before trying again.", await buildStatus({ configId, profileId, profile }));
    }
    if (status === "FAILED" || !subscription) return respond("Amazon did not confirm the AMS V2 connection.", await buildStatus({ configId, profileId, profile }));
    if (settings.autoActivateEnabled && subscription.localState === "ACTIVE" && subscription.remoteSubscriptionId) {
      try {
        await requestActivation(Activation, { scope: { configId, profileId }, subscription, requestedBy: req.user?._id || req.user?.id });
      } catch (error) {
        if (error.code !== "AMS_ACTIVATION_BUSY") throw error;
        const data = await buildStatus({ configId, profileId, profile });
        if (!data.activation) return respond("Another update is running for this profile. Refresh the status before trying again.", data);
        return res.status(200).json({ isSuccess: true, data });
      }
    }
    return res.status(200).json({ isSuccess: true, data: await buildStatus({ configId, profileId, profile }) });
  } catch (error) {
    write_logs({ message: `[connectAmsV2] ${error?.message || error}`, log_type: "error" });
    return res.status(500).json({ isSuccess: false, message: "Could not connect AMS V2. Refresh the status before trying again." });
  }
};

exports._buildStatus = buildStatus;
exports._demoStatus = demoStatus;
