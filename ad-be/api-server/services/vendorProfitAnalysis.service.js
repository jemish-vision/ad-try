const mongoose = require("mongoose");
const moment = require("moment-timezone");

const vendorConfigSchema = require("../models/vendorConfig.model");
const vendorSalesSchema = require("../models/vendorSales.model");
const ProductListing = require("../models/productListing.model");
const ProductAds = require("../models/productAds.model");
const SbProductAds = require("../models/sbProductAds.model");
const SdProductAds = require("../models/sdProductAds.model");
const Campaign = require("../models/campaign.model");
const sbCampaignsSchema = require("../models/sbCampaign.model");
const sdCampaignsSchema = require("../models/sdCampaign.model");
const profilesSchema = require("../models/profiles.model");
const { getVendorAccessToken } = require("../helper/common");
const {
  syncVendorSalesForRange,
  triggerVendorSalesBackgroundSync,
  resumePendingVendorSalesReports,
} = require("./vendorSales.service");
const { cron_logs } = require("../../winston/cronAutomation/logger");

const round2 = (val) => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;

function buildSearchRegex(search) {
  if (!search) return null;
  let terms = [];
  if (Array.isArray(search)) {
    terms = search.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean);
  } else if (typeof search === "string") {
    terms = search.split(",").map((t) => t.trim()).filter(Boolean);
  }
  if (terms.length === 0) return null;
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(escaped.join("|"), "i");
}

function getDateRangeBounds(profile, fromDate, toDate) {
  const tz = profile?.timezone || "Asia/Kolkata";
  const endStr = toDate
    ? moment(toDate).format("YYYY-MM-DD")
    : moment().tz(tz).format("YYYY-MM-DD");
  const startStr = fromDate
    ? moment(fromDate).format("YYYY-MM-DD")
    : moment(endStr).subtract(30, "days").format("YYYY-MM-DD");
  return { startStr, endStr, tz };
}

async function resolveVendorContext(configId, profileId) {
  const cfgObjId = mongoose.Types.ObjectId.isValid(configId)
    ? new mongoose.Types.ObjectId(configId)
    : configId;
  const numProfileId = Number(profileId);

  const [vendorCfg, tokenCfg] = await Promise.all([
    vendorConfigSchema
      .findOne({ configId: cfgObjId, profileId: numProfileId, isActive: true })
      .lean(),
    getVendorAccessToken(configId, numProfileId).catch(() => null),
  ]);

  const hasSpTokens = Boolean(
    tokenCfg?.vendorAccessToken || vendorCfg?.spRefreshToken || vendorCfg?.vendorRefreshToken
  );

  return { cfgObjId, numProfileId, vendorCfg, tokenCfg, hasSpTokens };
}

async function getVendorAdSpendMap({ cfgObjId, numProfileId, startStr, endStr, filteredAsins }) {
  const adMatch = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: startStr, $lte: endStr },
  };

  if (Array.isArray(filteredAsins) && filteredAsins.length > 0) {
    adMatch.asin = { $in: filteredAsins };
  }

  const models = [
    { model: ProductAds, type: "SP" },
    { model: SbProductAds, type: "SB" },
    { model: SdProductAds, type: "SD" },
  ];

  // If no ASIN filter is active, also check campaign totals for complete profile ad spend
  if (!filteredAsins || filteredAsins.length === 0) {
    const campaignModels = [Campaign, sbCampaignsSchema, sdCampaignsSchema];
    const campMonthly = await Promise.all(
      campaignModels.map((M) =>
        M.aggregate([
          {
            $match: {
              configId: cfgObjId,
              profileId: numProfileId,
              reportDate: { $gte: startStr, $lte: endStr },
            },
          },
          {
            $group: {
              _id: { $substrBytes: ["$reportDate", 0, 7] },
              spend: { $sum: { $ifNull: ["$spend", 0] } },
            },
          },
        ])
      )
    );

    const monthSpendMap = {};
    let totalAdSpend = 0;
    for (const rows of campMonthly) {
      for (const r of rows) {
        const mKey = r._id;
        const val = Number(r.spend || 0);
        monthSpendMap[mKey] = (monthSpendMap[mKey] || 0) + val;
        totalAdSpend += val;
      }
    }
    return { monthSpendMap, totalAdSpend };
  }

  const adMonthly = await Promise.all(
    models.map(({ model }) =>
      model.aggregate([
        { $match: adMatch },
        {
          $group: {
            _id: { $substrBytes: ["$reportDate", 0, 7] },
            spend: { $sum: { $ifNull: ["$spend", 0] } },
          },
        },
      ])
    )
  );

  const monthSpendMap = {};
  let totalAdSpend = 0;
  for (const rows of adMonthly) {
    for (const r of rows) {
      const mKey = r._id;
      const val = Number(r.spend || 0);
      monthSpendMap[mKey] = (monthSpendMap[mKey] || 0) + val;
      totalAdSpend += val;
    }
  }
  return { monthSpendMap, totalAdSpend };
}

