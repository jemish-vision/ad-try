'use strict';

/**
 * Loads one profile's advertising data for the advisor rules, read-only and bounded.
 *
 * Entity collections hold one row per entity per reportDate (state from the listing sync,
 * metrics from report imports). Everything is aggregated in MongoDB into four metric buckets
 * (current / current-mature / previous / previous-mature) plus the latest state, so large
 * profiles never stream raw rows into Node. Scans are capped (cfg.maxTargetsScanned, …);
 * when a cap is hit the run is marked partial.
 */
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const M = require('./advisorMetrics');

const model = (file) => require(`../../models/${file}`);
const MODELS = {
  SP: { campaign: 'campaign.model', adGroup: 'adGroups.model', target: 'targeting.model', searchTerm: 'searchTerm.model', productAd: 'productAds.model', placement: 'placement.model', product: 'product.model' },
  SB: { campaign: 'sbCampaign.model', adGroup: 'sbAdGroups.model', target: 'sbTargeting.model', searchTerm: 'sbSearchTerm.model', productAd: 'sbProductAds.model', placement: null, product: 'sbProduct.model' },
  SD: { campaign: 'sdCampaign.model', adGroup: 'sdAdGroups.model', target: 'sdTargeting.model', searchTerm: null, productAd: 'sdProductAds.model', placement: null, product: 'sdProduct.model' },
};
const AD_TYPES = ['SP', 'SB', 'SD'];
const TYPE_FROM_LABEL = (v) => {
  const s = String(v || '').toUpperCase();
  if (s === 'SP' || s.includes('PRODUCTS')) return 'SP';
  if (s === 'SB' || s.includes('BRANDS')) return 'SB';
  if (s === 'SD' || s.includes('DISPLAY')) return 'SD';
  return null;
};

const FIELDS = ['impressions', 'clicks', 'spend', 'sales', 'orders'];

/** $sum expressions for the four buckets of one ad type's periods. */
function bucketSums(p, adType) {
  const inRange = (from, to) => ({ $and: [{ $gte: ['$reportDate', from] }, { $lte: ['$reportDate', to] }] });
  const ranges = {
    cur: [p.start, p.end],
    curMature: [p.start, p.matureEnd[adType]],
    prev: [p.compStart, p.compEnd],
    prevMature: [p.compStart, p.compMatureEnd[adType]],
  };
  const out = {};
  for (const [b, [from, to]] of Object.entries(ranges)) {
    for (const f of FIELDS) out[`${b}_${f}`] = { $sum: { $cond: [inRange(from, to), { $ifNull: [`$${f}`, 0] }, 0] } };
  }
  out.curDays = { $sum: { $cond: [inRange(p.start, p.end), 1, 0] } };
  out.prevDays = { $sum: { $cond: [inRange(p.compStart, p.compEnd), 1, 0] } };
  return out;
}
/** Row → { cur, curMature, prev, prevMature } metric objects. */
function unpack(row) {
  const o = {};
  for (const b of ['cur', 'curMature', 'prev', 'prevMature']) {
    o[b] = { days: 0 };
    for (const f of FIELDS) o[b][f] = Number(row[`${b}_${f}`]) || 0;
  }
  return o;
}

async function agg(Model, pipeline, cfg) {
  return Model.aggregate(pipeline).option({ maxTimeMS: cfg.dataTimeoutMs, allowDiskUse: true });
}

/** Newest reportDate with traffic, per ad type (freshness and the analysis end date). */
async function latestDataDates(scope, cfg) {
  const out = {};
  for (const adType of AD_TYPES) {
    const Model = model(MODELS[adType].campaign);
    const row = await Model.findOne({ configId: scope.configId, profileId: scope.profileId, impressions: { $gt: 0 } })
      .sort({ reportDate: -1 }).select('reportDate').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => null);
    out[adType] = row?.reportDate || null;
  }
  return out;
}

