const mongoose = require("mongoose");
const amazonAxios = require("../helper/amazonAxios");
const { retryWithBackoff } = require("../helper/retryHelper");
const campaignChangeHistorySchema = require("../models/campaignChangeHistory.model");
const { eventDate, historyId } = require("./campaignStatusHistory.service");

async function fetchHistory({ profile, checkConfigAds, campaignIds = [], fromDate, toDate, eventTypes, background = false }) {
  if (!profile?.amazonUrl || !profile?.profileId) throw new Error("Missing required profile parameters (amazonUrl, profileId)");
  const from = Math.max(fromDate ?? Date.now() - 89 * 86400000, Date.now() - 89 * 86400000);
  const to = toDate ?? Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw new Error("Invalid campaign history date range");
  const groups = campaignIds.length ? Array.from({ length: Math.ceil(campaignIds.length / 10) }, (_, i) => campaignIds.slice(i * 10, i * 10 + 10).map(String)) : [null];
  const result = [];
  for (const ids of groups) {
    let token, offset = 0, received = 0, pages = 0;
    const seenTokens = new Set();
    while (true) {
      if (++pages > 10000) throw new Error("Amazon history pagination exceeded its safety limit; import is incomplete");
      const payload = { fromDate: from, toDate: to, count: 100, sort: { key: "DATE", direction: "ASC" },
        eventTypes: ids ? { CAMPAIGN: { ...eventTypes.CAMPAIGN, eventTypeIds: ids } } : eventTypes,
        ...(token ? { nextToken: token } : { pageOffset: offset }) };
      const response = await retryWithBackoff(() => amazonAxios({ method: "POST", url: profile.amazonUrl + "/history",
        headers: { "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId, "Amazon-Advertising-API-Scope": String(profile.profileId),
          Authorization: "Bearer " + checkConfigAds.adsAccessToken, Accept: "application/vnd.historyresponse.v1.1+json", "Content-Type": "application/json" },
        data: payload, meta: { configId: profile.configId, profileId: profile.profileId, tokenKey: "adsAccessToken",
          ...(background && { isBackgroundWorker: true }) } }));
      if (response?.status !== 200 || !Array.isArray(response?.data?.events)) throw new Error("Invalid Amazon history response");
      const data = response.data;
      result.push(...data.events); received += data.events.length;
      if (data.nextToken) {
        if (seenTokens.has(data.nextToken)) throw new Error("Amazon history returned a repeated pagination token");
        seenTokens.add(data.nextToken); token = data.nextToken;
      } else if (data.totalRecords != null && received < Number(data.totalRecords)) {
        if (!data.events.length) throw new Error("Amazon history ended before all records were received");
        offset++; token = undefined;
      } else {
        if (data.totalResults != null && received < Number(data.totalResults)) throw new Error("Amazon history ended without a continuation token");
        break;
      }
    }
  }
  return result;
}

const advertiserEvents = filters => ({ parents: [{ useProfileIdAdvertiser: true }], filters });

function fetchAmazonCampaignStatusHistory(params) {
  return fetchHistory({ ...params, eventTypes: { CAMPAIGN: advertiserEvents(["STATUS", "IN_BUDGET"]) } });
}

const ENTITY_CHANGES = {
  CAMPAIGN: { BUDGET_AMOUNT: "Update Budget", NAME: "Update Campaign Name", SMART_BIDDING_STRATEGY: "Update Bidding Strategy", PLACEMENT_GROUP: "Update Placement Bid" },
  AD_GROUP: { STATUS: "Update AdGroup State", DEFAULT_BID_AMOUNT: "Update Default Bid", NAME: "Update AdGroup Name" },
  KEYWORD: { STATUS: "Update Targeting Status", BID_AMOUNT: "Update Targeting Bid" },
  PRODUCT_TARGETING: { STATUS: "Update Targeting Status", BID_AMOUNT: "Update Targeting Bid" },
};
const CREATION_CHANGES = { CAMPAIGN: "Create Campaign", AD_GROUP: "Create Ad Group", KEYWORD: "Add Target", PRODUCT_TARGETING: "Add Target" };
const PLACEMENTS = {
  TOP: "Top of Search", TOP_OF_SEARCH: "Top of Search", DETAIL_PAGE: "Product Pages", PRODUCT_PAGE: "Product Pages",
  REST_OF_SEARCH: "Rest of Search", OTHER: "Rest of Search",
};

const entityId = value => /^\d+$/.test(String(value ?? "")) ? BigInt(value).toString() : null;
const historyValue = value => value == null || value === "" ? "—" : String(value);
const targetingLabel = (metadata, id) => metadata.keyword ||
  (typeof metadata.targetingExpression === "object" && metadata.targetingExpression
    ? JSON.stringify(metadata.targetingExpression) : metadata.targetingExpression) || id;

