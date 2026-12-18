const mongoose = require("mongoose");
const moment = require("moment-timezone");

const profilesSchema = require("../models/profiles.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const vendorSalesSchema = require("../models/vendorSales.model");
const vendorRemittanceSchema = require("../models/vendorRemittance.model");
const vendorRemittanceLineSchema = require("../models/vendorRemittanceLine.model");
const productListingSchema = require("../models/productListing.model");
const cronJobSchema = require("../models/cronJob.model");

const { resolveVendorInventoryContext } = require("./inventory.controller");
const { getVendorAccessToken } = require("../helper/common");
const { syncVendorSalesForRange } = require("../services/vendorSales.service");
const { syncVendorRemittancesForRange } = require("../services/vendorRemittance.service");
const { recordCronStart, recordCronSuccess, recordCronFailure } = require("../helper/cronHistory.helper");
const { cron_logs } = require("../../winston/cronAutomation/logger");
const {
  REMITTANCE_CATEGORIES,
  REMITTANCE_CATEGORY_LABELS,
  computeReturnRate,
  computeEstimatedReturnedCogs,
  resolveTrendGranularity,
  bucketReturnsTrend,
  toNumber,
} = require("../helper/vendorRemittance.helper");

/**
 * Vendor Returns & Refunds
 * ---------------------------------------------------------------------------
 * Vendor accounts get two distinct data sets that Seller accounts never see:
 *
 * 1. Unit-level Customer Returns per ASIN — already ingested by the Vendor Sales
 *    sync (`GET_VENDOR_SALES_REPORT.salesByAsin[].customerReturns`) into
 *    `vendorsales`. These endpoints only aggregate on read: no duplicate data,
 *    no new Amazon call.
 *
 * 2. Financial Vendor Returns & Deductions — Vendor Remittance
 *    (`vendorremittances` + `vendorremittancelines`). Invoice-level only;
 *    Amazon exposes no ASIN on remittance lines.
 *
 * Seller behaviour is untouched: these are additive endpoints, gated to
 * Vendor profiles, and every query is scoped by (configId, profileId, vendorId).
 */

const UNITS_MAX_RANGE_DAYS = 400;
const DEDUCTIONS_MAX_RANGE_DAYS = 730;
const DROPDOWN_ASIN_LIMIT = 2000;
const MAX_SEARCH_ASINS = 2000;

const httpError = (status, message) => {
  const error = new Error(message);
  error.statusCode = status;
  error.isHttpError = true;
  return error;
};

const resolveConfigId = (req) =>
  req?.body?.configId || req?.query?.configId || req?.config?.configId || req?.headers?.["x-config-id"];

const toObjectIdOrValue = (value) =>
  value && mongoose.Types.ObjectId.isValid(String(value)) ? new mongoose.Types.ObjectId(String(value)) : value;

/**
 * Resolve + authorise the Vendor scope for every endpoint in this controller.
 * Reuses the existing Vendor context resolver so brand/allowedAsin isolation is
 * identical to the rest of the Vendor features (no parallel implementation).
 */
async function resolveVendorScope(req) {
  const profileId = req?.body?.profileId ?? req?.query?.profileId;
  const configId = resolveConfigId(req);
  if (!profileId) throw httpError(203, "Profile id required.");

  const vendorCtx = await resolveVendorInventoryContext(configId, profileId);
  if (!vendorCtx?.profile) throw httpError(203, "Profile not found or inactive.");
  if (!vendorCtx.isVendor) throw httpError(203, "Selected profile is not a Vendor profile.");

  return {
    configId: toObjectIdOrValue(vendorCtx.profile.configId || configId),
    profileId: Number(vendorCtx.profile.profileId ?? profileId),
    vendorId: vendorCtx.vendorId ? String(vendorCtx.vendorId) : "",
    allowedAsins: Array.isArray(vendorCtx.allowedAsins) ? vendorCtx.allowedAsins : null,
    profile: vendorCtx.profile,
    vendorCfg: vendorCtx.activeVendorCfg,
  };
}

const pickDate = (value) => {
  if (!value) return null;
  const raw = String(value).slice(0, 10);
  return moment(raw, "YYYY-MM-DD", true).isValid() ? raw : null;
};

/**
 * Normalise the incoming range. Accepts the vendor page's own field names and
 * the generic aliases used elsewhere in the app, then clamps the span so a
 * crafted request cannot scan years of history in one call.
 */
const resolveRange = (body, { defaultDays = 30, maxDays = UNITS_MAX_RANGE_DAYS } = {}) => {
  const endRaw =
    body?.endDate || body?.dateTo || body?.orderDateTo || body?.paymentDateTo || body?.returnDateTo;
  const startRaw =
    body?.startDate || body?.dateFrom || body?.orderDateFrom || body?.paymentDateFrom || body?.returnDateFrom;

  const endDate = pickDate(endRaw) || moment().subtract(1, "days").format("YYYY-MM-DD");
  const startDate =
    pickDate(startRaw) || moment(endDate).subtract(defaultDays - 1, "days").format("YYYY-MM-DD");

  if (startDate > endDate) throw httpError(203, "Invalid date range: start date is after end date.");

  const maxStart = moment(endDate).subtract(maxDays - 1, "days").format("YYYY-MM-DD");
  return {
    startDate: startDate < maxStart ? maxStart : startDate,
    endDate,
    clamped: startDate < maxStart,
  };
};

const asArray = (value) => {
  if (Array.isArray(value)) return value.map((item) => String(item || "").trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
};

const escapeRegex = (value) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Base scope for every Vendor Sales (units) query. */
const buildUnitsScope = (scope) => {
  const match = {
    configId: scope.configId,
    profileId: scope.profileId,
  };
  if (scope.vendorId) match.vendorId = scope.vendorId;
  return match;
};

/**
 * `search` can match an ASIN, SKU or product title, but the title lives in
 * `productlistings`. Resolve matching ASINs first so pagination and totals stay
 * accurate (post-join filtering would break both).
 */
async function resolveSearchAsins(scope, search) {
  const term = String(search || "").trim();
  if (!term) return null;
  const regex = new RegExp(escapeRegex(term), "i");
  const asins = await productListingSchema
    .find({
      ...(scope.configId ? { configId: scope.configId } : {}),
      profileId: scope.profileId,
      $or: [{ asin: regex }, { sku: regex }, { itemName: regex }],
    })
    .select("asin")
    .limit(MAX_SEARCH_ASINS)
    .lean();
  const list = [...new Set(asins.map((row) => String(row.asin || "").trim()).filter(Boolean))];
  return list;
}

const buildUnitsMatch = ({ scope, range, asins, searchAsins }) => {
  const match = {
    ...buildUnitsScope(scope),
    reportDate: { $gte: range.startDate, $lte: range.endDate },
  };

  const allowed = Array.isArray(scope.allowedAsins) ? scope.allowedAsins : null;
  let asinFilter = null;
  if (asins.length) asinFilter = asins;
  if (searchAsins !== null) {
    asinFilter = asinFilter
      ? asinFilter.filter((asin) => searchAsins.includes(asin))
      : searchAsins;
  }
  if (allowed) {
    asinFilter = asinFilter ? asinFilter.filter((asin) => allowed.includes(asin)) : allowed;
  }
  if (asinFilter) match.asin = { $in: asinFilter };
  return match;
};

/** Join ASIN metadata (title / SKU) from product listings for display. */
const productLookupStages = (scope) => [
  {
    $lookup: {
      from: "productlistings",
      let: { asinRef: "$_id" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$asin", "$$asinRef"] },
                { $eq: ["$profileId", scope.profileId] },
                ...(scope.configId ? [{ $eq: ["$configId", scope.configId] }] : []),
              ],
            },
          },
        },
        { $sort: { updatedAt: -1 } },
        { $limit: 1 },
        { $project: { _id: 0, itemName: 1, sku: 1, imageURL: 1, brandName: 1 } },
      ],
      as: "listing",
    },
  },
  {
    $addFields: {
      productName: { $ifNull: [{ $arrayElemAt: ["$listing.itemName", 0] }, ""] },
      sku: { $ifNull: [{ $arrayElemAt: ["$listing.sku", 0] }, ""] },
      brandName: { $ifNull: [{ $arrayElemAt: ["$listing.brandName", 0] }, ""] },
      imageURL: { $ifNull: [{ $arrayElemAt: ["$listing.imageURL", 0] }, ""] },
      asin: "$_id",
    },
  },
  { $project: { listing: 0 } },
];