async function loadCampaigns(scope, adType, p, cfg) {
  const Model = model(MODELS[adType].campaign);
  const rows = await agg(Model, [
    { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: p.compStart, $lte: p.today } } },
    { $sort: { reportDate: 1 } },
    { $group: {
      _id: '$campaignId',
      name: { $last: '$name' }, status: { $last: '$status' }, budget: { $last: '$budget' }, budgetType: { $last: '$budgetType' },
      targetingType: { $last: '$targetingType' }, startDate: { $last: '$startDate' }, timeInBudget: { $last: '$timeInBudget' },
      bidOptimization: { $last: '$bidOptimization' }, latestRowDate: { $max: '$reportDate' },
      oobDays: { $addToSet: { $cond: [{ $eq: ['$budgetTracking.isOutOfBudget', true] }, '$reportDate', null] } },
      ...bucketSums(p, adType),
    } },
    { $sort: { cur_spend: -1 } },
    { $limit: cfg.maxCampaigns },
  ], cfg);
  return rows.map((r) => ({
    adType, campaignId: r._id, name: r.name, status: r.status, budget: r.budget, budgetType: r.budgetType, targetingType: r.targetingType,
    startDate: r.startDate, timeInBudget: r.timeInBudget ?? null, bidOptimization: Boolean(r.bidOptimization), latestRowDate: r.latestRowDate,
    curDays: r.curDays, prevDays: r.prevDays, oobDays: (r.oobDays || []).filter(Boolean), ...unpack(r),
  }));
}

async function loadAdGroups(scope, adType, p, cfg) {
  const Model = model(MODELS[adType].adGroup);
  const since = moment.utc(p.today, 'YYYY-MM-DD').subtract(14, 'days').format('YYYY-MM-DD');
  const rows = await agg(Model, [
    { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: since, $lte: p.today } } },
    { $sort: { reportDate: 1 } },
    { $group: { _id: '$adGroupId', campaignId: { $last: '$campaignId' }, name: { $last: '$name' }, status: { $last: '$status' }, defaultBid: { $last: '$defaultBid' }, latestRowDate: { $max: '$reportDate' } } },
    { $limit: 50000 },
  ], cfg);
  return rows.map((r) => ({ adType, adGroupId: r._id, campaignId: r.campaignId, name: r.name, status: r.status, defaultBid: adType === 'SP' ? (r.defaultBid ?? null) : null, latestRowDate: r.latestRowDate }));
}

async function loadTargets(scope, adType, p, cfg, truncated) {
  const Model = model(MODELS[adType].target);
  const [active, index] = await Promise.all([
    agg(Model, [
      { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: p.compStart, $lte: p.today } } },
      { $sort: { reportDate: 1 } },
      { $group: {
        _id: { c: '$campaignId', g: '$adGroupId', t: '$targetId' },
        text: { $last: '$targeting' }, matchType: { $last: '$matchType' }, keywordType: { $last: '$keywordType' },
        status: { $last: '$status' }, bid: { $last: '$keywordBid' }, latestRowDate: { $max: '$reportDate' },
        ...bucketSums(p, adType),
      } },
      { $match: { $or: [{ cur_spend: { $gt: 0 } }, { cur_impressions: { $gt: 0 } }, { prev_spend: { $gt: 0 } }] } },
      { $sort: { cur_spend: -1 } },
      { $limit: cfg.maxTargetsScanned + 1 },
    ], cfg),
    // all recent keywords/targets (state only) for coverage and destination checks
    agg(Model, [
      { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: moment.utc(p.today, 'YYYY-MM-DD').subtract(7, 'days').format('YYYY-MM-DD'), $lte: p.today } } },
      { $sort: { reportDate: 1 } },
      { $group: { _id: { c: '$campaignId', g: '$adGroupId', t: '$targetId' }, text: { $last: '$targeting' }, matchType: { $last: '$matchType' }, keywordType: { $last: '$keywordType' }, status: { $last: '$status' }, bid: { $last: '$keywordBid' } } },
      { $limit: 100000 },
    ], cfg),
  ]);
  if (active.length > cfg.maxTargetsScanned) { truncated.targets = (truncated.targets || 0) + 1; active.length = cfg.maxTargetsScanned; }
  const seen = new Set();
  const out = [];
  for (const r of active) {
    seen.add(`${r._id.c}|${r._id.g}|${r._id.t}`);
    out.push({ adType, campaignId: r._id.c, adGroupId: r._id.g, targetId: r._id.t, text: r.text, matchType: r.matchType, keywordType: r.keywordType, status: r.status, bid: r.bid ?? null, latestRowDate: r.latestRowDate, ...unpack(r) });
  }
  for (const r of index) {
    if (seen.has(`${r._id.c}|${r._id.g}|${r._id.t}`)) continue;
    out.push({ adType, campaignId: r._id.c, adGroupId: r._id.g, targetId: r._id.t, text: r.text, matchType: r.matchType, keywordType: r.keywordType, status: r.status, bid: r.bid ?? null, cur: { ...M.EMPTY }, curMature: { ...M.EMPTY }, prev: { ...M.EMPTY }, prevMature: { ...M.EMPTY } });
  }
  return out;
}

