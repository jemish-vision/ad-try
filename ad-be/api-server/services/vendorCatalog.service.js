"use strict";

const axios = require("axios");
const zlib = require("zlib");
const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const productListingSchema = require("../models/productListing.model");
const vendorInventorySchema = require("../models/vendorInventory.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const amazonAxios = require("../helper/amazonAxios");
const { retryWithBackoff } = require("../helper/retryHelper");
const { getVendorAccessToken, parallelBulkWrite } = require("../helper/common");
const { write_logs } = require("../../winston/utility/logger");

const VENDOR_INCLUDED_DATA =
  "attributes,dimensions,identifiers,images,productTypes,relationships,salesRanks,summaries,vendorDetails";
const MAX_IDENTIFIERS_PER_BATCH = 20;
const CATALOG_REQUEST_DELAY_MS = 600;
const inFlightSyncs = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolve normalized lowercase brand set if this profile should be scoped to specific brands.
 */
async function resolveAllowedBrandSet({ profile, vendorAuth, vendorId, discoveredBrands }) {
  const explicit = [
    ...(Array.isArray(profile?.allowedBrands) ? profile.allowedBrands : []),
    ...(Array.isArray(vendorAuth?.allowedBrands) ? vendorAuth.allowedBrands : []),
  ]
    .map((b) => String(b || "").trim().toLowerCase())
    .filter(Boolean);

  if (explicit.length > 0) {
    return new Set(explicit);
  }

  if (!vendorId || !discoveredBrands?.size) return null;

  const sharedCount = await vendorConfigSchema.countDocuments({ vendorId, isActive: true });
  if (sharedCount <= 1) return null;

  const normalizedProfileName = String(profile?.name || "")
    .replace(/\b(ams|in|us|uk|eu|retail|vendor)\b/gi, "")
    .replace(/[-_]+/g, " ")
    .trim()
    .toLowerCase();

  if (!normalizedProfileName) return null;

  const matched = [...discoveredBrands].filter((b) => {
    const nb = String(b).trim().toLowerCase();
    return nb && (normalizedProfileName.includes(nb) || nb.includes(normalizedProfileName));
  });

  return matched.length > 0 ? new Set(matched.map((b) => b.toLowerCase())) : null;
}

/**
 * Check whether a Vendor catalog sync is currently running for a profile.
 */
function isVendorSyncInFlight(configId, profileId) {
  return inFlightSyncs.has(`${String(configId)}_${Number(profileId)}`);
}

/**
 * Normalize a Vendor catalog field that Amazon may return as either a string or `{ displayName, value }`.
 */
function extractVendorFieldString(val) {
  if (!val) return null;
  if (typeof val === "string") return val.trim() || null;
  if (typeof val === "object") {
    const str = val.displayName || val.value || "";
    return String(str).trim() || null;
  }
  return String(val).trim() || null;
}

/**
 * Pick the best display image URL from a Catalog Items `images` array.
 */
function extractMainImageUrl(imagesArr) {
  const list = imagesArr?.[0]?.images;
  if (!Array.isArray(list) || !list.length) return null;
  const main = list.find((img) => img?.variant === "MAIN") || list[0];
  return main?.link || null;
}

/**
 * Map a single Amazon SP-API Catalog Item (v2022-04-01) into our `productlistings` schema.
 * Handles missing/optional fields gracefully without throwing.
 */
function mapVendorItemToProductDoc({ item, configId, profileId, marketplaceId, vendorId = null }) {
  if (!item?.asin) return null;

  const summary = item.summaries?.[0] || {};
  const salesRank = item.salesRanks?.[0] || {};
  const classificationRanks = Array.isArray(salesRank.classificationRanks) ? salesRank.classificationRanks : [];
  const displayGroupRanks = Array.isArray(salesRank.displayGroupRanks) ? salesRank.displayGroupRanks : [];
  const rawVendorDetails = item.vendorDetails?.[0] || null;

  const targetMarketplaceId = marketplaceId || summary.marketplaceId || null;
  const listPriceArr = Array.isArray(item.attributes?.list_price) ? item.attributes.list_price : [];
  const listPriceEntry = listPriceArr.find((lp) => lp?.marketplace_id === targetMarketplaceId) || listPriceArr[0] || null;
  const parsedMrp = Number(listPriceEntry?.value_with_tax);
  const maximumRetailPrice = Number.isFinite(parsedMrp) && parsedMrp > 0 ? parsedMrp : 0;
  const currency = listPriceEntry?.currency ? String(listPriceEntry.currency).trim() : null;

  const topClassification = classificationRanks[0] || {};
  const topDisplayGroup = displayGroupRanks[0] || {};
  const mfrCode = rawVendorDetails ? extractVendorFieldString(rawVendorDetails.manufacturerCode) : null;
  const modelSku =
    item.attributes?.model_number?.[0]?.value ||
    item.attributes?.part_number?.[0]?.value ||
    null;

  return {
    configId,
    profileId: Number(profileId),
    marketplaceId: targetMarketplaceId,
    asin: item.asin,
    sku: mfrCode || (modelSku ? String(modelSku).trim() : null),
    accountType: "VENDOR",
    ...(vendorId && { vendorId }),
    brandName: summary.brand ? String(summary.brand).trim() : null,
    itemName: summary.itemName || item.asin,
    productType: item.productTypes?.[0]?.productType || summary.productType || null,
    imageURL: extractMainImageUrl(item.images),
    currency,
    maximumRetailPrice,
    status: ["BUYABLE"],
    classificationRank: topClassification.rank || 0,
    classificationTitle: topClassification.title || null,
    classificationLink: topClassification.link || null,
    displayGroupRanks: topDisplayGroup.rank || 0,
    displayGroupRank: topDisplayGroup.rank || 0,
    displayGroupTitle: topDisplayGroup.title || null,
    displayGroupLink: topDisplayGroup.link || null,
    classificationRanks,
    displayGroupRanksList: displayGroupRanks,
    vendorDetails: rawVendorDetails
      ? {
        brandCode: extractVendorFieldString(rawVendorDetails.brandCode),
        manufacturerCode: extractVendorFieldString(rawVendorDetails.manufacturerCode),
        productCategory: extractVendorFieldString(rawVendorDetails.productCategory),
        productSubcategory: extractVendorFieldString(rawVendorDetails.productSubcategory),
        replenishmentCategory: extractVendorFieldString(rawVendorDetails.replenishmentCategory),
      }
      : null,
    dimensions: item.dimensions?.[0] || null,
    identifiers: item.identifiers?.[0]?.identifiers || [],
    liveAttributes: item.attributes || null,
    liveAttributesFetchedAt: new Date(),
  };
}

/**
 * Fetch a single Vendor product by ASIN using SP-API Catalog Items API v2022-04-01.
 */
async function fetchVendorCatalogItemByAsin({
  endPoint,
  marketplaceId,
  asin,
  accessToken,
  configId,
  profileId,
}) {
  const url = `${endPoint}/catalog/2022-04-01/items/${encodeURIComponent(asin)}?marketplaceIds=${encodeURIComponent(marketplaceId)}&includedData=${VENDOR_INCLUDED_DATA}`;
  const response = await retryWithBackoff(() =>
    amazonAxios({
      method: "GET",
      url,
      headers: { "x-amz-access-token": accessToken },
      meta: { configId, tokenKey: "vendorAccessToken", vendor: true, profileId },
    })
  );
  return response?.data || null;
}

/**
 * Search or batch-lookup Vendor products via SP-API Catalog Items API v2022-04-01.
 */
async function searchVendorCatalogItems({
  endPoint,
  marketplaceId,
  keywords,
  identifiers,
  pageSize = 20,
  pageToken,
  accessToken,
  configId,
  profileId,
}) {
  const params = new URLSearchParams({
    marketplaceIds: marketplaceId,
    includedData: VENDOR_INCLUDED_DATA,
    pageSize: String(Math.min(20, Math.max(1, Number(pageSize) || 20))),
  });

  if (keywords && String(keywords).trim()) {
    params.set("keywords", String(keywords).trim());
  } else if (Array.isArray(identifiers) && identifiers.length) {
    params.set("identifiersType", "ASIN");
    params.set("identifiers", identifiers.slice(0, MAX_IDENTIFIERS_PER_BATCH).join(","));
  }

  if (pageToken) {
    params.set("pageToken", pageToken);
  }

  const url = `${endPoint}/catalog/2022-04-01/items?${params.toString()}`;
  const response = await retryWithBackoff(() =>
    amazonAxios({
      method: "GET",
      url,
      headers: { "x-amz-access-token": accessToken },
      meta: { configId, tokenKey: "vendorAccessToken", vendor: true, profileId },
    })
  );

  return {
    items: response?.data?.items || [],
    nextToken: response?.data?.pagination?.nextToken || null,
    numberOfResults: response?.data?.numberOfResults || 0,
  };
}

/**
 * Discover known ASINs for a Vendor profile strictly from Vendor-owned Inventory (not Ads).
 */
async function discoverVendorAsins({ configId, profileId }) {
  const baseFilter = {
    ...(configId && { configId }),
    profileId: Number(profileId),
  };

  const invAsins = await vendorInventorySchema.distinct("asin", {
    ...baseFilter,
    asin: { $nin: [null, ""] },
  });

  const uniqueAsins = [
    ...new Set(
      (invAsins || [])
        .flatMap((val) => String(val).split(","))
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];

  write_logs({
    message: `[discoverVendorAsins] profile=${profileId} uniqueAsins=${uniqueAsins.length} (inv=${invAsins?.length || 0})`,
    log_type: "info",
  });

  return uniqueAsins;
}

/**
 * Upsert mapped Vendor catalog items into the shared `productlistings` collection without duplicates.
 */
async function upsertVendorCatalogItems({ items, configId, profileId, marketplaceId, vendorId = null, costByAsin = null, poVariantsByAsin = null }) {
  const now = new Date();
  const bulkOps = [];

  for (const item of items || []) {
    const doc = mapVendorItemToProductDoc({ item, configId, profileId, marketplaceId, vendorId });
    if (!doc) continue;

    const variantMap = poVariantsByAsin?.get?.(doc.asin);
    const catalogMfrCode = doc.vendorDetails?.manufacturerCode || null;
    if (variantMap && variantMap.size > 0) {
      for (const variant of variantMap.values()) {
        const fallbackCost = costByAsin?.get?.(doc.asin);
        const resolvedCostPrice =
          variant.costPrice > 0 ? variant.costPrice : fallbackCost?.amount || 0;
        const resolvedCostCurrency =
          variant.costCurrency || fallbackCost?.currency || null;
        const variantDoc = {
          ...doc,
          sku: variant.vendorCode,
          ...(resolvedCostPrice > 0 && { costPrice: resolvedCostPrice }),
          ...(resolvedCostCurrency && { costCurrency: resolvedCostCurrency }),
          vendorDetails: {
            ...(doc.vendorDetails || {}),
            manufacturerCode: variant.vendorCode,
          },
        };
        bulkOps.push({
          updateOne: {
            filter: {
              configId,
              profileId: Number(profileId),
              sku: variant.vendorCode,
              asin: doc.asin,
            },
            update: {
              $set: {
                ...variantDoc,
                productUpdatedDate: now,
              },
              $setOnInsert: {
                productCreatedDate: now,
              },
            },
            upsert: true,
          },
        });
      }
      // If Catalog Items API also reported a distinct manufacturerCode (e.g. 1J97K while POs only had T58ZX),
      // preserve/upsert that Vendor Code entry separately so it is never dropped or overwritten.
      if (!catalogMfrCode || variantMap.has(catalogMfrCode)) {
        continue;
      }
    }

    const poCost = costByAsin?.get?.(doc.asin);
    if (poCost && Number.isFinite(poCost.amount) && poCost.amount > 0) {
      doc.costPrice = poCost.amount;
      if (poCost.currency) doc.costCurrency = poCost.currency;
    }

    bulkOps.push({
      updateOne: {
        filter: {
          configId,
          profileId: Number(profileId),
          sku: doc.sku || null,
          asin: doc.asin,
        },
        update: {
          $set: {
            ...doc,
            productUpdatedDate: now,
          },
          $setOnInsert: {
            productCreatedDate: now,
          },
        },
        upsert: true,
      },
    });
  }

  const totalOps = bulkOps.length;
  if (totalOps > 0) {
    await parallelBulkWrite(productListingSchema, bulkOps);
  }
  return totalOps;
}

/**
 * Discover ASINs from `GET_VENDOR_INVENTORY_REPORT` reports (requests a 90-day report if no recent wide-range report exists).
 */
async function fetchAsinsFromVendorInventoryReports({ endPoint, marketplaceId, accessToken }) {
  const asins = new Set();
  const headers = { "x-amz-access-token": accessToken };
  const reportsToRead = [];

  try {
    const resp = await retryWithBackoff(() =>
      axios.get(
        `${endPoint}/reports/2021-06-30/reports?reportTypes=GET_VENDOR_INVENTORY_REPORT&processingStatuses=DONE&pageSize=10`,
        { headers, timeout: 30000 }
      )
    );
    const existingReports = resp?.data?.reports || [];
    reportsToRead.push(...existingReports);

    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const hasRecentWideReport = existingReports.some((rep) => {
      const created = rep?.createdTime ? new Date(rep.createdTime).getTime() : 0;
      const start = rep?.dataStartTime ? new Date(rep.dataStartTime).getTime() : 0;
      const end = rep?.dataEndTime ? new Date(rep.dataEndTime).getTime() : 0;
      return created >= oneDayAgo && end - start >= 60 * 24 * 60 * 60 * 1000;
    });

    if (marketplaceId) {
      const dataEndTime = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const dataStartTime = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
      const pendingReportIds = [];

      for (const distributorView of ["SOURCING", "MANUFACTURING"]) {
        const hasRecentForView = existingReports.some((rep) => {
          const created = rep?.createdTime ? new Date(rep.createdTime).getTime() : 0;
          const start = rep?.dataStartTime ? new Date(rep.dataStartTime).getTime() : 0;
          const end = rep?.dataEndTime ? new Date(rep.dataEndTime).getTime() : 0;
          const repView = rep?.reportOptions?.distributorView || "SOURCING";
          return repView === distributorView && created >= oneDayAgo && end - start >= 60 * 24 * 60 * 60 * 1000;
        });

        if (hasRecentForView) continue;

        try {
          const createResp = await retryWithBackoff(() =>
            axios.post(
              `${endPoint}/reports/2021-06-30/reports`,
              {
                reportType: "GET_VENDOR_INVENTORY_REPORT",
                marketplaceIds: [marketplaceId],
                dataStartTime,
                dataEndTime,
                reportOptions: {
                  reportPeriod: "WEEK",
                  distributorView,
                  sellingProgram: "RETAIL",
                },
              },
              { headers: { ...headers, "Content-Type": "application/json" }, timeout: 30000 }
            )
          );
          if (createResp?.data?.reportId) {
            pendingReportIds.push(createResp.data.reportId);
          }
        } catch (genErr) {
          write_logs({
            message: `[fetchAsinsFromVendorInventoryReports 90d ${distributorView} Warn] ${genErr?.response?.data?.errors?.[0]?.message || genErr?.message || genErr}`,
            log_type: "warn",
          });
        }
      }

      if (pendingReportIds.length > 0) {
        const remaining = new Set(pendingReportIds);
        for (let attempt = 0; attempt < 10 && remaining.size > 0; attempt++) {
          await sleep(4000);
          for (const reportId of [...remaining]) {
            try {
              const statusResp = await axios.get(
                `${endPoint}/reports/2021-06-30/reports/${reportId}`,
                { headers, timeout: 20000 }
              );
              const status = statusResp?.data?.processingStatus;
              if (status === "DONE" && statusResp?.data?.reportDocumentId) {
                reportsToRead.unshift(statusResp.data);
                remaining.delete(reportId);
              } else if (status === "FATAL" || status === "CANCELLED") {
                remaining.delete(reportId);
              }
            } catch (pollErr) {
              write_logs({
                message: `[fetchAsinsFromVendorInventoryReports Poll Warn] ${pollErr?.message || pollErr}`,
                log_type: "warn",
              });
            }
          }
        }
      }
    }

    const seenDocIds = new Set();
    for (const rep of reportsToRead) {
      if (!rep?.reportDocumentId || seenDocIds.has(rep.reportDocumentId)) continue;
      seenDocIds.add(rep.reportDocumentId);
      const docResp = await retryWithBackoff(() =>
        axios.get(`${endPoint}/reports/2021-06-30/documents/${rep.reportDocumentId}`, { headers, timeout: 30000 })
      );
      const docMeta = docResp?.data;
      if (!docMeta?.url) continue;
      const fileResp = await axios.get(docMeta.url, { responseType: "arraybuffer", timeout: 60000 });
      const raw = (
        docMeta.compressionAlgorithm === "GZIP" ? zlib.gunzipSync(fileResp.data) : fileResp.data
      ).toString("utf8");
      const json = JSON.parse(raw);
      const rows = json.inventoryByAsin || json.inventoryDetailsByAsin || (Array.isArray(json) ? json : []);
      for (const row of rows) {
        if (row?.asin) asins.add(String(row.asin).trim());
      }
    }
  } catch (err) {
    write_logs({
      message: `[fetchAsinsFromVendorInventoryReports Warn] ${err?.message || err}`,
      log_type: "warn",
    });
  }
  return [...asins];
}

/**
 * Discover ASINs from Amazon Vendor Purchase Orders (`/vendor/orders/v1/purchaseOrders`).
 */
async function fetchAsinsFromVendorPurchaseOrders({ endPoint, accessToken, maxPages = 25 }) {
  const asins = new Set();
  const costByAsin = new Map();
  const poVariantsByAsin = new Map();
  try {
    const headers = { "x-amz-access-token": accessToken };
    const createdAfter = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();
    let nextToken = null;
    let page = 0;
    do {
      const params = new URLSearchParams({ limit: "100", createdAfter, sortOrder: "DESC" });
      if (nextToken) params.set("nextToken", nextToken);
      const resp = await retryWithBackoff(() =>
        axios.get(`${endPoint}/vendor/orders/v1/purchaseOrders?${params.toString()}`, { headers, timeout: 30000 })
      );
      const orders = resp?.data?.payload?.orders || [];
      for (const order of orders) {
        const vendorCode = order?.orderDetails?.sellingParty?.partyId
          ? String(order.orderDetails.sellingParty.partyId).trim().toUpperCase()
          : null;
        for (const item of order?.orderDetails?.items || []) {
          const asin = item?.amazonProductIdentifier ? String(item.amazonProductIdentifier).trim() : null;
          if (!asin) continue;
          asins.add(asin);
          const amt = Number(item?.netCost?.amount);
          const currency = item?.netCost?.currencyCode ? String(item.netCost.currencyCode).trim() : null;
          if (!costByAsin.has(asin) && Number.isFinite(amt) && amt > 0) {
            costByAsin.set(asin, { amount: amt, currency });
          }
          if (vendorCode) {
            if (!poVariantsByAsin.has(asin)) poVariantsByAsin.set(asin, new Map());
            const vMap = poVariantsByAsin.get(asin);
            if (!vMap.has(vendorCode)) {
              vMap.set(vendorCode, {
                vendorCode,
                costPrice: Number.isFinite(amt) && amt > 0 ? amt : 0,
                costCurrency: currency,
              });
            }
          }
        }
      }
      nextToken = resp?.data?.payload?.pagination?.nextToken || null;
      page++;
    } while (nextToken && page < maxPages);
  } catch (err) {
    write_logs({
      message: `[fetchAsinsFromVendorPurchaseOrders Warn] ${err?.message || err}`,
      log_type: "warn",
    });
  }
  return { asins: [...asins], costByAsin, poVariantsByAsin };
}

/**
 * Discover additional ASINs for the Vendor's exact brand name(s) & brandCode(s) via Catalog Items API.
 */
async function fetchAsinsByVendorBrandNames({ endPoint, marketplaceId, accessToken, brandNames, allowedBrandCodes, maxPagesPerBrand = 10 }) {
  const asins = new Set();
  const headers = { "x-amz-access-token": accessToken };
  const codeSet = new Set((allowedBrandCodes || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean));
  for (const brand of brandNames || []) {
    if (!brand) continue;
    const normalizedBrand = String(brand).trim().toLowerCase();
    let pageToken = null;
    let page = 0;
    try {
      do {
        const params = new URLSearchParams({
          marketplaceIds: marketplaceId,
          keywords: brand,
          brandNames: brand,
          includedData: "summaries,vendorDetails",
          pageSize: "20",
        });
        if (pageToken) params.set("pageToken", pageToken);
        const resp = await retryWithBackoff(() =>
          axios.get(`${endPoint}/catalog/2022-04-01/items?${params.toString()}`, { headers, timeout: 30000 })
        );
        for (const item of resp?.data?.items || []) {
          const itemBrand = String(item?.summaries?.[0]?.brand || "").trim().toLowerCase();
          const itemBrandCode = String(item?.vendorDetails?.[0]?.brandCode || "").trim().toUpperCase();
          const matchesBrand = itemBrand === normalizedBrand;
          const matchesCode = codeSet.size > 0 ? codeSet.has(itemBrandCode) : Boolean(itemBrandCode);
          if (item?.asin && matchesBrand && matchesCode) {
            asins.add(String(item.asin).trim());
          }
        }
        pageToken = resp?.data?.pagination?.nextToken || null;
        page++;
        if (pageToken && page < maxPagesPerBrand) {
          await sleep(CATALOG_REQUEST_DELAY_MS);
        }
      } while (pageToken && page < maxPagesPerBrand);
    } catch (err) {
      write_logs({
        message: `[fetchAsinsByVendorBrandNames Warn] brand=${brand}: ${err?.message || err}`,
        log_type: "warn",
      });
    }
  }
  return [...asins];
}

/**
 * Sync Vendor products for a profile using Amazon SP-API Catalog Items API.
 * Discovers ASINs across Vendor Inventory, Product Ads, Vendor Inventory Reports,
 * Vendor Purchase Orders, and exact Vendor Brand catalog search.
 */
async function syncVendorProductsForProfile({ profile, keywords = null, maxPages = 5 }) {
  if (!profile?.configId || !profile?.profileId) {
    return { isSuccess: false, count: 0, message: "Invalid profile" };
  }

  const syncKey = `${String(profile.configId)}_${Number(profile.profileId)}`;
  if (!keywords && inFlightSyncs.has(syncKey)) {
    return inFlightSyncs.get(syncKey);
  }

  const runPromise = (async () => {
    const vendorAuth = await getVendorAccessToken(profile.configId, profile.profileId);
    const accessToken = vendorAuth?.vendorAccessToken || vendorAuth?.spAccessToken;
    const vendorId = vendorAuth?.vendorId || null;
    if (!accessToken) {
      write_logs({
        message: `[syncVendorProductsForProfile] Vendor access token missing for profile=${profile.profileId}`,
        log_type: "warn",
      });
      return { isSuccess: false, count: 0, message: "Vendor account not connected or token inactive" };
    }

    const mp = await marketPlaceConfigSchema
      .findOne({
        $or: [
          ...(profile.marketplaceStringId ? [{ marketPlaceId: profile.marketplaceStringId }] : []),
          ...(profile.countryCode ? [{ countryCode: profile.countryCode }] : []),
        ],
      })
      .lean();

    if (!mp?.endPoint || !mp?.marketPlaceId) {
      write_logs({
        message: `[syncVendorProductsForProfile] Marketplace config not found for profile=${profile.profileId}`,
        log_type: "warn",
      });
      return { isSuccess: false, count: 0, message: "Marketplace configuration not found" };
    }

    let totalSynced = 0;

    try {
      if (keywords && String(keywords).trim()) {
        let pageToken = null;
        let pageCount = 0;
        do {
          const res = await searchVendorCatalogItems({
            endPoint: mp.endPoint,
            marketplaceId: mp.marketPlaceId,
            keywords,
            pageSize: 20,
            pageToken,
            accessToken,
            configId: profile.configId,
            profileId: profile.profileId,
          });
          totalSynced += await upsertVendorCatalogItems({
            items: res.items,
            configId: profile.configId,
            profileId: profile.profileId,
            marketplaceId: mp.marketPlaceId,
            vendorId,
          });
          pageToken = res.nextToken;
          pageCount++;
        } while (pageToken && pageCount < maxPages);

        return { isSuccess: true, count: totalSynced };
      }

      const [reportAsins, poResult, invCount] = await Promise.all([
        fetchAsinsFromVendorInventoryReports({ endPoint: mp.endPoint, marketplaceId: mp.marketPlaceId, accessToken }),
        fetchAsinsFromVendorPurchaseOrders({ endPoint: mp.endPoint, accessToken }),
        vendorInventorySchema.countDocuments({ profileId: Number(profile.profileId) }),
      ]);
      const poAsins = poResult?.asins || [];
      const costByAsin = poResult?.costByAsin || new Map();
      const poVariantsByAsin = poResult?.poVariantsByAsin || null;

      // Fallback unit cost from Vendor Inventory (sellableOnHand / netReceived) for ASINs without PO cost
      const invCostDocs = await vendorInventorySchema
        .find({
          profileId: Number(profile.profileId),
          ...(vendorId ? { vendorId } : {}),
        })
        .select('asin inventoryDetails reportDate')
        .sort({ reportDate: -1 })
        .lean();

      for (const invDoc of invCostDocs) {
        if (!invDoc?.asin || costByAsin.has(invDoc.asin)) continue;
        const details = invDoc.inventoryDetails || {};
        const sellCost = Number(details.sellableOnHandInventoryCost?.amount || 0);
        const sellUnits = Number(details.sellableOnHandInventoryUnits || 0);
        const recvCost = Number(details.netReceivedInventoryCost?.amount || 0);
        const recvUnits = Number(details.netReceivedInventoryUnits || 0);

        let unitCost = 0;
        let currency = null;
        if (sellCost > 0 && sellUnits > 0) {
          unitCost = Math.round((sellCost / sellUnits) * 100) / 100;
          currency = details.sellableOnHandInventoryCost?.currencyCode || null;
        } else if (recvCost > 0 && recvUnits > 0) {
          unitCost = Math.round((recvCost / recvUnits) * 100) / 100;
          currency = details.netReceivedInventoryCost?.currencyCode || null;
        }

        if (unitCost > 0) {
          costByAsin.set(invDoc.asin, { amount: unitCost, currency });
        }
      }

      if (invCount === 0) {
        const { cronGenerateVendorInventoryReport } = require("../controllers/inventory.controller");
        cronGenerateVendorInventoryReport({
          profileId: profile.profileId,
          configId: profile.configId,
          recurring: false,
        }).catch(() => { });
      }

      const discoveredSet = new Set([...reportAsins, ...poAsins]);
      const brandSet = new Set();
      const brandCodeSet = new Set();
      const initialItems = [];

      const initialAsins = [...discoveredSet];
      for (let i = 0; i < initialAsins.length; i += MAX_IDENTIFIERS_PER_BATCH) {
        if (i > 0) await sleep(CATALOG_REQUEST_DELAY_MS);
        const batch = initialAsins.slice(i, i + MAX_IDENTIFIERS_PER_BATCH);
        try {
          const res = await searchVendorCatalogItems({
            endPoint: mp.endPoint,
            marketplaceId: mp.marketPlaceId,
            identifiers: batch,
            pageSize: MAX_IDENTIFIERS_PER_BATCH,
            accessToken,
            configId: profile.configId,
            profileId: profile.profileId,
          });
          for (const item of res.items || []) {
            initialItems.push(item);
            const brand = item?.summaries?.[0]?.brand;
            if (brand) brandSet.add(String(brand).trim());
          }
        } catch (batchErr) {
          write_logs({
            message: `[syncVendorProductsForProfile Batch Warn] profile=${profile.profileId} batch=${i}: ${batchErr?.message || batchErr}`,
            log_type: "warn",
          });
          await sleep(2000);
        }
      }

      const allowedBrandSet = await resolveAllowedBrandSet({
        profile,
        vendorAuth,
        vendorId,
        discoveredBrands: brandSet,
      });

      const filteredInitialItems = allowedBrandSet
        ? initialItems.filter((item) => allowedBrandSet.has(String(item?.summaries?.[0]?.brand || "").trim().toLowerCase()))
        : initialItems;

      for (const item of filteredInitialItems) {
        const bCode = item?.vendorDetails?.[0]?.brandCode;
        if (bCode) brandCodeSet.add(String(bCode).trim().toUpperCase());
      }

      totalSynced += await upsertVendorCatalogItems({
        items: filteredInitialItems,
        configId: profile.configId,
        profileId: profile.profileId,
        marketplaceId: mp.marketPlaceId,
        vendorId,
        costByAsin,
        poVariantsByAsin,
      });

      // Expand variation families (parentAsin -> childAsins) to capture sibling variations
      const parentAsinSet = new Set();
      for (const item of filteredInitialItems) {
        for (const rel of item?.relationships?.[0]?.relationships || []) {
          if (rel?.type === "VARIATION" && Array.isArray(rel?.parentAsins)) {
            for (const pAsin of rel.parentAsins) {
              if (pAsin && !discoveredSet.has(pAsin)) parentAsinSet.add(String(pAsin).trim());
            }
          }
        }
      }

      const variationChildAsins = new Set();
      const parentAsins = [...parentAsinSet];
      for (let i = 0; i < parentAsins.length; i += MAX_IDENTIFIERS_PER_BATCH) {
        await sleep(CATALOG_REQUEST_DELAY_MS);
        const batch = parentAsins.slice(i, i + MAX_IDENTIFIERS_PER_BATCH);
        try {
          const res = await searchVendorCatalogItems({
            endPoint: mp.endPoint,
            marketplaceId: mp.marketPlaceId,
            identifiers: batch,
            pageSize: MAX_IDENTIFIERS_PER_BATCH,
            accessToken,
            configId: profile.configId,
            profileId: profile.profileId,
          });
          for (const pItem of res.items || []) {
            for (const rel of pItem?.relationships?.[0]?.relationships || []) {
              if (rel?.type === "VARIATION" && Array.isArray(rel?.childAsins)) {
                for (const cAsin of rel.childAsins) {
                  if (cAsin && !discoveredSet.has(cAsin)) variationChildAsins.add(String(cAsin).trim());
                }
              }
            }
          }
        } catch (varErr) {
          write_logs({
            message: `[syncVendorProductsForProfile ParentVariation Warn] profile=${profile.profileId}: ${varErr?.message || varErr}`,
            log_type: "warn",
          });
        }
      }

      const targetBrands = allowedBrandSet
        ? [...brandSet].filter((b) => allowedBrandSet.has(String(b).trim().toLowerCase()))
        : [...brandSet];

      let extraBrandAsins = [];
      if (targetBrands.length > 0) {
        extraBrandAsins = await fetchAsinsByVendorBrandNames({
          endPoint: mp.endPoint,
          marketplaceId: mp.marketPlaceId,
          accessToken,
          brandNames: targetBrands,
          allowedBrandCodes: [...brandCodeSet],
        });
      }

      const extraAsins = [...new Set([...variationChildAsins, ...extraBrandAsins])].filter(
        (a) => !discoveredSet.has(a)
      );

      for (let i = 0; i < extraAsins.length; i += MAX_IDENTIFIERS_PER_BATCH) {
        if (i > 0) await sleep(CATALOG_REQUEST_DELAY_MS);
        const batch = extraAsins.slice(i, i + MAX_IDENTIFIERS_PER_BATCH);
        try {
          const res = await searchVendorCatalogItems({
            endPoint: mp.endPoint,
            marketplaceId: mp.marketPlaceId,
            identifiers: batch,
            pageSize: MAX_IDENTIFIERS_PER_BATCH,
            accessToken,
            configId: profile.configId,
            profileId: profile.profileId,
          });
          const itemsToUpsert = allowedBrandSet
            ? (res.items || []).filter((item) =>
              allowedBrandSet.has(String(item?.summaries?.[0]?.brand || "").trim().toLowerCase())
            )
            : (res.items || []);
          totalSynced += await upsertVendorCatalogItems({
            items: itemsToUpsert,
            configId: profile.configId,
            profileId: profile.profileId,
            marketplaceId: mp.marketPlaceId,
            vendorId,
            costByAsin,
            poVariantsByAsin,
          });
        } catch (batchErr) {
          write_logs({
            message: `[syncVendorProductsForProfile ExtraBatch Warn] profile=${profile.profileId} batch=${i}: ${batchErr?.message || batchErr}`,
            log_type: "warn",
          });
          await sleep(2000);
        }
      }

      write_logs({
        message: `[syncVendorProductsForProfile] profile=${profile.profileId} reports=${reportAsins.length} po=${poAsins.length} brands=${targetBrands.join(",")} totalSynced=${totalSynced}`,
        log_type: "info",
      });

      return { isSuccess: true, count: totalSynced };
    } catch (error) {
      write_logs({
        message: `[syncVendorProductsForProfile Error] profile=${profile.profileId}: ${error?.message || error}`,
        log_type: "error",
      });
      return { isSuccess: false, count: totalSynced, message: error?.message || "Vendor catalog sync failed" };
    }
  })();

  if (!keywords) {
    inFlightSyncs.set(syncKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (!keywords) {
      inFlightSyncs.delete(syncKey);
    }
  }
}

module.exports = {
  VENDOR_INCLUDED_DATA,
  mapVendorItemToProductDoc,
  fetchVendorCatalogItemByAsin,
  searchVendorCatalogItems,
  syncVendorProductsForProfile,
  isVendorSyncInFlight,
};
