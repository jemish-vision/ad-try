const axios = require("axios");
const moment = require("moment-timezone");
const { retryWithBackoff } = require("../helper/retryHelper");
const { getVendorAccessToken } = require("../helper/common");
const {
  normalizeVendorOrder,
} = require("../helper/vendorDataValidation.helper");
const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const orderDetailsModel = require("../models/orderDetails.model");
const orderSchema = require("../models/order.model");
const productListingSchema = require("../models/productListing.model");
const { stageVendorImport } = require("./vendorImportStaging.service");
const { processStagedReportBatches } = require("./reportBatchWriter.service");
const { getRunManifest, RUN_STATUS } = require("./reportStaging.service");
const { write_logs } = require("../../winston/orders/logger");

const inFlightOrderSyncs = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isVendorOrderSyncInFlight(configId, profileId) {
  const key = `${String(configId)}_${Number(profileId)}`;
  return inFlightOrderSyncs.has(key);
}

/**
 * Split a date range into chunks of at most maxDays (default 7 days).
 * Amazon Vendor Orders API v1 mandates: createdBefore - createdAfter <= 7 days.
 */
function chunkDateRange(startDate, endDate, maxDays = 7) {
  const chunks = [];
  let currStart = moment(startDate);
  const finalEnd = moment(endDate);

  if (currStart.isAfter(finalEnd)) {
    return chunks;
  }

  while (currStart.isBefore(finalEnd)) {
    const currEnd = moment.min(moment(currStart).add(maxDays, "days"), finalEnd);
    chunks.push({
      start: currStart.toISOString(),
      end: currEnd.toISOString(),
    });
    currStart = moment(currEnd).add(1, "millisecond");
  }

  return chunks;
}

/**
 * Sync Purchase Orders for an Amazon Vendor profile using Vendor Orders API v1.
 * Fetches:
 * - GET /vendor/orders/v1/purchaseOrders?createdAfter={}&createdBefore={}&limit=100&includeDetails=true
 * - Automatically chunks date range into 7-day windows
 * - Maps PO status, items, net cost, list price, and logistics windows into orderDetailsModel & orderSchema
 * - Enforces strict brand & vendor code multi-profile isolation
 */
