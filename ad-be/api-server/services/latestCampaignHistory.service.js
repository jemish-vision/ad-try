const { Types } = require("mongoose");
const campaignChangeHistorySchema = require("../models/campaignChangeHistory.model");
const targetingHistorySchema = require("../models/targetingHistory.model");

async function loadLatestCampaignHistory({ configId, profileId, campaignIds, historyScope, includePlacements = true }) {
  if (!profileId || !Array.isArray(campaignIds) || campaignIds.length === 0) return {};
  const numericProfileId = Number(profileId) || profileId;
  const allCampaignIds = campaignIds.flatMap(id => [id, String(id), ...(isNaN(Number(id)) ? [] : [Number(id)])]);
  const configIdObj = configId && Types.ObjectId.isValid(configId) ? new Types.ObjectId(configId) : null;
  const baseMatch = {
    ...(configIdObj ? { configId: { $in: [configId, configIdObj] } } : (configId ? { configId } : {})),
    profileId: numericProfileId,
    changeLevel: { $in: allCampaignIds },
  };

  if (historyScope) {
    const rawScopes = Array.isArray(historyScope) ? historyScope : [historyScope];
    const scopes = rawScopes.map((s) => String(s).toLowerCase().trim()).filter(Boolean);
    const isAll = scopes.includes("all") || (scopes.includes("dayparting") && scopes.includes("recommendation") && (scopes.includes("other") || scopes.includes("rule")));

    if (!isAll && scopes.length > 0) {
      const combinedScopeOr = [];

      if (scopes.includes("dayparting")) {
        combinedScopeOr.push(
          { source: { $regex: /^dayparting$/i } },
          { changeType: { $regex: /dayparting/i } }
        );
      }

      if (scopes.includes("recommendation")) {
        combinedScopeOr.push(
          { source: { $regex: /^recommendation$/i } },
          {
            changeType: {
              $regex: /^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
            },
          }
        );
      }

      if (scopes.includes("other") || scopes.includes("rule")) {
        combinedScopeOr.push({
          source: { $not: /^(dayparting|recommendation)$/i },
          changeType: {
            $not: /dayparting|^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
          },
        });
      }

      if (combinedScopeOr.length > 0) {
        baseMatch.$or = combinedScopeOr;
      }
    }
  }

  // 1. Campaign-level records ONLY (Budget, Status, State changes - strictly excluding Targeting and Placement changes)
  const campaignMatch = {
    $and: [
      baseMatch,
      { updatedFrom: { $in: ["Campaign", "Amazon Ads History API"] } },
      {
        $or: [
          { updatedFrom: "Campaign" },
          { changeType: { $regex: /budget|campaign.*status|camapign status|^update state/i } },
        ],
      },
      { targeting: { $in: [null, ""] } },
      { changeType: { $not: /placement|top of search|product page|rest of search/i } },
    ],
  };

  // 2. Placement-level records (Top of Search, Product Pages, Rest of Search)
  const placementMatch = {
    $and: [
      baseMatch,
      { updatedFrom: "Placement" },
    ],
  };

  // 3. Targeting & Search Term records (grouped by Campaign + Targeting + MatchType)
  const targetingMatch = {
    $and: [
      baseMatch,
      { targeting: { $exists: true, $ne: "" } },
    ],
  };

  // Placement history is unnecessary when a Targeting view filters rows.
  const [results, placementResults, targetingResults, streamTargetingResults] = await Promise.all([
    campaignChangeHistorySchema.aggregate([
      { $match: campaignMatch },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: { $toString: "$changeLevel" },
          latestCreatedAt: { $first: "$createdAt" },
          changeType: { $first: "$changeType" },
          updatedFrom: { $first: "$updatedFrom" },
          targeting: { $first: "$targeting" },
          oldValue: { $first: "$oldValue" },
          newValue: { $first: "$newValue" },
        },
      },
    ]).catch(() => []),
    !includePlacements ? [] : campaignChangeHistorySchema.aggregate([
      { $match: placementMatch },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: {
            cid: { $toString: "$changeLevel" },
            changeType: "$changeType",
          },
          latestCreatedAt: { $first: "$createdAt" },
          changeType: { $first: "$changeType" },
          updatedFrom: { $first: "$updatedFrom" },
          oldValue: { $first: "$oldValue" },
          newValue: { $first: "$newValue" },
        },
      },
    ]).catch(() => []),
    campaignChangeHistorySchema.aggregate([
      { $match: targetingMatch },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: {
            cid: { $toString: "$changeLevel" },
            targeting: { $toLower: { $trim: { input: "$targeting" } } },
            targetId: { $ifNull: ["$targetId", ""] },
            matchType: {
              $cond: [
                { $and: [{ $ne: ["$matchType", null] }, { $ne: ["$matchType", ""] }] },
                { $toLower: { $trim: { input: "$matchType" } } },
                null,
              ],
            },
          },
          latestCreatedAt: { $first: "$createdAt" },
          changeType: { $first: "$changeType" },
          updatedFrom: { $first: "$updatedFrom" },
          targeting: { $first: "$targeting" },
          matchType: { $first: "$matchType" },
          oldValue: { $first: "$oldValue" },
          newValue: { $first: "$newValue" },
        },
      },
    ]).catch(() => []),
    targetingHistorySchema.aggregate([
      {
        $match: {
          ...(numericProfileId ? { profileId: numericProfileId } : {}),
          campaignId: { $in: allCampaignIds.map(String) },
          targeting: { $exists: true, $ne: "" },
        },
      },
      { $sort: { last_updated_date_time: -1, createdAt: -1 } },
      {
        $group: {
          _id: {
            cid: { $toString: "$campaignId" },
            targeting: { $toLower: { $trim: { input: "$targeting" } } },
            targetId: { $ifNull: ["$targetId", ""] },
          },
          targetId: { $first: "$targetId" },
          latestCreatedAt: { $first: { $ifNull: ["$last_updated_date_time", "$createdAt"] } },
          bid: { $first: "$bid" },
          oldBid: { $first: "$oldBid" },
          source: { $first: "$source" },
        },
      },
    ]).catch(() => []),
  ]);

  const map = {};
  for (const r of (results || [])) {
    map[r._id] = {
      latestCreatedAt: r.latestCreatedAt,
      changeType: r.changeType,
      updatedFrom: r.updatedFrom,
      targeting: r.targeting,
      oldValue: r.oldValue,
      newValue: r.newValue,
    };
  }

  for (const r of (placementResults || [])) {
    const cid = r._id?.cid;
    const cType = String(r.changeType || "").toLowerCase();
    let normPlacement = null;
    if (cType.includes("top of search")) normPlacement = "top_of_search";
    else if (cType.includes("product page")) normPlacement = "product_pages";
    else if (cType.includes("rest of search")) normPlacement = "rest_of_search";

    const info = {
      latestCreatedAt: r.latestCreatedAt,
      changeType: r.changeType,
      updatedFrom: r.updatedFrom,
      oldValue: r.oldValue,
      newValue: r.newValue,
    };

    if (normPlacement) {
      const pKey = `${cid}_placement_${normPlacement}`;
      if (!map[pKey] || new Date(r.latestCreatedAt) > new Date(map[pKey].latestCreatedAt)) {
        map[pKey] = info;
      }
    }
    const genKey = `${cid}_placement`;
    if (!map[genKey] || new Date(r.latestCreatedAt) > new Date(map[genKey].latestCreatedAt)) {
      map[genKey] = info;
    }
  }

  for (const r of (targetingResults || [])) {
    if (r._id?.targeting) {
      const cid = r._id.cid;
      const normTarget = String(r._id.targeting).toLowerCase().trim();
      const rawMatch = r._id?.matchType;

      const info = {
        latestCreatedAt: r.latestCreatedAt,
        changeType: r.changeType,
        updatedFrom: r.updatedFrom,
        targeting: r.targeting,
        matchType: r.matchType,
        targetId: r._id.targetId,
        oldValue: r.oldValue,
        newValue: r.newValue,
      };

      if (rawMatch) {
        const normMatch = String(rawMatch)
          .toLowerCase()
          .replace(/^(keyword|automatic|targeting)\s*[-:]\s*/i, "")
          .trim();
        const matchKey = `${cid}_${normTarget}_${normMatch}`;
        if (!map[matchKey] || new Date(info.latestCreatedAt) > new Date(map[matchKey].latestCreatedAt)) {
          map[matchKey] = info;
        }
      }

      const generalKey = `${cid}_${normTarget}`;
      if (!map[generalKey] || new Date(info.latestCreatedAt) > new Date(map[generalKey].latestCreatedAt)) {
        map[generalKey] = info;
      }

      if (r._id.targetId) {
        const cleanTId = String(r._id.targetId).replace(/^[TK]-/, "").trim();
        if (cleanTId) {
          const idKey = `${cid}_id_${cleanTId}`;
          if (!map[idKey] || new Date(info.latestCreatedAt) > new Date(map[idKey].latestCreatedAt)) {
            map[idKey] = info;
          }
        }
      }
    }
  }

  for (const str of (streamTargetingResults || [])) {
    if (str._id?.targeting) {
      const cid = str._id.cid;
      const normTarget = String(str._id.targeting).toLowerCase().trim();
      const info = {
        latestCreatedAt: str.latestCreatedAt,
        changeType: "Update Targeting Bid",
        updatedFrom: "Amazon Stream",
        source: str.source || "Amazon Marketing Stream",
        targeting: str._id.targeting,
        targetId: str.targetId,
        oldValue: str.oldBid !== null && str.oldBid !== undefined ? str.oldBid : "—",
        newValue: str.bid,
      };
      const generalKey = `${cid}_${normTarget}`;
      if (!map[generalKey] || new Date(info.latestCreatedAt) > new Date(map[generalKey].latestCreatedAt)) {
        map[generalKey] = info;
      }
      if (str.targetId) {
        const cleanTId = String(str.targetId).replace(/^[TK]-/, "").trim();
        if (cleanTId) {
          const idKey = `${cid}_id_${cleanTId}`;
          if (!map[idKey] || new Date(info.latestCreatedAt) > new Date(map[idKey].latestCreatedAt)) {
            map[idKey] = info;
          }
        }
      }
    }
  }

  return map;
}

module.exports = { loadLatestCampaignHistory };
