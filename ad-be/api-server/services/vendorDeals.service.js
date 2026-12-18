const mongoose = require("mongoose");
const moment = require("moment-timezone");

const vendorSalesSchema = require("../models/vendorSales.model");
const ProductListing = require("../models/productListing.model");
const ProductAds = require("../models/productAds.model");
const SbProductAds = require("../models/sbProductAds.model");
const SdProductAds = require("../models/sdProductAds.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const {
  syncVendorSalesForRange,
  triggerVendorSalesBackgroundSync,
} = require("./vendorSales.service");

const MAX_WINDOW_DAYS = 180;

const round2 = (val) => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;

/**
 * Validates and normalizes the deal date window and its equal-length preceding baseline window.
 */
function resolveDealWindows({ startDate, endDate, timezone = "Asia/Kolkata" }) {
  const tz = timezone || "Asia/Kolkata";
  let endMoment = endDate ? moment.tz(endDate, "YYYY-MM-DD", true, tz) : moment().tz(tz).subtract(1, "day");
  if (!endMoment.isValid()) {
    endMoment = moment().tz(tz).subtract(1, "day");
  }

  let startMoment = startDate ? moment.tz(startDate, "YYYY-MM-DD", true, tz) : endMoment.clone().subtract(13, "days");
  if (!startMoment.isValid()) {
    startMoment = endMoment.clone().subtract(13, "days");
  }

  if (startMoment.isAfter(endMoment)) {
    const tmp = startMoment;
    startMoment = endMoment;
    endMoment = tmp;
  }

  let windowDays = endMoment.diff(startMoment, "days") + 1;
  if (windowDays > MAX_WINDOW_DAYS) {
    startMoment = endMoment.clone().subtract(MAX_WINDOW_DAYS - 1, "days");
    windowDays = MAX_WINDOW_DAYS;
  }

  const baselineEndMoment = startMoment.clone().subtract(1, "day");
  const baselineStartMoment = baselineEndMoment.clone().subtract(windowDays - 1, "days");

  return {
    startStr: startMoment.format("YYYY-MM-DD"),
    endStr: endMoment.format("YYYY-MM-DD"),
    baselineStartStr: baselineStartMoment.format("YYYY-MM-DD"),
    baselineEndStr: baselineEndMoment.format("YYYY-MM-DD"),
    windowDays,
  };
}

/**
 * Aggregates deduplicated Vendor Sales per ASIN for a [startStr, endStr] range.
 */
async function aggregateVendorSalesByAsin({ cfgObjId, numProfileId, startStr, endStr, allowedAsins }) {
  const match = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: startStr, $lte: endStr },
    ...(Array.isArray(allowedAsins) && allowedAsins.length > 0 ? { asin: { $in: allowedAsins } } : {}),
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
        _id: "$_id.asin",
        shippedRevenue: { $sum: "$shippedRevenue" },
        orderedRevenue: { $sum: "$orderedRevenue" },
        shippedUnits: { $sum: "$shippedUnits" },
        orderedUnits: { $sum: "$orderedUnits" },
      },
    },
  ]);

  const map = new Map();
  for (const r of rows) {
    if (!r?._id) continue;
    const shippedRevenue = Number(r.shippedRevenue || 0);
    const orderedRevenue = Number(r.orderedRevenue || 0);
    const shippedUnits = Number(r.shippedUnits || 0);
    const orderedUnits = Number(r.orderedUnits || 0);
    const useShipped = shippedRevenue > 0;
    map.set(r._id, {
      revenue: useShipped ? shippedRevenue : orderedRevenue,
      shippedRevenue,
      orderedRevenue,
      units: useShipped ? shippedUnits : orderedUnits,
      shippedUnits,
      orderedUnits,
    });
  }
  return map;
}

/**
 * Aggregates SP + SB + SD Ad Spend & Ad Sales per ASIN for a [startStr, endStr] range.
 */
async function aggregateVendorAdsByAsin({ cfgObjId, numProfileId, startStr, endStr, allowedAsins }) {
  const match = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: startStr, $lte: endStr },
    ...(Array.isArray(allowedAsins) && allowedAsins.length > 0 ? { asin: { $in: allowedAsins } } : {}),
  };

  const pipeline = [
    { $match: match },
    {
      $group: {
        _id: "$asin",
        spend: { $sum: { $ifNull: ["$spend", 0] } },
        sales: { $sum: { $ifNull: ["$sales", 0] } },
      },
    },
  ];

  const [spAgg, sbAgg, sdAgg] = await Promise.all([
    ProductAds.aggregate(pipeline),
    SbProductAds.aggregate(pipeline),
    SdProductAds.aggregate(pipeline),
  ]);

  const map = new Map();
  for (const agg of [spAgg, sbAgg, sdAgg]) {
    for (const row of agg) {
      if (!row?._id) continue;
      const cur = map.get(row._id) || { spend: 0, adSales: 0 };
      cur.spend += Number(row.spend || 0);
      cur.adSales += Number(row.sales || 0);
      map.set(row._id, cur);
    }
  }
  return map;
}

