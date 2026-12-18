const mongoose = require("mongoose");
const moment = require("moment-timezone");

const vendorSalesSchema = require("../models/vendorSales.model");
const vendorInventorySchema = require("../models/vendorInventory.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const ProductListing = require("../models/productListing.model");
const ProductAds = require("../models/productAds.model");
const SbProductAds = require("../models/sbProductAds.model");
const SdProductAds = require("../models/sdProductAds.model");
const { triggerVendorSalesBackgroundSync } = require("./vendorSales.service");

const escapeRegExp = (value) => {
  const text = String(value ?? "");
  if (typeof RegExp.escape === "function") return RegExp.escape(text);
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

const round2 = (v) => Number((Number(v || 0)).toFixed(2));

const calcChange = (curr, prev) => {
  const c = Number(curr || 0);
  const p = Number(prev || 0);
  if (p > 0) return round2(((c - p) / p) * 100);
  return c > 0 ? 100 : 0;
};

function resolveDashboardRanges({ fromDate, toDate }) {
  const toStr = toDate || moment().format("YYYY-MM-DD");
  const fromStr = fromDate || moment(toStr).subtract(7, "days").format("YYYY-MM-DD");
  const fM = moment(fromStr);
  const tM = moment(toStr);

  let prevFrom, prevTo;
  const isFullMonth =
    fM.date() === 1 &&
    tM.date() === fM.clone().endOf("month").date() &&
    fM.month() === tM.month() &&
    fM.year() === tM.year();

  if (isFullMonth) {
    prevFrom = fM.clone().subtract(1, "month").startOf("month").format("YYYY-MM-DD");
    prevTo = fM.clone().subtract(1, "month").endOf("month").format("YYYY-MM-DD");
  } else {
    const lengthDays = Math.max(1, tM.diff(fM, "days") + 1);
    prevTo = fM.clone().subtract(1, "days").format("YYYY-MM-DD");
    prevFrom = fM.clone().subtract(lengthDays, "days").format("YYYY-MM-DD");
  }

  return {
    fromStr: fM.format("YYYY-MM-DD"),
    toStr: tM.format("YYYY-MM-DD"),
    prevFrom,
    prevTo,
    diffDays: Math.max(tM.diff(fM, "days"), 1),
  };
}

async function resolveVendorFilteredAsins({ cfgObjId, numProfileId, marketplaceId, productTypes, productName }) {
  const hasFilter = !!(marketplaceId || productTypes || productName);
  if (!hasFilter) return null;

  const query = {
    configId: cfgObjId,
    profileId: numProfileId,
    ...(marketplaceId ? { marketplaceId } : {}),
    ...(productTypes ? { productType: { $in: Array.isArray(productTypes) ? productTypes : [productTypes] } } : {}),
    ...(productName
      ? {
          $or: [
            { sku: { $regex: new RegExp(escapeRegExp(String(productName).trim()), "i") } },
            { asin: { $regex: new RegExp(escapeRegExp(String(productName).trim()), "i") } },
            { itemName: { $regex: new RegExp(escapeRegExp(String(productName).trim()), "i") } },
          ],
        }
      : {}),
  };

  const rows = await ProductListing.find(query, { asin: 1 }).lean();
  return [...new Set(rows.map((r) => r.asin).filter(Boolean))];
}

function getAdModelsForType(adType) {
  const t = String(adType || "ALL").toUpperCase();
  if (t === "SP") return [ProductAds];
  if (t === "SB") return [SbProductAds];
  if (t === "SD") return [SdProductAds];
  return [ProductAds, SbProductAds, SdProductAds];
}

async function aggregateVendorSalesTotals({ cfgObjId, numProfileId, fromStr, toStr, asinFilter }) {
  if (Array.isArray(asinFilter) && asinFilter.length === 0) {
    return { totalSales: 0, totalOrders: 0 };
  }
  const match = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: fromStr, $lte: toStr },
    ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}),
  };
  const rows = await vendorSalesSchema.aggregate([
    { $match: match },
    { $sort: { distributorView: -1 } },
    {
      $group: {
        _id: { reportDate: "$reportDate", asin: "$asin" },
        shippedRevenue: { $first: { $ifNull: ["$shippedRevenue", 0] } },
        orderedRevenue: { $first: { $ifNull: ["$orderedRevenue", 0] } },
        shippedUnits: { $first: { $ifNull: ["$shippedUnits", 0] } },
        orderedUnits: { $first: { $ifNull: ["$orderedUnits", 0] } },
      },
    },
    {
      $group: {
        _id: null,
        shippedRevenue: { $sum: "$shippedRevenue" },
        orderedRevenue: { $sum: "$orderedRevenue" },
        shippedUnits: { $sum: "$shippedUnits" },
        orderedUnits: { $sum: "$orderedUnits" },
      },
    },
  ]);
  const r = rows[0] || {};
  const shippedRev = Number(r.shippedRevenue || 0);
  const orderedRev = Number(r.orderedRevenue || 0);
  const shippedUnits = Number(r.shippedUnits || 0);
  const orderedUnits = Number(r.orderedUnits || 0);
  return {
    totalSales: shippedRev > 0 ? shippedRev : orderedRev,
    totalOrders: shippedUnits > 0 ? shippedUnits : orderedUnits,
  };
}