const UNITS_SORT_FIELDS = new Set([
  "asin",
  "productName",
  "sku",
  "orderedUnits",
  "shippedUnits",
  "customerReturns",
  "returnRate",
  "shippedCogs",
  "shippedRevenue",
  "estReturnedCogs",
]);

// ─── Units: Customer Returns per ASIN ───────────────────────────────────────

exports.vendorReturnsFilterDropdowns = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const range = resolveRange(req.body, { defaultDays: 30, maxDays: UNITS_MAX_RANGE_DAYS });
    const match = buildUnitsMatch({ scope, range, asins: [], searchAsins: null });

    const asinRows = await vendorSalesSchema
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: "$asin",
            customerReturns: { $sum: { $ifNull: ["$customerReturns", 0] } },
            shippedUnits: { $sum: { $ifNull: ["$shippedUnits", 0] } },
          },
        },
        { $match: { $or: [{ customerReturns: { $gt: 0 } }, { shippedUnits: { $gt: 0 } }] } },
        { $sort: { customerReturns: -1, shippedUnits: -1 } },
        { $limit: DROPDOWN_ASIN_LIMIT },
      ])
      .allowDiskUse(true);

    const asinList = asinRows.map((row) => row._id).filter(Boolean);
    const listings = asinList.length
      ? await productListingSchema
          .find({
            ...(scope.configId ? { configId: scope.configId } : {}),
            profileId: scope.profileId,
            asin: { $in: asinList },
          })
          .select("asin itemName sku imageURL brandName")
          .lean()
      : [];
    const listingByAsin = new Map();
    for (const listing of listings) {
      const key = String(listing.asin || "");
      if (!key || listingByAsin.has(key)) continue;
      listingByAsin.set(key, listing);
    }

    return res.status(200).json({
      isSuccess: true,
      startDate: range.startDate,
      endDate: range.endDate,
      data: {
        asins: asinRows.map((row) => {
          const listing = listingByAsin.get(String(row._id)) || {};
          return {
            asin: row._id,
            productName: listing.itemName || "",
            sku: listing.sku || "",
            brandName: listing.brandName || "",
            imageURL: listing.imageURL || "",
            customerReturns: toNumber(row.customerReturns),
            shippedUnits: toNumber(row.shippedUnits),
          };
        }),
      },
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to load Vendor returns filters." });
  }
};