async function loadSearchTerms(scope, adType, p, cfg, truncated) {
  const file = MODELS[adType].searchTerm;
  if (!file) return [];
  const Model = model(file);
  const rows = await agg(Model, [
    { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: p.compStart, $lte: p.end } } },
    { $group: {
      _id: { c: '$campaignId', g: '$adGroupId', k: '$keywordId', q: '$searchTerm' },
      keywordType: { $last: '$keywordType' }, targeting: { $last: '$targeting' },
      lastSpendDate: { $max: { $cond: [{ $gt: ['$spend', 0] }, '$reportDate', null] } },
      ...bucketSums(p, adType),
    } },
    { $match: { $or: [{ cur_spend: { $gt: 0 } }, { curMature_orders: { $gt: 0 } }] } },
    { $addFields: { rank: { $add: ['$cur_spend', { $multiply: ['$cur_sales', 0.5] }] } } },
    { $sort: { rank: -1 } },
    { $limit: cfg.maxSearchTermsScanned + 1 },
  ], cfg);
  if (rows.length > cfg.maxSearchTermsScanned) { truncated.searchTerms = (truncated.searchTerms || 0) + 1; rows.length = cfg.maxSearchTermsScanned; }
  return rows.map((r) => {
    const isTarget = /TARGETING_EXPRESSION/i.test(String(r.keywordType || ''));
    return {
      adType, campaignId: r._id.c, adGroupId: r._id.g, query: r._id.q,
      sourceTargetId: r._id.k !== null && r._id.k !== undefined ? `${isTarget ? 'T' : 'K'}-${r._id.k}` : null,
      sourceText: r.targeting, sourceKeywordType: r.keywordType, lastSpendDate: r.lastSpendDate || null, ...unpack(r),
    };
  });
}

async function loadProductAds(scope, adType, p, cfg) {
  const Model = model(MODELS[adType].productAd);
  const rows = await agg(Model, [
    { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: p.compStart, $lte: p.today } } },
    { $sort: { reportDate: 1 } },
    { $group: { _id: { c: '$campaignId', g: '$adGroupId', a: '$adId' }, asin: { $last: '$asins' }, sku: { $last: '$sku' }, status: { $last: '$status' }, ...bucketSums(p, adType) } },
    { $limit: 20000 },
  ], cfg);
  return rows.map((r) => ({ adType, campaignId: r._id.c, adGroupId: r._id.g, adId: r._id.a, asin: Array.isArray(r.asin) ? r.asin[0] : r.asin, sku: r.sku, status: r.status, ...unpack(r) }));
}

async function loadPlacements(scope, p, cfg) {
  const Model = model(MODELS.SP.placement);
  const since = moment.utc(p.today, 'YYYY-MM-DD').subtract(14, 'days').format('YYYY-MM-DD');
  const rows = await agg(Model, [
    { $match: { configId: scope.configId, profileId: scope.profileId, reportDate: { $gte: since, $lte: p.today } } },
    { $sort: { reportDate: 1 } },
    { $group: { _id: { c: '$campaignId', pl: '$placement' }, strategy: { $last: '$biddingStartegy' }, modifier: { $last: '$placementModifier' } } },
    { $limit: 20000 },
  ], cfg).catch(() => []);
  const out = {};
  for (const r of rows) {
    const k = `SP:${r._id.c}`;
    out[k] = out[k] || { biddingStrategy: null, modifiers: {} };
    if (r.strategy) out[k].biddingStrategy = r.strategy;
    if (r._id.pl && Number(r.modifier)) out[k].modifiers[r._id.pl] = Number(r.modifier);
  }
  return out;
}