function buildEntityHistory(events, profile, productByCampaign) {
  const ops = new Map();
  let unmapped = 0;
  const configId = new mongoose.Types.ObjectId(String(profile.configId));
  for (const event of events) {
    const entity = String(event.entityType || "").toUpperCase();
    const kind = String(event.changeType || "").toUpperCase();
    const placement = kind === "PLACEMENT_GROUP" && PLACEMENTS[event.metadata?.placementGroupPosition];
    const changeType = placement ? `Update ${placement} Placement Bid` :
      kind === "CREATED" ? CREATION_CHANGES[entity] : ENTITY_CHANGES[entity]?.[kind];
    if (!changeType) continue;
    const metadata = event.metadata || {};
    const id = entityId(event.entityId);
    const campaignId = entity === "CAMPAIGN" ? id : entityId(metadata.campaignId);
    const adGroupId = entity === "AD_GROUP" ? id : entityId(metadata.adGroupId);
    const isTarget = entity === "KEYWORD" || entity === "PRODUCT_TARGETING";
    const type = productByCampaign.get(campaignId);
    if (!id || !type || (entity !== "CAMPAIGN" && !adGroupId) || (kind === "PLACEMENT_GROUP" && !placement)) {
      unmapped++;
      continue;
    }
    const createdAt = eventDate(event.timestamp);
    if (event.newValue == null || event.newValue === "") throw new Error("Amazon history event is missing its new value");
    const percent = value => value == null || value === "" ? "—" : `${String(value).replace(/%$/, "")}%`;
    const oldValue = placement ? percent(event.previousValue) : historyValue(event.previousValue);
    const newValue = placement ? percent(event.newValue) : historyValue(event.newValue);
    const identity = ["amazon-entity-history", String(configId), profile.profileId, entity, id, kind,
      createdAt.toISOString(), oldValue, newValue];
    if (placement) identity.push(placement);
    const _id = historyId(identity);
    ops.set(String(_id), { updateOne: { filter: { _id }, update: { $setOnInsert: {
      configId, profileId: Number(profile.profileId), type, changeLevel: Number(campaignId), changeType,
      ...(entity !== "CAMPAIGN" && { adGroupId: Number(adGroupId) }),
      ...(placement && { placement }),
      ...(isTarget && {
        targetId: id,
        targeting: String(targetingLabel(metadata, id)),
        matchType: metadata.keywordType || null,
      }),
      createdAt, oldValue, newValue, updatedFrom: "Amazon Ads History API", source: "AMAZON_API",
    } }, upsert: true } });
  }
  return { operations: [...ops.values()], unmapped };
}