exports.vendorReturnsGraph = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const range = resolveRange(req.body, { defaultDays: 30, maxDays: UNITS_MAX_RANGE_DAYS });
    const asins = asArray(req.body?.asins);
    const searchAsins = await resolveSearchAsins(scope, req.body?.search);
    if (searchAsins !== null && searchAsins.length === 0) {
      return res.status(200).json({
        isSuccess: true,
        startDate: range.startDate,
        endDate: range.endDate,
        data: { trend: [], topAsins: [], totals: { customerReturns: 0, shippedUnits: 0, returnRate: 0, estReturnedCogs: 0, asins: 0, currencies: [] } },
      });
    }

    const match = buildUnitsMatch({ scope, range, asins, searchAsins });
    const lookupStages = productLookupStages(scope);

    const [dailyRows, topAsins, totalsRows] = await Promise.all([
      vendorSalesSchema
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: "$reportDate",
              customerReturns: { $sum: { $ifNull: ["$customerReturns", 0] } },
              shippedUnits: { $sum: { $ifNull: ["$shippedUnits", 0] } },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .allowDiskUse(true),
      vendorSalesSchema
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: "$asin",
              customerReturns: { $sum: { $ifNull: ["$customerReturns", 0] } },
              shippedUnits: { $sum: { $ifNull: ["$shippedUnits", 0] } },
              shippedCogs: { $sum: { $ifNull: ["$shippedCogs", 0] } },
              currencyCode: { $first: "$currencyCode" },
            },
          },
          { $match: { customerReturns: { $gt: 0 } } },
          { $sort: { customerReturns: -1, shippedUnits: -1 } },
          { $limit: 10 },
          ...lookupStages,
        ])
        .allowDiskUse(true),
      vendorSalesSchema
        .aggregate([
          { $match: match },
          {
            // Per-ASIN first: the returned-COGS estimate must use each ASIN's own
            // return ratio, then roll up by currency (a currency-wide ratio would
            // over-weight cheap high-volume ASINs).
            $group: {
              _id: { asin: "$asin", currencyCode: { $ifNull: ["$currencyCode", ""] } },
              customerReturns: { $sum: { $ifNull: ["$customerReturns", 0] } },
              shippedUnits: { $sum: { $ifNull: ["$shippedUnits", 0] } },
              shippedCogs: { $sum: { $ifNull: ["$shippedCogs", 0] } },
            },
          },
          {
            $addFields: {
              estReturnedCogs: {
                $cond: [
                  { $gt: ["$shippedUnits", 0] },
                  {
                    $multiply: [
                      { $divide: ["$customerReturns", "$shippedUnits"] },
                      { $ifNull: ["$shippedCogs", 0] },
                    ],
                  },
                  0,
                ],
              },
            },
          },
          {
            $group: {
              _id: "$_id.currencyCode",
              customerReturns: { $sum: "$customerReturns" },
              shippedUnits: { $sum: "$shippedUnits" },
              shippedCogs: { $sum: "$shippedCogs" },
              estReturnedCogs: { $sum: "$estReturnedCogs" },
              asins: { $addToSet: "$_id.asin" },
            },
          },
        ])
        .allowDiskUse(true),
    ]);

    const granularity = resolveTrendGranularity(range.startDate, range.endDate);
    const trend = bucketReturnsTrend(
      dailyRows.map((row) => ({
        date: row._id,
        customerReturns: row.customerReturns,
        shippedUnits: row.shippedUnits,
      })),
      granularity
    );

    // `estReturnedCogs` arrives already summed per ASIN inside the pipeline —
    // never recomputed here, or a cheap high-volume ASIN would be over-weighted.
    const currencies = totalsRows.map((row) => ({
      currencyCode: row._id || "",
      customerReturns: toNumber(row.customerReturns),
      shippedUnits: toNumber(row.shippedUnits),
      shippedCogs: Math.round(toNumber(row.shippedCogs) * 100) / 100,
      estReturnedCogs: Math.round(toNumber(row.estReturnedCogs) * 100) / 100,
      returnRate: computeReturnRate(row.customerReturns, row.shippedUnits),
      asinCount: Array.isArray(row.asins) ? row.asins.filter(Boolean).length : 0,
    }));

    const totals = currencies.reduce(
      (acc, row) => ({
        customerReturns: acc.customerReturns + row.customerReturns,
        shippedUnits: acc.shippedUnits + row.shippedUnits,
        estReturnedCogs: Math.round((acc.estReturnedCogs + row.estReturnedCogs) * 100) / 100,
        asins: acc.asins + row.asinCount,
      }),
      { customerReturns: 0, shippedUnits: 0, estReturnedCogs: 0, asins: 0 }
    );
    totals.returnRate = computeReturnRate(totals.customerReturns, totals.shippedUnits);
    totals.currencies = currencies;

    return res.status(200).json({
      isSuccess: true,
      startDate: range.startDate,
      endDate: range.endDate,
      granularity,
      data: {
        trend,
        topAsins: topAsins.map((row) => ({
          asin: row.asin || row._id,
          productName: row.productName || "",
          sku: row.sku || "",
          imageURL: row.imageURL || "",
          customerReturns: toNumber(row.customerReturns),
          shippedUnits: toNumber(row.shippedUnits),
          returnRate: computeReturnRate(row.customerReturns, row.shippedUnits),
          estReturnedCogs: computeEstimatedReturnedCogs(row),
          currencyCode: row.currencyCode || "",
        })),
        totals,
      },
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to load Vendor returns graph." });
  }
};

