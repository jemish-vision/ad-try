const PLACEMENTS = {
  SP: {
    "Top of Search": "PLACEMENT_TOP",
    "Rest of Search": "PLACEMENT_REST_OF_SEARCH",
    "Product Pages": "PLACEMENT_PRODUCT_PAGE",
  },
  SB: {
    "Top of Search": "TOP_OF_SEARCH",
    "Rest of Search": "OTHER",
    "Product Pages": "DETAIL_PAGE",
  },
};

const ENDPOINTS = {
  SP: {
    campaignId: ["/sp/campaigns/list", "spCampaign.v3", "campaigns"],
    adGroupId: ["/sp/adGroups/list", "spAdGroup.v3", "adGroups"],
    keywordId: ["/sp/keywords/list", "spKeyword.v3", "keywords"],
    targetId: ["/sp/targets/list", "sptargetingClause.v3", "targetingClauses"],
  },
  SB: {
    campaignId: ["/sb/v4/campaigns/list", "sbcampaignresource.v4", "campaigns"],
    adGroupId: ["/sb/v4/adGroups/list", "sbadgroupresource.v4", "adGroups"],
  },
  SD: {
    campaignId: ["/sd/campaigns"],
    adGroupId: ["/sd/adGroups"],
    targetId: ["/sd/targets"],
  },
};

function identifyEntity(change, ruleSchema) {
  if (ruleSchema === "BudgetRule" || ruleSchema === "PlacementRule" || change.changed === "campaignState") {
    return { idKey: "campaignId", id: String(change.campaignId ?? "") };
  }
  if (change.changed === "adGroupState") {
    return { idKey: "adGroupId", id: String(change.adGroupId ?? "") };
  }
  const targetId = String(change.targetId ?? "");
  if (targetId.startsWith("K-")) return { idKey: "keywordId", id: targetId.slice(2) };
  if (targetId.startsWith("T-")) return { idKey: "targetId", id: targetId.slice(2) };
  throw new Error("Cannot identify the Amazon target for auto-revert");
}

function getValue(change, ruleSchema, entity) {
  if (!entity || String(entity.state).toLowerCase() === "archived") return null;
  let value;
  if (ruleSchema === "PlacementRule") {
    const key = PLACEMENTS[change.type]?.[change.placement];
    const bidding = change.type === "SP" ? entity.dynamicBidding : entity.bidding;
    const adjustments = change.type === "SP" ? bidding?.placementBidding : bidding?.bidAdjustmentsByPlacement;
    if (!key || !bidding || (adjustments !== undefined && !Array.isArray(adjustments))) {
      throw new Error("Amazon omitted the live campaign placement settings");
    }
    const adjustment = adjustments?.find(({ placement }) => placement === key);
    value = adjustment ? adjustment.percentage : 0;
  } else if (change.changed === "budget") {
    value = change.type === "SP" ? entity.budget?.budget : entity.budget;
  } else if (change.changed === "bid") {
    value = entity.bid;
  } else if (["state", "campaignState", "adGroupState"].includes(change.changed)) {
    value = entity.state;
  }
  if ((typeof value !== "number" && typeof value !== "string") || value === "") {
    throw new Error("Amazon omitted the live value required for auto-revert");
  }
  return value;
}