/** Recorded changes (AdvertiseIQ history + Amazon target stream) → normalized list. */
async function loadChanges(scope, p, cfg) {
  const History = model('campaignChangeHistory.model');
  const since = moment.tz(p.compStart, 'YYYY-MM-DD', p.timezone).subtract(cfg.changeLookbackDays, 'days').toDate();
  const rows = await History.find({ configId: scope.configId, profileId: scope.profileId, createdAt: { $gte: since } })
    .sort({ createdAt: -1 }).limit(5000)
    .select('changeLevel changeType adGroupId targetId targeting matchType oldValue newValue updatedFrom source type createdAt statusHistoryEvent')
    .lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []);
  const kindOf = (ct) => {
    const s = String(ct || '');
    if (/negative/i.test(s)) return 'NEGATIVE';
    if (/placement/i.test(s)) return 'PLACEMENT';
    if (/default bid/i.test(s)) return 'BID';
    if (/bid/i.test(s)) return 'BID';
    if (/budget status/i.test(s)) return 'BUDGET_STATUS';
    if (/budget/i.test(s)) return 'BUDGET';
    if (/status|state|delivery/i.test(s)) return 'STATUS';
    if (/add target|targeting/i.test(s)) return 'TARGETING';
    return 'OTHER';
  };
  const out = rows.map((r) => ({
    adType: TYPE_FROM_LABEL(r.type) || 'SP', campaignId: r.changeLevel, adGroupId: r.adGroupId ?? null, targetId: r.targetId ?? null,
    entity: /default bid/i.test(r.changeType || '') ? 'AD_GROUP' : r.targetId ? 'TARGET' : 'CAMPAIGN',
    kind: kindOf(r.changeType), changeType: r.changeType, oldValue: r.oldValue, newValue: r.newValue, text: r.targeting,
    source: r.updatedFrom || r.source || null, at: moment(r.createdAt).tz(p.timezone).format('YYYY-MM-DD'), statusEvent: Boolean(r.statusHistoryEvent),
  }));
  // bid changes made outside AdvertiseIQ arrive through the Amazon target stream
  try {
    const TH = model('targetingHistory.model');
    const recentSince = moment.tz(p.today, 'YYYY-MM-DD', p.timezone).subtract(14, 'days').toDate();
    const th = await TH.find({ configId: scope.configId, profileId: scope.profileId, createdAt: { $gte: recentSince }, oldBid: { $ne: null } })
      .sort({ createdAt: -1 }).limit(5000).select('targetId campaignId adGroupId bid oldBid ad_product createdAt source').lean().maxTimeMS(cfg.dataTimeoutMs);
    for (const r of th) {
      if (Number(r.bid) === Number(r.oldBid)) continue;
      out.push({ adType: TYPE_FROM_LABEL(r.ad_product) || 'SP', campaignId: Number(r.campaignId), adGroupId: Number(r.adGroupId), targetId: r.targetId, entity: 'TARGET', kind: 'BID', changeType: 'Bid changed (Amazon stream)', oldValue: String(r.oldBid), newValue: String(r.bid), source: r.source || 'Amazon Stream', at: moment(r.createdAt).tz(p.timezone).format('YYYY-MM-DD') });
    }
  } catch (_) { /* stream history is optional */ }
  return out;
}

async function loadNegativesAndSuppression(scope, p, cfg) {
  const History = model('campaignChangeHistory.model');
  const Block = mongoose.models.SearchTermBlock || model('searchTermBlocked.model');
  const Applied = mongoose.models.SearchTermApplied || model('searchTermApplied.model');
  const [negs, adds, blocked, applied] = await Promise.all([
    History.find({ configId: scope.configId, profileId: scope.profileId, changeType: 'Add Negative Target' }).sort({ createdAt: -1 }).limit(20000)
      .select('changeLevel adGroupId targeting matchType type createdAt').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []),
    History.find({ configId: scope.configId, profileId: scope.profileId, changeType: 'Add Target' }).sort({ createdAt: -1 }).limit(20000)
      .select('changeLevel adGroupId targeting type').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []),
    Block.find({ configId: scope.configId, profileId: scope.profileId }).limit(20000).select('campaignId adGroupId searchTerm').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []),
    Applied.find({ configId: scope.configId, profileId: scope.profileId }).sort({ reportDate: -1 }).limit(20000).select('campaignId adGroupId searchTerm type reportDate').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []),
  ]);
  const negatives = negs.map((n) => ({ adType: TYPE_FROM_LABEL(n.type) || 'SP', campaignId: n.changeLevel, adGroupId: n.adGroupId ?? null, text: n.targeting, matchType: n.matchType || null, at: moment(n.createdAt).tz(p.timezone).format('YYYY-MM-DD') }));
  const appliedTerms = [];
  for (const a of applied) {
    if (/negative/i.test(String(a.type || ''))) negatives.push({ adType: 'SP', campaignId: a.campaignId, adGroupId: a.adGroupId, text: a.searchTerm, matchType: null, at: a.reportDate });
    else appliedTerms.push(a);
  }
  for (const a of adds) appliedTerms.push({ campaignId: a.changeLevel, adGroupId: a.adGroupId, searchTerm: a.targeting });
  return { negatives, blockedTerms: blocked, appliedTerms };
}

