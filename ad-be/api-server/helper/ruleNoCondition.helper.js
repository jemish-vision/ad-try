const NO_CONDITION_VALUE = "NO_CONDITION";
const MAX_NO_CONDITION_SEARCH_TERM_CAMPAIGNS = 25;

function hasConditionQuery(query) {
  if (!query || typeof query !== "object") return false;
  return ["SP", "SB", "SD"].some((type) => {
    const val = query[type];
    if (typeof val === "string") return val.trim().length > 0 && val.trim() !== "{}";
    if (val && typeof val === "object") return Object.keys(val).length > 0;
    return false;
  });
}

function isNoConditionRule(rule) {
  if (!rule || typeof rule !== "object") return false;
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  const onlyNoCondition =
    conditions.length === 0 ||
    (conditions.length === 1 && conditions[0]?.conditionType === NO_CONDITION_VALUE);
  return onlyNoCondition && !hasConditionQuery(rule.query);
}

function countAssignedCampaigns(campaignIds) {
  if (!campaignIds || typeof campaignIds !== "object") return 0;
  const unique = new Set();
  for (const type of ["SP", "SB", "SD"]) {
    const list = Array.isArray(campaignIds[type]) ? campaignIds[type] : [];
    for (const id of list) {
      if (id !== null && id !== undefined && String(id).trim() !== "") {
        unique.add(`${type}:${String(id)}`);
      }
    }
  }
  return unique.size;
}

function validateNoConditionSearchTermCampaigns({ conditions, query, campaignIds }) {
  if (!isNoConditionRule({ conditions, query })) return null;
  const count = countAssignedCampaigns(campaignIds);
  if (count === 0) {
    return "Select at least one campaign when No Condition is selected for a Search Term rule.";
  }
  return null;
}

function chunkArray(items = [], chunkSize = 250) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const size = Math.max(1, Number(chunkSize) || 250);
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function aggregateNoConditionCampaignChunks({
  model,
  campaignIds = [],
  chunkSize = 500,
  buildPipeline,
}) {
  if (!Array.isArray(campaignIds) || campaignIds.length === 0) return [];
  if (!model || typeof model.aggregate !== "function") {
    throw new TypeError("A model with aggregate() is required for a No Condition rule.");
  }
  if (typeof buildPipeline !== "function") {
    throw new TypeError("A pipeline builder is required for a No Condition rule.");
  }

  const results = [];
  for (const ids of chunkArray([...new Set(campaignIds)], chunkSize)) {
    const pipeline = await buildPipeline(ids);
    if (!Array.isArray(pipeline)) {
      throw new TypeError("The No Condition pipeline builder must return an aggregation pipeline.");
    }
    const chunkRows = await model.aggregate(pipeline).allowDiskUse(true);
    if (Array.isArray(chunkRows) && chunkRows.length > 0) {
      results.push(...chunkRows);
    }
  }

  return results;
}

async function checkLowStockInChunks({
  checkFn,
  configId,
  profileId,
  campaignIds = [],
  currentDate,
  type,
  chunkSize = 500,
}) {
  const lowStockIds = new Set();
  if (typeof checkFn !== "function" || !Array.isArray(campaignIds) || campaignIds.length === 0) {
    return lowStockIds;
  }
  const chunks = chunkArray(campaignIds, chunkSize);
  for (const chunk of chunks) {
    const res = type
      ? await checkFn(configId, profileId, chunk, currentDate, type)
      : await checkFn(configId, profileId, chunk, currentDate);
    for (const item of res?.lowStockCampaigns || []) {
      lowStockIds.add(item.campaignId);
    }
  }
  return lowStockIds;
}

module.exports = {
  NO_CONDITION_VALUE,
  MAX_NO_CONDITION_SEARCH_TERM_CAMPAIGNS,
  isNoConditionRule,
  countAssignedCampaigns,
  validateNoConditionSearchTermCampaigns,
  chunkArray,
  aggregateNoConditionCampaignChunks,
  checkLowStockInChunks,
};