exports.vendorReturnsGrid = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const range = resolveRange(req.body, { defaultDays: 30, maxDays: UNITS_MAX_RANGE_DAYS });
    const asins = asArray(req.body?.asins);
    const searchAsins = await resolveSearchAsins(scope, req.body?.search);
    const pageNo = Math.max(1, Number(req.body?.pageNo) || 1);
    const perPage = Math.min(200, Math.max(1, Number(req.body?.perPage) || 25));
    const sortField = UNITS_SORT_FIELDS.has(String(req.body?.fieldName)) ? String(req.body.fieldName) : "customerReturns";
    const sortType = Number(req.body?.sortType) === 1 ? 1 : -1;

    if (searchAsins !== null && searchAsins.length === 0) {
      return res.status(200).json({
        isSuccess: true,
        data: [],
        rowData: [],
        totalRecords: 0,
        pageNo,
        perPage,
        startDate: range.startDate,
        endDate: range.endDate,
        totals: { currencies: [] },
      });
    }

    const match = buildUnitsMatch({ scope, range, asins, searchAsins });

    const [result] = await vendorSalesSchema
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: "$asin",
            orderedUnits: { $sum: { $ifNull: ["$orderedUnits", 0] } },
            shippedUnits: { $sum: { $ifNull: ["$shippedUnits", 0] } },
            customerReturns: { $sum: { $ifNull: ["$customerReturns", 0] } },
            shippedCogs: { $sum: { $ifNull: ["$shippedCogs", 0] } },
            shippedRevenue: { $sum: { $ifNull: ["$shippedRevenue", 0] } },
            currencyCode: { $first: "$currencyCode" },
            firstDate: { $min: "$reportDate" },
            lastDate: { $max: "$reportDate" },
          },
        },
        { $match: { $or: [{ shippedUnits: { $gt: 0 } }, { customerReturns: { $gt: 0 } }] } },
        { $addFields: { asin: "$_id" } },
        {
          $addFields: {
            returnRate: {
              $cond: [
                { $gt: ["$shippedUnits", 0] },
                { $multiply: [{ $divide: ["$customerReturns", "$shippedUnits"] }, 100] },
                0,
              ],
            },
            estReturnedCogs: {
              $cond: [
                { $gt: ["$shippedUnits", 0] },
                {
                  $multiply: [
                    { $divide: ["$customerReturns", "$shippedUnits"] },
                    { $ifNull: ["$shippedCogs", 0] },
                  ],
                },
                0,
              ],
            },
          },
        },
        ...productLookupStages(scope),
        {
          $facet: {
            rows: [
              { $sort: { [sortField]: sortType, asin: 1 } },
              { $skip: (pageNo - 1) * perPage },
              { $limit: perPage },
            ],
            meta: [{ $count: "totalRecords" }],
            byCurrency: [
              {
                $group: {
                  _id: { $ifNull: ["$currencyCode", ""] },
                  customerReturns: { $sum: "$customerReturns" },
                  shippedUnits: { $sum: "$shippedUnits" },
                  shippedCogs: { $sum: { $ifNull: ["$shippedCogs", 0] } },
                  shippedRevenue: { $sum: { $ifNull: ["$shippedRevenue", 0] } },
                  asins: { $addToSet: "$asin" },
                },
              },
            ],
          },
        },
      ])
      .allowDiskUse(true);

    const rows = (result?.rows || []).map((row) => ({
      ...row,
      orderedUnits: toNumber(row.orderedUnits),
      shippedUnits: toNumber(row.shippedUnits),
      customerReturns: toNumber(row.customerReturns),
      shippedCogs: Math.round(toNumber(row.shippedCogs) * 100) / 100,
      shippedRevenue: Math.round(toNumber(row.shippedRevenue) * 100) / 100,
      estReturnedCogs: Math.round(toNumber(row.estReturnedCogs) * 100) / 100,
      returnRate: computeReturnRate(row.customerReturns, row.shippedUnits),
    }));

    const byCurrency = (result?.byCurrency || []).map((row) => ({
      currencyCode: row._id || "",
      customerReturns: toNumber(row.customerReturns),
      shippedUnits: toNumber(row.shippedUnits),
      shippedCogs: Math.round(toNumber(row.shippedCogs) * 100) / 100,
      shippedRevenue: Math.round(toNumber(row.shippedRevenue) * 100) / 100,
      returnRate: computeReturnRate(row.customerReturns, row.shippedUnits),
      asinCount: Array.isArray(row.asins) ? row.asins.filter(Boolean).length : 0,
    }));

    return res.status(200).json({
      isSuccess: true,
      data: rows,
      rowData: rows,
      totalRecords: Number(result?.meta?.[0]?.totalRecords) || 0,
      pageNo,
      perPage,
      startDate: range.startDate,
      endDate: range.endDate,
      totals: { currencies: byCurrency },
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to load Vendor returns grid." });
  }
};