async function loadBudgetEvidence(scope, p, cfg) {
  const History = model('campaignChangeHistory.model');
  const Alert = model('adBlackoutAlert.model');
  const since = moment.tz(p.compStart, 'YYYY-MM-DD', p.timezone).toDate();
  const [statusEvents, alerts] = await Promise.all([
    History.find({ configId: scope.configId, profileId: scope.profileId, statusHistoryEvent: true, changeType: 'Update Campaign Budget Status', newValue: 'OUT_OF_BUDGET', createdAt: { $gte: since } })
      .limit(20000).select('changeLevel type createdAt').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []),
    Alert.find({ configId: scope.configId, profileId: scope.profileId, detectedAt: { $gte: since }, reasonCode: { $in: ['CAMPAIGN_OUT_OF_BUDGET', 'ACCOUNT_OUT_OF_BUDGET', 'PORTFOLIO_CAP_HIT'] } })
      .limit(5000).select('adType campaignId reasonCode firstBlackoutHour detectedAt status').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []),
  ]);
  const evidence = {};
  const add = (key, date, source) => {
    evidence[key] = evidence[key] || { days: [], sources: [] };
    evidence[key].days.push(date);
    if (!evidence[key].sources.includes(source)) evidence[key].sources.push(source);
  };
  for (const e of statusEvents) add(`${TYPE_FROM_LABEL(e.type) || 'SP'}:${e.changeLevel}`, moment(e.createdAt).tz(p.timezone).format('YYYY-MM-DD'), 'STATUS_HISTORY');
  const accountOutOfBudget = [];
  const portfolioCapped = [];
  for (const a of alerts) {
    const date = String(a.firstBlackoutHour || '').slice(0, 10) || moment(a.detectedAt).tz(p.timezone).format('YYYY-MM-DD');
    if (a.reasonCode === 'ACCOUNT_OUT_OF_BUDGET') accountOutOfBudget.push({ date, status: a.status });
    else if (a.reasonCode === 'PORTFOLIO_CAP_HIT' && a.status === 'ACTIVE') portfolioCapped.push(`${a.adType}:${a.campaignId}`);
    else if (a.reasonCode === 'CAMPAIGN_OUT_OF_BUDGET') add(`${a.adType}:${a.campaignId}`, date, 'BLACKOUT_ALERT');
  }
  return { evidence, accountOutOfBudget, portfolioCapped };
}