async function aggregateVendorAdsTotals({ cfgObjId, numProfileId, fromStr, toStr, asinFilter, adType }) {
  if (Array.isArray(asinFilter) && asinFilter.length === 0) {
    return { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };
  }
  const models = getAdModelsForType(adType);
  const match = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: fromStr, $lte: toStr },
    ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}),
  };

  const results = await Promise.all(
    models.map((Model) =>
      Model.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            spend: { $sum: { $ifNull: ["$spend", 0] } },
            adSales: { $sum: { $ifNull: ["$sales", 0] } },
            adOrders: { $sum: { $ifNull: ["$orders", 0] } },
            clicks: { $sum: { $ifNull: ["$clicks", 0] } },
            impressions: { $sum: { $ifNull: ["$impressions", 0] } },
          },
        },
      ])
    )
  );

  const totals = { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };
  for (const agg of results) {
    const row = agg[0];
    if (!row) continue;
    totals.spend += Number(row.spend || 0);
    totals.adSales += Number(row.adSales || 0);
    totals.adOrders += Number(row.adOrders || 0);
    totals.clicks += Number(row.clicks || 0);
    totals.impressions += Number(row.impressions || 0);
  }
  return totals;
}

async function aggregateVendorAdsDaily({ cfgObjId, numProfileId, fromStr, toStr, asinFilter, adType }) {
  if (Array.isArray(asinFilter) && asinFilter.length === 0) return new Map();
  const models = getAdModelsForType(adType);
  const match = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: fromStr, $lte: toStr },
    ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}),
  };

  const results = await Promise.all(
    models.map((Model) =>
      Model.aggregate([
        { $match: match },
        {
          $group: {
            _id: "$reportDate",
            spend: { $sum: { $ifNull: ["$spend", 0] } },
            adSales: { $sum: { $ifNull: ["$sales", 0] } },
            adOrders: { $sum: { $ifNull: ["$orders", 0] } },
            clicks: { $sum: { $ifNull: ["$clicks", 0] } },
            impressions: { $sum: { $ifNull: ["$impressions", 0] } },
          },
        },
      ])
    )
  );

  const map = new Map();
  for (const agg of results) {
    for (const row of agg) {
      if (!row?._id) continue;
      const cur = map.get(row._id) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };
      cur.spend += Number(row.spend || 0);
      cur.adSales += Number(row.adSales || 0);
      cur.adOrders += Number(row.adOrders || 0);
      cur.clicks += Number(row.clicks || 0);
      cur.impressions += Number(row.impressions || 0);
      map.set(row._id, cur);
    }
  }
  return map;
}

async function ensureVendorBackgroundSync({ profile, cfgObjId, fromStr, toStr }) {
  if (!profile) return;
  const tokenCfg = await vendorConfigSchema.findById(cfgObjId).lean();
  if (tokenCfg) {
    triggerVendorSalesBackgroundSync(profile, tokenCfg, fromStr, toStr);
  }
}