// ─── Deductions: Vendor Remittance (financial) ──────────────────────────────

const buildDeductionsScope = (scope, range, filters = {}) => {
  const match = {
    configId: scope.configId,
    profileId: scope.profileId,
    paymentDate: { $gte: new Date(`${range.startDate}T00:00:00.000Z`), $lte: new Date(`${range.endDate}T23:59:59.999Z`) },
  };
  if (scope.vendorId) match.vendorId = scope.vendorId;
  if (filters.categories?.length) match.category = { $in: filters.categories };
  if (filters.invoiceTypes?.length) match.invoiceType = { $in: filters.invoiceTypes };
  if (filters.currencies?.length) match.currencyCode = { $in: filters.currencies };
  if (filters.search) {
    const regex = new RegExp(escapeRegex(filters.search), "i");
    match.$or = [
      { invoiceNumber: regex },
      { invoiceType: regex },
      { description: regex },
      { paymentNumber: regex },
    ];
  }
  return match;
};

exports.vendorDeductionsFilterDropdowns = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const range = resolveRange(req.body, { defaultDays: 90, maxDays: DEDUCTIONS_MAX_RANGE_DAYS });
    const match = buildDeductionsScope(scope, range);

    const [categoryRows, invoiceTypeRows, currencyRows] = await Promise.all([
      vendorRemittanceLineSchema
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: "$category",
              lines: { $sum: 1 },
              deductionAmount: { $sum: { $ifNull: ["$deductionAmount", 0] } },
            },
          },
          { $sort: { deductionAmount: -1 } },
        ])
        .allowDiskUse(true),
      vendorRemittanceLineSchema
        .aggregate([
          { $match: match },
          { $group: { _id: "$invoiceType", lines: { $sum: 1 } } },
          { $sort: { lines: -1 } },
          { $limit: 200 },
        ])
        .allowDiskUse(true),
      vendorRemittanceLineSchema
        .aggregate([{ $match: match }, { $group: { _id: "$currencyCode", lines: { $sum: 1 } } }, { $sort: { lines: -1 } }])
        .allowDiskUse(true),
    ]);

    const categoryByValue = new Map(categoryRows.map((row) => [row._id, row]));
    const categories = REMITTANCE_CATEGORIES.map((value) => {
      const row = categoryByValue.get(value);
      return {
        value,
        label: REMITTANCE_CATEGORY_LABELS[value] || value,
        lines: toNumber(row?.lines),
        deductionAmount: Math.round(toNumber(row?.deductionAmount) * 100) / 100,
      };
    }).filter((row) => row.lines > 0);

    return res.status(200).json({
      isSuccess: true,
      startDate: range.startDate,
      endDate: range.endDate,
      data: {
        categories,
        invoiceTypes: invoiceTypeRows
          .map((row) => ({ value: String(row._id || "").trim(), lines: toNumber(row.lines) }))
          .filter((row) => row.value),
        currencies: currencyRows
          .map((row) => ({ value: String(row._id || "").trim(), lines: toNumber(row.lines) }))
          .filter((row) => row.value),
        lastPaymentDate: await getLastPaymentDate(scope),
      },
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to load Vendor deduction filters." });
  }
};

async function getLastPaymentDate(scope) {
  const latest = await vendorRemittanceSchema
    .findOne({ configId: scope.configId, profileId: scope.profileId, ...(scope.vendorId ? { vendorId: scope.vendorId } : {}) })
    .sort({ paymentDate: -1 })
    .select("paymentDate")
    .lean();
  return latest?.paymentDate || null;
}