async function loadGoalsAndBounds(scope, profile) {
  const Setting = model('camapignSetting.model');
  const Threshold = model('campaignBidThreshold.model');
  const SBSD = model('targetAcosSB-SD.model');
  const { getMarketplaceMinBid } = require('../../helper/common');
  const [setting, thresholds, sbsd] = await Promise.all([
    Setting.findOne({ configId: scope.configId, profileId: scope.profileId }).lean().catch(() => null),
    Threshold.find({ configId: scope.configId, profileId: scope.profileId }).lean().catch(() => []),
    SBSD.find({ configId: scope.configId, profileId: scope.profileId }).lean().catch(() => []),
  ]);
  const goals = { profile: {}, campaign: {} };
  if (Number(setting?.targetAcos) > 0) goals.profile.SP = Number(setting.targetAcos);
  for (const d of sbsd) {
    const t = TYPE_FROM_LABEL(d.type) || TYPE_FROM_LABEL(d.campaignType);
    if (t && Number(d.targetAcos) > 0 && !d.dynamicTarget) goals.profile[t] = Number(d.targetAcos);
  }
  const campaignBounds = {};
  for (const th of thresholds) {
    for (const t of AD_TYPES) {
      if (Number(th.targetACOS) > 0) goals.campaign[`${t}:${th.campaignId}`] = Number(th.targetACOS);
      if (typeof th.maxBid === 'number' && th.maxBid > 0) campaignBounds[`${t}:${th.campaignId}`] = { maxBid: th.maxBid };
    }
  }
  const tr = setting?.targetingRuleSetting || {};
  const br = setting?.budgetRuleSetting || {};
  let marketplaceMinBid = null;
  try { marketplaceMinBid = getMarketplaceMinBid(profile?.currencyCode, profile?.countryCode) || null; } catch (_) { /* ignore */ }
  return {
    goals,
    bidBounds: {
      marketplaceMinBid: marketplaceMinBid || 0.02,
      minBid: setting && Number(tr.minBid) > 0 ? Number(tr.minBid) : 0,
      maxBid: setting && Number(tr.maxBid) > 0 ? Number(tr.maxBid) : null,
      campaign: campaignBounds,
      budget: { minBudget: setting && Number(br.minBudget) > 0 ? Number(br.minBudget) : 0, maxBudget: setting && Number(br.maxBudget) > 0 ? Number(br.maxBudget) : 0 },
    },
  };
}

async function loadProductsAndStock(scope, asinsByType, cfg) {
  const products = {};
  for (const adType of AD_TYPES) {
    const asins = [...(asinsByType[adType] || [])].slice(0, 5000);
    if (!asins.length) continue;
    const Model = model(MODELS[adType].product);
    const rows = await Model.aggregate([
      { $match: { configId: scope.configId, profileId: scope.profileId, asin: { $in: asins } } },
      { $sort: { reportDate: -1 } },
      { $group: { _id: '$asin', title: { $first: '$title' }, eligibilityStatus: { $first: '$eligibilityStatus' }, availability: { $first: '$availability' } } },
    ]).option({ maxTimeMS: cfg.dataTimeoutMs }).catch(() => []);
    for (const r of rows) if (!products[r._id]) products[r._id] = { title: M.cleanText(r.title, 200), eligibilityStatus: r.eligibilityStatus || null, availability: r.availability || null };
  }
  const allAsins = [...new Set(Object.values(asinsByType).flatMap((s) => [...s]))].slice(0, 5000);
  const inventory = {};
  if (allAsins.length) {
    const Inventory = model('inventory.model');
    const rows = await Inventory.find({ configId: scope.configId, profileId: scope.profileId, asin: { $in: allAsins } }).select('asin status daysLeft totalStock').lean().maxTimeMS(cfg.dataTimeoutMs).catch(() => []);
    for (const r of rows) {
      const prev = inventory[r.asin];
      // several SKUs per ASIN: keep the best-stocked one
      if (!prev || (Number(r.totalStock) || 0) > (Number(prev.totalStock) || 0)) inventory[r.asin] = { status: r.status, daysLeft: Number.isFinite(Number(r.daysLeft)) ? Number(r.daysLeft) : null, totalStock: Number(r.totalStock) || 0 };
    }
  }
  return { products, inventory };
}

/**
 * Builds the full rules context for one authorized scope { organizationId, configId, profileId, profile }.
 * `now` is injectable for tests.
 */
