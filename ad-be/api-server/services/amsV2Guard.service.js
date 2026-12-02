/**
 * AMS V2 guards for automation and customer alerts.
 *
 * A profile is "on V2" once any of its hours (or its budget tracking) has been switched to V2
 * (scripts/ams-v2-switch.js). For those profiles:
 *   - automatic rules run only when AMS_V2_AUTOMATION_ENABLED=true;
 *   - customer alerts (ad blackout, out-of-budget notifications) run only when
 *     AMS_V2_CUSTOMER_ALERTS_ENABLED=true.
 * Profiles that were never switched are not affected at all. If the switch records cannot be
 * read, profiles are treated as not switched (V1 behaviour) and the problem is logged.
 *
 * Also: budget tracking owned by V2 (management contract) makes V1's budget-usage handler step
 * aside, and an active V2 subscription counts as an AMS stream for blackout detection.
 */

const mongoose = require("mongoose");
const { createOwnershipCache } = require("../../ams-v2/ownershipCache.cjs");

// Without a database connection nothing can have been switched for this process: answer
// "not switched" at once instead of waiting for Mongoose to give up.
let forceConnected = null; // tests only
const connected = () => forceConnected ?? mongoose.connection.readyState === 1;

let cache = null;
function ownership() {
  if (!cache) cache = createOwnershipCache(require("../../ams-v2/models.cjs").amsV2SourceOwnership);
  return cache;
}

const flagOn = (name) => String(process.env[name] || "").trim().toLowerCase() === "true";

function logProblem(message) {
  try {
    require("../../winston/ams/logger").write_logs({ message: `[ams-v2 guard] ${message}`, log_type: "error" });
  } catch {
    // logging must never break the caller
  }
}

async function profileOnV2(profile) {
  if (!connected()) return false;
  try {
    return await ownership().profileHasV2(profile.configId, profile.profileId);
  } catch (error) {
    logProblem(`cannot read switch records: ${error.message}`);
    return false;
  }
}

async function automationBlockedByV2(profile) {
  if (flagOn("AMS_V2_AUTOMATION_ENABLED")) return false;
  return profileOnV2(profile);
}

async function alertsBlockedByV2(profile) {
  if (flagOn("AMS_V2_CUSTOMER_ALERTS_ENABLED")) return false;
  return profileOnV2(profile);
}

/** True when V2 polling owns budget/state tracking for this profile and ad product at `at`. */
async function managementOwnedByV2({ configId, profileId, adProduct, at }) {
  if (!connected()) return false;
  try {
    return (await ownership().ownerOf({ configId, profileId, adProduct, at, contract: "management" })) === "V2";
  } catch (error) {
    logProblem(`cannot read switch records: ${error.message}`);
    return false;
  }
}

/** True when the profile is mapped, allowed into V2 and its Global Account has an active V2 subscription. */
async function hasActiveV2Subscription(configId, profileId) {
  if (!connected()) return false;
  try {
    const { amsV2AccountMapping, amsV2Subscription } = require("../../ams-v2/models.cjs");
    const mappings = await amsV2AccountMapping.find({ configId, profileId: Number(profileId), status: "ACTIVE", v2Allowed: true }).lean();
    if (!mappings.length) return false;
    return Boolean(await amsV2Subscription.exists({
      advertiserAccountId: { $in: mappings.map((m) => m.advertiserAccountId) },
      isCurrent: true,
      localState: "ACTIVE",
    }));
  } catch (error) {
    logProblem(`cannot read V2 subscriptions: ${error.message}`);
    return false;
  }
}

module.exports = {
  automationBlockedByV2,
  alertsBlockedByV2,
  managementOwnedByV2,
  hasActiveV2Subscription,
  /** Tests only: use this ownership cache and act as if the database were connected. */
  _setForTests: ({ ownership: value = null, connected: isConnected = null } = {}) => { cache = value; forceConnected = isConnected; },
};