exports.vendorDeductionsGraph = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const range = resolveRange(req.body, { defaultDays: 90, maxDays: DEDUCTIONS_MAX_RANGE_DAYS });
    const match = buildDeductionsScope(scope, range, {
      categories: asArray(req.body?.categories),
      invoiceTypes: asArray(req.body?.invoiceTypes),
      currencies: asArray(req.body?.currencies),
      search: req.body?.search,
    });

    const headerMatch = {
      configId: scope.configId,
      profileId: scope.profileId,
      paymentDate: match.paymentDate,
      ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
      ...(match.currencyCode ? { currencyCode: match.currencyCode } : {}),
    };

    const [breakdown, trendRows, summaryRows] = await Promise.all([
      vendorRemittanceLineSchema
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: { category: "$category", currencyCode: "$currencyCode" },
              lines: { $sum: 1 },
              totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
              netAmountPaid: { $sum: { $ifNull: ["$netAmountPaid", 0] } },
              deductionAmount: { $sum: { $ifNull: ["$deductionAmount", 0] } },
            },
          },
          { $sort: { deductionAmount: -1 } },
        ])
        .allowDiskUse(true),
      vendorRemittanceLineSchema
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: {
                month: { $dateToString: { format: "%Y-%m", date: "$paymentDate", timezone: "UTC" } },
                currencyCode: "$currencyCode",
              },
              totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
              netAmountPaid: { $sum: { $ifNull: ["$netAmountPaid", 0] } },
              deductionAmount: { $sum: { $ifNull: ["$deductionAmount", 0] } },
              lines: { $sum: 1 },
            },
          },
          { $sort: { "_id.month": 1 } },
        ])
        .allowDiskUse(true),
      vendorRemittanceSchema
        .aggregate([
          { $match: headerMatch },
          {
            $group: {
              _id: "$currencyCode",
              payments: { $sum: 1 },
              paymentAmount: { $sum: { $ifNull: ["$paymentAmount", 0] } },
            },
          },
        ])
        .allowDiskUse(true),
    ]);

    const byCurrency = new Map();
    const ensure = (currencyCode) => {
      if (!byCurrency.has(currencyCode)) {
        byCurrency.set(currencyCode, {
          currencyCode,
          payments: 0,
          paymentAmount: 0,
          totalAmount: 0,
          netAmountPaid: 0,
          deductionAmount: 0,
          vendorReturns: 0,
          damageAllowances: 0,
          shortageDeductions: 0,
          advertising: 0,
          creditAdjustments: 0,
          other: 0,
        });
      }
      return byCurrency.get(currencyCode);
    };

    for (const row of summaryRows) {
      const bucket = ensure(row._id || "");
      bucket.payments = toNumber(row.payments);
      bucket.paymentAmount = Math.round(toNumber(row.paymentAmount) * 100) / 100;
    }
    for (const row of breakdown) {
      const bucket = ensure(row._id?.currencyCode || "");
      const deduction = toNumber(row.deductionAmount);
      bucket.totalAmount = Math.round((bucket.totalAmount + toNumber(row.totalAmount)) * 100) / 100;
      bucket.netAmountPaid = Math.round((bucket.netAmountPaid + toNumber(row.netAmountPaid)) * 100) / 100;
      bucket.deductionAmount = Math.round((bucket.deductionAmount + deduction) * 100) / 100;
      if (row._id?.category === "VENDOR_RETURN") bucket.vendorReturns += deduction;
      else if (row._id?.category === "DAMAGE_ALLOWANCE") bucket.damageAllowances += deduction;
      else if (row._id?.category === "SHORTAGE_DEDUCTION") bucket.shortageDeductions += deduction;
      else if (row._id?.category === "ADVERTISING") bucket.advertising += deduction;
      else if (row._id?.category === "CREDIT_ADJUSTMENT") bucket.creditAdjustments += deduction;
      else bucket.other += deduction;
    }
    for (const bucket of byCurrency.values()) {
      for (const key of [
        "vendorReturns",
        "damageAllowances",
        "shortageDeductions",
        "advertising",
        "creditAdjustments",
        "other",
      ]) {
        bucket[key] = Math.round(bucket[key] * 100) / 100;
      }
    }

    const trend = trendRows.map((row) => ({
      month: row._id?.month || "",
      currencyCode: row._id?.currencyCode || "",
      totalAmount: Math.round(toNumber(row.totalAmount) * 100) / 100,
      netAmountPaid: Math.round(toNumber(row.netAmountPaid) * 100) / 100,
      deductionAmount: Math.round(toNumber(row.deductionAmount) * 100) / 100,
      lines: toNumber(row.lines),
    }));

    return res.status(200).json({
      isSuccess: true,
      startDate: range.startDate,
      endDate: range.endDate,
      data: {
        breakdown: breakdown.map((row) => ({
          category: row._id?.category || "OTHER",
          label: REMITTANCE_CATEGORY_LABELS[row._id?.category] || "Other",
          currencyCode: row._id?.currencyCode || "",
          lines: toNumber(row.lines),
          totalAmount: Math.round(toNumber(row.totalAmount) * 100) / 100,
          netAmountPaid: Math.round(toNumber(row.netAmountPaid) * 100) / 100,
          deductionAmount: Math.round(toNumber(row.deductionAmount) * 100) / 100,
        })),
        trend,
        totals: { currencies: [...byCurrency.values()] },
        lastPaymentDate: await getLastPaymentDate(scope),
      },
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to load Vendor deductions graph." });
  }
};

const DEDUCTION_SORT_FIELDS = new Set([
  "paymentDate",
  "invoiceNumber",
  "invoiceIssueDate",
  "invoiceType",
  "category",
  "totalAmount",
  "netAmountPaid",
  "deductionAmount",
  "currencyCode",
]);