async function syncAmazonEntityChangeHistory({ profile, checkConfigAds, fromDate, toDate }) {
  const productByCampaign = new Map();
  const scope = { configId: profile.configId, profileId: Number(profile.profileId) };
  for (const [product, model] of [
    ["SP", require("../models/campaign.model")], ["SB", require("../models/sbCampaign.model")], ["SD", require("../models/sdCampaign.model")],
  ]) {
    for (const value of await model.distinct("campaignId", scope)) {
      const id = entityId(value);
      if (id) productByCampaign.set(id, productByCampaign.has(id) ? null : product);
    }
  }
  const events = [];
  for (const [entity, types] of Object.entries(ENTITY_CHANGES)) {
    const rows = await fetchHistory({ profile, checkConfigAds, fromDate, toDate, background: true,
      eventTypes: { [entity]: advertiserEvents(Object.keys(types)) } });
    events.push(...rows);
  }
  const { operations, unmapped } = buildEntityHistory(events, profile, productByCampaign);
  const ingestedAt = new Date();
  let upsertedCount = 0;
  for (let index = 0; index < operations.length; index += 500) {
    const batch = operations.slice(index, index + 500);
    for (const operation of batch) operation.updateOne.update.$setOnInsert.ingestedAt = ingestedAt;
    const saved = await campaignChangeHistorySchema.collection.bulkWrite(batch, { ordered: false });
    upsertedCount += saved.upsertedCount || 0;
  }
  return { totalFetched: events.length, upsertedCount, unmapped };
}
function budgetValue(value) {
  const text = String(value).trim().toUpperCase();
  if (text === "TRUE" || text === "IN_BUDGET") return "IN_BUDGET";
  if (text === "FALSE" || text === "OUT_OF_BUDGET") return "OUT_OF_BUDGET";
  throw new Error("Unknown Amazon budget-availability value");
}
async function syncAmazonCampaignStatusHistory(params) {
  const { profile, adType = "SP" } = params;
  const normalizedType = String(adType).toUpperCase();
  if (!["SP", "SB", "SD"].includes(normalizedType)) throw new Error("Unsupported campaign ad type");
  const model = require(normalizedType === "SB" ? "../models/sbCampaign.model" : normalizedType === "SD" ? "../models/sdCampaign.model" : "../models/campaign.model");
  const ownedIds = params.campaignIds?.length ? params.campaignIds : await model.distinct("campaignId", { configId: profile.configId, profileId: Number(profile.profileId) });
  if (!ownedIds.length) return { isSuccess: true, totalFetched: 0, upsertedCount: 0 };
  // Fetch the profile once when importing many campaigns, then retain only IDs
  // belonging to this ad product. Never relabel another product's events as SP.
  const events = await fetchAmazonCampaignStatusHistory({ ...params, campaignIds: params.campaignIds || [] });
  const allowed = new Set(ownedIds.map(String));
  const bulkOps = [];
  const ingestedAt = new Date();
  for (const evt of events) {
    if (evt.entityType && String(evt.entityType).toUpperCase() !== "CAMPAIGN") continue;
    const id = String(evt.entityId);
    if (!allowed.has(id)) continue;
    const kind = String(evt.changeType || evt.eventType || "").toUpperCase();
    if (!["STATUS", "IN_BUDGET"].includes(kind)) continue;
    const timestamp = eventDate(evt.timestamp);
    if (evt.newValue == null || evt.newValue === "") throw new Error("Amazon history event is missing its new value");
    const oldValue = evt.previousValue == null || evt.previousValue === "" ? "—" : kind === "IN_BUDGET" ? budgetValue(evt.previousValue) : String(evt.previousValue).trim().toUpperCase();
    const newValue = kind === "IN_BUDGET" ? budgetValue(evt.newValue) : String(evt.newValue).trim().toUpperCase();
    const _id = historyId(["amazon-history", String(profile.configId), profile.profileId, normalizedType, id, kind, timestamp.toISOString(), oldValue, newValue]);
    bulkOps.push({ updateOne: { filter: { _id }, update: { $setOnInsert: {
      configId: new mongoose.Types.ObjectId(String(profile.configId)), profileId: Number(profile.profileId), changeLevel: Number(id),
      changeType: kind === "STATUS" ? "Update Campaign Status" : "Update Campaign Budget Status", oldValue, newValue,
      createdAt: timestamp, ingestedAt, updatedFrom: "Amazon Ads History API", source: "AMAZON_API", type: normalizedType, statusHistoryEvent: true,
    } }, upsert: true } });
  }
  const saved = bulkOps.length ? await campaignChangeHistorySchema.collection.bulkWrite(bulkOps, { ordered: false }) : {};
  return { isSuccess: true, totalFetched: events.length, upsertedCount: saved.upsertedCount || 0 };
}
// Invoked by the existing Campaign Listing worker, not by a manual UI action.
async function syncProfileCampaignStatusHistory({ profile, checkConfigAds }) {
  const profiles = require("../models/profiles.model");
  for (const adType of ["SP", "SB", "SD"]) {
    const previous = profile.campaignStatusHistorySyncedAt?.[adType];
    if (previous && Date.now() - +new Date(previous) < 3600000) continue;
    const toDate = Date.now();
    await syncAmazonCampaignStatusHistory({ profile, checkConfigAds, adType,
      ...(previous && { fromDate: +new Date(previous) - 7 * 86400000 }), toDate });
    await profiles.collection.updateOne({ _id: profile._id }, { $set: { ["campaignStatusHistorySyncedAt." + adType]: new Date(toDate) } });
  }
}

async function syncProfileEntityChangeHistory({ profile, checkConfigAds }) {
  const toDate = Date.now();
  const previous = profile.amazonEntityHistorySyncedAt && +new Date(profile.amazonEntityHistorySyncedAt);
  if (previous && toDate - previous < 3600000) return;
  const fromDate = (previous || toDate) - 7 * 86400000;
  const result = await syncAmazonEntityChangeHistory({ profile, checkConfigAds, fromDate, toDate });
  if (!result.unmapped) {
    const profiles = require("../models/profiles.model");
    await profiles.collection.updateOne({ _id: profile._id }, { $max: { amazonEntityHistorySyncedAt: new Date(toDate) } });
  }
  return result;
}

module.exports = { fetchAmazonCampaignStatusHistory, syncAmazonCampaignStatusHistory, syncProfileCampaignStatusHistory,
  syncAmazonEntityChangeHistory, syncProfileEntityChangeHistory, buildEntityHistory };