function createTimeBasedRuleLiveReader({
  profile, accessToken, ruleSchema, request = require("../helper/amazonAxios"),
}) {
  const baseUrl = profile?.amazonUrl?.replace(/\/$/, "");
  const headerBase = {
    "Amazon-Advertising-API-ClientId": accessToken?.adsClientId,
    "Amazon-Advertising-API-Scope": profile?.profileId,
    Authorization: `Bearer ${accessToken?.adsAccessToken}`,
  };
  const meta = {
    configId: profile?.configId,
    profileId: profile?.profileId,
    tokenKey: "adsAccessToken",
    isBackgroundWorker: true,
  };

  async function fetchEntities({ type, idKey, campaignId }, ids) {
    if (!baseUrl || !profile?.profileId || !accessToken?.adsAccessToken || !accessToken?.adsClientId) {
      throw new Error("Amazon credentials are unavailable for auto-revert");
    }
    if (type === "SB" && idKey === "keywordId") {
      const { data } = await request({
        method: "GET",
        url: `${baseUrl}/sb/keywords/${ids[0]}`,
        headers: { ...headerBase, Accept: "application/vnd.sbkeyword.v3.2+json" },
        meta,
      });
      if (String(data?.keywordId) !== ids[0]) throw new Error("Unexpected Amazon keyword response");
      return new Map([[ids[0], data]]);
    }

    const sbTarget = type === "SB" && idKey === "targetId";
    const endpoint = sbTarget
      ? ["/sb/targets/list", null, "targets"]
      : ENDPOINTS[type]?.[idKey];
    if (!endpoint) throw new Error("Unsupported Amazon entity for auto-revert");
    const [path, mediaType, resultKey] = endpoint;
    const headers = {
      ...headerBase,
      "Content-Type": mediaType ? `application/vnd.${mediaType}+json` : "application/json",
      ...(mediaType && { Accept: `application/vnd.${mediaType}+json` }),
      ...(sbTarget && { Accept: "application/vnd.sblisttargetsresponse.v3.2+json" }),
    };
    const found = new Map();
    const pending = new Set(ids);
    const seenPageTokens = new Set();
    let nextToken;
    let startIndex = 0;
    do {
      const options = type === "SD"
        ? {
            method: "GET",
            url: `${baseUrl}${path}`,
            params: { [`${idKey}Filter`]: ids.join(","), count: 50, startIndex },
          }
        : {
            method: "POST",
            url: `${baseUrl}${path}`,
            data: {
              ...(sbTarget
                ? { filters: [{ filterType: "CAMPAIGN_ID", values: [campaignId] }] }
                : { [`${idKey}Filter`]: { include: ids }, includeExtendedDataFields: true }),
              maxResults: 50,
              ...(nextToken && { nextToken }),
            },
          };
      const { data } = await request({ ...options, headers, meta });
      const entities = resultKey ? data?.[resultKey] : data;
      if (!Array.isArray(entities)) throw new Error("Unexpected Amazon entity list response");
      for (const entity of entities) {
        const id = String(entity[idKey]);
        if (pending.delete(id)) found.set(id, entity);
      }
      if (type === "SD") {
        startIndex += entities.length;
        nextToken = entities.length === 50 ? startIndex : null;
      } else {
        nextToken = data.nextToken;
        if (nextToken && seenPageTokens.has(nextToken)) throw new Error("Amazon repeated its pagination token");
        seenPageTokens.add(nextToken);
      }
    } while (pending.size && nextToken);

    return found;
  }

  async function readBatch(changes) {
    const results = [];
    const groups = new Map();
    changes.forEach((change, index) => {
      try {
        const { idKey, id } = identifyEntity(change, ruleSchema);
        const sbTarget = change.type === "SB" && idKey === "targetId";
        const campaignId = sbTarget ? String(change.campaignId ?? "") : "";
        if (!/^\d+$/.test(id) || (sbTarget && !/^\d+$/.test(campaignId))) {
          throw new Error("Amazon entity identifiers are unavailable for auto-revert");
        }
        const groupKey = [change.type, idKey, campaignId, change.type === "SB" && idKey === "keywordId" ? id : ""].join(":");
        if (!groups.has(groupKey)) groups.set(groupKey, { type: change.type, idKey, campaignId, rows: [] });
        groups.get(groupKey).rows.push({ id, change, index });
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    });

    const groupsToFetch = [...groups.values()];
    // Bound concurrent requests for endpoints that only support one ID per request.
    for (let start = 0; start < groupsToFetch.length; start += 8) {
      await Promise.all(groupsToFetch.slice(start, start + 8).map(async (group) => {
        try {
          const entities = await fetchEntities(group, [...new Set(group.rows.map(({ id }) => id))]);
          for (const { id, change, index } of group.rows) {
            try {
              const entity = entities.get(id);
              results[index] = { status: "fulfilled", value: getValue(change, ruleSchema, entity), entity };
            } catch (reason) {
              results[index] = { status: "rejected", reason };
            }
          }
        } catch (reason) {
          const missingKeyword = group.type === "SB" && group.idKey === "keywordId" &&
            reason.response?.status === 404 && reason.response?.data?.code === "NOT_FOUND";
          for (const { index } of group.rows) {
            results[index] = missingKeyword ? { status: "fulfilled", value: null } : { status: "rejected", reason };
          }
        }
      }));
    }
    return results;
  }

  const readLiveValue = async (change) => {
    const [result] = await readBatch([change]);
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  readLiveValue.readBatch = readBatch;
  return readLiveValue;
}

module.exports = { createTimeBasedRuleLiveReader };