async function getVendorSalesDashboard({ profile, configId, profileId, fromDate, toDate, marketplaceId, productTypes, productName, adType }) {
  const cfgObjId = new mongoose.Types.ObjectId(String(configId));
  const numProfileId = Number(profileId);
  const { fromStr, toStr, prevFrom, prevTo } = resolveDashboardRanges({ fromDate, toDate });

  await ensureVendorBackgroundSync({ profile, cfgObjId, fromStr, toStr });

  const asinFilter = await resolveVendorFilteredAsins({ cfgObjId, numProfileId, marketplaceId, productTypes, productName });

  const [currSales, prevSales, currAds, prevAds, adsDailyMap, invHealthAgg] = await Promise.all([
    aggregateVendorSalesTotals({ cfgObjId, numProfileId, fromStr, toStr, asinFilter }),
    aggregateVendorSalesTotals({ cfgObjId, numProfileId, fromStr: prevFrom, toStr: prevTo, asinFilter }),
    aggregateVendorAdsTotals({ cfgObjId, numProfileId, fromStr, toStr, asinFilter, adType }),
    aggregateVendorAdsTotals({ cfgObjId, numProfileId, fromStr: prevFrom, toStr: prevTo, asinFilter, adType }),
    aggregateVendorAdsDaily({ cfgObjId, numProfileId, fromStr, toStr, asinFilter, adType }),
    vendorInventorySchema.aggregate([
      { $match: { configId: cfgObjId, profileId: numProfileId, reportPeriod: "DAY", ...(Array.isArray(asinFilter) && asinFilter.length > 0 ? { asin: { $in: asinFilter } } : {}) } },
      { $sort: { reportDate: -1, currentStock: -1 } },
      { $group: { _id: "$asin", currentStock: { $first: { $ifNull: ["$currentStock", 0] } } } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          inStock: { $sum: { $cond: [{ $gt: ["$currentStock", 0] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const totalSales = currSales.totalSales;
  const pTotalSales = prevSales.totalSales;
  const adSales = currAds.adSales;
  const pAdSales = prevAds.adSales;
  const organicSales = Math.max(0, totalSales - adSales);
  const pOrganicSales = Math.max(0, pTotalSales - pAdSales);

  const spend = currAds.spend;
  const pSpend = prevAds.spend;
  const tacos = totalSales > 0 ? (spend / totalSales) * 100 : 0;
  const pTacos = pTotalSales > 0 ? (pSpend / pTotalSales) * 100 : 0;
  const acos = adSales > 0 ? (spend / adSales) * 100 : 0;
  const pAcos = pAdSales > 0 ? (pSpend / pAdSales) * 100 : 0;
  const roas = spend > 0 ? adSales / spend : 0;
  const pRoas = pSpend > 0 ? pAdSales / pSpend : 0;

  const clicks = currAds.clicks;
  const pClicks = prevAds.clicks;
  const impressions = currAds.impressions;
  const pImpressions = prevAds.impressions;
  const adOrders = currAds.adOrders;
  const pAdOrders = prevAds.adOrders;

  const conversionRate = clicks > 0 ? (adOrders / clicks) * 100 : 0;
  const pConversionRate = pClicks > 0 ? (pAdOrders / pClicks) * 100 : 0;
  const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
  const pCtr = pImpressions > 0 ? (pClicks / pImpressions) * 100 : 0;
  const cpc = clicks > 0 ? spend / clicks : 0;
  const pCpc = pClicks > 0 ? pSpend / pClicks : 0;

  const invStat = invHealthAgg[0];
  const healthScore = invStat && invStat.total > 0 ? Math.round((invStat.inStock / invStat.total) * 100) : 100;

  const cvrTimeline = [];
  const curDay = moment(fromStr);
  const endDay = moment(toStr);
  while (curDay.isSameOrBefore(endDay)) {
    const dStr = curDay.format("YYYY-MM-DD");
    const dayAd = adsDailyMap.get(dStr) || { clicks: 0, adOrders: 0 };
    cvrTimeline.push({
      date: dStr,
      cvr: dayAd.clicks > 0 ? round2((dayAd.adOrders / dayAd.clicks) * 100) : 0,
    });
    curDay.add(1, "day");
  }

  return {
    prevFromDate: prevFrom,
    prevToDate: prevTo,
    totalSales: round2(totalSales),
    totalSalesChange: calcChange(totalSales, pTotalSales),
    totalSalesChangeAbs: round2(totalSales - pTotalSales),
    adSales: round2(adSales),
    adSalesChange: calcChange(adSales, pAdSales),
    adSalesChangeAbs: round2(adSales - pAdSales),
    organicSales: round2(organicSales),
    organicSalesChange: calcChange(organicSales, pOrganicSales),
    organicSalesChangeAbs: round2(organicSales - pOrganicSales),
    spend: round2(spend),
    spendChange: calcChange(spend, pSpend),
    spendChangeAbs: round2(spend - pSpend),
    tacos: round2(tacos),
    tacosChange: calcChange(tacos, pTacos),
    tacosChangeAbs: round2(tacos - pTacos),
    acos: round2(acos),
    acosChange: calcChange(acos, pAcos),
    acosChangeAbs: round2(acos - pAcos),
    roas: round2(roas),
    roasChange: calcChange(roas, pRoas),
    roasChangeAbs: round2(roas - pRoas),
    conversionRate: round2(conversionRate),
    conversionRateChange: calcChange(conversionRate, pConversionRate),
    conversionRateChangeAbs: round2(conversionRate - pConversionRate),
    ctr: round2(ctr),
    ctrChange: calcChange(ctr, pCtr),
    ctrChangeAbs: round2(ctr - pCtr),
    clicks,
    clicksChange: calcChange(clicks, pClicks),
    clicksChangeAbs: round2(clicks - pClicks),
    impressions,
    impressionsChange: calcChange(impressions, pImpressions),
    impressionsChangeAbs: round2(impressions - pImpressions),
    cpc: round2(cpc),
    cpcChange: calcChange(cpc, pCpc),
    cpcChangeAbs: round2(cpc - pCpc),
    totalOrders: currSales.totalOrders,
    adOrders,
    adOrdersChange: calcChange(adOrders, pAdOrders),
    adOrdersChangeAbs: round2(adOrders - pAdOrders),
    cvrTimeline,
    healthScore,
  };
}

async function getVendorSalesTrendGraph({ configId, profileId, fromDate, toDate, marketplaceId, productTypes, productName, adType }) {
  const cfgObjId = new mongoose.Types.ObjectId(String(configId));
  const numProfileId = Number(profileId);
  const { fromStr, toStr } = resolveDashboardRanges({ fromDate, toDate });
  const asinFilter = await resolveVendorFilteredAsins({ cfgObjId, numProfileId, marketplaceId, productTypes, productName });

  const salesDaily = Array.isArray(asinFilter) && asinFilter.length === 0
    ? []
    : await vendorSalesSchema.aggregate([
        {
          $match: {
            configId: cfgObjId,
            profileId: numProfileId,
            reportDate: { $gte: fromStr, $lte: toStr },
            ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}),
          },
        },
        { $sort: { distributorView: -1 } },
        {
          $group: {
            _id: { reportDate: "$reportDate", asin: "$asin" },
            shippedRevenue: { $first: { $ifNull: ["$shippedRevenue", 0] } },
            orderedRevenue: { $first: { $ifNull: ["$orderedRevenue", 0] } },
            shippedUnits: { $first: { $ifNull: ["$shippedUnits", 0] } },
            orderedUnits: { $first: { $ifNull: ["$orderedUnits", 0] } },
            shippedCogs: { $first: { $ifNull: ["$shippedCogs", 0] } },
          },
        },
        {
          $group: {
            _id: "$_id.reportDate",
            shippedRevenue: { $sum: "$shippedRevenue" },
            orderedRevenue: { $sum: "$orderedRevenue" },
            shippedUnits: { $sum: "$shippedUnits" },
            orderedUnits: { $sum: "$orderedUnits" },
            shippedCogs: { $sum: "$shippedCogs" },
          },
        },
      ]);

  const salesByDate = new Map(salesDaily.map((r) => [r._id, r]));
  const adsDailyMap = await aggregateVendorAdsDaily({ cfgObjId, numProfileId, fromStr, toStr, asinFilter, adType });

  const result = [];
  const current = moment(fromStr);
  const end = moment(toStr);
  while (current.isSameOrBefore(end)) {
    const date = current.format("YYYY-MM-DD");
    const s = salesByDate.get(date) || {};
    const a = adsDailyMap.get(date) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0, impressions: 0 };

    const totalSales = Number(s.shippedRevenue || 0) > 0 ? Number(s.shippedRevenue) : Number(s.orderedRevenue || 0);
    const totalOrders = Number(s.shippedUnits || 0) > 0 ? Number(s.shippedUnits) : Number(s.orderedUnits || 0);
    const cogs = Number(s.shippedCogs || 0);
    const adSales = Number(a.adSales || 0);
    const spend = Number(a.spend || 0);
    const organicSales = Math.max(0, totalSales - adSales);
    const profit = totalSales - cogs - spend;
    const adOrders = Number(a.adOrders || 0);
    const organicOrders = Math.max(0, totalOrders - adOrders);

    result.push({
      date,
      spend: round2(spend),
      adSales: round2(adSales),
      totalSales: round2(totalSales),
      organicSales: round2(organicSales),
      profit: round2(profit),
      tacos: totalSales > 0 ? round2((spend / totalSales) * 100) : 0,
      acos: adSales > 0 ? round2((spend / adSales) * 100) : 0,
      roas: spend > 0 ? round2(adSales / spend) : 0,
      impressions: Number(a.impressions || 0),
      clicks: Number(a.clicks || 0),
      ctr: a.impressions > 0 ? round2((a.clicks / a.impressions) * 100) : 0,
      cpc: a.clicks > 0 ? round2(spend / a.clicks) : 0,
      orders: totalOrders,
      adOrders,
      organicOrders,
    });
    current.add(1, "day");
  }

  return result;
}

async function buildVendorProductRows({ cfgObjId, numProfileId, fromStr, toStr, diffDays, asinFilter, adType }) {
  if (Array.isArray(asinFilter) && asinFilter.length === 0) return [];

  const salesMatch = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: fromStr, $lte: toStr },
    ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}),
  };

  const [salesAgg, adsAggList, invAgg, listings] = await Promise.all([
    vendorSalesSchema.aggregate([
      { $match: salesMatch },
      { $sort: { distributorView: -1 } },
      {
        $group: {
          _id: { reportDate: "$reportDate", asin: "$asin" },
          shippedRevenue: { $first: { $ifNull: ["$shippedRevenue", 0] } },
          orderedRevenue: { $first: { $ifNull: ["$orderedRevenue", 0] } },
          shippedUnits: { $first: { $ifNull: ["$shippedUnits", 0] } },
          orderedUnits: { $first: { $ifNull: ["$orderedUnits", 0] } },
          shippedCogs: { $first: { $ifNull: ["$shippedCogs", 0] } },
        },
      },
      {
        $group: {
          _id: "$_id.asin",
          shippedRevenue: { $sum: "$shippedRevenue" },
          orderedRevenue: { $sum: "$orderedRevenue" },
          shippedUnits: { $sum: "$shippedUnits" },
          orderedUnits: { $sum: "$orderedUnits" },
          shippedCogs: { $sum: "$shippedCogs" },
        },
      },
    ]),
    Promise.all(
      getAdModelsForType(adType).map((Model) =>
        Model.aggregate([
          { $match: salesMatch },
          {
            $group: {
              _id: "$asin",
              spend: { $sum: { $ifNull: ["$spend", 0] } },
              adSales: { $sum: { $ifNull: ["$sales", 0] } },
              adOrders: { $sum: { $ifNull: ["$orders", 0] } },
              clicks: { $sum: { $ifNull: ["$clicks", 0] } },
            },
          },
        ])
      )
    ),
    vendorInventorySchema.aggregate([
      { $match: { configId: cfgObjId, profileId: numProfileId, reportPeriod: "DAY", ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}) } },
      { $sort: { reportDate: -1, currentStock: -1 } },
      {
        $group: {
          _id: "$asin",
          currentStock: { $first: { $ifNull: ["$currentStock", 0] } },
          inboundStock: { $first: { $ifNull: ["$inboundStock", 0] } },
          name: { $first: "$name" },
          sku: { $first: "$sku" },
        },
      },
    ]),
    ProductListing.find(
      {
        configId: cfgObjId,
        profileId: numProfileId,
        ...(Array.isArray(asinFilter) ? { asin: { $in: asinFilter } } : {}),
      },
      { asin: 1, sku: 1, itemName: 1, productName: 1, imageUrl: 1 }
    ).lean(),
  ]);

  const salesMap = new Map(salesAgg.filter((r) => r._id).map((r) => [r._id, r]));
  const adsMap = new Map();
  for (const agg of adsAggList) {
    for (const r of agg) {
      if (!r?._id) continue;
      const cur = adsMap.get(r._id) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0 };
      cur.spend += Number(r.spend || 0);
      cur.adSales += Number(r.adSales || 0);
      cur.adOrders += Number(r.adOrders || 0);
      cur.clicks += Number(r.clicks || 0);
      adsMap.set(r._id, cur);
    }
  }
  const invMap = new Map(invAgg.filter((r) => r._id).map((r) => [r._id, r]));
  const listMap = new Map();
  for (const l of listings) {
    if (l?.asin && !listMap.has(l.asin)) listMap.set(l.asin, l);
  }

  const allAsins = new Set([...salesMap.keys(), ...adsMap.keys(), ...listMap.keys()]);
  const rows = [];

  for (const asin of allAsins) {
    const s = salesMap.get(asin) || {};
    const a = adsMap.get(asin) || { spend: 0, adSales: 0, adOrders: 0, clicks: 0 };
    const inv = invMap.get(asin) || {};
    const list = listMap.get(asin) || {};

    const totalSales = Number(s.shippedRevenue || 0) > 0 ? Number(s.shippedRevenue) : Number(s.orderedRevenue || 0);
    const totalOrders = Number(s.shippedUnits || 0) > 0 ? Number(s.shippedUnits) : Number(s.orderedUnits || 0);
    const adSales = Number(a.adSales || 0);
    const spend = Number(a.spend || 0);
    const adOrders = Number(a.adOrders || 0);
    const clicks = Number(a.clicks || 0);

    const organicSales = Math.max(0, totalSales - adSales);
    const organicOrders = Math.max(0, totalOrders - adOrders);
    const acos = adSales > 0 ? (spend / adSales) * 100 : 0;
    const roas = spend > 0 ? adSales / spend : 0;
    const cvr = clicks > 0 ? (adOrders / clicks) * 100 : 0;

    const currentStock = Number(inv.currentStock || 0) + Number(inv.inboundStock || 0);
    const unitsPerDay = totalOrders / Math.max(1, diffDays);
    const stockDays = unitsPerDay > 0 ? currentStock / unitsPerDay : 30;
    const profit = totalSales - Number(s.shippedCogs || 0) - spend;

    let action = "optimize";
    if (roas > 4 && cvr > 10) action = "scale";
    else if (acos > 50) action = "stop";
    else if (cvr < 5 && clicks > 25) action = "improve";
    else if (totalSales > 0 && profit > 0) action = "scale";
    else if (profit < 0) action = "stop";

    rows.push({
      asin,
      sku: list.sku || inv.sku || asin,
      productImage: list.imageUrl || null,
      title: list.itemName || list.productName || inv.name || asin,
      totalSales: round2(totalSales),
      adSales: round2(adSales),
      organicSales: round2(organicSales),
      totalOrders,
      adOrders,
      organicOrders,
      acos: round2(acos),
      cvr: round2(cvr),
      stockDays: Math.round(stockDays),
      spend: round2(spend),
      clicks,
      roas: round2(roas),
      action,
    });
  }

  return rows;
}