exports.vendorDeductionsGrid = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const range = resolveRange(req.body, { defaultDays: 90, maxDays: DEDUCTIONS_MAX_RANGE_DAYS });
    const match = buildDeductionsScope(scope, range, {
      categories: asArray(req.body?.categories),
      invoiceTypes: asArray(req.body?.invoiceTypes),
      currencies: asArray(req.body?.currencies),
      search: req.body?.search,
    });
    const pageNo = Math.max(1, Number(req.body?.pageNo) || 1);
    const perPage = Math.min(200, Math.max(1, Number(req.body?.perPage) || 25));
    const sortField = DEDUCTION_SORT_FIELDS.has(String(req.body?.fieldName))
      ? String(req.body.fieldName)
      : "paymentDate";
    const sortType = Number(req.body?.sortType) === 1 ? 1 : -1;

    const [result] = await vendorRemittanceLineSchema
      .aggregate([
        { $match: match },
        {
          $facet: {
            rows: [
              { $sort: { [sortField]: sortType, invoiceNumber: 1 } },
              { $skip: (pageNo - 1) * perPage },
              { $limit: perPage },
              {
                $project: {
                  _id: 0,
                  uniquePaymentId: 1,
                  paymentDate: 1,
                  paymentNumber: 1,
                  invoiceNumber: 1,
                  invoiceIssueDate: 1,
                  invoiceIssueDateRaw: 1,
                  invoiceType: 1,
                  description: 1,
                  category: 1,
                  paymentTerms: 1,
                  totalAmount: 1,
                  netAmountPaid: 1,
                  deductionAmount: 1,
                  withholdingAmount: 1,
                  taxAmount: 1,
                  termsDiscountTaken: 1,
                  currencyCode: 1,
                  relatedItemIdentifiers: 1,
                },
              },
            ],
            meta: [{ $count: "totalRecords" }],
            byCurrency: [
              {
                $group: {
                  _id: { $ifNull: ["$currencyCode", ""] },
                  lines: { $sum: 1 },
                  totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
                  netAmountPaid: { $sum: { $ifNull: ["$netAmountPaid", 0] } },
                  deductionAmount: { $sum: { $ifNull: ["$deductionAmount", 0] } },
                },
              },
            ],
          },
        },
      ])
      .allowDiskUse(true);

    const rows = (result?.rows || []).map((row) => ({
      ...row,
      label: REMITTANCE_CATEGORY_LABELS[row.category] || "Other",
      totalAmount: Math.round(toNumber(row.totalAmount) * 100) / 100,
      netAmountPaid: Math.round(toNumber(row.netAmountPaid) * 100) / 100,
      deductionAmount: Math.round(toNumber(row.deductionAmount) * 100) / 100,
      withholdingAmount: Math.round(toNumber(row.withholdingAmount) * 100) / 100,
      taxAmount: Math.round(toNumber(row.taxAmount) * 100) / 100,
      termsDiscountTaken: Math.round(toNumber(row.termsDiscountTaken) * 100) / 100,
    }));

    const byCurrency = (result?.byCurrency || []).map((row) => ({
      currencyCode: row._id || "",
      lines: toNumber(row.lines),
      totalAmount: Math.round(toNumber(row.totalAmount) * 100) / 100,
      netAmountPaid: Math.round(toNumber(row.netAmountPaid) * 100) / 100,
      deductionAmount: Math.round(toNumber(row.deductionAmount) * 100) / 100,
    }));

    return res.status(200).json({
      isSuccess: true,
      data: rows,
      rowData: rows,
      totalRecords: Number(result?.meta?.[0]?.totalRecords) || 0,
      pageNo,
      perPage,
      startDate: range.startDate,
      endDate: range.endDate,
      totals: { currencies: byCurrency },
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to load Vendor deductions grid." });
  }
};

// ─── On-demand sync (page button) ───────────────────────────────────────────

exports.syncVendorReturns = async (req, res) => {
  try {
    const scope = await resolveVendorScope(req);
    const tokenCfg = await getVendorAccessToken(scope.configId, scope.profileId);
    if (!tokenCfg?.vendorAccessToken) {
      return res.status(200).json({
        isSuccess: false,
        message: "Vendor account not connected or token inactive.",
      });
    }

    const respondOnly = String(req.body?.scope || "all").toLowerCase();
    const includeReturns = respondOnly !== "remittance";
    const includeRemittance = respondOnly !== "returns";
    const forceSync = Boolean(req.body?.forceSync);

    const unitsRange = resolveRange(req.body, { defaultDays: 30, maxDays: UNITS_MAX_RANGE_DAYS });
    const remittanceRange = resolveRange(req.body, { defaultDays: 90, maxDays: DEDUCTIONS_MAX_RANGE_DAYS });

    const result = { returns: null, remittance: null };

    if (includeReturns) {
      result.returns = await syncVendorSalesForRange(
        scope.profile,
        tokenCfg,
        unitsRange.startDate,
        unitsRange.endDate,
        { vendorId: scope.vendorId, allowedAsins: scope.allowedAsins, forceSync }
      );
    }
    if (includeRemittance) {
      result.remittance = await syncVendorRemittancesForRange(
        scope.profile,
        tokenCfg,
        remittanceRange.startDate,
        remittanceRange.endDate,
        { vendorId: scope.vendorId, forceSync }
      );
    }

    const isSuccess =
      (result.returns ? Boolean(result.returns.isSuccess) : true) &&
      (result.remittance ? Boolean(result.remittance.isSuccess) : true);

    const parts = [];
    if (result.returns) parts.push(`${result.returns.count || 0} sales row(s)`);
    if (result.remittance) {
      parts.push(`${result.remittance.headers || 0} payment(s), ${result.remittance.lines || 0} line item(s)`);
    }

    return res.status(200).json({
      isSuccess,
      data: result,
      financeRoleMissing: Boolean(result.remittance?.financeRoleMissing),
      message: isSuccess
        ? `Synced ${parts.join(" and ")}.`
        : result.remittance?.message ||
          result.returns?.message ||
          "Vendor returns sync did not complete. Try again shortly.",
    });
  } catch (error) {
    return res
      .status(error?.isHttpError ? 200 : 500)
      .json({ isSuccess: false, message: error?.message || "Failed to sync Vendor returns." });
  }
};