function maybeTriggerBackgroundSync({ profile, tokenCfg, hasSpTokens, startStr, endStr, rowCount }) {
  if (!hasSpTokens || !tokenCfg?.vendorAccessToken || rowCount > 0) return;
  try {
    triggerVendorSalesBackgroundSync(profile, tokenCfg, startStr, endStr);
  } catch (_) {}
}

async function buildVendorSummaryAndMonthly({ profile, configId, profileId, fromDate, toDate, search, categories }) {
  const { cfgObjId, numProfileId, tokenCfg, hasSpTokens } = await resolveVendorContext(configId, profileId);
  const { startStr, endStr } = getDateRangeBounds(profile, fromDate, toDate);

  const listingFilter = { configId: cfgObjId, profileId: numProfileId };
  const allListings = await ProductListing.find(listingFilter, {
    asin: 1,
    sku: 1,
    itemName: 1,
    productType: 1,
    basePrice: 1,
  }).lean();

  const basePriceByAsin = {};
  for (const l of allListings) {
    if (l.asin && basePriceByAsin[l.asin] === undefined) {
      basePriceByAsin[l.asin] = Number(l.basePrice || 0);
    }
  }

  let filteredAsins = null;
  const searchRegex = buildSearchRegex(search);
  if ((Array.isArray(categories) && categories.length > 0) || searchRegex) {
    const matched = allListings.filter((l) => {
      if (Array.isArray(categories) && categories.length > 0 && !categories.includes(l.productType)) {
        return false;
      }
      if (searchRegex) {
        return searchRegex.test(l.asin || "") || searchRegex.test(l.sku || "") || searchRegex.test(l.itemName || "");
      }
      return true;
    });
    filteredAsins = [...new Set(matched.map((m) => m.asin).filter(Boolean))];
    if (filteredAsins.length === 0 && searchRegex && typeof search === "string") {
      // Allow direct ASIN search even if listing hasn't synced yet
      filteredAsins = search.split(",").map((s) => s.trim()).filter(Boolean);
    }
    if (filteredAsins.length === 0) {
      return {
        isSuccess: true,
        data: {
          summary: {
            salesSummary: { totalSales: 0, units: 0, breakdown: [] },
            profitSummary: { profit: 0, margin: 0, roas: 0, productCost: 0 },
            adSpend: { spend: 0, tacos: 0 },
            hasSpTokens,
            isVendor: true,
          },
          monthlyData: [],
          chartData: [],
        },
      };
    }
  }

  const salesMatch = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: startStr, $lte: endStr },
    ...(filteredAsins ? { asin: { $in: filteredAsins } } : {}),
  };

  // Deduplicate SOURCING vs MANUFACTURING per (reportDate, asin) if both exist, preferring SOURCING
  const salesByMonthAsin = await vendorSalesSchema.aggregate([
    { $match: salesMatch },
    { $sort: { distributorView: -1 } }, // SOURCING > MANUFACTURING alphabetically
    {
      $group: {
        _id: { reportDate: "$reportDate", asin: "$asin" },
        shippedRevenue: { $first: { $ifNull: ["$shippedRevenue", 0] } },
        orderedRevenue: { $first: { $ifNull: ["$orderedRevenue", 0] } },
        shippedUnits: { $first: { $ifNull: ["$shippedUnits", 0] } },
        orderedUnits: { $first: { $ifNull: ["$orderedUnits", 0] } },
        shippedCogs: { $first: { $ifNull: ["$shippedCogs", 0] } },
        customerReturns: { $first: { $ifNull: ["$customerReturns", 0] } },
      },
    },
    {
      $group: {
        _id: {
          monthKey: { $substrBytes: ["$_id.reportDate", 0, 7] },
          asin: "$_id.asin",
        },
        shippedRevenue: { $sum: "$shippedRevenue" },
        orderedRevenue: { $sum: "$orderedRevenue" },
        shippedUnits: { $sum: "$shippedUnits" },
        orderedUnits: { $sum: "$orderedUnits" },
        returnQty: { $sum: "$customerReturns" },
        cogs: { $sum: "$shippedCogs" },
      },
    },
  ]);

  maybeTriggerBackgroundSync({
    profile,
    tokenCfg,
    hasSpTokens,
    startStr,
    endStr,
    rowCount: salesByMonthAsin.length,
  });

  const { monthSpendMap, totalAdSpend } = await getVendorAdSpendMap({
    cfgObjId,
    numProfileId,
    startStr,
    endStr,
    filteredAsins,
  });

  const monthAggMap = {};
  let totalGrossQty = 0;
  let totalReturnQty = 0;
  let totalGrossSales = 0;
  let totalReturnSales = 0;
  let totalProductCost = 0;

  for (const row of salesByMonthAsin) {
    const mKey = row._id.monthKey;
    const asin = row._id.asin;
    const shippedRev = Number(row.shippedRevenue || 0);
    const orderedRev = Number(row.orderedRevenue || 0);
    const shippedQty = Number(row.shippedUnits || 0);
    const orderedQty = Number(row.orderedUnits || 0);
    const useShipped = shippedRev > 0;
    const grossQty = useShipped ? shippedQty : orderedQty;
    const returnQty = Number(row.returnQty || 0);
    const grossSales = useShipped ? shippedRev : orderedRev;
    const avgUnitPrice = grossQty > 0 ? grossSales / grossQty : 0;
    const returnSales = returnQty * avgUnitPrice;
    const netQty = Math.max(0, grossQty - returnQty);
    const rowCogs = Number(row.cogs || 0) > 0 ? Number(row.cogs) : netQty * (basePriceByAsin[asin] || 0);

    totalGrossQty += grossQty;
    totalReturnQty += returnQty;
    totalGrossSales += grossSales;
    totalReturnSales += returnSales;
    totalProductCost += rowCogs;

    if (!monthAggMap[mKey]) {
      monthAggMap[mKey] = {
        grossQty: 0,
        returnQty: 0,
        grossSales: 0,
        returnSales: 0,
        productCost: 0,
      };
    }
    monthAggMap[mKey].grossQty += grossQty;
    monthAggMap[mKey].returnQty += returnQty;
    monthAggMap[mKey].grossSales += grossSales;
    monthAggMap[mKey].returnSales += returnSales;
    monthAggMap[mKey].productCost += rowCogs;
  }

  const roundedGrossSales = round2(totalGrossSales);
  const roundedReturnSales = round2(totalReturnSales);
  const netSales = round2(Math.max(0, roundedGrossSales - roundedReturnSales));
  const netQty = Math.max(0, totalGrossQty - totalReturnQty);
  const roundedProductCost = round2(totalProductCost);
  const roundedAdSpend = round2(totalAdSpend);
  const totalProfit = round2(netSales - roundedProductCost - roundedAdSpend);

  const summary = {
    salesSummary: {
      totalSales: netSales,
      units: netQty,
      breakdown: [
        { label: "Gross", qty: totalGrossQty, sales: roundedGrossSales },
        { label: "Cancelled", qty: 0, sales: 0 },
        { label: "Returned", qty: totalReturnQty, sales: roundedReturnSales },
        { label: "Claimed", qty: 0, sales: 0 },
      ],
    },
    profitSummary: {
      profit: totalProfit,
      margin: netSales > 0 ? round2((totalProfit / netSales) * 100) : 0,
      roas: roundedAdSpend > 0 ? round2(netSales / roundedAdSpend) : 0,
      productCost: roundedProductCost,
    },
    adSpend: {
      spend: roundedAdSpend,
      tacos: netSales > 0 ? round2((roundedAdSpend / netSales) * 100) : 0,
    },
    hasSpTokens,
    isVendor: true,
  };

  const allMonthKeys = new Set([...Object.keys(monthAggMap), ...Object.keys(monthSpendMap)]);
  const monthlyData = [...allMonthKeys]
    .sort()
    .map((dateStr) => {
      const m = monthAggMap[dateStr] || { grossQty: 0, returnQty: 0, grossSales: 0, returnSales: 0, productCost: 0 };
      const aSpend = monthSpendMap[dateStr] || 0;
      const mNet = Math.max(0, m.grossSales - m.returnSales);
      const mNetQ = Math.max(0, m.grossQty - m.returnQty);
      const mProfit = mNet - m.productCost - aSpend;
      const [yearStr, monthStr] = dateStr.split("-");
      const monthLabel = `${moment().month(Number(monthStr) - 1).format("MMM")}/${yearStr.slice(2)}`;

      return {
        date: dateStr,
        month: monthLabel,
        totalAmount: m.grossSales,
        totalQuantity: m.grossQty,
        cancelledAmount: 0,
        cancelledQuantity: 0,
        refundedAmount: m.returnSales,
        refundedQuantity: m.returnQty,
        claimedAmount: 0,
        claimedQuantity: 0,
        amazonFees: 0,
        shippingFees: 0,
        otherCost: 0,
        adSpend: aSpend,
        netSales: mNet,
        netQuantity: mNetQ,
        productCost: m.productCost,
        profit: mProfit,
        margin: mNet > 0 ? (mProfit / mNet) * 100 : 0,
        grossQty: m.grossQty,
        cancelledQty: 0,
        returnedQty: m.returnQty,
        claimedQty: 0,
        totalQty: mNetQ,
        grossSales: m.grossSales,
        cancelledSales: 0,
        returnedSales: m.returnSales,
        claimedSales: 0,
        totalSales: mNet,
        totalProfit: mProfit,
        grossASP: m.grossQty > 0 ? m.grossSales / m.grossQty : 0,
        netASP: mNetQ > 0 ? mNet / mNetQ : 0,
        returnPercent: m.grossQty > 0 ? (m.returnQty / m.grossQty) * 100 : 0,
        tacos: mNet > 0 ? (aSpend / mNet) * 100 : 0,
        profitMargin: mNet > 0 ? (mProfit / mNet) * 100 : 0,
      };
    });

  return {
    isSuccess: true,
    data: {
      summary,
      monthlyData,
      chartData: monthlyData,
    },
  };
}