async function getVendorTopProductsGrid({
  configId,
  profileId,
  fromDate,
  toDate,
  marketplaceId,
  productTypes,
  productName,
  adType,
  page = 1,
  limit = 10,
  fieldName = "totalSales",
  sortOrder = "desc",
  gridSearch = "",
}) {
  const cfgObjId = new mongoose.Types.ObjectId(String(configId));
  const numProfileId = Number(profileId);
  const { fromStr, toStr, diffDays } = resolveDashboardRanges({ fromDate, toDate });
  const asinFilter = await resolveVendorFilteredAsins({ cfgObjId, numProfileId, marketplaceId, productTypes, productName });

  let rows = await buildVendorProductRows({ cfgObjId, numProfileId, fromStr, toStr, diffDays, asinFilter, adType });

  if (gridSearch && String(gridSearch).trim()) {
    const q = String(gridSearch).trim().toLowerCase();
    if (["scale", "improve", "optimize", "stop"].includes(q)) {
      rows = rows.filter((r) => r.action === q);
    } else {
      rows = rows.filter(
        (r) =>
          (r.asin && r.asin.toLowerCase().includes(q)) ||
          (r.sku && r.sku.toLowerCase().includes(q)) ||
          (r.title && r.title.toLowerCase().includes(q))
      );
    }
  }

  const allowedSort = new Set(["title", "totalSales", "adSales", "organicSales", "totalOrders", "adOrders", "organicOrders", "acos", "cvr", "stockDays"]);
  const sortCol = allowedSort.has(fieldName) ? fieldName : "totalSales";
  const dir = String(sortOrder || "desc").toLowerCase() === "asc" ? 1 : -1;

  rows.sort((a, b) => {
    const va = a[sortCol];
    const vb = b[sortCol];
    if (typeof va === "string" || typeof vb === "string") {
      return String(va || "").localeCompare(String(vb || "")) * dir;
    }
    return (Number(va || 0) - Number(vb || 0)) * dir;
  });

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Number(limit) || 10);
  const total = rows.length;
  const data = rows.slice((safePage - 1) * safeLimit, safePage * safeLimit);

  return { total, data };
}