// ─── Daily cron ─────────────────────────────────────────────────────────────

const REMITTANCE_CRON_NAME = "Vendor Remittance Sync";

exports.cronVendorRemittanceSync = async (pastSyncObj) => {
  cron_logs({
    message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} [${REMITTANCE_CRON_NAME}] Starting execution`,
    log_type: "info",
  });

  try {
    let profileId = null;
    let configId = null;
    if (pastSyncObj && typeof pastSyncObj === "object") {
      profileId = pastSyncObj.profileId;
      configId = pastSyncObj.configId;
    }

    const disabled = await cronJobSchema
      .findOne({ cronName: REMITTANCE_CRON_NAME, isActive: false })
      .lean();
    if (disabled) {
      cron_logs({ message: `Cron ${REMITTANCE_CRON_NAME} status is inactive. Skipping.`, log_type: "info" });
      return { isSuccess: true, processedProfiles: 0, skipped: "inactive" };
    }

    // Strict Vendor isolation — Seller and Ads profiles are never touched.
    const vendorProfiles = await profilesSchema
      .find({
        isActive: true,
        isVendorSyncEnabled: { $ne: false },
        type: { $regex: /^vendor$/i },
        ...(profileId && { profileId: Number(profileId) }),
        ...(configId && { configId }),
      })
      .lean();

    if (!vendorProfiles.length) {
      cron_logs({ message: `[${REMITTANCE_CRON_NAME}] No active Vendor profiles found.`, log_type: "info" });
      return { isSuccess: true, processedProfiles: 0 };
    }

    let successCount = 0;
    let failCount = 0;

    for (const vProfile of vendorProfiles) {
      const vConfigId = String(vProfile.configId || "");
      const vProfileId = Number(vProfile.profileId);

      const activeCfg = await vendorConfigSchema
        .findOne({ configId: vConfigId, profileId: vProfileId, isActive: true })
        .sort({ updatedAt: -1 })
        .lean();

      if (!activeCfg) {
        cron_logs({
          message: `[${REMITTANCE_CRON_NAME}] Skipping profile=${vProfileId} - no active vendorConfig.`,
          log_type: "warn",
        });
        continue;
      }

      const startTime = Date.now();
      await recordCronStart({
        configId: vConfigId,
        profileId: vProfileId,
        cronName: REMITTANCE_CRON_NAME,
        details: { vendorId: activeCfg.vendorId, brandName: vProfile.name || activeCfg.vendorId },
      });

      try {
        const tokenCfg = await getVendorAccessToken(vConfigId, vProfileId);
        if (!tokenCfg?.vendorAccessToken) {
          throw new Error("Vendor access token missing.");
        }
        const rangeEnd = moment().subtract(2, "days").format("YYYY-MM-DD");
        const rangeStart = moment(rangeEnd).subtract(29, "days").format("YYYY-MM-DD");

        const result = await syncVendorRemittancesForRange(vProfile, tokenCfg, rangeStart, rangeEnd, {
          vendorId: activeCfg.vendorId || "",
        });
        const durationMs = Date.now() - startTime;

        if (result?.isSuccess) {
          successCount++;
          await recordCronSuccess({
            configId: vConfigId,
            profileId: vProfileId,
            cronName: REMITTANCE_CRON_NAME,
            recordsCount: result.lines || 0,
            durationMs,
            details: {
              message: "Vendor remittance sync completed successfully",
              headers: result.headers || 0,
              lines: result.lines || 0,
              skipped: result.skipped || 0,
              vendorId: activeCfg.vendorId,
            },
          });
        } else {
          failCount++;
          await recordCronFailure({
            configId: vConfigId,
            profileId: vProfileId,
            cronName: REMITTANCE_CRON_NAME,
            error: result?.message || "Vendor remittance sync failed",
            durationMs,
            details: { vendorId: activeCfg.vendorId },
          });
        }
      } catch (syncErr) {
        failCount++;
        await recordCronFailure({
          configId: vConfigId,
          profileId: vProfileId,
          cronName: REMITTANCE_CRON_NAME,
          error: syncErr?.message || String(syncErr),
          durationMs: Date.now() - startTime,
          details: { vendorId: activeCfg.vendorId },
        });
        cron_logs({
          message: `[${REMITTANCE_CRON_NAME}] Error profile=${vProfileId}: ${syncErr?.message || syncErr}`,
          log_type: "error",
        });
      }
    }

    cron_logs({
      message: `[${REMITTANCE_CRON_NAME}] Completed: ${successCount} profile(s) succeeded, ${failCount} failed.`,
      log_type: "info",
    });

    return { isSuccess: true, processedProfiles: vendorProfiles.length, successCount, failCount };
  } catch (error) {
    cron_logs({ message: `[${REMITTANCE_CRON_NAME} Error] ${error?.message || error}`, log_type: "error" });
    return { isSuccess: false, error: error?.message || error };
  }
};