function computeUpliftPct(currentVal, baselineVal) {
  const cur = Number(currentVal || 0);
  const base = Number(baselineVal || 0);
  if (base > 0) return round2(((cur - base) / base) * 100);
  return cur > 0 ? null : 0;
}

/**
 * Computes Vendor Deal-Window metrics (deal window vs baseline window) per ASIN and overall totals.
 */
async function buildVendorDealWindowReport({
  configId,
  profileId,
  profile,
  allowedAsins = null,
  startDate,
  endDate,
  search = "",
}) {
  const cfgObjId = new mongoose.Types.ObjectId(String(configId));
  const numProfileId = Number(profileId);
  const windows = resolveDealWindows({
    startDate,
    endDate,
    timezone: profile?.timezone || "Asia/Kolkata",
  });

  // Ensure background sync is triggered if vendor sales data is not yet populated for this range.
  if (profile) {
    const tokenCfg = await vendorConfigSchema.findById(cfgObjId).lean();
    if (tokenCfg) {
      triggerVendorSalesBackgroundSync(profile, tokenCfg, windows.baselineStartStr, windows.endStr);
    }
  }

  const [dealSalesMap, baseSalesMap, dealAdsMap, baseAdsMap, listings] = await Promise.all([
    aggregateVendorSalesByAsin({
      cfgObjId,
      numProfileId,
      startStr: windows.startStr,
      endStr: windows.endStr,
      allowedAsins,
    }),
    aggregateVendorSalesByAsin({
      cfgObjId,
      numProfileId,
      startStr: windows.baselineStartStr,
      endStr: windows.baselineEndStr,
      allowedAsins,
    }),
    aggregateVendorAdsByAsin({
      cfgObjId,
      numProfileId,
      startStr: windows.startStr,
      endStr: windows.endStr,
      allowedAsins,
    }),
    aggregateVendorAdsByAsin({
      cfgObjId,
      numProfileId,
      startStr: windows.baselineStartStr,
      endStr: windows.baselineEndStr,
      allowedAsins,
    }),
    ProductListing.find(
      {
        configId: cfgObjId,
        profileId: numProfileId,
        ...(Array.isArray(allowedAsins) && allowedAsins.length > 0 ? { asin: { $in: allowedAsins } } : {}),
      },
      { asin: 1, sku: 1, itemName: 1, productName: 1, imageUrl: 1 }
    ).lean(),
  ]);

  const listingByAsin = new Map();
  for (const item of listings) {
    if (item?.asin && !listingByAsin.has(item.asin)) {
      listingByAsin.set(item.asin, item);
    }
  }

  const allAsins = new Set([
    ...dealSalesMap.keys(),
    ...baseSalesMap.keys(),
    ...dealAdsMap.keys(),
    ...baseAdsMap.keys(),
  ]);

  const trimmedSearch = String(search || "").trim().toLowerCase();
  const rows = [];

  let totalSales = 0;
  let totalBaselineSales = 0;
  let totalUnits = 0;
  let totalBaselineUnits = 0;
  let totalAdSpend = 0;
  let totalBaselineAdSpend = 0;
  let totalAdSales = 0;

  for (const asin of allAsins) {
    const listing = listingByAsin.get(asin);
    const productName = listing?.itemName || listing?.productName || asin;
    const sku = listing?.sku || "";

    if (trimmedSearch) {
      const hit =
        asin.toLowerCase().includes(trimmedSearch) ||
        sku.toLowerCase().includes(trimmedSearch) ||
        productName.toLowerCase().includes(trimmedSearch);
      if (!hit) continue;
    }

    const ds = dealSalesMap.get(asin) || { revenue: 0, shippedRevenue: 0, orderedRevenue: 0, units: 0, shippedUnits: 0, orderedUnits: 0 };
    const bs = baseSalesMap.get(asin) || { revenue: 0, units: 0 };
    const da = dealAdsMap.get(asin) || { spend: 0, adSales: 0 };
    const ba = baseAdsMap.get(asin) || { spend: 0, adSales: 0 };

    const dealSales = round2(ds.revenue);
    const baselineSales = round2(bs.revenue);
    const salesUpliftAmount = round2(dealSales - baselineSales);
    const salesUpliftPct = computeUpliftPct(dealSales, baselineSales);

    const dealUnits = Math.round(ds.units);
    const baselineUnits = Math.round(bs.units);
    const unitsUpliftPct = computeUpliftPct(dealUnits, baselineUnits);

    const dealAdSpend = round2(da.spend);
    const baselineAdSpend = round2(ba.spend);
    const adSpendUpliftAmount = round2(dealAdSpend - baselineAdSpend);
    const adSpendUpliftPct = computeUpliftPct(dealAdSpend, baselineAdSpend);
    const dealAdSales = round2(da.adSales);
    const tacos = dealSales > 0 ? round2((dealAdSpend / dealSales) * 100) : 0;

    if (dealSales === 0 && baselineSales === 0 && dealUnits === 0 && dealAdSpend === 0) {
      continue;
    }

    totalSales += dealSales;
    totalBaselineSales += baselineSales;
    totalUnits += dealUnits;
    totalBaselineUnits += baselineUnits;
    totalAdSpend += dealAdSpend;
    totalBaselineAdSpend += baselineAdSpend;
    totalAdSales += dealAdSales;

    rows.push({
      asin,
      sku,
      productName,
      imageUrl: listing?.imageUrl || "",
      dealSales,
      baselineSales,
      salesUpliftAmount,
      salesUpliftPct,
      dealUnits,
      baselineUnits,
      unitsUpliftPct,
      dealAdSpend,
      baselineAdSpend,
      adSpendUpliftAmount,
      adSpendUpliftPct,
      dealAdSales,
      tacos,
      startDate: windows.startStr,
      endDate: windows.endStr,
    });
  }

  const roundedTotalSales = round2(totalSales);
  const roundedBaseSales = round2(totalBaselineSales);
  const roundedTotalAdSpend = round2(totalAdSpend);
  const roundedBaseAdSpend = round2(totalBaselineAdSpend);

  const summary = {
    totalSales: roundedTotalSales,
    baselineSales: roundedBaseSales,
    salesUpliftAmount: round2(roundedTotalSales - roundedBaseSales),
    salesUpliftPct: computeUpliftPct(roundedTotalSales, roundedBaseSales),
    totalUnits,
    baselineUnits: totalBaselineUnits,
    unitsUpliftPct: computeUpliftPct(totalUnits, totalBaselineUnits),
    totalAdSpend: roundedTotalAdSpend,
    baselineAdSpend: roundedBaseAdSpend,
    adSpendUpliftAmount: round2(roundedTotalAdSpend - roundedBaseAdSpend),
    adSpendUpliftPct: computeUpliftPct(roundedTotalAdSpend, roundedBaseAdSpend),
    totalAdSales: round2(totalAdSales),
    tacos: roundedTotalSales > 0 ? round2((roundedTotalAdSpend / roundedTotalSales) * 100) : 0,
    totalViews: 0,
    conversionRate: 0,
    window: windows,
  };

  return { rows, summary, windows };
}