async function getVendorProductDecisionMatrix({ configId, profileId, fromDate, toDate, marketplaceId, productTypes, productName, adType }) {
  const cfgObjId = new mongoose.Types.ObjectId(String(configId));
  const numProfileId = Number(profileId);
  const { fromStr, toStr, diffDays } = resolveDashboardRanges({ fromDate, toDate });
  const asinFilter = await resolveVendorFilteredAsins({ cfgObjId, numProfileId, marketplaceId, productTypes, productName });

  const rows = await buildVendorProductRows({ cfgObjId, numProfileId, fromStr, toStr, diffDays, asinFilter, adType });
  const matrix = { scale: 0, improve: 0, optimize: 0, stop: 0 };
  for (const r of rows) {
    if (matrix[r.action] !== undefined) matrix[r.action] += 1;
  }
  return matrix;
}

async function getVendorDashboardInsights({ configId, profileId, fromDate, toDate, marketplaceId, productTypes, productName, adType, page = 1, limit = 15 }) {
  const cfgObjId = new mongoose.Types.ObjectId(String(configId));
  const numProfileId = Number(profileId);
  const { fromStr, toStr, diffDays } = resolveDashboardRanges({ fromDate, toDate });
  const asinFilter = await resolveVendorFilteredAsins({ cfgObjId, numProfileId, marketplaceId, productTypes, productName });
  const clickThreshold = 10 * diffDays;

  const rows = await buildVendorProductRows({ cfgObjId, numProfileId, fromStr, toStr, diffDays, asinFilter, adType });
  const insights = [];
  const seenAsins = new Set();

  for (const r of rows) {
    if (!r.asin || seenAsins.has(r.asin)) continue;
    let type = null;
    let message = "";
    let smallMessage = "";
    const shortTitle = r.title && r.title !== r.asin
      ? ` (${r.title.length > 32 ? `${r.title.slice(0, 32)}...` : r.title})`
      : "";
    const label = `${r.asin}${shortTitle}`;

    if (r.roas > 4) {
      type = "scale";
      message = `Increase budget to scale sales for ${label}`;
      smallMessage = `(ROAS ${r.roas})`;
    } else if (r.acos > 50) {
      type = "stop";
      message = `Reduce bids or pause ads for ${label}`;
      smallMessage = `(ACOS ${Math.round(r.acos)}%)`;
    } else if (r.clicks > clickThreshold && r.cvr < 5) {
      type = "fix";
      message = `Improve listing quality for ${label}`;
      smallMessage = `(High clicks ${Math.round(r.clicks)}, Low CVR ${r.cvr}%)`;
    } else if (r.stockDays < 5) {
      type = "optimize";
      message = `Reduce ad spend to avoid stock-out for ${label}`;
      smallMessage = `(Only ${r.stockDays} days stock left)`;
    }

    if (!type) continue;
    seenAsins.add(r.asin);
    insights.push({
      asin: r.asin,
      sku: r.sku,
      title: r.title,
      type,
      message,
      smallMessage,
    });
  }

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Number(limit) || 15);
  const total = insights.length;
  const paginated = insights.slice((safePage - 1) * safeLimit, safePage * safeLimit);

  return {
    isSuccess: true,
    page: safePage,
    limit: safeLimit,
    total,
    totalPages: Math.ceil(total / safeLimit),
    hasMore: safePage * safeLimit < total,
    data: paginated,
  };
}

module.exports = {
  resolveDashboardRanges,
  getVendorSalesDashboard,
  getVendorSalesTrendGraph,
  getVendorTopProductsGrid,
  getVendorProductDecisionMatrix,
  getVendorDashboardInsights,
};