async function getVendorProfitAnalysisProducts({
  profile,
  configId,
  profileId,
  fromDate,
  toDate,
  search,
  categories,
  pageNo = 1,
  perPage = 25,
  sortBy,
  sortDir = "desc",
}) {
  const { cfgObjId, numProfileId, tokenCfg, hasSpTokens } = await resolveVendorContext(configId, profileId);
  const { startStr, endStr } = getDateRangeBounds(profile, fromDate, toDate);

  const listings = await ProductListing.find(
    {
      configId: cfgObjId,
      profileId: numProfileId,
      ...(Array.isArray(categories) && categories.length > 0 ? { productType: { $in: categories } } : {}),
    },
    { asin: 1, sku: 1, itemName: 1, imageUrl: 1, imageURL: 1, basePrice: 1, productType: 1 }
  ).lean();

  const listingByAsin = {};
  for (const l of listings) {
    if (l.asin && !listingByAsin[l.asin]) {
      listingByAsin[l.asin] = l;
    }
  }

  const searchRegex = buildSearchRegex(search);
  const categoryAsins =
    Array.isArray(categories) && categories.length > 0
      ? [...new Set(listings.map((l) => l.asin).filter(Boolean))]
      : null;

  if (categoryAsins && categoryAsins.length === 0) {
    return { isSuccess: true, data: [], totalRecords: 0 };
  }

  const salesByAsin = await vendorSalesSchema.aggregate([
    {
      $match: {
        configId: cfgObjId,
        profileId: numProfileId,
        reportDate: { $gte: startStr, $lte: endStr },
        ...(categoryAsins ? { asin: { $in: categoryAsins } } : {}),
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
        customerReturns: { $first: { $ifNull: ["$customerReturns", 0] } },
      },
    },
    {
      $group: {
        _id: "$_id.asin",
        shippedRevenue: { $sum: "$shippedRevenue" },
        orderedRevenue: { $sum: "$orderedRevenue" },
        shippedUnits: { $sum: "$shippedUnits" },
        orderedUnits: { $sum: "$orderedUnits" },
        returnQty: { $sum: "$customerReturns" },
        cogs: { $sum: "$shippedCogs" },
        orderDays: { $sum: 1 },
      },
    },
  ]);

  maybeTriggerBackgroundSync({
    profile,
    tokenCfg,
    hasSpTokens,
    startStr,
    endStr,
    rowCount: salesByAsin.length,
  });

  const adMatch = {
    configId: cfgObjId,
    profileId: numProfileId,
    reportDate: { $gte: startStr, $lte: endStr },
    ...(categoryAsins ? { asin: { $in: categoryAsins } } : {}),
  };

  const [spAgg, sbAgg, sdAgg] = await Promise.all([
    ProductAds.aggregate([
      { $match: adMatch },
      { $group: { _id: "$asin", spend: { $sum: { $ifNull: ["$spend", 0] } } } },
    ]),
    SbProductAds.aggregate([
      { $match: adMatch },
      { $group: { _id: "$asin", spend: { $sum: { $ifNull: ["$spend", 0] } } } },
    ]),
    SdProductAds.aggregate([
      { $match: adMatch },
      { $group: { _id: "$asin", spend: { $sum: { $ifNull: ["$spend", 0] } } } },
    ]),
  ]);

  const salesMap = {};
  for (const s of salesByAsin) {
    if (s._id) salesMap[s._id] = s;
  }
  const spMap = Object.fromEntries(spAgg.filter((a) => a._id).map((a) => [a._id, Number(a.spend || 0)]));
  const sbMap = Object.fromEntries(sbAgg.filter((a) => a._id).map((a) => [a._id, Number(a.spend || 0)]));
  const sdMap = Object.fromEntries(sdAgg.filter((a) => a._id).map((a) => [a._id, Number(a.spend || 0)]));

  const allAsins = new Set([
    ...Object.keys(salesMap),
    ...Object.keys(spMap),
    ...Object.keys(sbMap),
    ...Object.keys(sdMap),
    ...(searchRegex ? Object.keys(listingByAsin) : []),
  ]);

  let finalResult = [];
  for (const asin of allAsins) {
    const listing = listingByAsin[asin] || { asin, itemName: asin, sku: asin, basePrice: 0 };
    if (searchRegex) {
      const hit =
        searchRegex.test(asin) ||
        searchRegex.test(listing.sku || "") ||
        searchRegex.test(listing.itemName || "");
      if (!hit) continue;
    }

    const s = salesMap[asin] || {
      shippedRevenue: 0,
      orderedRevenue: 0,
      shippedUnits: 0,
      orderedUnits: 0,
      returnQty: 0,
      cogs: 0,
      orderDays: 0,
    };
    const shippedRev = Number(s.shippedRevenue || 0);
    const orderedRev = Number(s.orderedRevenue || 0);
    const shippedQty = Number(s.shippedUnits || 0);
    const orderedQty = Number(s.orderedUnits || 0);
    const useShipped = shippedRev > 0;
    const grossQty = useShipped ? shippedQty : orderedQty;
    const returnQty = Number(s.returnQty || 0);
    const grossSales = useShipped ? shippedRev : orderedRev;
    const avgUnitPrice = grossQty > 0 ? grossSales / grossQty : 0;
    const returnSales = returnQty * avgUnitPrice;
    const netQty = Math.max(0, grossQty - returnQty);
    const netSales = Math.max(0, grossSales - returnSales);
    const unitBasePrice = Number(listing.basePrice || 0);
    const productCost = Number(s.cogs || 0) > 0 ? Number(s.cogs) : netQty * unitBasePrice;

    const spAdSpend = spMap[asin] || 0;
    const sbAdSpend = sbMap[asin] || 0;
    const sdAdSpend = sdMap[asin] || 0;
    const adSpend = spAdSpend + sbAdSpend + sdAdSpend;

    const grossProfit = netSales - productCost;
    const totalProfit = grossProfit - adSpend;
    const profitPercent = netSales > 0 ? (totalProfit / netSales) * 100 : 0;
    const profitPerUnit = netQty > 0 ? totalProfit / netQty : 0;
    const orderCount = Number(s.orderDays || netQty || 0);
    const profitPerOrder = orderCount > 0 ? totalProfit / orderCount : 0;
    const breakEvenAcos = netSales > 0 ? (grossProfit / netSales) * 100 : 0;
    const breakEvenRoas = grossProfit > 0 ? netSales / grossProfit : 0;

    let statusTag = "🟢 Profitable";
    if (grossQty > 0 && returnQty / grossQty > 0.25) {
      statusTag = "⚠️ High Return";
    } else if (totalProfit < 0) {
      if (grossProfit > 0 && adSpend > grossProfit) statusTag = "🔴 Ad Loss";
      else statusTag = "🔴 Loss-Making";
    } else if (grossProfit > 0 && netSales > 0 && (adSpend / netSales) * 100 > breakEvenAcos) {
      statusTag = "🟠 Ad Bleeding";
    }

    const row = {
      productDetails: {
        name: listing.itemName || asin,
        sku: listing.sku || asin,
        asin,
        image: listing.imageUrl || listing.imageURL || "",
      },
      grossQty,
      returnQty,
      returnPercent: grossQty > 0 ? (returnQty / grossQty) * 100 : 0,
      netQty,
      orderCount,
      grossSales,
      returnSales,
      netSales,
      unitBasePrice,
      productCost,
      commission: 0,
      fbaPickPack: 0,
      fbaWeight: 0,
      closingFees: 0,
      easyShipFees: 0,
      techFees: 0,
      amazonFees: 0,
      shippingFees: 0,
      feePercent: 0,
      spAdSpend,
      sbAdSpend,
      sdAdSpend,
      adSpend,
      tacos: netSales > 0 ? (adSpend / netSales) * 100 : 0,
      otherCost: 0,
      grossProfit,
      profit: totalProfit,
      profitPercent,
      profitPerUnit,
      profitPerOrder,
      breakEvenAcos,
      breakEvenRoas,
      statusTag,
      cancelledSales: 0,
      cancelledQty: 0,
      claimedSales: 0,
      claimedQty: 0,
    };

    if (!search && (!categories || categories.length === 0)) {
      if (row.grossQty > 0 || row.adSpend > 0 || row.returnQty > 0 || row.netQty > 0) {
        finalResult.push(row);
      }
    } else {
      finalResult.push(row);
    }
  }

  const totalRecords = finalResult.length;
  if (sortBy) {
    finalResult.sort((a, b) => {
      let valA = sortBy === "productDetails" ? a.productDetails?.name || "" : a[sortBy] || 0;
      let valB = sortBy === "productDetails" ? b.productDetails?.name || "" : b[sortBy] || 0;
      if (typeof valA === "string" && typeof valB === "string") {
        return sortDir === "asc" ? valA.localeCompare(valB) : valB.localeCompare(valA);
      }
      return sortDir === "asc" ? (valA > valB ? 1 : -1) : valA < valB ? 1 : -1;
    });
  } else {
    finalResult.sort((a, b) => b.netSales - a.netSales);
  }

  const skip = (Math.max(1, Number(pageNo)) - 1) * Math.max(1, Number(perPage));
  const paginatedResult = finalResult.slice(skip, skip + Math.max(1, Number(perPage)));

  return {
    isSuccess: true,
    data: paginatedResult,
    totalRecords,
  };
}