/**
 * Returns Vendor Deals dashboard KPI stats.
 */
async function getVendorDealsStats(params) {
  const { summary } = await buildVendorDealWindowReport(params);
  return summary;
}

/**
 * Returns paginated & sorted Vendor Deal-Window ASIN rows.
 */
async function getVendorDealsList({
  pageNo = 1,
  perPage = 10,
  sortColumn = "dealSales",
  sortOrder = "desc",
  ...rest
}) {
  const { rows, summary, windows } = await buildVendorDealWindowReport(rest);

  const allowedSortCols = new Set([
    "asin",
    "productName",
    "dealSales",
    "baselineSales",
    "salesUpliftPct",
    "dealUnits",
    "dealAdSpend",
    "adSpendUpliftPct",
    "tacos",
  ]);
  const effectiveSortCol = allowedSortCols.has(sortColumn) ? sortColumn : "dealSales";
  const dir = String(sortOrder || "desc").toLowerCase() === "asc" ? 1 : -1;

  rows.sort((a, b) => {
    const va = a[effectiveSortCol];
    const vb = b[effectiveSortCol];
    if (typeof va === "string" || typeof vb === "string") {
      return String(va || "").localeCompare(String(vb || "")) * dir;
    }
    return ((Number(va || 0) - Number(vb || 0)) * dir);
  });

  const safePageNo = Math.max(1, Number(pageNo) || 1);
  const safePerPage = Math.max(1, Number(perPage) || 10);
  const startIdx = (safePageNo - 1) * safePerPage;
  const paginated = rows.slice(startIdx, startIdx + safePerPage);

  return {
    totalRecords: rows.length,
    data: paginated,
    summary,
    window: windows,
  };
}

/**
 * Syncs Vendor Sales data for Deals cron without calling Seller-only GET_PROMOTION_PERFORMANCE_REPORT.
 */
async function syncVendorDealsData(profile, startDate, endDate) {
  const tokenCfg = await vendorConfigSchema.findById(profile.configId).lean();
  if (!tokenCfg) {
    throw new Error(`Vendor config not found for profile ${profile.profileId}`);
  }
  const endStr = endDate && moment(endDate).isAfter(moment())
    ? moment().tz(profile.timezone || "UTC").format("YYYY-MM-DD")
    : (endDate || moment().tz(profile.timezone || "UTC").format("YYYY-MM-DD"));
  const startStr = startDate || moment(endStr).subtract(30, "days").format("YYYY-MM-DD");

  await syncVendorSalesForRange(profile, tokenCfg, startStr, endStr);
  return "COMPLETED";
}

module.exports = {
  resolveDealWindows,
  computeUpliftPct,
  buildVendorDealWindowReport,
  getVendorDealsStats,
  getVendorDealsList,
  syncVendorDealsData,
};