async function loadContext(scope, cfg, { now = new Date() } = {}) {
  const profile = scope.profile || {};
  const tz = profile.timezone || 'UTC';
  const latest = await latestDataDates(scope, cfg);
  const latestDataDate = Object.values(latest).filter(Boolean).sort().pop() || null;
  const p = M.buildPeriods({ latestDataDate, timezone: tz, now, cfg, vendor: String(profile.type || '').toLowerCase() === 'vendor' });
  const truncated = {};
  const activeTypes = AD_TYPES.filter((t) => latest[t]);
  const per = await Promise.all(activeTypes.map(async (adType) => {
    const [campaigns, adGroups, targets, searchTerms, productAds] = await Promise.all([
      loadCampaigns(scope, adType, p, cfg),
      loadAdGroups(scope, adType, p, cfg),
      loadTargets(scope, adType, p, cfg, truncated),
      loadSearchTerms(scope, adType, p, cfg, truncated),
      loadProductAds(scope, adType, p, cfg),
    ]);
    return { campaigns, adGroups, targets, searchTerms, productAds };
  }));
  const flat = (k) => per.flatMap((x) => x[k]);
  const campaigns = flat('campaigns');
  const productAds = flat('productAds');
  const asinsByType = {};
  for (const pa of productAds) if (pa.asin) (asinsByType[pa.adType] = asinsByType[pa.adType] || new Set()).add(pa.asin);
  const [placements, changes, negSup, budget, goalsBounds, prodStock] = await Promise.all([
    activeTypes.includes('SP') ? loadPlacements(scope, p, cfg) : {},
    loadChanges(scope, p, cfg),
    loadNegativesAndSuppression(scope, p, cfg),
    loadBudgetEvidence(scope, p, cfg),
    loadGoalsAndBounds(scope, profile),
    loadProductsAndStock(scope, asinsByType, cfg),
  ]);
  // out-of-budget days from the budget-usage stream (campaign rows) join the other evidence
  for (const c of campaigns) {
    for (const d of c.oobDays || []) {
      const k = `${c.adType}:${c.campaignId}`;
      budget.evidence[k] = budget.evidence[k] || { days: [], sources: [] };
      budget.evidence[k].days.push(d);
      if (!budget.evidence[k].sources.includes('BUDGET_USAGE_STREAM')) budget.evidence[k].sources.push('BUDGET_USAGE_STREAM');
    }
  }
  return {
    profile: { profileId: scope.profileId, configId: String(scope.configId), name: profile.name || null, countryCode: profile.countryCode || null, currencyCode: profile.currencyCode || null, timezone: tz, type: profile.type || null },
    periods: p,
    latestDataDates: latest,
    adTypes: activeTypes,
    campaigns,
    adGroups: flat('adGroups'),
    targets: flat('targets'),
    searchTerms: flat('searchTerms'),
    productAds,
    placements,
    changes,
    ...negSup,
    budgetEvidence: budget.evidence,
    accountOutOfBudget: budget.accountOutOfBudget,
    portfolioCapped: budget.portfolioCapped,
    ...goalsBounds,
    ...prodStock,
    truncated,
  };
}

/** Current actionable values for saved findings (revalidation on display). */
async function currentValues(scope, snapshot, cfg) {
  const out = {};
  const today = moment.tz(new Date(), scope.profile?.timezone || 'UTC').format('YYYY-MM-DD');
  const since = moment.utc(today, 'YYYY-MM-DD').subtract(14, 'days').format('YYYY-MM-DD');
  const byType = {};
  for (const s of snapshot) (byType[`${s.adType}|${s.entity}`] = byType[`${s.adType}|${s.entity}`] || []).push(s);
  for (const [k, list] of Object.entries(byType)) {
    const [adType, entity] = k.split('|');
    const files = MODELS[adType];
    if (!files) continue;
    let Model; let idField; let ids; let fields;
    if (entity === 'TARGET') { Model = model(files.target); idField = 'targetId'; ids = list.map((s) => s.targetId); fields = { bid: '$keywordBid', status: '$status' }; }
    else if (entity === 'AD_GROUP') { Model = model(files.adGroup); idField = 'adGroupId'; ids = list.map((s) => Number(s.adGroupId)); fields = { defaultBid: '$defaultBid', status: '$status' }; }
    else if (entity === 'CAMPAIGN') { Model = model(files.campaign); idField = 'campaignId'; ids = list.map((s) => Number(s.campaignId)); fields = { budget: '$budget', status: '$status' }; }
    else continue;
    const rows = await Model.aggregate([
      { $match: { configId: scope.configId, profileId: scope.profileId, [idField]: { $in: [...new Set(ids)] }, reportDate: { $gte: since } } },
      { $sort: { reportDate: 1 } },
      { $group: { _id: `$${idField}`, ...Object.fromEntries(Object.entries(fields).map(([f, e]) => [f, { $last: e }])), latestRowDate: { $max: '$reportDate' } } },
    ]).option({ maxTimeMS: cfg.dataTimeoutMs }).catch(() => []);
    for (const r of rows) out[`${adType}|${entity}|${r._id}`] = r;
  }
  return out;
}

module.exports = { loadContext, currentValues, latestDataDates, MODELS, TYPE_FROM_LABEL, bucketSums };