async function syncVendorOrdersForProfile({
  profile,
  fromDate = null,
  toDate = null,
  days = 180,
  maxPagesPerChunk = 20,
}) {
  if (!profile?.configId || !profile?.profileId) {
    return { isSuccess: false, count: 0, message: "Invalid profile" };
  }
  if (!Number.isInteger(maxPagesPerChunk) || maxPagesPerChunk < 1) {
    return { isSuccess: false, count: 0, message: "maxPagesPerChunk must be a positive integer" };
  }
  if (
    (fromDate && !moment(fromDate).isValid()) ||
    (toDate && !moment(toDate).isValid())
  ) {
    return { isSuccess: false, count: 0, message: "Invalid Vendor Purchase Order date range" };
  }
  if (fromDate && toDate && moment(fromDate).isAfter(moment(toDate))) {
    return {
      isSuccess: false,
      count: 0,
      message: "Vendor Purchase Order start date must not be after end date",
    };
  }
  if (!fromDate && (!Number.isInteger(days) || days < 1)) {
    return { isSuccess: false, count: 0, message: "days must be a positive integer" };
  }

  const syncKey = `${String(profile.configId)}_${Number(profile.profileId)}`;
  if (inFlightOrderSyncs.has(syncKey)) {
    return inFlightOrderSyncs.get(syncKey);
  }

  const runPromise = (async () => {
    try {
      await processStagedReportBatches(["vendorPurchaseOrders"]);
      const vendorAuth = await getVendorAccessToken(profile.configId, profile.profileId);
      const accessToken = vendorAuth?.vendorAccessToken || vendorAuth?.spAccessToken;
      const vendorId = vendorAuth?.vendorId || null;

      if (!accessToken) {
        write_logs({
          message: `[syncVendorOrdersForProfile] Vendor access token missing for profile=${profile.profileId}`,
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

      if (!mp?.endPoint) {
        write_logs({
          message: `[syncVendorOrdersForProfile] Marketplace config missing for profile=${profile.profileId}`,
          log_type: "warn",
        });
        return { isSuccess: false, count: 0, message: "Marketplace configuration not found" };
      }

      const activeVendorCfg = await vendorConfigSchema
        .findOne({
          configId: profile.configId,
          profileId: Number(profile.profileId),
          isActive: true,
        })
        .sort({ updatedAt: -1 })
        .lean();

      // Resolve allowed brand set for multi-profile brand isolation
      const allowedBrandList = [
        ...(Array.isArray(profile?.allowedBrands) ? profile.allowedBrands : []),
        ...(Array.isArray(activeVendorCfg?.allowedBrands) ? activeVendorCfg.allowedBrands : []),
      ]
        .map((b) => String(b || "").trim().toLowerCase())
        .filter(Boolean);

      const allowedBrandSet = allowedBrandList.length > 0 ? new Set(allowedBrandList) : null;

      const currentVendorId = vendorId || activeVendorCfg?.vendorId || null;

      // Resolve allowed brand set (explicit or auto-inferred if vendorId is shared across profiles)
      let effectiveAllowedBrandSet = allowedBrandSet;
      let asinBrandMap = null;

      if (!effectiveAllowedBrandSet && currentVendorId) {
        const sharedCount = await vendorConfigSchema.countDocuments({ vendorId: currentVendorId, isActive: true });
        if (sharedCount > 1 && profile?.name) {
          const normalizedProfileName = String(profile.name)
            .replace(/\b(ams|in|us|uk|eu|retail|vendor)\b/gi, "")
            .replace(/[-_]+/g, " ")
            .trim()
            .toLowerCase();
          if (normalizedProfileName) {
            const profileBrands = await productListingSchema.distinct("brandName", {
              configId: profile.configId,
              profileId: Number(profile.profileId),
              accountType: "VENDOR",
              vendorId: currentVendorId,
            });
            const matched = profileBrands.filter((b) => {
              const nb = String(b || "").trim().toLowerCase();
              return nb && (normalizedProfileName.includes(nb) || nb.includes(normalizedProfileName));
            });
            if (matched.length > 0) {
              effectiveAllowedBrandSet = new Set(matched.map((b) => String(b).trim().toLowerCase()));
            }
          }
        }
      }

      if (effectiveAllowedBrandSet) {
        const brandDocs = await productListingSchema
          .find({
            configId: profile.configId,
            profileId: Number(profile.profileId),
            accountType: "VENDOR",
            ...(currentVendorId ? { vendorId: currentVendorId } : {}),
          })
          .select("asin brandName")
          .lean();
        asinBrandMap = new Map();
        for (const doc of brandDocs) {
          if (doc?.asin && doc?.brandName) {
            asinBrandMap.set(
              String(doc.asin).trim().toUpperCase(),
              String(doc.brandName).trim().toLowerCase()
            );
          }
        }
      }

      // Determine date range:
      // If no explicit fromDate, check the newest order in DB for this vendorId to sync incrementally, or default to 180 days.
      let rangeStart;
      let rangeEnd = toDate ? moment(toDate).endOf("day") : moment();

      if (fromDate) {
        rangeStart = moment(fromDate).startOf("day");
      } else {
        const latestOrder = await orderDetailsModel
          .findOne({
            configId: profile.configId,
            profileId: Number(profile.profileId),
            accountType: "VENDOR",
            ...(currentVendorId ? { vendorId: currentVendorId } : {}),
          })
          .sort({ orderCreatedTime: -1 })
          .select("orderCreatedTime")
          .lean();

        if (latestOrder?.orderCreatedTime) {
          // Sync incrementally from latest minus 3 days to catch amendments/state updates
          rangeStart = moment(latestOrder.orderCreatedTime).subtract(3, "days");
        } else {
          rangeStart = moment().subtract(days, "days").startOf("day");
        }
      }

      // Max historical availability from Amazon Vendor Orders API is 180 days (6 months)
      const earliestAllowed = moment().subtract(185, "days");
      if (rangeStart.isBefore(earliestAllowed)) {
        rangeStart = earliestAllowed;
      }
      if (!rangeStart.isValid() || !rangeEnd.isValid() || rangeStart.isAfter(rangeEnd)) {
        return {
          isSuccess: false,
          count: 0,
          message: "Vendor Purchase Order date range is outside the available history.",
        };
      }

      const chunks = chunkDateRange(rangeStart, rangeEnd, 7);
      write_logs({
        message: `[syncVendorOrdersForProfile] profile=${profile.profileId} range=${rangeStart.format("YYYY-MM-DD")} to ${rangeEnd.format("YYYY-MM-DD")} (${chunks.length} chunks)`,
        log_type: "info",
      });

      const headers = { "x-amz-access-token": accessToken };
      let totalSynced = 0;
      const orderOperationsByPo = new Map();

      for (const chunk of chunks) {
        let nextToken = null;
        let page = 0;

        do {
          page++;
          const params = new URLSearchParams({
            limit: "100",
            createdAfter: chunk.start,
            createdBefore: chunk.end,
            includeDetails: "true",
            sortOrder: "DESC",
          });

          if (nextToken) {
            params.set("nextToken", nextToken);
          }

          let resp = null;
          try {
            resp = await retryWithBackoff(() =>
              axios.get(`${mp.endPoint}/vendor/orders/v1/purchaseOrders?${params.toString()}`, {
                headers,
                timeout: 30000,
              })
            );
          } catch (reqErr) {
            write_logs({
              message: `[syncVendorOrdersForProfile Warn] profile=${profile.profileId} chunk=${chunk.start}: ${reqErr?.message || reqErr}`,
              log_type: "error",
            });
            throw new Error(
              `Vendor Orders API request failed for profile=${profile.profileId}: ${reqErr?.message || reqErr}`
            );
          }

          const payload = resp?.data?.payload;
          if (!payload || !Array.isArray(payload.orders)) {
            throw new Error(
              `Vendor Orders API returned an invalid orders payload for profile=${profile.profileId}`
            );
          }
          const rawOrders = payload.orders;
          const pageToken = payload.pagination?.nextToken;
          if (pageToken !== undefined && pageToken !== null && typeof pageToken !== "string") {
            throw new Error(
              `Vendor Orders API returned an invalid pagination token for profile=${profile.profileId}`
            );
          }
          nextToken = pageToken || null;

          for (let orderIndex = 0; orderIndex < rawOrders.length; orderIndex++) {
            const po = rawOrders[orderIndex];
            const normalizedOrder = normalizeVendorOrder(po, totalSynced + orderIndex);
            const poNumber = normalizedOrder.purchaseOrderNumber;
            const orderDetails = po?.orderDetails || {};
            const items = normalizedOrder.items;

            // Multi-profile brand isolation: if allowedBrandSet is active and PO items resolve to known brands,
            // skip POs that belong exclusively to other brands.
            if (effectiveAllowedBrandSet && asinBrandMap && asinBrandMap.size > 0 && items.length > 0) {
              const resolvedBrands = items
                .map((item) => asinBrandMap.get(item.asin))
                .filter(Boolean);
              if (resolvedBrands.length > 0 && !resolvedBrands.some((b) => effectiveAllowedBrandSet.has(b))) {
                continue;
              }
            }
            const sellingParty = orderDetails.sellingParty || {};
            const shipToParty = orderDetails.shipToParty || {};
            const billToParty = orderDetails.billToParty || {};
            const shipWindow = orderDetails.shipWindow || {};
            const deliveryWindow = orderDetails.deliveryWindow || {};

            // Calculate totals
            let totalQty = 0;
            let totalAmount = 0;
            const currencyCode = normalizedOrder.currencyCode;

            const mappedItems = items.map((item) => {
              const sourceItem = item.source;
              const unitCost = item.unitCost;
              const listPrice = item.listPrice;
              const orderedUnits = item.orderedUnits;
              const itemTotal = unitCost * orderedUnits;
              if (!Number.isFinite(itemTotal)) {
                throw new Error(
                  `Vendor Purchase Order ${poNumber} has an invalid line total for item ${item.sequence}`
                );
              }

              totalQty += orderedUnits;
              totalAmount += itemTotal;

              return {
                orderItemId: item.sequence,
                quantityOrdered: orderedUnits,
                product: {
                  asin: item.asin,
                  sellerSku: item.sku,
                  title: sourceItem.title || item.asin || item.sku,
                  price: unitCost,
                },
                proceeds: {
                  proceedsTotal: Math.round(itemTotal * 100) / 100,
                  breakdowns: [
                    {
                      subTotalType: "Principal",
                      subTotalAmount: Math.round(itemTotal * 100) / 100,
                    },
                  ],
                },
                price: {
                  itemPrice: Math.round(itemTotal * 100) / 100,
                  unitPrice: unitCost,
                  listPrice,
                },
                netCost: {
                  ...sourceItem.netCost,
                  amount: String(unitCost),
                  currencyCode: item.currencyCode,
                },
                listPrice: sourceItem.listPrice
                  ? {
                      ...sourceItem.listPrice,
                      amount: String(listPrice),
                      currencyCode: item.listPriceCurrencyCode,
                    }
                  : undefined,
                orderedQuantityDetails: {
                  ...sourceItem.orderedQuantity,
                  amount: orderedUnits,
                },
                acknowledgementStatusDetails: sourceItem.acknowledgementStatusDetails,
              };
            });
            if (!Number.isFinite(totalQty) || !Number.isFinite(totalAmount)) {
              throw new Error(`Vendor Purchase Order ${poNumber} has invalid totals`);
            }

            // Map PO State: New, Acknowledged, Closed
            const poState = String(po.purchaseOrderState || "Closed").toUpperCase();
            let normalizedStatus = "SHIPPED";
            if (poState === "NEW") normalizedStatus = "UNSHIPPED";
            else if (poState === "ACKNOWLEDGED") normalizedStatus = "PARTIALLY_SHIPPED";
            else if (poState === "CLOSED") normalizedStatus = "SHIPPED";
            else normalizedStatus = poState;

            const poDate = normalizedOrder.purchaseOrderDate;
            const poChangedDate = normalizedOrder.purchaseOrderChangedDate;

            const sellingCode = sellingParty?.partyId ? String(sellingParty.partyId).trim() : "";
            const shipToCode = shipToParty?.partyId ? String(shipToParty.partyId).trim() : "";

            // 1. Prepare Upsert for orderDetailsModel (used by Orders UI page & Drawer)
            const orderDetailsOperation = {
              updateOne: {
                filter: {
                  configId: profile.configId,
                  profileId: Number(profile.profileId),
                  orderId: poNumber,
                  ...(currentVendorId ? { vendorId: currentVendorId } : {}),
                },
                update: {
                  $set: {
                    configId: profile.configId,
                    profileId: Number(profile.profileId),
                    marketplaceId: mp.marketPlaceId || profile.marketplaceStringId || "A21TJRUUN4KGV",
                    orderId: poNumber,
                    orderStatus: normalizedStatus,
                    purchaseOrderState: po.purchaseOrderState || "Closed",
                    purchaseOrderNumber: poNumber,
                    accountType: "VENDOR",
                    vendorId: vendorId || activeVendorCfg?.vendorId || null,
                    orderCreatedTime: poDate,
                    orderLastUpdatedTime: poChangedDate,
                    totalQuantity: totalQty,
                    totalAmount: Math.round(totalAmount * 100) / 100,
                    currencyCode,
                    salesChannel: {
                      channelName: "Amazon Vendor Central",
                      marketplaceName: mp.name || "Amazon.in",
                    },
                    buyer: {
                      buyerName: "Amazon Retail",
                      buyerEmail: "vendor-central@amazon.com",
                    },
                    recipient: {
                      deliveryAddress: {
                        name: shipToCode || "Amazon Fulfillment Center",
                        companyName: shipToCode ? `Amazon FC (${shipToCode})` : "Amazon Fulfillment Center",
                        city: shipToParty?.address?.city || "",
                        stateOrRegion: shipToParty?.address?.stateOrRegion || "",
                        postalCode: shipToParty?.address?.postalCode || "",
                        countryCode: shipToParty?.address?.countryCode || profile.countryCode || "IN",
                      },
                    },
                    fulfillment: {
                      fulfilledBy: "VENDOR_PO",
                      fulfillmentServiceLevel: shipToCode ? `FC: ${shipToCode}` : "Amazon Logistics",
                    },
                    paymentMethod: "Vendor Direct Payment",
                    sellingParty,
                    shipToParty,
                    billToParty,
                    shipWindow,
                    deliveryWindow,
                    orderItems: mappedItems,
                    vendorDetails: {
                      purchaseOrderNumber: poNumber,
                      purchaseOrderState: po.purchaseOrderState,
                      purchaseOrderDate: poDate,
                      purchaseOrderChangedDate: poChangedDate,
                      sellingParty,
                      shipToParty,
                      billToParty,
                      shipWindow,
                      deliveryWindow,
                    },
                  },
                },
                upsert: true,
              },
            };

            // 2. Prepare Upsert for orderSchema (used for review requests, reports, metrics)
            const firstItem = mappedItems[0] || {};
            const orderOperation = {
              updateOne: {
                filter: {
                  configId: profile.configId,
                  profileId: Number(profile.profileId),
                  amazonOrderId: poNumber,
                  ...(currentVendorId ? { vendorId: currentVendorId } : {}),
                },
                update: {
                  $set: {
                    configId: profile.configId,
                    profileId: Number(profile.profileId),
                    marketplaceId: mp.marketPlaceId || profile.marketplaceStringId || "A21TJRUUN4KGV",
                    amazonOrderId: poNumber,
                    purchaseDate: poDate,
                    orderStatus: normalizedStatus,
                    productName: firstItem.product?.title || poNumber,
                    asin: firstItem.product?.asin || "",
                    sellerSKU: firstItem.product?.sellerSku || "",
                    quantityOrdered: String(totalQty),
                    itemPrice: Math.round(totalAmount * 100) / 100,
                    deliveryDate: deliveryWindow?.endDate ? new Date(deliveryWindow.endDate) : null,
                    accountType: "VENDOR",
                    vendorId: vendorId || activeVendorCfg?.vendorId || null,
                    purchaseOrderNumber: poNumber,
                    purchaseOrderState: po.purchaseOrderState || "Closed",
                    purchaseOrderChangedDate: poChangedDate,
                    sellingParty,
                    shipToParty,
                    billToParty,
                    shipWindow,
                    deliveryWindow,
                    vendorOrderItems: mappedItems,
                  },
                },
                upsert: true,
              },
            };

            const existing = orderOperationsByPo.get(poNumber);
            if (!existing) {
              totalSynced++;
            }
            if (!existing || poChangedDate >= existing.changedDate) {
              orderOperationsByPo.set(poNumber, {
                changedDate: poChangedDate,
                orderDetailsOperation,
                orderOperation,
              });
            }
          }

          await sleep(400); // 400ms pause between pages to respect Amazon rate limits
        } while (nextToken && page < maxPagesPerChunk);
        if (nextToken) {
          throw new Error(
            `Vendor Orders pagination exceeded maxPagesPerChunk=${maxPagesPerChunk} for profile=${profile.profileId}`
          );
        }
      }

      const vendorRows = [...orderOperationsByPo.entries()].map(
        ([purchaseOrderNumber, operation]) => ({
          configId: String(profile.configId),
          profileId: Number(profile.profileId),
          vendorId: String(currentVendorId || vendorId || activeVendorCfg?.vendorId || ""),
          purchaseOrderNumber,
          details: operation.orderDetailsOperation.updateOne.update.$set,
          order: operation.orderOperation.updateOne.update.$set,
        })
      );
      if (vendorRows.length > 0) {
        const staged = await stageVendorImport({
          entity: "vendorPurchaseOrders",
          configId: profile.configId,
          profileId: Number(profile.profileId),
          vendorId: currentVendorId || vendorId || activeVendorCfg?.vendorId,
          startDate: rangeStart.toISOString(),
          endDate: rangeEnd.toISOString(),
          rows: vendorRows,
          expectedVendorMetrics: {
            totalAmount: vendorRows.reduce((total, row) => total + Number(row.details.totalAmount || 0), 0),
            totalQuantity: vendorRows.reduce((total, row) => total + Number(row.details.totalQuantity || 0), 0),
          },
        });
        await processStagedReportBatches(["vendorPurchaseOrders"]);
        const manifest = await getRunManifest(staged.importRunId);
        if (manifest?.status !== RUN_STATUS.COMPLETED) {
          throw new Error(
            manifest?.lastError ||
            `Vendor Purchase Order import ${staged.importRunId} remains staged for retry.`
          );
        }
      }

      write_logs({
        message: `[syncVendorOrdersForProfile] Complete: profile=${profile.profileId} totalSynced=${totalSynced}`,
        log_type: "info",
      });

      return { isSuccess: true, count: totalSynced };
    } catch (error) {
      write_logs({
        message: `[syncVendorOrdersForProfile Error] profile=${profile.profileId}: ${error?.message || error}`,
        log_type: "error",
      });
      return { isSuccess: false, count: 0, message: error?.message || "Vendor orders sync failed" };
    }
  })();

  inFlightOrderSyncs.set(syncKey, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlightOrderSyncs.delete(syncKey);
  }
}

module.exports = {
  syncVendorOrdersForProfile,
  isVendorOrderSyncInFlight,
  chunkDateRange,
};