/**
 * Scheduled Cron Runner: "Amazon Vendor Sales Sync"
 * Syncs daily Vendor Sales & COGS (SOURCING + MANUFACTURING) across all active Vendor profiles
 * using vendorSales.service.js (which enforces normalizeVendorSalesRow validation & Redis/Mongo staging).
 */
async function cronVendorSalesSync() {
  const tz = "Asia/Kolkata";
  cron_logs({
    message: `India Time = ${moment().tz(tz).format("HH:mm")} [Amazon Vendor Sales Sync] Starting execution`,
    log_type: "info",
  });

  const vendorProfiles = await profilesSchema
    .find({
      isActive: true,
      isVendorSyncEnabled: { $ne: false },
      type: { $regex: /^vendor$/i },
    })
    .lean();

  if (!vendorProfiles.length) {
    return { isSuccess: true, processedProfiles: 0 };
  }

  let successCount = 0;
  let failCount = 0;
  for (const profile of vendorProfiles) {
    try {
      const tokenCfg = await getVendorAccessToken(profile.configId, profile.profileId);
      if (!tokenCfg?.vendorAccessToken) continue;

      const profTz = profile.timezone || tz;
      const endDate = moment().tz(profTz).format("YYYY-MM-DD");
      const startDate = moment(endDate).subtract(7, "days").format("YYYY-MM-DD");

      await syncVendorSalesForRange(profile, tokenCfg, startDate, endDate);
      successCount++;
    } catch (err) {
      failCount++;
      cron_logs({
        message: `[cronVendorSalesSync Error] profile=${profile.profileId}: ${err?.message || err}`,
        log_type: "error",
      });
    }
  }

  try {
    await resumePendingVendorSalesReports({ maxReports: 12, lookbackDays: 7 });
  } catch (resumeErr) {
    cron_logs({
      message: `[cronVendorSalesSync Resume Error] ${resumeErr?.message || resumeErr}`,
      log_type: "warn",
    });
  }

  return { isSuccess: failCount === 0, processedProfiles: successCount, failedProfiles: failCount };
}

module.exports = {
  buildVendorSummaryAndMonthly,
  getVendorProfitAnalysisProducts,
  cronVendorSalesSync,
};
