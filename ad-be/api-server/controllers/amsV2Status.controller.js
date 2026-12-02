const { ObjectId } = require("mongoose").Types;
const profileSchema = require("../models/profiles.model");
const profileBasedPermissionSchema = require("../models/profileBasedPermission.model");
const { ROLES } = require("../constants/roles");
const { write_logs } = require("../../winston/utility/logger");

/**
 * AMS V2 status for one Ads profile (read-only), shown in the subscription screen next to the V1
 * datasets: whether V2 is connected for the profile's Global Account, its subscription state, when
 * data last arrived, and whether reports and budget tracking read V1 or V2.
 * Same access rule as manageSubscribeAMS: super admin, or a user with access to the profile.
 */

const AD_PRODUCTS = ["SP", "SB", "SD"];

function demoStatus() {
  const now = Date.now();
  return {
    enabled: true,
    mode: "shadow",
    accounts: [{ advertiserAccountId: "amzn1.ads-account.g.demo", realm: "NA", v2Allowed: true, lastManagementPollAt: new Date(now - 40 * 60000), lastManagementPollError: null }],
    subscriptions: [{ advertiserAccountId: "amzn1.ads-account.g.demo", realm: "NA", datasetId: "ads-performance-v1", localState: "ACTIVE", remoteStatus: "ACTIVE" }],
    lastDataAt: new Date(now - 25 * 60000),
    latestPublishedDate: new Date(now).toISOString().slice(0, 10),
    sources: AD_PRODUCTS.map((adProduct) => ({ adProduct, performance: "V1", management: "V1" })),
  };
}

async function buildStatus({ configId, profileId, now = new Date() }) {
  const v2 = require("../../ams-v2/models.cjs");
  const { sourceAt } = require("../../ams-v2/sourceOwnership.cjs");
  const scope = { configId: new ObjectId(String(configId)), profileId };

  const mappings = await v2.amsV2AccountMapping.find({ ...scope, status: "ACTIVE" }).lean();
  const accountIds = mappings.map((m) => m.advertiserAccountId);
  const [subscriptions, lastFact, lastPublication, ownership] = await Promise.all([
    accountIds.length ? v2.amsV2Subscription.find({ advertiserAccountId: { $in: accountIds }, isCurrent: true }).lean() : [],
    v2.amsV2Fact.findOne(scope).sort({ appliedAt: -1 }).select("appliedAt").lean(),
    v2.amsV2Publication.findOne({ ...scope, generationId: { $ne: null } }).sort({ reportDate: -1 }).select("reportDate").lean(),
    v2.amsV2SourceOwnership.find(scope).lean(),
  ]);
  const ownerOf = (adProduct, contract) => sourceAt(ownership.find((d) => d.adProduct === adProduct && (d.metricContract || "performance") === contract), now);

  return {
    enabled: String(process.env.AMS_V2_ENABLED || "").toLowerCase() === "true",
    mode: String(process.env.AMS_V2_MODE || "shadow").toLowerCase(),
    accounts: mappings.map((m) => ({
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
    if (req.isMockTestingUser) return res.status(200).json({ isSuccess: true, data: demoStatus() });

    const userId = req.user?._id || req.user?.id;
    if (req.role?.roleName !== ROLES.SUPER_ADMIN && (!userId || !await profileBasedPermissionSchema.exists({
      configId, profileId, userId, hasAccess: true,
    }))) {
      return respond("You do not have permission to view this Ads profile.");
    }
    if (!await profileSchema.exists({ configId, profileId })) return respond("Amazon Ads profile not found for this configuration.");

    return res.status(200).json({ isSuccess: true, data: await buildStatus({ configId, profileId }) });
  } catch (error) {
    write_logs({ message: `[getAmsV2Status] ${error?.message || error}`, log_type: "error" });
    return res.status(500).json({ isSuccess: false, message: "Could not load the AMS V2 status." });
  }
};

exports._buildStatus = buildStatus;
exports._demoStatus = demoStatus;
