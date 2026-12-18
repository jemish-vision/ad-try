const { runHistoricalSellerReport, aggregateSellerReportStatus, saveHistoricalSellerHistory, sellerReportStreamHandler } = require("../services/historicalSellerReport.service");
const { withDownloadedReportFile } = require("../helper/reportFile.helper");

const mongoose = require("mongoose");
const moment = require("moment-timezone");
const { retryWithBackoff } = require("../helper/retryHelper");
const axios = require("axios");
const { getCacheWithLog, setCacheWithLog } = require("../services/redis.service");
const {
    getVendorSalesDashboard,
    getVendorSalesTrendGraph,
    getVendorTopProductsGrid,
    getVendorProductDecisionMatrix,
    getVendorDashboardInsights,
} = require("../services/vendorDashboard.service");

const pLimit = require("p-limit").default;
const limit = pLimit(Number(process.env.PROCESS_LIMIT));
const fs = require("fs");
const { chain } = require("stream-chain");
const { parser } = require("stream-json");
const { pick } = require("stream-json/filters/Pick");
const { streamArray } = require("stream-json/streamers/StreamArray");

const campaignSchema = require("../models/campaign.model");
const sbCampaignSchema = require("../models/sbCampaign.model");
const sdCampaignSchema = require("../models/sdCampaign.model");

const inventorySchema = require("../models/inventory.model");
const vendorInventorySchema = require("../models/vendorInventory.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const productListingSchema = require("../models/productListing.model");
const productAdsSchema = require("../models/productAds.model");
const businessProductSalesSchema = require("../models/businessProductSales.model");
const dailyOrderSalesSchema = require("../models/dailyOrderSales.model");
const inventoryAgingConfigSchema = require("../models/inventoryAgingConfig.model");
const adNotificationSchema = require("../models/adNotification.model");
const globalInventorySettingSchema = require("../models/globalInventorySetting.model");
const asinInventorySettingSchema = require("../models/asinInventorySetting.model");
const warehousePlanningSettingSchema = require("../models/warehousePlanningSetting.model");
const fcInventoryLedgerSchema = require("../models/fcInventoryLedger.model");
const fulfillmentCenterMasterSchema = require("../models/fulfillmentCenterMaster.model");
const fulfillmentCenterSchema = require("../models/fulfillmentCenter.model");
const profilesSchema = require("../models/profiles.model");

const { sendEmailHelper } = require("../helper/emailHelper");
const { logAudit } = require("../helpers/auditHelper");
const { sendNotificationToUser } = require("../helper/sendNotification");

const reportsSchema = require("../models/report.model");

const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const cronJobHistorySchema = require("../models/cronJobHistory.model");
const { reportRequestFailureReason, syncNotCompletedReason } = require("../helpers/cronHistoryError.helper");
const { settleTerminalReportStatus, SETTLED_REPORT_STATUSES } = require("../helpers/spReportStatus.helper");

const {
    getSPAccessToken,
    getVendorAccessToken,
    buildFieldFilter,
    getActivePlanProfiles,
    parallelBulkWrite,
    downloadFile,
    safeJSON,
    getDatesBetween,
    getAllowedSyncProfiles
} = require("../helper/common");

const { cron_logs } = require("../../winston/cronAutomation/logger");
const { write_logs } = require("../../winston/inventory/logger");
const amazonAxios = require("../helper/amazonAxios");
const AD_TYPE_COLLECTIONS = require("../helper/adTypeCollections");
const { distinctCampaignIdsForAdType, productAdsLookupStages, adsModelsForAdType, aggregateCampaignsAcrossAdTypes } = require("../helper/dashboardAdType");
const { mergeNumericById } = require("../helper/dashboardMerge");
const { buildInventoryForecastAlertEmail } = require("../../emailTemplate/buildInventoryForecastAlertEmail");
const { sanitizeQueryObject } = require("../helper/sanitizeQuery");

exports.cronGenerateInvetoryReport = async (customParam1 = null, customParam2 = null) => {
    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronGenerateInvetoryReport`,
        log_type: "info",
    });

    try {

        let pastSyncObj = null;
        let cronjobid = null;
        let recurring = true;

        if (customParam1 && typeof customParam1 === "object") {
            pastSyncObj = customParam1;
            cronjobid = pastSyncObj.cronjobid;
            recurring = pastSyncObj.recurring ?? true;
        }

        const targetProfileId = pastSyncObj?.profileId;
        const targetConfigId = pastSyncObj?.configId;

        let profiles = await getActivePlanProfiles(targetProfileId || "ALL", "sp", targetConfigId);
        const allowedProfiles = await getAllowedSyncProfiles("SELLER_CATALOG", "seller", recurring);
        profiles = profiles.filter(p =>
            allowedProfiles.some(item => item.profileId === Number(p.profileId) && item.configId === String(p.configId))
        );

        if (!profiles || profiles.length === 0) {
            if (cronjobid) {
                await cronJobHistorySchema.findByIdAndUpdate(
                    cronjobid,
                    { status: "FAILED", error: syncNotCompletedReason("SELLER_CATALOG", "seller") },
                    { new: true }
                );
            }
            return cron_logs({
                message: `Cron Sync Inventory stopped: No active profiles found with matching permissions for configId: ${targetConfigId || 'any'}, profileId: ${targetProfileId || 'any'}.`,
                log_type: "warn"
            });
        }

        const promises = profiles.map(profile => limit(async () => {
            if (global.updateTaskProgress) global.updateTaskProgress("Sync Inventory");
            const checkSPConfig = await getSPAccessToken(profile.configId, profile.profileId);

            if (!checkSPConfig) {
                if (!recurring && cronjobid) await saveHistoricalSellerHistory(cronJobHistorySchema, cronjobid, ["ERROR"]);
                return cron_logs({
                    message: `Account disconnected ${profile.profileId}`,
                    log_type: "info",
                });
            }

            const now = moment().tz(profile.timezone);
            const currentDate = now.format("YYYY-MM-DD");

            let cronData;
            if (recurring) {
                cronData = await cronJobHistorySchema.findOneAndUpdate(
                    {
                        configId: profile.configId,
                        profileId: profile.profileId,
                        cronName: "Sync Inventory",
                        historyDate: currentDate
                    },
                    { $set: { status: "PENDING" } },
                    { upsert: true, new: true }
                ).lean();
            }

            await syncFBAInventory(profile, checkSPConfig);

            await syncFBMInventory(profile, checkSPConfig);

            if (recurring && cronData?._id) {
                await cronJobHistorySchema.findByIdAndUpdate(
                    cronData._id,
                    { status: "COMPLETED" }
                );
            } else if (!recurring && cronjobid) {
                await cronJobHistorySchema.findByIdAndUpdate(
                    cronjobid,
                    { status: "COMPLETED" },
                    { new: true },
                );
            }

        }));

        await Promise.all(promises);

        // Also trigger vendor inventory sync
        await exports.cronGenerateVendorInventoryReport(customParam1, customParam2).catch(e => {
            cron_logs({ message: `Vendor inventory sync in main cron error: ${e?.message || e}`, log_type: "error" });
        });

        return cron_logs({
            message: "Inventory sync completed.",
            log_type: "info",
        });
    } catch (error) {
        if (customParam1?.cronjobid && !customParam1?.recurring) await saveHistoricalSellerHistory(cronJobHistorySchema, customParam1.cronjobid, ["ERROR"]);
        return cron_logs({
            message: `Inventory cron err: ${error}`,
            log_type: "error",
        });
    }
};

const syncFBAInventory = async (profile, checkSPConfig) => {
    let nextToken = null;
    let page = 1;
    let bulkOps = [];

    const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();
    do {

        const reqOption = {
            method: "GET",
            url: `${marketPlaceConfig.endPoint}/fba/inventory/v1/summaries?marketplaceIds=${profile.marketplaceStringId}&granularityType=Marketplace&details=true&granularityId=${profile.marketplaceStringId}&nextToken=${nextToken ?? ""}`,
            headers: {
                "x-amz-access-token": `${checkSPConfig.spAccessToken}`,
                "Content-Type": "application/json",
            },
            meta: { configId: profile?.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
        };

        const response = await retryWithBackoff(() => amazonAxios(reqOption));

        const items = response?.data?.payload?.inventorySummaries || [];

        for (const item of items) {
            const currentStock = item.inventoryDetails?.fulfillableQuantity || 0;
            const inboundStock = item.inventoryDetails?.inboundWorkingQuantity + item.inventoryDetails?.inboundShippedQuantity + item.inventoryDetails?.inboundReceivingQuantity || 0;
            const reservedStock = item.inventoryDetails?.reservedQuantity?.totalReservedQuantity || 0;

            bulkOps.push({
                updateOne: {
                    filter: {
                        profileId: profile.profileId,
                        sellerId: checkSPConfig?.sellerId,
                        sku: item.sellerSku,
                        fulfillmentType: "FBA",
                    },
                    update: {
                        $set: {
                            configId: profile.configId,
                            asin: item.asin,
                            name: item.productName || "",
                            fulfillmentType: "FBA",
                            currentStock,
                            inboundStock,
                            reservedStock,
                            totalStock: currentStock + inboundStock - reservedStock,
                        }
                    },
                    upsert: true
                }
            });
        }

        if (bulkOps.length) {
            cron_logs({
                message: `FBA Profile: ${profile.name}, Page: ${page++}, Inventory Count: ${bulkOps?.length}`,
            });
            await parallelBulkWrite(inventorySchema, bulkOps);
            bulkOps = [];
        }

        nextToken = response?.data?.pagination?.nextToken;
    } while (nextToken);

    if (bulkOps.length) {
        await parallelBulkWrite(inventorySchema, bulkOps);
    }
};

const syncFBMInventory = async (profile, checkSPConfig) => {
    let nextToken = null;
    let page = 1;
    let bulkOps = [];

    const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();

    do {

        const reqOption = {
            method: "GET",
            url: `${marketPlaceConfig.endPoint}/listings/2021-08-01/items/${checkSPConfig.sellerId}?marketplaceIds=${profile.marketplaceStringId}&includedData=summaries,fulfillmentAvailability&pageToken=${nextToken ? encodeURIComponent(nextToken) : ""}`,
            headers: {
                "x-amz-access-token": checkSPConfig.spAccessToken,
                "Content-Type": "application/json"
            },
            meta: { configId: profile?.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
        };

        const response = await retryWithBackoff(() => amazonAxios(reqOption));

        const items = response?.data?.items || [];

        for (const item of items) {
            const summary = item?.summaries?.[0];
            const fulfillment = item?.fulfillmentAvailability?.[0];

            const qty = fulfillment?.quantity || 0;

            if (fulfillment?.quantity) {
                bulkOps.push({
                    updateOne: {
                        filter: {
                            profileId: profile.profileId,
                            sellerId: checkSPConfig.sellerId,
                            sku: item.sku,
                            fulfillmentType: "FBM",
                        },
                        update: {
                            $set: {
                                configId: profile.configId,
                                marketplaceId: profile.marketplaceStringId,
                                asin: summary?.asin,
                                name: summary?.itemName || "",
                                fulfillmentType: "FBM",
                                currentStock: qty,
                                reservedStock: 0,
                                inboundStock: 0,
                                totalStock: qty,
                            }
                        },
                        upsert: true
                    }
                });
            }
        }

        if (bulkOps.length) {
            cron_logs({
                message: `FBM Profile: ${profile.name}, Page: ${page++}, Count: ${bulkOps.length}`
            });
            await parallelBulkWrite(inventorySchema, bulkOps);
            bulkOps = [];
        }

        nextToken = response?.data?.pagination?.nextToken;

    } while (nextToken);
    if (bulkOps.length) {
        await parallelBulkWrite(inventorySchema, bulkOps);
    }
};

/* ════════════════════════════════════════════════════════════════════════════
   VENDOR INVENTORY SYNC (SEPARATE VENDOR INVENTORY TABLE + UNIFIED INVENTORY)
════════════════════════════════════════════════════════════════════════════ */

const inFlightVendorInventorySyncs = new Map();

function isVendorInventorySyncInFlight(configId, profileId, vendorId = "", reportPeriod = "DAY", reportDate = "") {
    if (reportPeriod === "DAY" && !reportDate) {
        const prefix = `${String(configId)}_${Number(profileId)}_${String(vendorId || "")}_DAY_`;
        for (const k of inFlightVendorInventorySyncs.keys()) {
            if (k.startsWith(prefix)) return true;
        }
        return false;
    }
    return inFlightVendorInventorySyncs.has(`${String(configId)}_${Number(profileId)}_${String(vendorId || "")}_${reportPeriod}_${reportDate}`);
}

function resolveVendorPeriodWindow(reportPeriod = "DAY", periodDate = null, timezone = "America/Los_Angeles") {
    const tz = timezone || "America/Los_Angeles";
    const period = ["DAY", "WEEK", "MONTH", "YEAR"].includes(String(reportPeriod || "").toUpperCase())
        ? String(reportPeriod).toUpperCase()
        : "DAY";

    let startMoment;
    let endMoment;

    if (period === "WEEK") {
        const base = periodDate
            ? moment.utc(periodDate, "YYYY-MM-DD")
            : moment.utc().subtract(1, "week");
        startMoment = base.clone().startOf("week"); // Sunday 00:00:00Z
        endMoment = base.clone().endOf("week");     // Saturday 23:59:59Z
    } else if (period === "MONTH") {
        const base = periodDate
            ? moment.utc(periodDate, "YYYY-MM-DD")
            : moment.utc().subtract(1, "month");
        startMoment = base.clone().startOf("month");
        endMoment = base.clone().endOf("month");
    } else if (period === "YEAR") {
        const base = periodDate
            ? moment.utc(periodDate, "YYYY-MM-DD")
            : moment.utc();
        startMoment = base.clone().startOf("year");
        const maxEnd = moment.utc().subtract(2, "days").endOf("day");
        endMoment = moment.min(base.clone().endOf("year"), maxEnd);
    } else {
        const base = periodDate
            ? moment.tz(periodDate, "YYYY-MM-DD", tz)
            : moment().tz(tz).subtract(2, "days");
        startMoment = base.clone().startOf("day");
        endMoment = base.clone().endOf("day");
    }

    return {
        reportPeriod: period,
        date: startMoment.format("YYYY-MM-DD"),
        endDate: endMoment.format("YYYY-MM-DD"),
        dataStartTime: startMoment.toISOString(),
        dataEndTime: endMoment.toISOString(),
        targetDateMoment: startMoment,
    };
}

async function resolveVendorInventoryContext(configId, profileId) {
    if (!profileId) return { isVendor: false, profile: null, activeVendorCfg: null, vendorId: null, allowedAsins: null };
    const configObjectId = configId && mongoose.Types.ObjectId.isValid(configId)
        ? new mongoose.Types.ObjectId(configId)
        : configId;

    const profile = await profilesSchema.findOne({
        ...(configObjectId ? { configId: configObjectId } : {}),
        profileId: Number(profileId),
        isActive: true,
    }).lean();

    const isVendor = (profile?.type || "").toLowerCase() === "vendor";
    if (!isVendor) {
        return { isVendor: false, profile, activeVendorCfg: null, vendorId: null, allowedAsins: null };
    }

    const activeVendorCfg = await vendorConfigSchema.findOne({
        ...(configObjectId ? { configId: configObjectId } : {}),
        profileId: Number(profileId),
        isActive: true,
    }).sort({ updatedAt: -1 }).lean();

    const vendorId = activeVendorCfg?.vendorId || null;

    // Resolve allowedBrands for shared vendorId multi-profile isolation
    const explicitBrands = [
        ...(Array.isArray(profile?.allowedBrands) ? profile.allowedBrands : []),
        ...(Array.isArray(activeVendorCfg?.allowedBrands) ? activeVendorCfg.allowedBrands : []),
    ].map((b) => String(b || "").trim()).filter(Boolean);

    let allowedBrands = explicitBrands;
    if (allowedBrands.length === 0 && vendorId && profile?.name) {
        const sharedCount = await vendorConfigSchema.countDocuments({ vendorId, isActive: true });
        if (sharedCount > 1) {
            const normalizedName = String(profile.name)
                .replace(/\b(ams|in|us|uk|eu|retail|vendor)\b/gi, "")
                .replace(/[-_]+/g, " ")
                .trim()
                .toLowerCase();
            if (normalizedName) {
                const profileBrands = await productListingSchema.distinct("brandName", {
                    ...(configObjectId ? { configId: configObjectId } : {}),
                    profileId: Number(profileId),
                    accountType: "VENDOR",
                    vendorId,
                });
                allowedBrands = profileBrands.filter((b) => {
                    const nb = String(b || "").trim().toLowerCase();
                    return nb && (normalizedName.includes(nb) || nb.includes(normalizedName));
                });
            }
        }
    }

    let allowedAsins = null;
    if (allowedBrands.length > 0) {
        const regexes = allowedBrands.map((b) => new RegExp(`^${escapeInventoryRegex(b)}$`, "i"));
        allowedAsins = await productListingSchema.distinct("asin", {
            ...(configObjectId ? { configId: configObjectId } : {}),
            profileId: Number(profileId),
            accountType: "VENDOR",
            ...(vendorId ? { vendorId } : {}),
            brandName: { $in: regexes },
        });
    }

    return { isVendor: true, profile, activeVendorCfg, vendorId, allowedAsins };
}

async function fetchVendorReportItems({
    endPoint,
    accessToken,
    marketplaceId,
    profile,
    vendorId,
    date,
    dataStartTime,
    dataEndTime,
    reportType,
    reportOptions,
    reportTypeTag,
}) {
    const vendorScope = vendorId || "VENDOR_INVENTORY";
    let existingReport = await reportsSchema.findOne({
        profileId: profile.profileId,
        configId: profile.configId,
        reportTypeId: reportTypeTag,
        adProduct: vendorScope,
        startDate: date,
        status: { $in: ["PENDING", "IN_QUEUE", "IN_PROGRESS", "PROCESSING"] },
    }).sort({ createdAt: -1 });

    if (!existingReport) {
        const alreadyCompleted = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            reportTypeId: reportTypeTag,
            adProduct: vendorScope,
            startDate: date,
            status: "COMPLETED",
        });
        if (alreadyCompleted) {
            return { status: "ALREADY_COMPLETED", items: [] };
        }
        if (reportTypeTag === "VENDOR_REAL_TIME_INVENTORY") {
            const rtCooldownCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
            const recentRtFatal = await reportsSchema.findOne({
                profileId: profile.profileId,
                configId: profile.configId,
                reportTypeId: reportTypeTag,
                adProduct: vendorScope,
                status: "FATAL",
                updatedAt: { $gte: rtCooldownCutoff },
            }).lean();
            if (recentRtFatal) {
                return { status: "FATAL_COOLDOWN", items: [] };
            }
        }
    }

    if (!existingReport) {
        try {
            const createResp = await axios({
                method: "POST",
                url: `${endPoint}/reports/2021-06-30/reports`,
                headers: {
                    "x-amz-access-token": accessToken,
                    "Content-Type": "application/json",
                },
                data: {
                    reportType,
                    marketplaceIds: [marketplaceId],
                    ...(dataStartTime ? { dataStartTime } : {}),
                    ...(dataEndTime ? { dataEndTime } : {}),
                    ...(reportOptions ? { reportOptions } : {}),
                },
                timeout: 30000,
            });
            if (createResp?.data?.reportId) {
                cron_logs({
                    message: `[Vendor Inventory] Created ${reportType} Report ID: ${createResp.data.reportId} for profile ${profile.profileId}`,
                    log_type: "info",
                });
                existingReport = await reportsSchema.create({
                    profileId: profile.profileId,
                    configId: profile.configId,
                    reportId: createResp.data.reportId,
                    startDate: date,
                    endDate: date,
                    adProduct: vendorScope,
                    reportTypeId: reportTypeTag,
                    reportName: reportTypeTag,
                    status: "IN_QUEUE",
                });
            }
        } catch (repErr) {
            const statusCode = repErr?.response?.status;
            cron_logs({
                message: `[Vendor Inventory] ${reportType} request skipped/failed: ${repErr?.response?.data?.errors?.[0]?.message || repErr?.response?.data?.message || repErr.message}`,
                log_type: "warn",
            });
            if (reportTypeTag === "VENDOR_REAL_TIME_INVENTORY" && (statusCode === 400 || statusCode === 403 || statusCode === 401)) {
                await reportsSchema.create({
                    profileId: profile.profileId,
                    configId: profile.configId,
                    reportId: `FATAL_RT_${Date.now()}`,
                    startDate: date,
                    endDate: date,
                    adProduct: vendorScope,
                    reportTypeId: reportTypeTag,
                    reportName: reportTypeTag,
                    status: "FATAL",
                }).catch(() => {});
            }
            return { status: "REQUEST_FAILED", items: [] };
        }
    }

    if (existingReport && existingReport.status !== "COMPLETED") {
        let processingStatus = existingReport.status;
        let reportDocumentId = null;

        for (let attempt = 0; attempt < 8; attempt++) {
            const statusRes = await axios.get(`${endPoint}/reports/2021-06-30/reports/${existingReport.reportId}`, {
                headers: { "x-amz-access-token": accessToken },
                timeout: 15000,
            });
            processingStatus = statusRes?.data?.processingStatus;
            reportDocumentId = statusRes?.data?.reportDocumentId;

            if (processingStatus === "DONE" || processingStatus === "FATAL" || processingStatus === "CANCELLED") {
                break;
            }
            await new Promise((r) => setTimeout(r, 4000));
        }

        if (processingStatus === "DONE" && reportDocumentId) {
            const docRes = await axios.get(`${endPoint}/reports/2021-06-30/documents/${reportDocumentId}`, {
                headers: { "x-amz-access-token": accessToken },
                timeout: 15000,
            });
            if (docRes?.data?.url) {
                const fileResp = await axios.get(docRes.data.url, { responseType: "arraybuffer", timeout: 30000 });
                let fileContent = fileResp.data;
                if (docRes.data.compressionAlgorithm === "GZIP") {
                    const zlib = require("zlib");
                    fileContent = zlib.gunzipSync(fileContent);
                }
                const parsedData = JSON.parse(fileContent.toString("utf-8"));
                const items = parsedData?.inventoryByAsin || parsedData?.reportData || parsedData?.data || (Array.isArray(parsedData) ? parsedData : []);
                await reportsSchema.updateOne({ _id: existingReport._id }, { $set: { status: "COMPLETED" } });
                cron_logs({
                    message: `[Vendor Inventory] Downloaded ${reportType} report ${existingReport.reportId}. Found ${items.length} ASIN(s).`,
                    log_type: "info",
                });
                return { status: "DONE", items };
            }
        } else if (processingStatus === "FATAL" || processingStatus === "CANCELLED") {
            await reportsSchema.updateOne({ _id: existingReport._id }, { $set: { status: "FATAL" } });
            return { status: "FATAL", items: [] };
        } else {
            await reportsSchema.updateOne({ _id: existingReport._id }, { $set: { status: processingStatus } });
            return { status: processingStatus, items: [] };
        }
    }

    return { status: "NONE", items: [] };
}

const syncVendorInventory = async (profile, checkVendorConfig, currentDate = null, options = {}) => {
    const tz = profile.timezone || "America/Los_Angeles";
    const currentVendorId = checkVendorConfig?.vendorId || "";
    const periodWin = resolveVendorPeriodWindow(options?.reportPeriod || "DAY", currentDate, tz);
    const reportPeriod = periodWin.reportPeriod;
    const date = periodWin.date;
    const dataStartTime = periodWin.dataStartTime;
    const dataEndTime = periodWin.dataEndTime;
    const targetDateMoment = periodWin.targetDateMoment;

    const syncKey = `${String(profile.configId)}_${Number(profile.profileId)}_${currentVendorId}_${reportPeriod}_${date}`;
    if (inFlightVendorInventorySyncs.has(syncKey)) {
        return inFlightVendorInventorySyncs.get(syncKey);
    }

    const runPromise = (async () => {
        try {
            cron_logs({
                message: `[Vendor Inventory] Sync check for Profile: ${profile.profileId} (${profile.name}), Period: ${reportPeriod}, Target Date: ${date} to ${periodWin.endDate}`,
                log_type: "info",
            });

            const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean()
                || { endPoint: "https://sellingpartnerapi-na.amazon.com" };

            let inventoryItems = [];
            const sourcingTag = reportPeriod === "DAY" ? "VENDOR_INVENTORY" : `VENDOR_INVENTORY_${reportPeriod}`;
            const mfgTag = reportPeriod === "DAY" ? "VENDOR_INVENTORY_MFG" : `VENDOR_INVENTORY_${reportPeriod}_MFG`;

            // 1. Primary: GET_VENDOR_INVENTORY_REPORT (SOURCING) — for DAY try T-2, and fall back to T-3 if T-2 is FATAL
            let sourcingRes = await fetchVendorReportItems({
                endPoint: marketPlaceConfig.endPoint,
                accessToken: checkVendorConfig.vendorAccessToken,
                marketplaceId: profile.marketplaceStringId,
                profile,
                vendorId: currentVendorId,
                date,
                dataStartTime,
                dataEndTime,
                reportType: "GET_VENDOR_INVENTORY_REPORT",
                reportOptions: { reportPeriod, distributorView: "SOURCING", sellingProgram: "RETAIL" },
                reportTypeTag: sourcingTag,
            });
            inventoryItems.push(...(sourcingRes.items || []));

            if (reportPeriod === "DAY" && inventoryItems.length === 0 && !currentDate && sourcingRes.status === "FATAL") {
                const fallbackMoment = targetDateMoment.clone().subtract(1, "day");
                const fbDate = fallbackMoment.format("YYYY-MM-DD");
                cron_logs({
                    message: `[Vendor Inventory] T-2 (${date}) FATAL for profile ${profile.profileId}; falling back to T-3 (${fbDate})`,
                    log_type: "info",
                });
                const fbRes = await fetchVendorReportItems({
                    endPoint: marketPlaceConfig.endPoint,
                    accessToken: checkVendorConfig.vendorAccessToken,
                    marketplaceId: profile.marketplaceStringId,
                    profile,
                    vendorId: currentVendorId,
                    date: fbDate,
                    dataStartTime: fallbackMoment.clone().startOf("day").toISOString(),
                    dataEndTime: fallbackMoment.clone().endOf("day").toISOString(),
                    reportType: "GET_VENDOR_INVENTORY_REPORT",
                    reportOptions: { reportPeriod: "DAY", distributorView: "SOURCING", sellingProgram: "RETAIL" },
                    reportTypeTag: sourcingTag,
                });
                inventoryItems.push(...(fbRes.items || []));
                if (fbRes.status === "DONE" || fbRes.status === "ALREADY_COMPLETED") {
                    sourcingRes = fbRes;
                }
            }

            // 1b. For DAY syncs, also fetch last completed MONTH report (SOURCING) to capture ASINs with monthly receipts/aged stock
            let ytdItems = [];
            if (reportPeriod === "DAY") {
                const ytdStartMoment = moment().tz(tz).subtract(1, "month").startOf("month");
                const ytdEndMoment = moment().tz(tz).subtract(1, "month").endOf("month");
                if (ytdStartMoment.isBefore(ytdEndMoment)) {
                    const ytdRes = await fetchVendorReportItems({
                        endPoint: marketPlaceConfig.endPoint,
                        accessToken: checkVendorConfig.vendorAccessToken,
                        marketplaceId: profile.marketplaceStringId,
                        profile,
                        vendorId: currentVendorId,
                        date: `${ytdStartMoment.format("YYYY-MM-DD")}_${ytdEndMoment.format("YYYY-MM-DD")}`,
                        dataStartTime: ytdStartMoment.toISOString(),
                        dataEndTime: ytdEndMoment.toISOString(),
                        reportType: "GET_VENDOR_INVENTORY_REPORT",
                        reportOptions: { reportPeriod: "MONTH", distributorView: "SOURCING", sellingProgram: "RETAIL" },
                        reportTypeTag: "VENDOR_INVENTORY_YTD",
                    });
                    ytdItems = ytdRes.items || [];
                }
            }

            // Merge DAY snapshot (authoritative for current on-hand) with YTD MONTH items (authoritative for full ASIN list & cumulative metrics)
            if (ytdItems.length > 0) {
                const mergedByAsin = new Map();
                for (const yItem of ytdItems) {
                    const asin = String(yItem.asin || yItem.buyerProductIdentifier || "").trim();
                    if (!asin) continue;
                    const existing = mergedByAsin.get(asin);
                    if (!existing) {
                        mergedByAsin.set(asin, {
                            ...yItem,
                            netReceivedInventoryUnits: Number(yItem.netReceivedInventoryUnits || 0),
                            netReceivedInventoryCost: {
                                amount: Number(yItem.netReceivedInventoryCost?.amount || 0),
                                currencyCode: yItem.netReceivedInventoryCost?.currencyCode || "INR",
                            },
                            unfilledCustomerOrderedUnits: Number(yItem.unfilledCustomerOrderedUnits || 0),
                            _monthCount: 1,
                        });
                    } else {
                        existing.netReceivedInventoryUnits += Number(yItem.netReceivedInventoryUnits || 0);
                        existing.netReceivedInventoryCost.amount += Number(yItem.netReceivedInventoryCost?.amount || 0);
                        existing.unfilledCustomerOrderedUnits += Number(yItem.unfilledCustomerOrderedUnits || 0);
                        if (yItem.aged90PlusDaysSellableInventoryUnits != null) existing.aged90PlusDaysSellableInventoryUnits = yItem.aged90PlusDaysSellableInventoryUnits;
                        if (yItem.aged90PlusDaysSellableInventoryCost != null) existing.aged90PlusDaysSellableInventoryCost = yItem.aged90PlusDaysSellableInventoryCost;
                        if (yItem.vendorConfirmationRate != null) existing.vendorConfirmationRate = yItem.vendorConfirmationRate;
                        if (yItem.receiveFillRate != null) existing.receiveFillRate = yItem.receiveFillRate;
                        if (yItem.averageVendorLeadTimeDays != null) existing.averageVendorLeadTimeDays = yItem.averageVendorLeadTimeDays;
                        if (yItem.sourceableProductOutOfStockRate != null) existing.sourceableProductOutOfStockRate = yItem.sourceableProductOutOfStockRate;
                        if (yItem.procurableProductOutOfStockRate != null) existing.procurableProductOutOfStockRate = yItem.procurableProductOutOfStockRate;
                        if (yItem.sellThroughRate != null) existing.sellThroughRate = yItem.sellThroughRate;
                        if (yItem.unhealthyInventoryUnits != null) existing.unhealthyInventoryUnits = yItem.unhealthyInventoryUnits;
                        if (yItem.sellableOnHandInventoryUnits != null) existing.sellableOnHandInventoryUnits = yItem.sellableOnHandInventoryUnits;
                        if (yItem.openPurchaseOrderUnits != null) existing.openPurchaseOrderUnits = yItem.openPurchaseOrderUnits;
                        if (yItem.unsellableOnHandInventoryUnits != null) existing.unsellableOnHandInventoryUnits = yItem.unsellableOnHandInventoryUnits;
                    }
                }
                for (const dItem of inventoryItems) {
                    const asin = String(dItem.asin || dItem.buyerProductIdentifier || "").trim();
                    if (!asin) continue;
                    const ytd = mergedByAsin.get(asin);
                    if (ytd) {
                        mergedByAsin.set(asin, {
                            ...ytd,
                            ...dItem,
                            netReceivedInventoryUnits: ytd.netReceivedInventoryUnits || Number(dItem.netReceivedInventoryUnits || 0),
                            netReceivedInventoryCost: (ytd.netReceivedInventoryCost?.amount || 0) !== 0
                                ? ytd.netReceivedInventoryCost
                                : dItem.netReceivedInventoryCost,
                            aged90PlusDaysSellableInventoryUnits: dItem.aged90PlusDaysSellableInventoryUnits ?? ytd.aged90PlusDaysSellableInventoryUnits,
                            aged90PlusDaysSellableInventoryCost: dItem.aged90PlusDaysSellableInventoryCost ?? ytd.aged90PlusDaysSellableInventoryCost,
                        });
                    } else {
                        mergedByAsin.set(asin, dItem);
                    }
                }
                inventoryItems = Array.from(mergedByAsin.values());
            }

            // 2. Also fetch GET_VENDOR_INVENTORY_REPORT (MANUFACTURING) for this reportPeriod and merge by ASIN
            if (sourcingRes.status !== "ALREADY_COMPLETED") {
                const mfgRes = await fetchVendorReportItems({
                    endPoint: marketPlaceConfig.endPoint,
                    accessToken: checkVendorConfig.vendorAccessToken,
                    marketplaceId: profile.marketplaceStringId,
                    profile,
                    vendorId: currentVendorId,
                    date,
                    dataStartTime,
                    dataEndTime,
                    reportType: "GET_VENDOR_INVENTORY_REPORT",
                    reportOptions: { reportPeriod, distributorView: "MANUFACTURING", sellingProgram: "RETAIL" },
                    reportTypeTag: mfgTag,
                });
                let mfgItems = mfgRes.items || [];
                if (reportPeriod === "DAY" && mfgItems.length === 0 && !currentDate && mfgRes.status === "FATAL") {
                    const fallbackMoment = targetDateMoment.clone().subtract(1, "day");
                    const fbDate = fallbackMoment.format("YYYY-MM-DD");
                    const mfgFbRes = await fetchVendorReportItems({
                        endPoint: marketPlaceConfig.endPoint,
                        accessToken: checkVendorConfig.vendorAccessToken,
                        marketplaceId: profile.marketplaceStringId,
                        profile,
                        vendorId: currentVendorId,
                        date: fbDate,
                        dataStartTime: fallbackMoment.clone().startOf("day").toISOString(),
                        dataEndTime: fallbackMoment.clone().endOf("day").toISOString(),
                        reportType: "GET_VENDOR_INVENTORY_REPORT",
                        reportOptions: { reportPeriod: "DAY", distributorView: "MANUFACTURING", sellingProgram: "RETAIL" },
                        reportTypeTag: mfgTag,
                    });
                    mfgItems = mfgFbRes.items || [];
                }
                if (mfgItems.length > 0) {
                    const seenAsins = new Set(
                        inventoryItems.map((it) => String(it.asin || it.buyerProductIdentifier || "").trim()).filter(Boolean)
                    );
                    for (const mItem of mfgItems) {
                        const mAsin = String(mItem.asin || mItem.buyerProductIdentifier || "").trim();
                        if (mAsin && !seenAsins.has(mAsin)) {
                            seenAsins.add(mAsin);
                            inventoryItems.push(mItem);
                        }
                    }
                }
            }

            // 3. Optional: GET_VENDOR_REAL_TIME_INVENTORY_REPORT (recent 24h window for DAY view if permitted)
            if (reportPeriod === "DAY") {
                const rtEnd = moment().utc().toISOString();
                const rtStart = moment().utc().subtract(24, "hours").toISOString();
                const rtRes = await fetchVendorReportItems({
                    endPoint: marketPlaceConfig.endPoint,
                    accessToken: checkVendorConfig.vendorAccessToken,
                    marketplaceId: profile.marketplaceStringId,
                    profile,
                    vendorId: currentVendorId,
                    date: moment().utc().format("YYYY-MM-DD"),
                    dataStartTime: rtStart,
                    dataEndTime: rtEnd,
                    reportType: "GET_VENDOR_REAL_TIME_INVENTORY_REPORT",
                    reportOptions: null,
                    reportTypeTag: "VENDOR_REAL_TIME_INVENTORY",
                });
                const rtItems = rtRes.items || [];
                if (rtItems.length > 0) {
                    if (inventoryItems.length > 0) {
                        const rtByAsin = new Map();
                        for (const rItem of rtItems) {
                            const rAsin = String(rItem.asin || "").trim();
                            if (!rAsin) continue;
                            const units = rItem.highlyAvailableInventory ?? rItem.highlyAvailableInventoryUnits ?? rItem.sellableOnHandUnits;
                            if (units != null) rtByAsin.set(rAsin, Number(units));
                        }
                        for (const item of inventoryItems) {
                            const asin = String(item.asin || item.buyerProductIdentifier || "").trim();
                            if (asin && rtByAsin.has(asin)) {
                                item.highlyAvailableInventoryUnits = rtByAsin.get(asin);
                            }
                        }
                    } else if (sourcingRes.status !== "ALREADY_COMPLETED") {
                        inventoryItems.push(...rtItems);
                    }
                }
            }

            // 4. Fallback: Direct Fulfillment Inventory (GET warehouses & GET items with nextToken)
            if (inventoryItems.length === 0 && sourcingRes.status !== "ALREADY_COMPLETED") {
                try {
                    const dfResp = await axios.get(`${marketPlaceConfig.endPoint}/vendor/directFulfillment/inventory/v1/warehouses`, {
                        headers: { "x-amz-access-token": checkVendorConfig.vendorAccessToken, "Content-Type": "application/json" },
                        timeout: 20000,
                    }).catch(() => null);
                    const warehouses = dfResp?.data?.payload?.warehouses || [];
                    for (const wh of warehouses) {
                        if (!wh.warehouseId) continue;
                        let nextToken = null;
                        do {
                            const url = `${marketPlaceConfig.endPoint}/vendor/directFulfillment/inventory/v1/warehouses/${wh.warehouseId}/items${nextToken ? `?nextToken=${encodeURIComponent(nextToken)}` : ""}`;
                            const itemsResp = await axios.get(url, {
                                headers: { "x-amz-access-token": checkVendorConfig.vendorAccessToken, "Content-Type": "application/json" },
                                timeout: 20000,
                            }).catch(() => null);
                            const whItems = itemsResp?.data?.payload?.items || [];
                            nextToken = itemsResp?.data?.payload?.pagination?.nextToken || null;
                            for (const it of whItems) {
                                inventoryItems.push({
                                    asin: it.buyerProductIdentifier || it.vendorProductIdentifier,
                                    sku: it.vendorProductIdentifier || it.buyerProductIdentifier,
                                    productTitle: it.title || "",
                                    sellableOnHandUnits: it.availableQuantity?.amount || 0,
                                    openPurchaseOrderQuantity: 0,
                                    unsellableOnHandUnits: 0,
                                    fulfillmentType: "DIRECT_FULFILLMENT",
                                });
                            }
                        } while (nextToken);
                    }
                } catch {
                    // Ignore if not a DF account
                }
            }

            // 5. Enforce multi-profile allowedBrands isolation if applicable
            if (inventoryItems.length > 0) {
                const { allowedAsins } = await resolveVendorInventoryContext(profile.configId, profile.profileId);
                if (Array.isArray(allowedAsins) && allowedAsins.length > 0) {
                    const allowedSet = new Set(allowedAsins.map((a) => String(a).trim()));
                    const filtered = inventoryItems.filter((it) => {
                        const asin = String(it.asin || it.buyerProductIdentifier || "").trim();
                        return asin && allowedSet.has(asin);
                    });
                    if (filtered.length > 0) {
                        inventoryItems = filtered;
                    }
                }
            }

            // 6. Upsert into vendorInventorySchema AND unified inventorySchema
            let syncedCount = 0;
            if (inventoryItems.length > 0) {
                const vendorBulkOps = [];
                const standardBulkOps = [];
                const sellerKey = currentVendorId || String(profile.profileId);

                for (const item of inventoryItems) {
                    const asin = String(item.asin || item.buyerProductIdentifier || "").trim();
                    if (!asin) continue;

                    const sku = String(item.vendorProductIdentifier || item.vendorSku || item.sku || asin).trim();
                    const name = item.productTitle || item.title || item.name || asin;
                    const fulfillmentType = item.fulfillmentType || "VENDOR";

                    const currentStock = Number(item.highlyAvailableInventoryUnits ?? item.highlyAvailableInventory ?? item.sellableOnHandInventoryUnits ?? item.sellableOnHandUnits ?? item.currentStock ?? 0);
                    const inboundStock = Number(item.openPurchaseOrderUnits ?? item.openPurchaseOrderQuantity ?? item.inboundStock ?? 0);
                    const reservedStock = Number(item.unsellableOnHandInventoryUnits ?? item.unsellableOnHandUnits ?? item.reservedStock ?? 0);
                    const totalStock = currentStock + inboundStock - reservedStock;

                    let status = "HEALTHY";
                    if (totalStock <= 0) status = "OUT_OF_STOCK";
                    else if (totalStock <= 10) status = "LOW";
                    else if (totalStock <= 30) status = "MEDIUM";

                    const reportDate = reportPeriod === "DAY" ? (item.startDate || date) : date;

                    vendorBulkOps.push({
                        updateOne: {
                            filter: {
                                profileId: profile.profileId,
                                vendorId: currentVendorId,
                                asin,
                                reportDate,
                                reportPeriod,
                            },
                            update: {
                                $set: {
                                    configId: profile.configId,
                                    profileId: profile.profileId,
                                    vendorId: currentVendorId,
                                    asin,
                                    sku,
                                    name,
                                    fulfillmentType,
                                    currentStock,
                                    inboundStock,
                                    reservedStock,
                                    totalStock,
                                    netReceived: Number(item.netReceivedInventoryUnits ?? item.netReceived ?? 0),
                                    aged90PlusDaysUnits: Number(item.aged90PlusDaysSellableInventoryUnits ?? item.aged90PlusDaysUnits ?? 0),
                                    unfilledCustomerOrders: Number(item.unfilledCustomerOrderedUnits ?? 0),
                                    status,
                                    reportDate,
                                    reportPeriod,
                                    inventoryDetails: item,
                                },
                            },
                            upsert: true,
                        },
                    });

                    if (reportPeriod === "DAY") {
                        standardBulkOps.push({
                        updateOne: {
                            filter: {
                                profileId: profile.profileId,
                                sellerId: sellerKey,
                                sku,
                            },
                            update: {
                                $set: {
                                    configId: profile.configId,
                                    profileId: profile.profileId,
                                    sellerId: sellerKey,
                                    vendorId: currentVendorId,
                                    accountType: "VENDOR",
                                    asin,
                                    sku,
                                    name,
                                    fulfillmentType,
                                    currentStock,
                                    inboundStock,
                                    reservedStock,
                                    totalStock,
                                    status,
                                    vendorMetrics: {
                                        sellableOnHandUnits: Number(item.sellableOnHandInventoryUnits ?? item.sellableOnHandUnits ?? currentStock),
                                        netReceivedUnits: Number(item.netReceivedInventoryUnits ?? item.netReceived ?? 0),
                                        netReceivedCost: Number(item.netReceivedInventoryCost?.amount ?? 0),
                                        sellableOnHandCost: Number(item.sellableOnHandInventoryCost?.amount ?? 0),
                                        unsellableOnHandCost: Number(item.unsellableOnHandInventoryCost?.amount ?? 0),
                                        currencyCode: item.netReceivedInventoryCost?.currencyCode || item.sellableOnHandInventoryCost?.currencyCode || item.aged90PlusDaysSellableInventoryCost?.currencyCode || "INR",
                                        aged90PlusDaysUnits: Number(item.aged90PlusDaysSellableInventoryUnits ?? item.aged90PlusDaysUnits ?? 0),
                                        aged90PlusDaysCost: Number(item.aged90PlusDaysSellableInventoryCost?.amount ?? 0),
                                        unfilledCustomerOrders: Number(item.unfilledCustomerOrderedUnits ?? 0),
                                        unhealthyUnits: Number(item.unhealthyInventoryUnits ?? 0),
                                        vendorConfirmationRate: item.vendorConfirmationRate ?? null,
                                        receiveFillRate: item.receiveFillRate ?? null,
                                        averageVendorLeadTimeDays: item.averageVendorLeadTimeDays ?? null,
                                        sourceableProductOutOfStockRate: item.sourceableProductOutOfStockRate ?? null,
                                        procurableProductOutOfStockRate: item.procurableProductOutOfStockRate ?? null,
                                        sellThroughRate: item.sellThroughRate ?? null,
                                        reportDate,
                                    },
                                },
                            },
                            upsert: true,
                        },
                    });
                    }
                }

                if (vendorBulkOps.length > 0) {
                    const vendorCount = vendorBulkOps.length;
                    await parallelBulkWrite(vendorInventorySchema, vendorBulkOps);
                    if (reportPeriod !== "DAY") {
                        syncedCount = vendorCount;
                    }
                }
                if (standardBulkOps.length > 0) {
                    const itemCount = standardBulkOps.length;
                    await parallelBulkWrite(inventorySchema, standardBulkOps);
                    syncedCount = itemCount;
                }
                cron_logs({
                    message: `[Vendor Inventory] Synced ${syncedCount} items for profile ${profile.profileId} (vendorId=${currentVendorId})`,
                    log_type: "info",
                });
            }

            return { isSuccess: true, count: syncedCount, status: sourcingRes.status };
        } catch (err) {
            cron_logs({
                message: `[Vendor Inventory] syncVendorInventory Error: ${err?.message || err}`,
                log_type: "error",
            });
            return { isSuccess: false, count: 0, message: err?.message || "Sync failed" };
        }
    })();

    inFlightVendorInventorySyncs.set(syncKey, runPromise);
    try {
        return await runPromise;
    } finally {
        inFlightVendorInventorySyncs.delete(syncKey);
    }
};

/**
 * Incrementally backfill missing recent completed WEEK/MONTH/YEAR Vendor inventory periods
 * during daily cron execution so historical periods load instantly without hitting SP-API on click.
 */
async function backfillVendorInventoryPeriods(profile, checkVendorConfig, { maxPeriods = 2 } = {}) {
    try {
        const { activeVendorCfg } = await resolveVendorInventoryContext(profile.configId, profile.profileId);
        const vendorId = activeVendorCfg?.vendorId || "VENDOR_INVENTORY";
        const tz = profile.timezone || "America/Los_Angeles";
        const candidates = [];

        // 1. Latest completed MONTH & previous 5 months
        for (let m = 1; m <= 6; m++) {
            const monthStart = moment().tz(tz).startOf("month").subtract(m, "months").format("YYYY-MM-DD");
            candidates.push({ reportPeriod: "MONTH", date: monthStart });
        }
        // 2. Last 4 completed WEEKs (Sunday start)
        for (let w = 1; w <= 4; w++) {
            const weekStart = moment().tz(tz).startOf("week").subtract(w, "weeks").format("YYYY-MM-DD");
            candidates.push({ reportPeriod: "WEEK", date: weekStart });
        }
        // 3. Current YEAR (if past Jan 3) or prior YEAR
        const nowTz = moment().tz(tz);
        const yearStart = nowTz.month() === 0 && nowTz.date() <= 3
            ? nowTz.clone().subtract(1, "year").startOf("year").format("YYYY-MM-DD")
            : nowTz.clone().startOf("year").format("YYYY-MM-DD");
        candidates.push({ reportPeriod: "YEAR", date: yearStart });

        const candidateDates = [...new Set(candidates.map((c) => c.date))];
        const fatalCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const existingReports = await reportsSchema.find({
            profileId: profile.profileId,
            configId: profile.configId,
            adProduct: vendorId,
            startDate: { $in: candidateDates },
        }).select("reportTypeId startDate status updatedAt").lean();

        const reportMap = new Map();
        for (const r of existingReports) {
            reportMap.set(`${r.reportTypeId}::${r.startDate}`, r);
        }

        let syncedPeriods = 0;
        for (const cand of candidates) {
            if (syncedPeriods >= maxPeriods) break;
            const srcRep = reportMap.get(`VENDOR_INVENTORY_${cand.reportPeriod}::${cand.date}`);
            const mfgRep = reportMap.get(`VENDOR_INVENTORY_${cand.reportPeriod}_MFG::${cand.date}`);

            const srcDone = srcRep?.status === "COMPLETED";
            const mfgDone = mfgRep?.status === "COMPLETED";
            const recentFatal = (srcRep?.status === "FATAL" && new Date(srcRep.updatedAt) >= fatalCutoff)
                || (mfgRep?.status === "FATAL" && new Date(mfgRep.updatedAt) >= fatalCutoff);

            if ((srcDone && mfgDone) || recentFatal) continue;

            await syncVendorInventory(profile, checkVendorConfig, cand.date, { reportPeriod: cand.reportPeriod });
            syncedPeriods++;
        }
    } catch (err) {
        cron_logs({
            message: `[Vendor Inventory] Backfill warning for profile ${profile?.profileId}: ${err?.message || err}`,
            log_type: "warn",
        });
    }
}

exports.cronGenerateVendorInventoryReport = async (customParam1 = null, customParam2 = null) => {
    // Support direct Express POST /sync-vendor-inventory calls cleanly
    if (customParam2 && typeof customParam2.status === "function" && typeof customParam2.send === "function") {
        const req = customParam1;
        const res = customParam2;
        try {
            const configId = req?.config?.configId || req?.body?.configId;
            const profileId = req?.body?.profileId;
            if (!profileId) {
                return res.status(200).send({ isSuccess: false, message: "Profile id required!" });
            }
            const { isVendor, profile, activeVendorCfg } = await resolveVendorInventoryContext(configId, profileId);
            if (!profile) {
                return res.status(200).send({ isSuccess: false, message: "Profile not found or inactive!" });
            }
            if (!isVendor) {
                return res.status(200).send({ isSuccess: false, message: "Selected profile is not a Vendor profile." });
            }
            const checkVendorConfig = await getVendorAccessToken(profile.configId, profile.profileId);
            if (!checkVendorConfig || !checkVendorConfig.vendorAccessToken || !activeVendorCfg) {
                return res.status(200).send({ isSuccess: false, message: "Vendor account not connected or token inactive." });
            }
            const result = await syncVendorInventory(
                profile,
                checkVendorConfig,
                req?.body?.periodDate || req?.body?.date || null,
                { reportPeriod: req?.body?.reportPeriod || "DAY" }
            );
            return res.status(200).send({
                isSuccess: Boolean(result?.isSuccess),
                count: result?.count || 0,
                message: result?.isSuccess
                    ? `Synced ${result?.count || 0} vendor inventory item(s).`
                    : (result?.message || "Vendor inventory sync failed."),
            });
        } catch (err) {
            write_logs({ message: `[sync-vendor-inventory Error] ${err?.message || err}`, log_type: "error" });
            return res.status(500).send({ isSuccess: false, message: err?.message || "Internal server error" });
        }
    }

    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronGenerateVendorInventoryReport`,
        log_type: "info",
    });

    try {
        let pastSyncObj = null;
        let cronjobid = null;
        let recurring = true;

        if (customParam1 && typeof customParam1 === "object") {
            pastSyncObj = customParam1;
            cronjobid = pastSyncObj.cronjobid;
            recurring = pastSyncObj.recurring ?? true;
        }

        const targetProfileId = pastSyncObj?.profileId;
        const targetConfigId = pastSyncObj?.configId;

        let profiles = await getActivePlanProfiles(targetProfileId || "ALL", "vendor", targetConfigId);

        if (!profiles || profiles.length === 0) {
            const vendorConfigs = await vendorConfigSchema.find({ isActive: true }).lean();
            if (vendorConfigs.length > 0) {
                const profileIds = vendorConfigs.map((v) => Number(v.profileId)).filter(Boolean);
                profiles = await profilesSchema.find({
                    profileId: { $in: profileIds },
                    isActive: true,
                    ...(targetProfileId && targetProfileId !== "ALL" && { profileId: Number(targetProfileId) }),
                    ...(targetConfigId && { configId: targetConfigId }),
                }).lean();
            }
        }

        if (!profiles || profiles.length === 0) {
            if (cronjobid) {
                await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: "FAILED" }, { new: true });
            }
            return cron_logs({
                message: `Cron Sync Vendor Inventory: No active vendor profiles found for configId: ${targetConfigId || "any"}, profileId: ${targetProfileId || "any"}.`,
                log_type: "warn",
            });
        }

        const promises = profiles.map((profile) => limit(async () => {
            if (global.updateTaskProgress) global.updateTaskProgress("Sync Vendor Inventory");
            let cronData;
            try {
                const now = moment().tz(profile.timezone || "America/Los_Angeles");
                const currentDate = now.format("YYYY-MM-DD");
                if (recurring) {
                    cronData = await cronJobHistorySchema.findOneAndUpdate(
                        {
                            configId: profile.configId,
                            profileId: profile.profileId,
                            cronName: "Sync Vendor Inventory",
                            historyDate: currentDate,
                        },
                        { $set: { status: "PENDING", error: null } },
                        { upsert: true, new: true }
                    ).lean();
                }

                const checkVendorConfig = await getVendorAccessToken(profile.configId, profile.profileId);
                if (!checkVendorConfig || !checkVendorConfig.vendorAccessToken) {
                    throw new Error(`Vendor account disconnected or token missing for profile ${profile.profileId}`);
                }

                const syncResult = await syncVendorInventory(profile, checkVendorConfig, pastSyncObj?.date || null);
                if (!syncResult?.isSuccess) {
                    throw new Error(syncResult?.message || `Vendor inventory sync failed for profile ${profile.profileId}`);
                }

                if (!pastSyncObj?.date) {
                    await backfillVendorInventoryPeriods(profile, checkVendorConfig, { maxPeriods: 2 });
                    const { activeVendorCfg, allowedAsins } = await resolveVendorInventoryContext(profile.configId, profile.profileId);
                    const { syncVendorSalesForRange } = require("../services/vendorSales.service");
                    const salesEnd = moment().tz(profile.timezone || "America/Los_Angeles").format("YYYY-MM-DD");
                    const salesStart = moment().tz(profile.timezone || "America/Los_Angeles").subtract(30, "days").format("YYYY-MM-DD");
                    await syncVendorSalesForRange(profile, checkVendorConfig, salesStart, salesEnd, {
                        vendorId: activeVendorCfg?.vendorId || "",
                        allowedAsins: Array.isArray(allowedAsins) && allowedAsins.length > 0 ? allowedAsins : null,
                    });
                }

                if (recurring && cronData?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronData._id, {
                        status: "COMPLETED",
                        recordsCount: syncResult.count || 0,
                        error: null,
                    });
                } else if (!recurring && cronjobid) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: "COMPLETED", error: null }, { new: true });
                }
                return { isSuccess: true, profileId: profile.profileId };
            } catch (error) {
                const message = error?.message || String(error);
                if (recurring && cronData?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronData._id, {
                        status: "FAILED",
                        error: message,
                    });
                } else if (!recurring && cronjobid) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronjobid, {
                        status: "FAILED",
                        error: message,
                    }, { new: true });
                }
                cron_logs({
                    message: `[Vendor Inventory] Sync failed for profile ${profile.profileId}: ${message}`,
                    log_type: "error",
                });
                return { isSuccess: false, profileId: profile.profileId, message };
            }
        }));

        const results = await Promise.all(promises);
        const failedProfiles = results.filter((result) => !result?.isSuccess);

        return cron_logs({
            message: failedProfiles.length
                ? `Vendor Inventory sync failed for ${failedProfiles.length} of ${results.length} profile(s).`
                : "Vendor Inventory sync completed for all profiles.",
            log_type: failedProfiles.length ? "error" : "info",
        });
    } catch (error) {
        return cron_logs({
            message: `Vendor inventory cron error: ${error?.message || error}`,
            log_type: "error",
        });
    }
};

exports.cronGenerateSalesReport = async (customStartDate = null, customEndDate = null) => {
    try {
        cron_logs({
            message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronGenerateSalesReport`,
            log_type: "info",
        });

        let pastSyncObj = null;
        let startDateParam = null;
        let endDateParam = null;
        let cronjobid = null;
        let recurring = true;

        if (customStartDate && typeof customStartDate === "object") {
            pastSyncObj = customStartDate;
            startDateParam = pastSyncObj.startDate;
            endDateParam = pastSyncObj.endDate;
            cronjobid = pastSyncObj.cronjobid;
            recurring = pastSyncObj.recurring;
        } else {
            startDateParam = customStartDate;
            endDateParam = customEndDate;
        }

        const targetConfigId = pastSyncObj?.configId;
        const targetProfileId = pastSyncObj?.profileId;
        let profiles = await getActivePlanProfiles(targetProfileId, "sp", targetConfigId);

        const allowedProfiles = await getAllowedSyncProfiles("ORDERS_AND_FINANCE", "seller", recurring);
        profiles = profiles.filter(p =>
            allowedProfiles.some(item => item.profileId === Number(p.profileId) && item.configId === String(p.configId))
        );


        if (!profiles || profiles.length === 0) {
            if (cronjobid) {
                await cronJobHistorySchema.findByIdAndUpdate(
                    cronjobid,
                    { status: "FAILED", error: syncNotCompletedReason("ORDERS_AND_FINANCE", "seller") },
                    { new: true }
                );
            }
            return cron_logs({
                message: `Cron Sales Report stopped: No active profiles found with matching permissions for configId: ${targetConfigId || 'any'}, profileId: ${targetProfileId || 'any'}.`,
                log_type: "warn"
            });
        }
        const promises = profiles.map(profile => limit(async () => {
            try {
                if (global.updateTaskProgress) global.updateTaskProgress("Sales Report");
                const token = await getSPAccessToken(profile?.configId, profile?.profileId);
                if (!token) {
                    if (pastSyncObj?.reportPhase) await saveHistoricalSellerHistory(cronJobHistorySchema, cronjobid, ["ERROR"]);
                    return cron_logs({ message: `Account disconnected in report for profile ${profile.name}` });
                }

                const now = moment().tz(profile.timezone);
                const currentDate = now.format("YYYY-MM-DD");
                let getCronData;
                if (recurring) {
                    getCronData = await cronJobHistorySchema.findOneAndUpdate(
                        {
                            configId: profile.configId,
                            profileId: profile.profileId,
                            cronName: "Sales Report",
                            historyDate: currentDate
                        },
                        { $set: { status: "PENDING" } },
                        { upsert: true, new: true }
                    ).lean();
                }

                let datesToSync = [];
                if (startDateParam && endDateParam) {
                    datesToSync = getDatesBetween(startDateParam, endDateParam);
                } else {
                    const profileNow = moment().tz(profile.timezone || "Asia/Kolkata");
                    for (let i = 4; i >= 0; i--) {
                        datesToSync.push(moment(profileNow).subtract(i, "days").format("YYYY-MM-DD"));
                    }
                }
                let allCompleted = true;
                const phaseResults = [];
                for (const date of datesToSync) {
                    const reportResponse = await generateSalesReportForDate(profile, date, token, recurring, pastSyncObj?.reportPhase);
                    cron_logs({
                        message: `Sales Report: Profile: ${profile.name}, Date: ${date} - ${reportResponse}`
                        , log_type: "info"
                    });
                    phaseResults.push(reportResponse);
                    if (reportResponse !== "COMPLETED") {
                        allCompleted = false;
                    }
                }
                if (pastSyncObj?.reportPhase) {
                    await saveHistoricalSellerHistory(cronJobHistorySchema, cronjobid, phaseResults);
                    return;
                }
                if (recurring && getCronData?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(
                        getCronData._id,
                        { status: "COMPLETED" }
                    );
                }
                if (allCompleted && cronjobid) {
                    await cronJobHistorySchema.findByIdAndUpdate(
                        cronjobid,
                        { status: "COMPLETED" },
                        { new: true },
                    );
                }
            } catch (profileErr) {
                if (pastSyncObj?.reportPhase) await saveHistoricalSellerHistory(cronJobHistorySchema, cronjobid, ["ERROR"]);
                cron_logs({
                    message: `Error syncing sales report for profile ${profile?.name || profile?.profileId}: ${profileErr.stack || profileErr.message}`,
                    log_type: "error",
                });
            }
        }));

        await Promise.all(promises);

        cron_logs({ message: "Business Sales cron completed", log_type: "info" });

    } catch (e) {
        if (customStartDate?.reportPhase && customStartDate.cronjobid) await saveHistoricalSellerHistory(cronJobHistorySchema, customStartDate.cronjobid, ["ERROR"]);
        cron_logs({ message: `Business Sales cron error ${e}`, log_type: "error" });
    }
};

async function generateSalesReportForDate(profile, date, token, recurring = true, reportPhase = null, phaseReport = null) {
    if (reportPhase) {
        const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile?.marketplaceStringId }).lean();
        return runHistoricalSellerReport({
            phase: reportPhase,
            identity: { configId: profile.configId, profileId: profile.profileId, startDate: date, endDate: date, adProduct: "BUSINESS_SALES", reportTypeId: "BUSINESS_SALES" },
            createRequest: async () => {
                const createResp = await retryWithBackoff(() => amazonAxios({
                    method: "POST",
                    url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports`,
                    headers: {
                        "x-amz-access-token": token?.spAccessToken,
                        "Content-Type": "application/json",
                    },
                    data: {
                        reportType: "GET_SALES_AND_TRAFFIC_REPORT",
                        marketplaceIds: [profile?.marketplaceStringId],
                        dataStartTime: `${date}T00:00:00Z`,
                        dataEndTime: `${date}T23:59:59Z`,
                        reportOptions: {
                            dateGranularity: "DAY",
                            asinGranularity: "CHILD"
                        }
                    },
                    meta: { configId: profile?.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
                }));

                if (!createResp?.data?.reportId) throw new Error("Amazon report request did not return an ID");
                return reportsSchema.create({
                    profileId: profile.profileId,
                    configId: profile.configId,
                    reportId: createResp?.data?.reportId,
                    startDate: date,
                    endDate: date,
                    adProduct: "BUSINESS_SALES",
                    reportTypeId: "BUSINESS_SALES",
                    status: "PENDING"
                });

            },
            processReport: saved => generateSalesReportForDate(profile, date, token, false, null, saved),
        });
    }

    let existing = phaseReport;

    if (!phaseReport && recurring) {
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        existing = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            startDate: date,
            endDate: date,
            adProduct: "BUSINESS_SALES",
            reportTypeId: "BUSINESS_SALES",
            status: "PENDING",
            createdAt: { $gte: twentyFourHoursAgo },
        }).sort({ createdAt: -1 }).lean();
    }
    else if (!phaseReport) {
        existing = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            startDate: date,
            endDate: date,
            adProduct: "BUSINESS_SALES",
            reportTypeId: "BUSINESS_SALES"
        }).lean();
        if (existing && SETTLED_REPORT_STATUSES.includes(existing.status)) return "COMPLETED";
        if (existing && !["PENDING", "IN_PROGRESS", "PROCESSING"].includes(existing?.status)) {
            existing = null;
        }
    }

    const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();

    // CREATE REPORT
    if (!existing) {
        const createResp = await retryWithBackoff(() => amazonAxios({
            method: "POST",
            url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports`,
            headers: {
                "x-amz-access-token": token?.spAccessToken,
                "Content-Type": "application/json",
            },
            data: {
                reportType: "GET_SALES_AND_TRAFFIC_REPORT",
                marketplaceIds: [profile?.marketplaceStringId],
                dataStartTime: `${date}T00:00:00Z`,
                dataEndTime: `${date}T23:59:59Z`,
                reportOptions: {
                    dateGranularity: "DAY",
                    asinGranularity: "CHILD"
                }
            },
            meta: { configId: profile?.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
        }));

        await reportsSchema.create({
            profileId: profile.profileId,
            configId: profile.configId,
            reportId: createResp?.data?.reportId,
            startDate: date,
            endDate: date,
            adProduct: "BUSINESS_SALES",
            reportTypeId: "BUSINESS_SALES",
            status: "PENDING"
        });

        return "PENDING";
    }
    cron_logs({
        message: `Sales Report Generating Start`
        , log_type: "info"
    });
    const statusRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports/${existing?.reportId}`,
        headers: {
            "x-amz-access-token": token?.spAccessToken,
            "Content-Type": "application/json",
        },
        meta: { configId: profile?.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
    }));

    cron_logs({
        message: `Sales Report: Status : ${statusRes.data?.processingStatus}`
        , log_type: "info"
    });

    const terminal = await settleTerminalReportStatus(reportsSchema, existing, statusRes?.data?.processingStatus);
    if (terminal) {
        cron_logs({
            message: `Sales Report ${existing?.reportId} ended as ${statusRes?.data?.processingStatus} (profile ${profile?.profileId}, ${date})`,
            log_type: terminal === "ERROR" ? "warn" : "info",
        });
        return terminal;
    }

    if (statusRes?.data?.processingStatus !== "DONE") {
        cron_logs({
            message: `Sales Report is PENDING`
            , log_type: "info"
        });
        return "PENDING";
    }

    // GET DOCUMENT
    const docRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/documents/${statusRes?.data?.reportDocumentId}`,
        headers: {
            "x-amz-access-token": token?.spAccessToken,
            "Content-Type": "application/json",
        },
        meta: { configId: profile?.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
    }));


    await withDownloadedReportFile(docRes?.data?.url, downloadFile, async filePath => {
        await processDailyOrderSalesStream(filePath, { profileId: profile?.profileId, configId: profile?.configId, date, strict: Boolean(phaseReport) });
        await processReportFileStream(businessProductSalesSchema, filePath, { profileId: profile?.profileId, configId: profile?.configId, date });
    });

    await reportsSchema.updateOne(
        { _id: existing._id },
        { $set: { status: "COMPLETED" } }
    );
    cron_logs({
        message: `Sales Report is COMPLETED`
        , log_type: "info"
    });
    return "COMPLETED";
}

const processDailyOrderSalesStream = async (filePath, { profileId, configId, date, strict = false }) => {
    return new Promise((resolve, reject) => {
        const pipeline = chain([
            fs.createReadStream(filePath),
            parser(),
            pick({ filter: "salesAndTrafficByDate" }),
            streamArray(),
        ]);

        pipeline.on("data", async ({ value }) => {
            pipeline.pause();
            try {
                const orderSalesAmount = value?.salesByDate?.orderedProductSales?.amount;
                const recordDate = value?.date || date;

                if (orderSalesAmount !== undefined && orderSalesAmount !== null) {
                    await dailyOrderSalesSchema.updateOne(
                        {
                            profileId: Number(profileId),
                            configId,
                            date: String(recordDate),
                        },
                        {
                            $set: {
                                orderSales: Number(orderSalesAmount),
                            },
                            $setOnInsert: {
                                profileId: Number(profileId),
                                configId,
                                date: String(recordDate),
                            },
                        },
                        { upsert: true }
                    );
                }
            } catch (err) {
                if (strict) { pipeline.destroy(); reject(err); return; }
                cron_logs({ message: `Error updating dailyOrderSales: ${err.message}`, log_type: "error" });
            } finally {
                pipeline.resume();
            }
        });

        pipeline.on("end", () => {
            pipeline.removeAllListeners();
            pipeline.destroy();
            resolve();
        });

        pipeline.on("error", (err) => {
            pipeline.removeAllListeners();
            pipeline.destroy();
            if (strict) reject(err); else resolve();
        });
    });
};

const processReportFileStream = async (
    schema,
    filePath,
    {
        profileId,
        configId,
        date
    }
) => {
    BULK_SIZE = Number(process.env.BATCH);
    return new Promise((resolve, reject) => {

        const pipeline = chain([
            fs.createReadStream(filePath),
            parser(),
            pick({ filter: "salesAndTrafficByAsin" }),
            streamArray(),
        ]);

        let bulkOps = [];

        pipeline.on("data", sellerReportStreamHandler(pipeline, reject, async ({ value }) => {

            pipeline.pause();

            bulkOps.push({
                updateOne: {
                    filter: {
                        profileId,
                        configId,
                        asin: value?.childAsin,
                        reportDate: date
                    },
                    update: {
                        $set: {
                            sales: value?.salesByAsin?.orderedProductSales?.amount || 0,
                            orders: value?.salesByAsin?.unitsOrdered || 0,
                            salesB2B: value?.salesByAsin?.orderedProductSalesB2B?.amount || 0,
                            ordersB2B: value?.salesByAsin?.unitsOrderedB2B || 0
                        }
                    },
                    upsert: true
                },
            });

            if (bulkOps.length >= BULK_SIZE) {
                pipeline.pause();
                await parallelBulkWrite(schema, bulkOps.splice(0));
                pipeline.resume();
            } else {
                pipeline.resume();
            }
        }));

        pipeline.on("end", sellerReportStreamHandler(pipeline, reject, async () => {
            await parallelBulkWrite(schema, bulkOps);
            pipeline.removeAllListeners();
            pipeline.destroy();
            bulkOps = null;
            resolve();
        }));

        pipeline.on("error", err => {
            pipeline.removeAllListeners();
            pipeline.destroy();
            bulkOps = null;
            reject(err);
        });
    });
}

const escapeInventoryRegex = (s) => (
    typeof RegExp.escape === "function"
        ? RegExp.escape(String(s))
        : String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
);

const computeInventoryStatus = (totalStock, daysLeft) => {
    if (totalStock <= 0) return "OUT_OF_STOCK";
    if (daysLeft > 0 && daysLeft <= 5) return "LOW";
    if (daysLeft > 5 && daysLeft <= 15) return "MEDIUM";
    return "HEALTHY";
};

const computeAgingBucket = (daysLeft) => {
    if (daysLeft <= 30) return "30";
    if (daysLeft <= 60) return "60";
    if (daysLeft <= 90) return "90";
    return "180+";
};

const compareInventoryValues = (aVal, bVal, asc) => {
    const dir = asc ? 1 : -1;
    const aNull = aVal === undefined || aVal === null;
    const bNull = bVal === undefined || bVal === null;
    if (aNull && bNull) return 0;
    if (aNull) return -1 * dir;
    if (bNull) return 1 * dir;
    if (typeof aVal === "number" && typeof bVal === "number") {
        return (aVal - bVal) * dir;
    }
    const aStr = String(aVal);
    const bStr = String(bVal);
    if (aStr < bStr) return -1 * dir;
    if (aStr > bStr) return 1 * dir;
    return 0;
};

const fetchEnrichedInventoryRows = async (req, { includeProductData = true, applyFulfillmentFilter = true, vendorCtx = null } = {}) => {
    const configId = req?.config?.configId;
    const configObjectId = configId && mongoose.Types.ObjectId.isValid(configId)
        ? new mongoose.Types.ObjectId(configId)
        : configId;

    let {
        profileId,
        fulfillmentType,
        status,
        searchName,
        fieldName,
        fieldOperator,
        fieldValue,
        fromDate,
        toDate,
        reportPeriod,
        periodDate,
    } = req.body;

    const numericProfileId = Number(profileId);
    const resolvedCtx = vendorCtx || await resolveVendorInventoryContext(configId, numericProfileId);
    const isVendor = resolvedCtx.isVendor;

    if (isVendor && !resolvedCtx.activeVendorCfg) {
        return [];
    }

    const activePeriod = isVendor && ["WEEK", "MONTH", "YEAR"].includes(String(reportPeriod || "").toUpperCase())
        ? String(reportPeriod).toUpperCase()
        : "DAY";
    const usePeriodSnapshot = Boolean(isVendor && activePeriod !== "DAY");
    const periodWin = usePeriodSnapshot
        ? resolveVendorPeriodWindow(activePeriod, periodDate || null, resolvedCtx.profile?.timezone)
        : null;

    toDate = toDate || moment().format("YYYY-MM-DD");
    fromDate = fromDate || moment().subtract(7, "days").format("YYYY-MM-DD");
    const totalDays = Math.max(moment(toDate).diff(moment(fromDate), "days"), 1);

    const baseFilter = usePeriodSnapshot
        ? {
            ...(configObjectId ? { configId: configObjectId } : {}),
            profileId: numericProfileId,
            vendorId: resolvedCtx.vendorId || "",
            reportPeriod: activePeriod,
            reportDate: periodWin.date,
            ...(applyFulfillmentFilter && fulfillmentType ? { fulfillmentType } : {}),
            ...(Array.isArray(resolvedCtx.allowedAsins) && resolvedCtx.allowedAsins.length > 0
                ? { asin: { $in: resolvedCtx.allowedAsins } }
                : {}),
        }
        : {
            ...(configObjectId ? { configId: configObjectId } : {}),
            profileId: numericProfileId,
            ...(applyFulfillmentFilter && fulfillmentType ? { fulfillmentType } : {}),
            ...(isVendor
                ? {
                    accountType: "VENDOR",
                    ...(resolvedCtx.vendorId ? { vendorId: resolvedCtx.vendorId } : {}),
                    ...(Array.isArray(resolvedCtx.allowedAsins) && resolvedCtx.allowedAsins.length > 0
                        ? { asin: { $in: resolvedCtx.allowedAsins } }
                        : {}),
                }
                : { accountType: { $ne: "VENDOR" } }),
        };

    let inventoryFilter = baseFilter;
    if (fieldName && fieldOperator && fieldValue !== undefined) {
        const extraMatchStage = buildFieldFilter(fieldName, fieldOperator, fieldValue);
        if (extraMatchStage && Object.keys(extraMatchStage).length > 0) {
            inventoryFilter = { $and: [baseFilter, extraMatchStage] };
        }
    }

    const needsListings = Boolean(includeProductData || (searchName && String(searchName).trim()));
    const adsGroupField = isVendor ? "asin" : "sku";
    const productAdsMatch = {
        ...(configObjectId ? { configId: configObjectId } : {}),
        profileId: numericProfileId,
        reportDate: { $gte: fromDate, $lte: toDate },
        [adsGroupField]: { $ne: null },
    };

    const listingFilter = {
        ...(configObjectId ? { configId: configObjectId } : {}),
        profileId: numericProfileId,
        ...(isVendor
            ? {
                accountType: "VENDOR",
                ...(resolvedCtx.vendorId ? { vendorId: resolvedCtx.vendorId } : {}),
            }
            : {}),
    };

    const [inventoryDocs, salesAgg, listingDocs] = await Promise.all([
        usePeriodSnapshot
            ? vendorInventorySchema.find(inventoryFilter, {
                sku: 1,
                asin: 1,
                name: 1,
                fulfillmentType: 1,
                currentStock: 1,
                inboundStock: 1,
                reservedStock: 1,
                totalStock: 1,
                netReceived: 1,
                aged90PlusDaysUnits: 1,
                unfilledCustomerOrders: 1,
                reportDate: 1,
                inventoryDetails: 1,
            }).lean()
            : inventorySchema.find(inventoryFilter, {
                sku: 1,
                asin: 1,
                name: 1,
                fulfillmentType: 1,
                currentStock: 1,
                inboundStock: 1,
                reservedStock: 1,
                totalStock: 1,
                deadInventoryStatus: 1,
                suggestion: 1,
                vendorMetrics: 1,
            }).lean(),
        productAdsSchema.aggregate([
            { $match: productAdsMatch },
            { $group: { _id: `$${adsGroupField}`, totalSales: { $sum: "$orders" } } },
        ]),
        needsListings
            ? productListingSchema.find(listingFilter, { asin: 1, sku: 1, itemName: 1, imageURL: 1 }).lean()
            : Promise.resolve([]),
    ]);

    const salesByKey = new Map();
    for (const s of salesAgg) {
        if (s._id != null) salesByKey.set(s._id, s.totalSales || 0);
    }

    const listingByAsin = new Map();
    const listingBySku = new Map();
    for (const l of listingDocs) {
        if (l.asin && !listingByAsin.has(l.asin)) listingByAsin.set(l.asin, l);
        if (l.sku && !listingBySku.has(l.sku)) listingBySku.set(l.sku, l);
    }

    const searchRegex = searchName && String(searchName).trim()
        ? new RegExp(escapeInventoryRegex(String(searchName).trim()), "i")
        : null;

    const enriched = [];
    for (const doc of inventoryDocs) {
        const salesKey = isVendor ? doc.asin : doc.sku;
        const totalSales = (salesKey && salesByKey.get(salesKey)) || 0;
        const salesPerDay = totalSales > 0 ? Math.ceil(totalSales / totalDays) : 0;
        const totalStockNum = Number(doc.totalStock) || 0;
        const daysLeft = salesPerDay > 0 ? Math.round(totalStockNum / salesPerDay) : 30;
        const computedStatus = computeInventoryStatus(totalStockNum, daysLeft);

        if (status === "DEAD_INVENTORY") {
            if (doc.deadInventoryStatus !== "DEAD") continue;
        } else if (status && computedStatus !== status) {
            continue;
        }

        const listing = (doc.asin && listingByAsin.get(doc.asin)) || (doc.sku && listingBySku.get(doc.sku)) || null;
        const title = listing?.itemName || doc.name;
        const image = listing?.imageURL;

        if (searchRegex) {
            const matched =
                (doc.sku && searchRegex.test(doc.sku)) ||
                (doc.asin && searchRegex.test(doc.asin)) ||
                (title && searchRegex.test(title));
            if (!matched) continue;
        }

        let resolvedVendorMetrics = doc.vendorMetrics || null;
        if (usePeriodSnapshot && !resolvedVendorMetrics && doc.inventoryDetails) {
            const it = doc.inventoryDetails;
            resolvedVendorMetrics = {
                sellableOnHandUnits: Number(it.sellableOnHandInventoryUnits ?? doc.currentStock ?? 0),
                netReceivedUnits: Number(it.netReceivedInventoryUnits ?? doc.netReceived ?? 0),
                netReceivedCost: Number(it.netReceivedInventoryCost?.amount ?? 0),
                sellableOnHandCost: Number(it.sellableOnHandInventoryCost?.amount ?? 0),
                unsellableOnHandCost: Number(it.unsellableOnHandInventoryCost?.amount ?? 0),
                currencyCode: it.netReceivedInventoryCost?.currencyCode || it.sellableOnHandInventoryCost?.currencyCode || it.aged90PlusDaysSellableInventoryCost?.currencyCode || "INR",
                aged90PlusDaysUnits: Number(it.aged90PlusDaysSellableInventoryUnits ?? doc.aged90PlusDaysUnits ?? 0),
                aged90PlusDaysCost: Number(it.aged90PlusDaysSellableInventoryCost?.amount ?? 0),
                unfilledCustomerOrders: Number(it.unfilledCustomerOrderedUnits ?? doc.unfilledCustomerOrders ?? 0),
                unhealthyUnits: Number(it.unhealthyInventoryUnits ?? 0),
                vendorConfirmationRate: it.vendorConfirmationRate ?? null,
                receiveFillRate: it.receiveFillRate ?? null,
                averageVendorLeadTimeDays: it.averageVendorLeadTimeDays ?? null,
                sourceableProductOutOfStockRate: it.sourceableProductOutOfStockRate ?? null,
                procurableProductOutOfStockRate: it.procurableProductOutOfStockRate ?? null,
                sellThroughRate: it.sellThroughRate ?? null,
                reportDate: doc.reportDate,
            };
        }

        enriched.push({
            sku: doc.sku,
            asin: doc.asin,
            fulfillmentType: doc.fulfillmentType,
            status: computedStatus,
            currentStock: doc.currentStock,
            inboundStock: doc.inboundStock,
            reservedStock: doc.reservedStock,
            totalStock: doc.totalStock,
            salesPerDay: Math.round(salesPerDay * 100) / 100,
            daysLeft,
            title,
            image,
            agingBucket: computeAgingBucket(daysLeft),
            deadInventoryStatus: doc.deadInventoryStatus,
            suggestion: doc.suggestion,
            ...(isVendor ? { vendorMetrics: resolvedVendorMetrics } : {}),
        });
    }

    return enriched;
};

const summarizeInventoryCards = (rows, filterFulfillmentType, includeDeadCount = true) => {
    const globalStats = {
        totalSKUs: 0,
        fbaStock: 0,
        fbmStock: 0,
        totalFBASkus: 0,
        totalFBMSkus: 0,
        vendorStock: 0,
        dfStock: 0,
        totalVendorSkus: 0,
        totalDfSkus: 0,
    };
    const filteredStats = {
        alertCount: 0,
        outOfStockCount: 0,
        lowStockCount: 0,
        mediumStockCount: 0,
        healthyCount: 0,
        ...(includeDeadCount ? { deadInventoryCount: 0 } : {}),
    };

    for (const r of rows) {
        globalStats.totalSKUs += 1;
        const currentStock = Number(r.currentStock) || 0;
        if (r.fulfillmentType === "FBA") {
            globalStats.fbaStock += currentStock;
            globalStats.totalFBASkus += 1;
        } else if (r.fulfillmentType === "FBM") {
            globalStats.fbmStock += currentStock;
            globalStats.totalFBMSkus += 1;
        } else if (r.fulfillmentType === "VENDOR") {
            globalStats.vendorStock += currentStock;
            globalStats.totalVendorSkus += 1;
        } else if (r.fulfillmentType === "DIRECT_FULFILLMENT") {
            globalStats.dfStock += currentStock;
            globalStats.totalDfSkus += 1;
        }

        if (filterFulfillmentType && r.fulfillmentType !== filterFulfillmentType) continue;

        if (r.status === "OUT_OF_STOCK") {
            filteredStats.outOfStockCount += 1;
            filteredStats.alertCount += 1;
        } else if (r.status === "LOW") {
            filteredStats.lowStockCount += 1;
            filteredStats.alertCount += 1;
        } else if (r.status === "MEDIUM") {
            filteredStats.mediumStockCount += 1;
            filteredStats.alertCount += 1;
        } else if (r.status === "HEALTHY") {
            filteredStats.healthyCount += 1;
        }

        if (includeDeadCount && r.deadInventoryStatus === "DEAD") {
            filteredStats.deadInventoryCount += 1;
        }
    }

    return { ...globalStats, ...filteredStats };
};

const buildInventoryChartData = (rows) => {
    const byType = new Map();
    for (const r of rows) {
        const key = r.fulfillmentType ?? null;
        let bucket = byType.get(key);
        if (!bucket) {
            bucket = {
                fulfillmentType: key,
                currentStock: 0,
                inboundStock: 0,
                reservedStock: 0,
                totalStock: 0,
                daysLeftSum: 0,
                skuCount: 0,
            };
            byType.set(key, bucket);
        }
        bucket.currentStock += Number(r.currentStock) || 0;
        bucket.inboundStock += Number(r.inboundStock) || 0;
        bucket.reservedStock += Number(r.reservedStock) || 0;
        bucket.totalStock += Number(r.totalStock) || 0;
        bucket.daysLeftSum += Number(r.daysLeft) || 0;
        bucket.skuCount += 1;
    }

    return Array.from(byType.values())
        .map((b) => ({
            fulfillmentType: b.fulfillmentType,
            currentStock: b.currentStock,
            inboundStock: b.inboundStock,
            reservedStock: b.reservedStock,
            totalStock: b.totalStock,
            avgDaysLeft: b.skuCount > 0 ? Math.round((b.daysLeftSum / b.skuCount) * 10) / 10 : 0,
            skuCount: b.skuCount,
        }))
        .sort((a, b) => compareInventoryValues(a.fulfillmentType, b.fulfillmentType, true));
};

const sortAndPaginateInventory = (rows, { pageNo = 1, perPage = 10, fieldName, sortType, defaultSortField = "title", defaultAsc = true }) => {
    const sortField = sortType && fieldName ? fieldName : defaultSortField;
    const asc = sortType ? sortType === "ASC" : defaultAsc;
    const sorted = [...rows].sort((a, b) => compareInventoryValues(a[sortField], b[sortField], asc));
    const page = Math.max(Number(pageNo) || 1, 1);
    const limitPerPage = Math.max(Number(perPage) || 10, 1);
    const start = (page - 1) * limitPerPage;
    return {
        totalRecords: sorted.length,
        data: sorted.slice(start, start + limitPerPage),
        currentPageNo: page,
        totalPages: Math.ceil(sorted.length / limitPerPage),
    };
};

exports.resolveVendorInventoryContext = resolveVendorInventoryContext;

exports.getInventoryList = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getInventoryList(req, res);
    try {
        const {
            profileId,
            pageNo = 1,
            perPage = 10,
            fieldName,
            sortType,
            searchName,
            status,
            reportPeriod,
            periodDate,
        } = req.body;

        const vendorCtx = await resolveVendorInventoryContext(req?.config?.configId, profileId);
        const activePeriod = vendorCtx.isVendor && ["WEEK", "MONTH", "YEAR"].includes(String(reportPeriod || "").toUpperCase())
            ? String(reportPeriod).toUpperCase()
            : "DAY";
        const periodWin = vendorCtx.isVendor
            ? resolveVendorPeriodWindow(activePeriod, periodDate || null, vendorCtx.profile?.timezone)
            : null;

        let mfgSyncInProgress = false;
        if (vendorCtx.isVendor && vendorCtx.activeVendorCfg && !searchName && !status) {
            const configId = req?.config?.configId || vendorCtx.profile?.configId;
            const configObjectId = configId && mongoose.Types.ObjectId.isValid(configId)
                ? new mongoose.Types.ObjectId(configId)
                : configId;
            const existingCount = activePeriod === "DAY"
                ? await inventorySchema.countDocuments({
                    ...(configObjectId ? { configId: configObjectId } : {}),
                    profileId: Number(profileId),
                    accountType: "VENDOR",
                    ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
                })
                : await vendorInventorySchema.countDocuments({
                    ...(configObjectId ? { configId: configObjectId } : {}),
                    profileId: Number(profileId),
                    vendorId: vendorCtx.vendorId || "",
                    reportPeriod: activePeriod,
                    reportDate: periodWin.date,
                });
            if (existingCount === 0) {
                const inFlight = isVendorInventorySyncInFlight(vendorCtx.profile.configId, vendorCtx.profile.profileId, vendorCtx.vendorId, activePeriod, periodWin.date);
                let recentFatal = null;
                if (!inFlight && activePeriod !== "DAY") {
                    const cooldownCutoff = new Date(Date.now() - 30 * 60 * 1000);
                    recentFatal = await reportsSchema.findOne({
                        ...(configObjectId ? { configId: configObjectId } : {}),
                        profileId: Number(profileId),
                        adProduct: vendorCtx.vendorId || "VENDOR_INVENTORY",
                        reportTypeId: `VENDOR_INVENTORY_${activePeriod}`,
                        startDate: periodWin.date,
                        status: "FATAL",
                        updatedAt: { $gte: cooldownCutoff },
                    }).lean();
                }

                if (recentFatal) {
                    return res.status(200).send({
                        isSuccess: true,
                        accountType: "VENDOR",
                        reportPeriod: activePeriod,
                        periodDate: periodWin.date,
                        syncInProgress: false,
                        reportUnavailable: true,
                        data: [],
                        currentPageNo: pageNo,
                        totalRecords: 0,
                        totalPages: 0,
                    });
                }

                if (!inFlight) {
                    getVendorAccessToken(vendorCtx.profile.configId, vendorCtx.profile.profileId)
                        .then((tokenCfg) => {
                            if (tokenCfg?.vendorAccessToken) {
                                return syncVendorInventory(vendorCtx.profile, tokenCfg, periodWin.date, { reportPeriod: activePeriod });
                            }
                        })
                        .catch((err) => {
                            write_logs({ message: `[getInventoryList Background Vendor Sync Error] ${err?.message || err}`, log_type: "warn" });
                        });
                }
                    return res.status(200).send({
                        isSuccess: true,
                        accountType: "VENDOR",
                        reportPeriod: activePeriod,
                        periodDate: periodWin.date,
                        syncInProgress: true,
                        data: [],
                        currentPageNo: pageNo,
                        totalRecords: 0,
                        totalPages: 0,
                    });
                }

            // If SOURCING already saved rows but MANUFACTURING (*_MFG) is still IN_QUEUE/IN_PROGRESS,
            // keep polling it in the background so OOS % merges automatically once Amazon finishes.
            const pendingMfgType = activePeriod === "DAY" ? "VENDOR_INVENTORY_MFG" : `VENDOR_INVENTORY_${activePeriod}_MFG`;
            const pendingMfgReport = await reportsSchema.findOne({
                ...(configObjectId ? { configId: configObjectId } : {}),
                profileId: Number(profileId),
                adProduct: vendorCtx.vendorId || "VENDOR_INVENTORY",
                reportTypeId: pendingMfgType,
                startDate: periodWin.date,
                status: { $in: ["IN_QUEUE", "IN_PROGRESS"] },
            }).lean();

            if (pendingMfgReport) {
                mfgSyncInProgress = true;
                const inFlight = isVendorInventorySyncInFlight(vendorCtx.profile.configId, vendorCtx.profile.profileId, vendorCtx.vendorId, activePeriod, periodWin.date);
                if (!inFlight) {
                    getVendorAccessToken(vendorCtx.profile.configId, vendorCtx.profile.profileId)
                        .then((tokenCfg) => {
                            if (tokenCfg?.vendorAccessToken) {
                                return syncVendorInventory(vendorCtx.profile, tokenCfg, periodWin.date, { reportPeriod: activePeriod });
                            }
                        })
                        .catch((err) => {
                            write_logs({ message: `[getInventoryList Background MFG Merge Error] ${err?.message || err}`, log_type: "warn" });
                        });
                }
            }
        }

        const rows = await fetchEnrichedInventoryRows(req, { includeProductData: true, applyFulfillmentFilter: true, vendorCtx });
        const paged = sortAndPaginateInventory(rows, { pageNo, perPage, fieldName, sortType, defaultSortField: "title", defaultAsc: true });

        return res.status(200).send({
            isSuccess: true,
            accountType: vendorCtx.isVendor ? "VENDOR" : "SELLER",
            reportPeriod: activePeriod,
            periodDate: periodWin?.date || null,
            syncInProgress: mfgSyncInProgress || (vendorCtx.isVendor && isVendorInventorySyncInFlight(req?.config?.configId, profileId, vendorCtx.vendorId, activePeriod, periodWin?.date || "")),
            data: paged.data,
            currentPageNo: paged.currentPageNo,
            totalRecords: paged.totalRecords,
            totalPages: paged.totalPages,
        });
    } catch (e) {
        write_logs({ message: `[getInventoryList Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        res.send(e);
    }
};

exports.getInventoryCards = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getInventoryCards(req, res);

    try {
        const originalFulfillmentType = req.body.fulfillmentType;
        const rows = await fetchEnrichedInventoryRows(req, { includeProductData: false, applyFulfillmentFilter: false });
        const summaryData = summarizeInventoryCards(rows, originalFulfillmentType, true);

        return res.status(200).send({
            isSuccess: true,
            summaryData,
        });
    } catch (e) {
        write_logs({ message: `[getInventoryCards Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        res.send(e);
    }
};

exports.getInventoryGraph = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getInventoryGraph(req, res);

    try {
        const rows = await fetchEnrichedInventoryRows(req, { includeProductData: false, applyFulfillmentFilter: true });
        const chartData = buildInventoryChartData(rows);

        return res.status(200).send({
            isSuccess: true,
            chartData,
        });
    } catch (e) {
        write_logs({ message: `[getInventoryGraph Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        res.send(e);
    }
};

/* ════════════════════════════════════════════════════════════════════════════
   WAREHOUSE INVENTORY
   Seller: Amazon fulfillment-center ledger breakdown (seller path unchanged).
   Vendor: Amazon does not expose per-FC stock, so the same endpoints return the
   per-ASIN Vendor warehouse stock stored in vendorInventory (sellable on hand,
   open PO inbound, unsellable on hand, net received, aged 90+, unfilled orders).
════════════════════════════════════════════════════════════════════════════ */

const WAREHOUSE_VENDOR_ONLY_MESSAGE = "Warehouse inventory data is available for Vendor accounts only.";

const buildVendorWarehouseRow = (row) => {
    const vm = row?.vendorMetrics || {};
    const fulfillmentType = row?.fulfillmentType || "VENDOR";
    return {
        asin: row?.asin || null,
        sku: row?.sku || null,
        fnsku: null,
        title: row?.title || null,
        image: row?.image || null,
        fulfillmentType,
        warehouse: fulfillmentType === "DIRECT_FULFILLMENT" ? "Direct Fulfillment" : "Amazon Vendor Central",
        // Vendor Central "Sellable on hand" is the report field. Fall back to the
        // stored stock for rows synced before that field was kept.
        sellableOnHand: Number(vm.sellableOnHandUnits ?? row?.currentStock) || 0,
        openPOInbound: Number(row?.inboundStock) || 0,
        unsellableOnHand: Number(row?.reservedStock) || 0,
        netReceived: Number(vm.netReceivedUnits) || 0,
        aged90Plus: Number(vm.aged90PlusDaysUnits) || 0,
        unfilledOrders: Number(vm.unfilledCustomerOrders) || 0,
        totalStock: Number(row?.totalStock) || 0,
        sellableOnHandCost: Number(vm.sellableOnHandCost) || 0,
        unsellableOnHandCost: Number(vm.unsellableOnHandCost) || 0,
        netReceivedCost: Number(vm.netReceivedCost) || 0,
        aged90PlusCost: Number(vm.aged90PlusDaysCost) || 0,
        currencyCode: vm.currencyCode || "INR",
        status: row?.status || null,
        salesPerDay: Number(row?.salesPerDay) || 0,
        daysLeft: Number(row?.daysLeft) || 0,
        reportDate: vm.reportDate || null,
    };
};

exports.getWarehouseInventorySummary = async (req, res) => {
    try {
        const { profileId, fulfillmentType } = req.body || {};
        if (!profileId) {
            return res.status(200).send({ isSuccess: false, message: "Profile id required!" });
        }

        const vendorCtx = await resolveVendorInventoryContext(req?.config?.configId, profileId);
        if (!vendorCtx.isVendor) {
            return res.status(200).send({
                isSuccess: false,
                accountType: "SELLER",
                message: WAREHOUSE_VENDOR_ONLY_MESSAGE,
                data: [],
            });
        }

        const activePeriod = ["WEEK", "MONTH", "YEAR"].includes(String(req.body?.reportPeriod || "").toUpperCase())
            ? String(req.body.reportPeriod).toUpperCase()
            : "DAY";

        const configObjectId = req?.config?.configId && mongoose.Types.ObjectId.isValid(req.config.configId)
            ? new mongoose.Types.ObjectId(req.config.configId)
            : req?.config?.configId;

        const baseFilter = {
            ...(configObjectId ? { configId: configObjectId } : {}),
            profileId: Number(profileId),
            ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
            ...(Array.isArray(vendorCtx.allowedAsins) && vendorCtx.allowedAsins.length > 0
                ? { asin: { $in: vendorCtx.allowedAsins } }
                : {}),
            ...(fulfillmentType ? { fulfillmentType } : {}),
        };

        const periodWin = activePeriod === "DAY"
            ? null
            : resolveVendorPeriodWindow(activePeriod, req.body?.periodDate || null, vendorCtx.profile?.timezone);

        if (vendorCtx.activeVendorCfg) {
            const existingCount = await vendorInventorySchema.countDocuments({
                ...baseFilter,
                reportPeriod: activePeriod,
                ...(periodWin ? { reportDate: periodWin.date } : {}),
            });

            if (existingCount === 0) {
                const inFlight = isVendorInventorySyncInFlight(
                    vendorCtx.profile.configId,
                    vendorCtx.profile.profileId,
                    vendorCtx.vendorId || "",
                    activePeriod,
                    periodWin?.date || ""
                );
                if (!inFlight) {
                    try {
                        const tokenCfg = await getVendorAccessToken(vendorCtx.profile.configId, vendorCtx.profile.profileId);
                        if (!tokenCfg?.vendorAccessToken) {
                            return res.status(200).send({
                                isSuccess: false,
                                accountType: "VENDOR",
                                reportPeriod: activePeriod,
                                syncInProgress: false,
                                data: [],
                                message: "Vendor account not connected or token inactive.",
                            });
                        }

                        syncVendorInventory(vendorCtx.profile, tokenCfg, periodWin?.date || null, { reportPeriod: activePeriod })
                            .then((result) => {
                                if (!result?.isSuccess) {
                                    write_logs({
                                        message: `[getWarehouseInventorySummary Auto Sync Error] ${result?.message || "Vendor inventory sync failed"}`,
                                        log_type: "warn",
                                    });
                                }
                            })
                            .catch((err) => {
                                write_logs({ message: `[getWarehouseInventorySummary Auto Sync Error] ${err?.message || err}`, log_type: "warn" });
                            });
                    } catch (err) {
                        write_logs({ message: `[getWarehouseInventorySummary Auto Sync Error] ${err?.message || err}`, log_type: "warn" });
                        return res.status(200).send({
                            isSuccess: false,
                            accountType: "VENDOR",
                            reportPeriod: activePeriod,
                            syncInProgress: false,
                            data: [],
                            message: "Unable to start Vendor inventory sync.",
                        });
                    }
                }

                return res.status(200).send({
                    isSuccess: true,
                    accountType: "VENDOR",
                    reportPeriod: activePeriod,
                    syncInProgress: true,
                    data: [],
                });
            }
        }

        let periodFilter = {};
        if (activePeriod !== "DAY") {
            periodFilter = { reportPeriod: activePeriod, reportDate: periodWin.date };
        } else {
            const latest = await vendorInventorySchema
                .findOne({ ...baseFilter, reportPeriod: "DAY" })
                .sort({ reportDate: -1 })
                .lean();
            periodFilter = latest
                ? { reportPeriod: "DAY", reportDate: latest.reportDate }
                : { reportPeriod: "DAY" };
        }

        const docs = await vendorInventorySchema.find({ ...baseFilter, ...periodFilter }).lean();

        const listingFilter = {
            ...(configObjectId ? { configId: configObjectId } : {}),
            profileId: Number(profileId),
            accountType: "VENDOR",
            ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
        };
        const listings = await productListingSchema.find(listingFilter, { asin: 1, sku: 1, itemName: 1, imageURL: 1 }).lean();
        const byAsin = new Map();
        const bySku = new Map();
        for (const l of listings) {
            if (l.asin && !byAsin.has(l.asin)) byAsin.set(l.asin, l);
            if (l.sku && !bySku.has(l.sku)) bySku.set(l.sku, l);
        }

        const data = docs.map((d) => {
            const it = d.inventoryDetails || {};
            const listing = (d.asin && byAsin.get(d.asin)) || (d.sku && bySku.get(d.sku)) || null;
            const fulfillmentType = d.fulfillmentType || "VENDOR";
            const sellable = Number(it.sellableOnHandInventoryUnits ?? d.currentStock ?? 0);
            const openPO = Number(it.openPurchaseOrderUnits ?? d.inboundStock ?? 0);
            const unsellable = Number(it.unsellableOnHandInventoryUnits ?? d.reservedStock ?? 0);
            const netReceived = Number(it.netReceivedInventoryUnits ?? d.netReceived ?? 0);
            const aged = Number(it.aged90PlusDaysSellableInventoryUnits ?? d.aged90PlusDaysUnits ?? 0);
            const unfilled = Number(it.unfilledCustomerOrderedUnits ?? d.unfilledCustomerOrders ?? 0);
            return {
                asin: d.asin,
                sku: d.sku,
                fnsku: null,
                title: listing?.itemName || d.name,
                image: listing?.imageURL || null,
                fulfillmentType,
                warehouse: fulfillmentType === "DIRECT_FULFILLMENT" ? "Direct Fulfillment" : "Amazon Vendor Central",
                sellableOnHand: sellable,
                openPOInbound: openPO,
                unsellableOnHand: unsellable,
                netReceived,
                aged90Plus: aged,
                unfilledOrders: unfilled,
                totalStock: sellable + openPO - unsellable,
                sellableOnHandCost: Number(it.sellableOnHandInventoryCost?.amount ?? 0),
                unsellableOnHandCost: Number(it.unsellableOnHandInventoryCost?.amount ?? 0),
                netReceivedCost: Number(it.netReceivedInventoryCost?.amount ?? 0),
                aged90PlusCost: Number(it.aged90PlusDaysSellableInventoryCost?.amount ?? 0),
                currencyCode: it.netReceivedInventoryCost?.currencyCode || it.sellableOnHandInventoryCost?.currencyCode || it.aged90PlusDaysSellableInventoryCost?.currencyCode || "INR",
                status: d.status,
                reportDate: d.reportDate,
            };
        }).sort((a, b) => String(a.title || a.asin || "").localeCompare(String(b.title || b.asin || "")));

        return res.status(200).send({
            isSuccess: true,
            accountType: "VENDOR",
            reportPeriod: activePeriod,
            periodDate: periodFilter.reportDate || null,
            data,
        });
    } catch (e) {
        write_logs({ message: `[getWarehouseInventorySummary Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(200).send({ isSuccess: false, message: e?.message || "Something went wrong!" });
    }
};

exports.getWarehouseInventoryLedger = async (req, res) => {
    try {
        const { profileId, asin, sku } = req.body || {};
        if (!profileId) {
            return res.status(200).send({ isSuccess: false, message: "Profile id required!" });
        }

        const vendorCtx = await resolveVendorInventoryContext(req?.config?.configId, profileId);
        if (!vendorCtx.isVendor) {
            return res.status(200).send({
                isSuccess: false,
                accountType: "SELLER",
                message: WAREHOUSE_VENDOR_ONLY_MESSAGE,
                data: [],
            });
        }
        if (!asin && !sku) {
            return res.status(200).send({ isSuccess: false, message: "ASIN or SKU required!" });
        }

        const configObjectId = req?.config?.configId && mongoose.Types.ObjectId.isValid(req.config.configId)
            ? new mongoose.Types.ObjectId(req.config.configId)
            : req?.config?.configId;

        const docs = await vendorInventorySchema.find({
            ...(configObjectId ? { configId: configObjectId } : {}),
            profileId: Number(profileId),
            ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
            ...(asin ? { asin } : {}),
            ...(!asin && sku ? { sku } : {}),
        })
            .sort({ reportDate: 1 })
            .limit(400)
            .lean();

        // Prefer the daily series; fall back to whatever periods exist.
        const dailyDocs = docs.filter((d) => d.reportPeriod === "DAY");
        const series = dailyDocs.length > 0 ? dailyDocs : docs;

        const data = series.map((d) => ({
            date: d.reportDate || null,
            reportPeriod: d.reportPeriod || "DAY",
            sellableOnHand: Number(d.currentStock) || 0,
            openPOInbound: Number(d.inboundStock) || 0,
            unsellableOnHand: Number(d.reservedStock) || 0,
            netReceived: Number(d.netReceived) || 0,
            aged90Plus: Number(d.aged90PlusDaysUnits) || 0,
            unfilledOrders: Number(d.unfilledCustomerOrders) || 0,
            totalStock: Number(d.totalStock) || 0,
            status: d.status || null,
        }));

        return res.status(200).send({ isSuccess: true, accountType: "VENDOR", data });
    } catch (e) {
        write_logs({ message: `[getWarehouseInventoryLedger Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(200).send({ isSuccess: false, message: e?.message || "Something went wrong!" });
    }
};

exports.listInventory = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").listInventory(req, res);

    try {
        const {
            profileId,
            pageNo = 1,
            perPage = 10,
            fieldName,
            sortType,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const rows = await fetchEnrichedInventoryRows(req, { includeProductData: true, applyFulfillmentFilter: true });
        const paged = sortAndPaginateInventory(rows, { pageNo, perPage, fieldName, sortType, defaultSortField: "title", defaultAsc: true });
        const summaryData = summarizeInventoryCards(rows, null, false);
        const chartData = buildInventoryChartData(rows);

        return res.status(200).send({
            isSuccess: true,
            data: paged.data,
            currentPageNo: paged.currentPageNo,
            totalRecords: paged.totalRecords,
            totalPages: paged.totalPages,
            summaryData,
            chartData,
        });

    } catch (error) {
        write_logs({ message: `[listInventory Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            error: "An internal server error occurred",
            message: "Something went wrong!",
            isSuccess: false,
        });
    }
};

exports.getSalesDashboard = async (req, res) => {
    if (req.user?.isMockUser || req.isMockTestingUser) return require("../services/mockTestingData.service").getSalesDashboard(req, res);

    const configId = req?.config?.configId;

    try {

        let {
            profileId,
            fromDate,
            toDate,
            marketplaceId,
            productTypes,
            productName
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorProfile = await profilesSchema.findOne({
            profileId: Number(profileId),
            ...(configId ? { configId } : {}),
            type: "vendor",
        }).lean();
        if (vendorProfile) {
            const vendorData = await getVendorSalesDashboard({
                profile: vendorProfile,
                configId: vendorProfile.configId,
                profileId,
                fromDate,
                toDate,
                marketplaceId,
                productTypes,
                productName,
                adType: req.adType || req.body?.adType,
            });
            return res.status(200).send({ isSuccess: true, accountType: "VENDOR", data: vendorData });
        }

        toDate = toDate || moment().format("YYYY-MM-DD");
        fromDate = fromDate || moment().subtract(7, "days").format("YYYY-MM-DD");

        const fM = moment(fromDate);
        const tM = moment(toDate);

        let prevFrom, prevTo;

        const isFullMonth = fM.date() === 1 &&
            tM.date() === fM.clone().endOf('month').date() &&
            fM.month() === tM.month() &&
            fM.year() === tM.year();

        if (isFullMonth) {
            prevFrom = fM.clone().subtract(1, 'month').startOf('month').format("YYYY-MM-DD");
            prevTo = fM.clone().subtract(1, 'month').endOf('month').format("YYYY-MM-DD");
        } else {
            const lengthDays = tM.diff(fM, "days") + 1;
            prevTo = fM.clone().subtract(1, "days").format("YYYY-MM-DD");
            prevFrom = fM.clone().subtract(lengthDays, "days").format("YYYY-MM-DD");
        }

        const diffDays = Math.max(tM.diff(fM, "days"), 1);

        // ⭐ PRODUCT FILTER
        const hasProductFilter = !!(productTypes || productName || marketplaceId);
        let asinList = [];

        if (hasProductFilter) {
            const listingFilter = {
                configId,
                profileId: Number(profileId),
                ...(marketplaceId && { marketplaceId }),
                ...(productTypes && { productType: { $in: [productTypes] } }),
                ...(productName && {
                    $or: [
                        { sku: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                        { asin: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                        { itemName: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } }
                    ]
                }),
            };
            const products = await productListingSchema.find(listingFilter).select("asin").limit(2000).lean();
            asinList = products.map(p => p.asin);
        }

        const adType = req.adType || "SP";
        const mainCampaignModel = AD_TYPE_COLLECTIONS?.[`${adType}Model`]?.campaignSchema || campaignSchema;

        const campaignsMatch = (f, t) => ({
            configId,
            profileId: Number(profileId),
            reportDate: { $gte: f, $lte: t },
        });

        const bizMatch = (f, t) => ({
            configId,
            profileId: Number(profileId),
            reportDate: { $gte: f, $lte: t },
            ...(hasProductFilter && { asin: { $in: asinList } }),
        });

        const [
            curAds,
            curDailySales,
            curBizSales,
            prevAds,
            prevDailySales,
            prevBizSales,
            cvrData,
            inventoryData,
            salesUnitsTimeline
        ] = await Promise.all([

            aggregateCampaignsAcrossAdTypes(adType, campaignSchema, [
                { $match: campaignsMatch(fromDate, toDate) },
                {
                    $group: {
                        _id: null,
                        adSales: { $sum: "$sales" },
                        adOrders: { $sum: "$orders" },
                        spend: { $sum: "$spend" },
                        clicks: { $sum: "$clicks" },
                        impressions: { $sum: "$impressions" }
                    }
                }
            ]),

            dailyOrderSalesSchema.aggregate([
                {
                    $match: {
                        profileId: Number(profileId),
                        ...(configId && { configId: mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId }),
                        date: { $gte: fromDate, $lte: toDate }
                    }
                },
                {
                    $group: {
                        _id: "$date",
                        sales: { $first: "$orderSales" }
                    }
                }
            ]),

            businessProductSalesSchema.aggregate([
                { $match: bizMatch(fromDate, toDate) },
                {
                    $group: {
                        _id: "$reportDate",
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" }
                    }
                }
            ]),

            aggregateCampaignsAcrossAdTypes(adType, campaignSchema, [
                { $match: campaignsMatch(prevFrom, prevTo) },
                {
                    $group: {
                        _id: null,
                        adSales: { $sum: "$sales" },
                        spend: { $sum: "$spend" },
                        adOrders: { $sum: "$orders" },
                        clicks: { $sum: "$clicks" },
                        impressions: { $sum: "$impressions" }
                    }
                }
            ]),

            dailyOrderSalesSchema.aggregate([
                {
                    $match: {
                        profileId: Number(profileId),
                        ...(configId && { configId: mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId }),
                        date: { $gte: prevFrom, $lte: prevTo }
                    }
                },
                {
                    $group: {
                        _id: "$date",
                        sales: { $first: "$orderSales" }
                    }
                }
            ]),

            businessProductSalesSchema.aggregate([
                { $match: bizMatch(prevFrom, prevTo) },
                {
                    $group: {
                        _id: "$reportDate",
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" }
                    }
                }
            ]),

            aggregateCampaignsAcrossAdTypes(adType, campaignSchema, [
                { $match: campaignsMatch(fromDate, toDate) },
                {
                    $group: {
                        _id: "$reportDate",
                        clicks: { $sum: "$clicks" },
                        orders: { $sum: "$orders" }
                    }
                },
                { $sort: { _id: 1 } }
            ]),

            inventorySchema.find({
                configId,
                profileId: Number(profileId),
                asin: { $in: asinList },
            }).lean(),

            businessProductSalesSchema.aggregate([
                { $match: bizMatch(fromDate, toDate) },
                { $group: { _id: "$reportDate", orders: { $sum: "$orders" } } },
                { $sort: { _id: 1 } }
            ])

        ]);

        // Under "All" the cvr series is merged from multiple ad types, so keep it
        // in chronological order (the timeline buckets consecutive dates).
        cvrData.sort((a, b) => String(a._id).localeCompare(String(b._id)));

        const ads = curAds[0] || {};
        const pAds = prevAds[0] || {};

        // 1. Calculate Current totalSales & totalOrders date by date
        const curDailyMap = {};
        curDailySales.forEach(d => {
            if (d._id && typeof d.sales === "number") {
                curDailyMap[d._id] = d.sales;
            }
        });

        let totalSales = 0;
        let totalOrders = 0;
        const curDates = new Set([...Object.keys(curDailyMap), ...curBizSales.map(b => b._id)]);

        curDates.forEach(dateStr => {
            const bizData = curBizSales.find(b => b._id === dateStr);
            if (curDailyMap[dateStr] !== undefined) {
                totalSales += curDailyMap[dateStr];
            } else if (bizData?.sales) {
                totalSales += bizData.sales;
            }
            if (bizData?.orders) {
                totalOrders += bizData.orders;
            }
        });

        // 2. Calculate Previous comparison totalSales date by date
        const prevDailyMap = {};
        prevDailySales.forEach(d => {
            if (d._id && typeof d.sales === "number") {
                prevDailyMap[d._id] = d.sales;
            }
        });

        let pTotalSales = 0;
        const prevDates = new Set([...Object.keys(prevDailyMap), ...prevBizSales.map(b => b._id)]);

        prevDates.forEach(dateStr => {
            const bizData = prevBizSales.find(b => b._id === dateStr);
            if (prevDailyMap[dateStr] !== undefined) {
                pTotalSales += prevDailyMap[dateStr];
            } else if (bizData?.sales) {
                pTotalSales += bizData.sales;
            }
        });

        const adSales = ads.adSales || 0;
        const spend = ads.spend || 0;
        const clicks = ads.clicks || 0;
        const impressions = ads.impressions || 0;
        const adOrders = ads.adOrders || 0;

        const pAdSales = pAds.adSales || 0;
        const pSpend = pAds.spend || 0;
        const pClicks = pAds.clicks || 0;
        const pImpressions = pAds.impressions || 0;
        const pAdOrders = pAds.adOrders || 0;

        const organicSales = totalSales - adSales;
        const pOrganicSales = pTotalSales - pAdSales;

        const tacos = totalSales ? (spend / totalSales) * 100 : 0;
        const acos = adSales ? (spend / adSales) * 100 : 0;
        const roas = spend ? adSales / spend : 0;
        const conversionRate = clicks ? (adOrders / clicks) * 100 : 0;
        const ctr = impressions ? (clicks / impressions) * 100 : 0;
        const cpc = clicks ? Number((spend / clicks).toFixed(2)) : 0;

        const pTacos = pTotalSales ? (pSpend / pTotalSales) * 100 : 0;
        const pAcos = pAdSales ? (pSpend / pAdSales) * 100 : 0;
        const pRoas = pSpend ? pAdSales / pSpend : 0;
        const pConversionRate = pClicks ? (pAdOrders / pClicks) * 100 : 0;
        const pCtr = pImpressions ? (pClicks / pImpressions) * 100 : 0;
        const pCpc = pClicks ? Number((pSpend / pClicks).toFixed(2)) : 0;

        const calcChange = (cur, prev) =>
            prev ? Number((((cur - prev) / prev) * 100).toFixed(2)) : 0;

        // ⭐ CVR BUCKET LOGIC
        const bucketSize = Math.ceil(diffDays / 5);
        let timeline = [];

        let bClicks = 0;
        let bOrders = 0;
        let count = 0;
        let startLabel = null;

        cvrData.forEach((d, i) => {

            if (!startLabel) startLabel = d._id;

            bClicks += d.clicks;
            bOrders += d.orders;
            count++;

            if (count === bucketSize || i === cvrData.length - 1) {

                timeline.push({
                    label: `${startLabel} to ${d._id}`,
                    cvr: bClicks ? Number(((bOrders / bClicks) * 100).toFixed(2)) : 0
                });

                bClicks = 0;
                bOrders = 0;
                count = 0;
                startLabel = null;
            }
        });

        let totalScore = 0;

        inventoryData.forEach(inv => {
            const totalStock = (inv.currentStock || 0) + (inv.inboundStock || 0) - (inv.reservedStock || 0);

            const unitsSold = salesUnitsTimeline.filter(s => s.asin === inv.asin).reduce((a, b) => a + b?.orders, 0);

            const salesPerDay = unitsSold / diffDays;
            const daysLeft = salesPerDay > 0 ? totalStock / salesPerDay : 30;

            let score = 0;

            if (daysLeft <= 0) score = 0;
            else if (daysLeft <= 7) score = 25;
            else if (daysLeft <= 20) score = 60;
            else if (daysLeft <= 60) score = 90;
            else score = 70;

            totalScore += score;
        });

        const healthScore = inventoryData.length ? Number((totalScore / inventoryData.length).toFixed(2)) : 0;

        return res.status(200).send({
            isSuccess: true,
            data: {
                prevFromDate: prevFrom,
                prevToDate: prevTo,

                totalSales: Number(totalSales.toFixed(2)),
                totalSalesChange: calcChange(totalSales, pTotalSales),
                totalSalesChangeAbs: Number((totalSales - pTotalSales).toFixed(2)),

                adSales: Number(adSales.toFixed(2)),
                adSalesChange: calcChange(adSales, pAdSales),
                adSalesChangeAbs: Number((adSales - pAdSales).toFixed(2)),

                organicSales: Number(organicSales.toFixed(2)),
                organicSalesChange: calcChange(organicSales, pOrganicSales),
                organicSalesChangeAbs: Number((organicSales - pOrganicSales).toFixed(2)),

                spend: Number(spend.toFixed(2)),
                spendChange: calcChange(spend, pSpend),
                spendChangeAbs: Number((spend - pSpend).toFixed(2)),

                tacos: Number(tacos.toFixed(2)),
                tacosChange: calcChange(tacos, pTacos),
                tacosChangeAbs: Number((tacos - pTacos).toFixed(2)),

                acos: Number(acos.toFixed(2)),
                acosChange: calcChange(acos, pAcos),
                acosChangeAbs: Number((acos - pAcos).toFixed(2)),

                roas: Number(roas.toFixed(2)),
                roasChange: calcChange(roas, pRoas),
                roasChangeAbs: Number((roas - pRoas).toFixed(2)),

                conversionRate: Number(conversionRate.toFixed(2)),
                conversionRateChange: calcChange(conversionRate, pConversionRate),
                conversionRateChangeAbs: Number((conversionRate - pConversionRate).toFixed(2)),

                ctr: Number(ctr.toFixed(2)),
                ctrChange: calcChange(ctr, pCtr),
                ctrChangeAbs: Number((ctr - pCtr).toFixed(2)),

                clicks,
                clicksChange: calcChange(clicks, pClicks),
                clicksChangeAbs: Number((clicks - pClicks).toFixed(2)),

                impressions,
                impressionsChange: calcChange(impressions, pImpressions),
                impressionsChangeAbs: Number((impressions - pImpressions).toFixed(2)),

                cpc,
                cpcChange: calcChange(cpc, pCpc),
                cpcChangeAbs: Number((cpc - pCpc).toFixed(2)),

                totalOrders,
                adOrders,
                adOrdersChange: calcChange(adOrders, pAdOrders),
                adOrdersChangeAbs: Number((adOrders - pAdOrders).toFixed(2)),

                cvrTimeline: timeline,

                healthScore,
            }
        });

    } catch (err) {
        write_logs({ message: `[getSalesDashboard Error] ${err?.message || err} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });

        return res.status(203).send({
            isSuccess: false,
            message: err.message
        });

    }
};

exports.getSalesTrendGraph = async (req, res) => {
    if (req.user?.isMockUser || req.isMockTestingUser) return require("../services/mockTestingData.service").getSalesTrendGraph(req, res);

    const rawConfigId = req?.config?.configId || req?.headers?.["x-config-id"] || req?.body?.configId;
    const configIdFilter = rawConfigId
        ? (mongoose.Types.ObjectId.isValid(rawConfigId)
            ? { $in: [String(rawConfigId), new mongoose.Types.ObjectId(rawConfigId)] }
            : String(rawConfigId))
        : null;

    try {

        let {
            profileId,
            fromDate,
            toDate,
            marketplaceId,
            productTypes,
            productName
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorProfile = await profilesSchema.findOne({
            profileId: Number(profileId),
            ...(rawConfigId ? { configId: rawConfigId } : {}),
            type: "vendor",
        }).lean();
        if (vendorProfile) {
            const vendorGraph = await getVendorSalesTrendGraph({
                configId: vendorProfile.configId,
                profileId,
                fromDate,
                toDate,
                marketplaceId,
                productTypes,
                productName,
                adType: req.adType || req.body?.adType,
            });
            return res.status(200).send({ isSuccess: true, accountType: "VENDOR", data: vendorGraph });
        }

        toDate = toDate || moment().format("YYYY-MM-DD");
        fromDate = fromDate || moment().subtract(7, "days").format("YYYY-MM-DD");

        const listingFilter = {
            profileId: Number(profileId),
            ...(configIdFilter && { configId: configIdFilter }),
            ...(marketplaceId && { marketplaceId }),
            ...(productTypes && { productType: { $in: [productTypes] } }),
            ...(productName && {
                $or: [
                    { sku: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { asin: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { itemName: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } }
                ]
            }),
        };

        const hasProductFilter = Boolean(productTypes || productName);
        let asinList = [];

        if (hasProductFilter) {
            const products = await productListingSchema.find(listingFilter).select("asin").limit(2000).lean();
            asinList = products.map(p => p.asin);
        }

        const adType = req.adType || "SP";
        const mainCampaignModel = AD_TYPE_COLLECTIONS?.[`${adType}Model`]?.campaignSchema || campaignSchema;
        const mainProductAdsModel = AD_TYPE_COLLECTIONS?.[`${adType}Model`]?.productAdsSchema || productAdsSchema;

        const matchAds = {
            profileId: Number(profileId),
            reportDate: { $gte: fromDate, $lte: toDate },
            ...(configIdFilter && { configId: configIdFilter }),
            ...(hasProductFilter && { asin: { $in: asinList } }),
        };

        const matchBusiness = {
            profileId: Number(profileId),
            reportDate: { $gte: fromDate, $lte: toDate },
            ...(configIdFilter && { configId: configIdFilter }),
            ...(hasProductFilter && { asin: { $in: asinList } }),
        };

        // Under "All" the ad metrics come from SP+SB+SD; aggregate each type's
        // collection and merge by date. The group is purely additive, and the
        // organic/total series come from non-partitioned collections (below), so
        // no double counting. For a single type this is one model, unchanged.
        const adsModels = adsModelsForAdType(adType, hasProductFilter, campaignSchema, productAdsSchema);
        const adsGroupStage = {
            $group: {
                _id: "$reportDate",
                spend: { $sum: "$spend" },
                adSales: { $sum: "$sales" },
                impressions: { $sum: "$impressions" },
                clicks: { $sum: "$clicks" },
                adOrders: { $sum: "$orders" },
            }
        };

        const [adsAggPerModel, salesAgg, dailyAgg] = await Promise.all([
            Promise.all(adsModels.map((m) => m.aggregate([{ $match: matchAds }, adsGroupStage]))),
            businessProductSalesSchema.aggregate([
                { $match: matchBusiness },
                {
                    $group: {
                        _id: "$reportDate",
                        totalSales: { $sum: "$sales" },
                        totalOrders: { $sum: "$orders" }
                    }
                }
            ]),
            dailyOrderSalesSchema.aggregate([
                {
                    $match: {
                        profileId: Number(profileId),
                        ...(configIdFilter && { configId: configIdFilter }),
                        date: { $gte: fromDate, $lte: toDate }
                    }
                },
                {
                    $group: {
                        _id: "$date",
                        sales: { $first: "$orderSales" }
                    }
                }
            ])
        ]);

        // Merge the per-ad-type daily aggregates (additive) into one series.
        const adsAgg = mergeNumericById((adsAggPerModel || []).flat());

        const adsMap = {};
        adsAgg.forEach(d => { adsMap[d._id] = d });

        const salesMap = {};
        salesAgg.forEach(d => { salesMap[d._id] = d });

        const dailyMap = {};
        dailyAgg.forEach(d => {
            if (d._id && typeof d.sales === "number") {
                dailyMap[d._id] = d.sales;
            }
        });

        let result = [];
        let current = moment(fromDate);

        while (current.isSameOrBefore(toDate)) {

            const date = current.format("YYYY-MM-DD");

            const adsData = adsMap[date] || {};
            const salesData = salesMap[date] || {};

            const spend = adsData.spend || 0;
            const adSales = adsData.adSales || 0;
            const impressions = adsData.impressions || 0;
            const clicks = adsData.clicks || 0;
            const adOrders = adsData.adOrders || 0;

            const rawTotalSales = dailyMap[date] !== undefined ? dailyMap[date] : (salesData.totalSales || 0);
            const rawTotalOrders = salesData.totalOrders || 0;

            // Total sales cannot be less than ad sales, and total orders cannot be less than ad orders
            const totalSales = Math.max(rawTotalSales, adSales);
            const totalOrders = Math.max(rawTotalOrders, adOrders);

            const profit = totalSales > 0 ? Number((totalSales - spend).toFixed(2)) : 0;
            const organicSales = totalSales > 0 && totalSales >= adSales ? Number((totalSales - adSales).toFixed(2)) : 0;
            const organicOrders = totalOrders > 0 && totalOrders >= adOrders ? (totalOrders - adOrders) : 0;

            const tacos = totalSales ? (spend / totalSales) * 100 : 0;
            const acos = adSales ? (spend / adSales) * 100 : 0;
            const roas = spend ? (adSales / spend) : 0;

            const ctr = impressions ? (clicks / impressions) * 100 : 0;
            const cpc = clicks ? (spend / clicks) : 0;

            result.push({
                date,

                // SALES
                spend: Number(spend.toFixed(2)),
                adSales: Number(adSales.toFixed(2)),
                totalSales: Number(totalSales.toFixed(2)),
                organicSales: Number(organicSales.toFixed(2)),
                profit: Number(profit.toFixed(2)),

                // PERFORMANCE
                tacos: Number(tacos.toFixed(2)),
                acos: Number(acos.toFixed(2)),
                roas: Number(roas.toFixed(2)),

                // TRAFFIC
                impressions,
                clicks,
                ctr: Number(ctr.toFixed(2)),
                cpc: Number(cpc.toFixed(2)),

                // ORDERS
                orders: totalOrders,
                adOrders,
                organicOrders
            });

            current.add(1, "day");
        }

        return res.status(200).send({
            isSuccess: true,
            data: result
        });

    } catch (error) {
        write_logs({ message: `[getSalesTrendGraph Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });

        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong",
            error: "An internal server error occurred"
        });

    }
};

exports.getTopProductsGrid = async (req, res) => {
    if (req.user?.isMockUser || req.isMockTestingUser) return require("../services/mockTestingData.service").getTopProductsGrid(req, res);

    const configId = req?.config?.configId;

    try {

        let {
            profileId,
            fromDate,
            toDate,
            marketplaceId,
            productTypes,
            productName,
            page = 1,
            limit = 10,
            fieldName = "totalSales",
            fieldOperator,
            conditions,
            extraFieldOperator,
            extraFieldValue,
            fieldValue,
            customFilter,
            sortType = "desc"
        } = req.body;
        customFilter = sanitizeQueryObject(safeJSON(customFilter));

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorProfile = await profilesSchema.findOne({
            profileId: Number(profileId),
            ...(configId ? { configId } : {}),
            type: "vendor",
        }).lean();
        if (vendorProfile) {
            const vendorGrid = await getVendorTopProductsGrid({
                configId: vendorProfile.configId,
                profileId,
                fromDate,
                toDate,
                marketplaceId,
                productTypes,
                productName,
                adType: req.adType || req.body?.adType,
                page,
                limit,
                fieldName,
                sortOrder: sortType,
                gridSearch: req.body?.gridSearch,
            });
            return res.status(200).send({ isSuccess: true, accountType: "VENDOR", total: vendorGrid.total, data: vendorGrid.data });
        }

        const currentDate = moment().format("YYYY-MM-DD");
        toDate = toDate || moment().format("YYYY-MM-DD");
        fromDate = fromDate || moment().subtract(7, "days").format("YYYY-MM-DD");

        const diffDays = Math.max(moment(toDate).diff(moment(fromDate), "days"), 1);

        const sortOrder = sortType === "asc" ? 1 : -1;

        let gridMatchStage = null;
        if (fieldName && fieldOperator && fieldValue !== undefined) {
            const firstCondition = { [fieldName]: { [fieldOperator]: Number(fieldValue) } };
            if (extraFieldOperator && extraFieldValue !== undefined) {
                const secondCondition = { [fieldName]: { [extraFieldOperator]: Number(extraFieldValue) } };
                if (conditions === "OR") {
                    gridMatchStage = { $match: { $or: [firstCondition, secondCondition] } };
                } else {
                    gridMatchStage = { $match: { $and: [firstCondition, secondCondition] } };
                }
            } else {
                gridMatchStage = { $match: firstCondition };
            }
        }

        const matchListing = {
            configId,
            profileId: Number(profileId),
            ...(marketplaceId && { marketplaceId }),
            ...(productTypes && { productType: { $in: [productTypes] } }),
            ...(productName && {
                $or: [
                    { sku: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { asin: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { itemName: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } }
                ]
            }),
        };

        const hasActiveCampaigns = await campaignSchema.exists({
            configId,
            profileId: Number(profileId),
            status: "ENABLED",
            reportDate: { $gte: moment().subtract(2, "days").format("YYYY-MM-DD") }
        });

        const adType = req.adType || "SP";
        const mainCampaignModel = AD_TYPE_COLLECTIONS?.[`${adType}Model`]?.campaignSchema || campaignSchema;

        let activeCampaigns = hasActiveCampaigns
            ? await distinctCampaignIdsForAdType(adType, campaignSchema, "campaignId", { configId, profileId: Number(profileId), status: "ENABLED", reportDate: { $eq: currentDate } })
            : await distinctCampaignIdsForAdType(adType, campaignSchema, "campaignId", { configId, profileId: Number(profileId), reportDate: { $gte: fromDate, $lte: toDate } });

        if (!activeCampaigns || !activeCampaigns.length) {
            activeCampaigns = await distinctCampaignIdsForAdType(adType, campaignSchema, "campaignId", { configId, profileId: Number(profileId), reportDate: { $gte: fromDate, $lte: toDate } });
        }

        const pipeline = [

            { $match: matchListing },

            {
                $lookup: {
                    from: "businessproductsales",
                    let: { asin: "$asin" },
                    pipeline: [
                        {
                            $match: {
                                $expr: { $eq: ["$asin", "$$asin"] },
                                configId,
                                profileId: Number(profileId),
                                reportDate: { $gte: fromDate, $lte: toDate }
                            }
                        },
                        {
                            $group: {
                                _id: "$asin",
                                totalSales: { $sum: "$sales" },
                                totalOrders: { $sum: "$orders" },
                                unitsSold: { $sum: "$orders" }
                            }
                        }
                    ],
                    as: "sales"
                }
            },

            { $unwind: { path: "$sales", preserveNullAndEmptyArrays: true } },

            ...productAdsLookupStages({
                adType,
                innerPipeline: [
                    {
                        $match: {
                            $expr: { $eq: ["$$asin", "$asins"] },
                            configId,
                            profileId: Number(profileId),
                            campaignId: { $in: activeCampaigns },
                            reportDate: { $gte: fromDate, $lte: toDate }
                        }
                    },
                    {
                        $group: {
                            _id: null,
                            adSales: { $sum: "$sales" },
                            adOrders: { $sum: "$orders" },
                            clicks: { $sum: "$clicks" },
                            spend: { $sum: "$spend" }
                        }
                    }
                ],
                sumFields: ["adSales", "adOrders", "clicks", "spend"]
            }),

            {
                $lookup: {
                    from: "inventories",
                    let: { asin: "$asin" },
                    pipeline: [
                        // Only this account's stock: the same ASIN is sold by other accounts too.
                        { $match: { $expr: { $eq: ["$asin", "$$asin"] }, configId, profileId: Number(profileId) } },
                        {
                            $group: {
                                _id: "$asin",
                                currentStock: { $sum: "$currentStock" },
                                inboundStock: { $sum: "$inboundStock" },
                                reservedStock: { $sum: "$reservedStock" }
                            }
                        }
                    ],
                    as: "inv"
                }
            },

            { $unwind: { path: "$inv", preserveNullAndEmptyArrays: true } },

            {
                $addFields: {

                    totalSales: { $ifNull: ["$sales.totalSales", 0] },
                    totalOrders: { $ifNull: ["$sales.totalOrders", 0] },
                    adSales: { $ifNull: ["$ads.adSales", 0] },
                    adOrders: { $ifNull: ["$ads.adOrders", 0] },
                    organicSales: { $subtract: [{ $ifNull: ["$sales.totalSales", 0] }, { $ifNull: ["$ads.adSales", 0] }] },
                    organicOrders: { $subtract: [{ $ifNull: ["$sales.totalOrders", 0] }, { $ifNull: ["$ads.adOrders", 0] }] },
                    spend: { $ifNull: ["$ads.spend", 0] },
                    clicks: { $ifNull: ["$ads.clicks", 0] },
                    acos: { $cond: [{ $gt: ["$ads.adSales", 0] }, { $multiply: [{ $divide: ["$ads.spend", "$ads.adSales"] }, 100] }, 0] },
                    roas: { $cond: [{ $gt: ["$ads.spend", 0] }, { $divide: ["$ads.adSales", "$ads.spend"] }, 0] },
                    cvr: { $cond: [{ $gt: ["$ads.clicks", 0] }, { $multiply: [{ $divide: ["$ads.adOrders", "$ads.clicks"] }, 100] }, 0] },
                    demand: { $add: [{ $ifNull: ["$ads.clicks", 0] }, { $ifNull: ["$sales.totalOrders", 0] }] },
                    profit: {
                        $subtract: [
                            { $ifNull: ["$sales.totalSales", 0] },
                            { $add: [{ $ifNull: ["$ads.spend", 0] }, { $multiply: [{ $ifNull: ["$sales.totalSales", 0] }, 0.30] }] }
                        ]
                    },
                    stockDays: {
                        $let: {
                            vars: {
                                totalStock: {
                                    $subtract: [
                                        { $add: [{ $ifNull: ["$inv.currentStock", 0] }, { $ifNull: ["$inv.inboundStock", 0] }] },
                                        { $ifNull: ["$inv.reservedStock", 0] }
                                    ]
                                },
                                spd: { $divide: [{ $ifNull: ["$sales.unitsSold", 0] }, diffDays] }
                            },
                            in: { $cond: [{ $gt: ["$$spd", 0] }, { $divide: ["$$totalStock", "$$spd"] }, 30] }
                        }
                    }
                }
            },

            {
                $addFields: {
                    highDemand: { $gte: ["$demand", 20] },
                    highProfit: { $gt: ["$profit", 0] }
                }
            },

            {
                $addFields: {
                    action: {
                        $switch: {
                            branches: [
                                {
                                    case: { $and: [{ $gt: ["$roas", 4] }, { $gt: ["$cvr", 10] }] },
                                    then: "SCALE"
                                },
                                {
                                    case: { $gt: ["$acos", 50] },
                                    then: "STOP"
                                },
                                {
                                    case: { $and: [{ $lt: ["$cvr", 5] }, { $gt: ["$clicks", 25] }] },
                                    then: "IMPROVE"
                                },
                                {
                                    case: { $and: ["$highDemand", "$highProfit"] },
                                    then: "SCALE"
                                },
                                {
                                    case: { $and: [{ $not: ["$highDemand"] }, "$highProfit"] },
                                    then: "IMPROVE"
                                },
                                {
                                    case: { $and: ["$highDemand", { $not: ["$highProfit"] }] },
                                    then: "OPTIMIZE"
                                },
                                {
                                    case: { $and: [{ $not: ["$highDemand"] }, { $not: ["$highProfit"] }] },
                                    then: "STOP"
                                }
                            ],
                            default: "OPTIMIZE"
                        }
                    }
                }
            },

            {
                $project: {
                    asin: 1,
                    sku: 1,

                    productImage: "$imageURL",
                    title: "$itemName",

                    totalSales: { $round: ["$totalSales", 2] },
                    adSales: { $round: ["$adSales", 2] },
                    organicSales: { $round: ["$organicSales", 2] },

                    totalOrders: 1,
                    adOrders: 1,
                    organicOrders: 1,

                    acos: { $round: ["$acos", 2] },
                    cvr: { $round: ["$cvr", 2] },
                    stockDays: { $round: ["$stockDays", 0] },

                    action: 1
                }
            },

            ...(gridMatchStage ? [gridMatchStage] : []),
            ...(customFilter && Object.keys(customFilter).length > 0 ? [{ $match: customFilter }] : []),
            { $sort: { [fieldName || "totalSales"]: sortOrder || "desc" } },

            {
                $facet: {
                    data: [
                        { $skip: (page - 1) * parseInt(limit) },
                        { $limit: parseInt(limit) }
                    ],
                    total: [
                        { $count: "count" }
                    ]
                }
            }
        ];

        const result = await productListingSchema.aggregate(pipeline);

        return res.status(200).send({
            isSuccess: true,
            total: result[0].total[0]?.count || 0,
            data: result[0].data
        });

    } catch (err) {
        write_logs({ message: `[getTopProductsGrid Error] ${err?.message || err} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });

        return res.status(203).send({
            isSuccess: false,
            message: err.message
        });

    }
};

exports.getProductDecisionMatrix = async (req, res) => {
    if (req.user?.isMockUser || req.isMockTestingUser) return require("../services/mockTestingData.service").getProductDecisionMatrix(req, res);

    const configId = req?.config?.configId;

    try {

        let {
            profileId,
            fromDate,
            toDate,
            marketplaceId,
            productTypes,
            productName
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorProfile = await profilesSchema.findOne({
            profileId: Number(profileId),
            ...(configId ? { configId } : {}),
            type: "vendor",
        }).lean();
        if (vendorProfile) {
            const vendorMatrix = await getVendorProductDecisionMatrix({
                configId: vendorProfile.configId,
                profileId,
                fromDate,
                toDate,
                marketplaceId,
                productTypes,
                productName,
                adType: req.adType || req.body?.adType,
            });
            return res.status(200).send({ isSuccess: true, accountType: "VENDOR", data: vendorMatrix });
        }

        const currentDate = moment().format("YYYY-MM-DD");
        toDate = toDate || moment().format("YYYY-MM-DD");
        fromDate = fromDate || moment().subtract(7, "days").format("YYYY-MM-DD");

        const matchListing = {
            configId,
            profileId: Number(profileId),
            ...(marketplaceId && { marketplaceId }),
            ...(productTypes && { productType: { $in: [productTypes] } }),
            ...(productName && {
                $or: [
                    { sku: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { asin: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { itemName: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } }
                ]
            }),
        };

        const hasActiveCampaigns = await campaignSchema.exists({
            configId,
            profileId: Number(profileId),
            status: "ENABLED",
            reportDate: { $gte: moment().subtract(2, "days").format("YYYY-MM-DD") }
        });

        const adType = req.adType || "SP";
        const mainCampaignModel = AD_TYPE_COLLECTIONS?.[`${adType}Model`]?.campaignSchema || campaignSchema;

        let activeCampaigns = hasActiveCampaigns
            ? await distinctCampaignIdsForAdType(adType, campaignSchema, "campaignId", { configId, profileId: Number(profileId), status: "ENABLED", reportDate: { $eq: currentDate } })
            : await distinctCampaignIdsForAdType(adType, campaignSchema, "campaignId", { configId, profileId: Number(profileId), reportDate: { $gte: fromDate, $lte: toDate } });

        if (!activeCampaigns || !activeCampaigns.length) {
            activeCampaigns = await distinctCampaignIdsForAdType(adType, campaignSchema, "campaignId", { configId, profileId: Number(profileId), reportDate: { $gte: fromDate, $lte: toDate } });
        }

        const pipeline = [

            { $match: matchListing },

            {
                $lookup: {
                    from: "businessproductsales",
                    let: { asin: "$asin" },
                    pipeline: [
                        {
                            $match: {
                                $expr: { $eq: ["$asin", "$$asin"] },
                                configId,
                                profileId: Number(profileId),
                                reportDate: { $gte: fromDate, $lte: toDate }
                            }
                        },
                        {
                            $group: {
                                _id: "$asin",
                                totalSales: { $sum: "$sales" },
                                totalOrders: { $sum: "$orders" }
                            }
                        }
                    ],
                    as: "sales"
                }
            },

            { $unwind: { path: "$sales", preserveNullAndEmptyArrays: true } },

            ...productAdsLookupStages({
                adType,
                innerPipeline: [
                    {
                        $match: {
                            $expr: { $eq: ["$$asin", "$asins"] },
                            configId,
                            profileId: Number(profileId),
                            campaignId: { $in: activeCampaigns },
                            reportDate: { $gte: fromDate, $lte: toDate }
                        }
                    },
                    {
                        $group: {
                            _id: null,
                            adSales: { $sum: "$sales" },
                            clicks: { $sum: "$clicks" },
                            spend: { $sum: "$spend" },
                            adOrders: { $sum: "$orders" }
                        }
                    }
                ],
                sumFields: ["adSales", "clicks", "spend", "adOrders"]
            }),

            {
                $addFields: {

                    revenue: { $ifNull: ["$sales.totalSales", 0] },
                    spend: { $ifNull: ["$ads.spend", 0] },
                    clicks: { $ifNull: ["$ads.clicks", 0] },
                    orders: { $ifNull: ["$sales.totalOrders", 0] },
                    acos: { $cond: [{ $gt: ["$ads.adSales", 0] }, { $multiply: [{ $divide: ["$ads.spend", "$ads.adSales"] }, 100] }, 0] },
                    roas: { $cond: [{ $gt: ["$ads.spend", 0] }, { $divide: ["$ads.adSales", "$ads.spend"] }, 0] },
                    cvr: { $cond: [{ $gt: ["$ads.clicks", 0] }, { $multiply: [{ $divide: ["$ads.adOrders", "$ads.clicks"] }, 100] }, 0] },
                    demand: { $add: [{ $ifNull: ["$ads.clicks", 0] }, { $ifNull: ["$sales.totalOrders", 0] }] },
                    profit: {
                        $subtract: [
                            { $ifNull: ["$sales.totalSales", 0] },
                            { $add: [{ $ifNull: ["$ads.spend", 0] }, { $multiply: [{ $ifNull: ["$sales.totalSales", 0] }, 0.30] }] }
                        ]
                    }
                }
            },

            {
                $addFields: {
                    highDemand: { $gte: ["$demand", 20] },
                    highProfit: { $gt: ["$profit", 0] }
                }
            },

            {
                $addFields: {
                    action: {
                        $switch: {
                            branches: [
                                { case: { $and: [{ $gt: ["$roas", 4] }, { $gt: ["$cvr", 10] }] }, then: "scale" },
                                { case: { $gt: ["$acos", 50] }, then: "stop" },
                                { case: { $and: [{ $lt: ["$cvr", 5] }, { $gt: ["$clicks", 25] }] }, then: "improve" },
                                { case: { $and: ["$highDemand", "$highProfit"] }, then: "scale" },
                                { case: { $and: [{ $not: ["$highDemand"] }, "$highProfit"] }, then: "improve" },
                                { case: { $and: ["$highDemand", { $not: ["$highProfit"] }] }, then: "optimize" },
                                { case: { $and: [{ $not: ["$highDemand"] }, { $not: ["$highProfit"] }] }, then: "stop" }
                            ],
                            default: "optimize"
                        }
                    }
                }
            },

            {
                $group: {
                    _id: "$action",
                    count: { $sum: 1 }
                }
            }

        ];

        const data = await productListingSchema.aggregate(pipeline);

        let matrix = {
            scale: 0,
            improve: 0,
            optimize: 0,
            stop: 0
        };

        data.forEach(d => { matrix[d._id] = d.count });

        return res.status(200).send({
            isSuccess: true,
            data: matrix
        });

    } catch (error) {
        write_logs({ message: `[getProductDecisionMatrix Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });

        return res.status(203).send({
            isSuccess: false,
            message: "An internal server error occurred"
        });

    }
};

exports.getDashboardInsights = async (req, res) => {
    if (req.user?.isMockUser || req.isMockTestingUser) return require("../services/mockTestingData.service").getDashboardInsights(req, res);

    const configId = req?.config?.configId;
    const configObjectId = configId && mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId;

    try {

        let {
            profileId,
            fromDate,
            toDate,
            marketplaceId,
            productTypes,
            productName,
            page = 1,
            limit = 15,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorProfile = await profilesSchema.findOne({
            profileId: Number(profileId),
            ...(configId ? { configId } : {}),
            type: "vendor",
        }).lean();
        if (vendorProfile) {
            const vendorInsights = await getVendorDashboardInsights({
                configId: vendorProfile.configId,
                profileId,
                fromDate,
                toDate,
                marketplaceId,
                productTypes,
                productName,
                adType: req.adType || req.body?.adType,
                page,
                limit,
            });
            return res.status(200).send({ ...vendorInsights, accountType: "VENDOR" });
        }

        page = Math.max(1, Number(page) || 1);
        limit = Math.max(1, Math.min(100, Number(limit) || 15));
        const skip = (page - 1) * limit;

        const currentDate = moment().format("YYYY-MM-DD");
        toDate = toDate || moment().format("YYYY-MM-DD");
        fromDate = fromDate || moment().subtract(7, "days").format("YYYY-MM-DD");

        const cacheKey = `smart_insights:${req.adType || "SP"}:${profileId}:${configId || "all"}:${fromDate}:${toDate}:${marketplaceId || "all"}:${productTypes || "all"}:${productName || "all"}:${page}:${limit}`;
        try {
            const cached = await getCacheWithLog(cacheKey);
            if (cached) {
                return res.status(200).send(typeof cached === "string" ? JSON.parse(cached) : cached);
            }
        } catch (_) { }

        const diffDays = Math.max(moment(toDate).diff(moment(fromDate), "days"), 1);

        const CLICK_THRESHOLD = 10 * diffDays;

        const matchListing = {
            configId: configObjectId,
            profileId: Number(profileId),
            ...(marketplaceId && { marketplaceId }),
            ...(productTypes && { productType: { $in: [productTypes] } }),
            ...(productName && {
                $or: [
                    { sku: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { asin: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } },
                    { itemName: { $regex: new RegExp(RegExp.escape(`${productName}`?.trim()), "i") } }
                ]
            }),
        };

        const adType = req.adType || "SP";
        const mainCampaignModel = AD_TYPE_COLLECTIONS?.[`${adType}Model`]?.campaignSchema || campaignSchema;

        // Fetch matched listings first (indexed by configId, profileId)
        const listings = await productListingSchema.find(matchListing)
            .select("asin sku itemName productType")
            .lean();

        if (!listings || !listings.length) {
            const emptyPayload = {
                isSuccess: true,
                data: [],
                pagination: {
                    page,
                    limit,
                    total: 0,
                    hasMore: false
                }
            };
            try {
                await setCacheWithLog(cacheKey, JSON.stringify(emptyPayload), 600);
            } catch (_) { }
            return res.status(200).send(emptyPayload);
        }

        const listingAsins = listings.map(l => l.asin).filter(Boolean);

        // Fetch active campaigns, sales, and inventory in parallel
        const activeCampaignsPromise = (async () => {
            let active = await distinctCampaignIdsForAdType(adType, mainCampaignModel, "campaignId", {
                configId: configObjectId,
                profileId: Number(profileId),
                status: "ENABLED",
                reportDate: { $gte: moment().subtract(2, "days").format("YYYY-MM-DD") }
            });
            if (!active || !active.length) {
                active = await distinctCampaignIdsForAdType(adType, mainCampaignModel, "campaignId", {
                    configId: configObjectId,
                    profileId: Number(profileId),
                    reportDate: { $gte: fromDate, $lte: toDate }
                });
            }
            return active || [];
        })();

        const salesPromise = businessProductSalesSchema.aggregate([
            {
                $match: {
                    configId: configObjectId,
                    profileId: Number(profileId),
                    asin: { $in: listingAsins },
                    reportDate: { $gte: fromDate, $lte: toDate }
                }
            },
            {
                $group: {
                    _id: "$asin",
                    revenue: { $sum: "$sales" },
                    orders: { $sum: "$orders" }
                }
            }
        ]);

        const invPromise = inventorySchema.aggregate([
            {
                $match: {
                    configId: configObjectId,
                    profileId: Number(profileId),
                    asin: { $in: listingAsins }
                }
            },
            {
                $group: {
                    _id: "$asin",
                    currentStock: { $sum: "$currentStock" },
                    inboundStock: { $sum: "$inboundStock" },
                    reservedStock: { $sum: "$reservedStock" }
                }
            }
        ]);

        const [activeCampaigns, salesList, invList] = await Promise.all([
            activeCampaignsPromise,
            salesPromise,
            invPromise
        ]);

        // Fetch product ads across ad type collections
        const adsModels = adsModelsForAdType(adType);
        const adsPromises = adsModels.map(m => m.aggregate([
            {
                $match: {
                    configId: configObjectId,
                    profileId: Number(profileId),
                    asins: { $in: listingAsins },
                    ...(activeCampaigns && activeCampaigns.length > 0 && { campaignId: { $in: activeCampaigns } }),
                    reportDate: { $gte: fromDate, $lte: toDate }
                }
            },
            {
                $group: {
                    _id: "$asins",
                    adSales: { $sum: "$sales" },
                    spend: { $sum: "$spend" },
                    clicks: { $sum: "$clicks" },
                    adOrders: { $sum: "$orders" }
                }
            }
        ]));

        const adsResultsList = await Promise.all(adsPromises);

        const salesMap = new Map();
        for (const s of salesList || []) {
            if (s._id) salesMap.set(s._id, s);
        }

        const adsMap = new Map();
        for (const chunk of adsResultsList || []) {
            for (const a of chunk || []) {
                if (!a._id) continue;
                const existing = adsMap.get(a._id) || { adSales: 0, spend: 0, clicks: 0, adOrders: 0 };
                existing.adSales += (a.adSales || 0);
                existing.spend += (a.spend || 0);
                existing.clicks += (a.clicks || 0);
                existing.adOrders += (a.adOrders || 0);
                adsMap.set(a._id, existing);
            }
        }

        const invMap = new Map();
        for (const inv of invList || []) {
            if (inv._id) invMap.set(inv._id, inv);
        }

        const insights = [];
        const seenAsins = new Set();

        for (const item of listings) {
            const asin = item.asin;
            if (!asin || seenAsins.has(asin)) continue;

            const ads = adsMap.get(asin);
            if (!ads) continue; // requireAds: only include listings with ads activity

            const sales = salesMap.get(asin) || { revenue: 0, orders: 0 };
            const inv = invMap.get(asin) || { currentStock: 0, inboundStock: 0, reservedStock: 0 };

            const spend = ads.spend || 0;
            const clicks = ads.clicks || 0;
            const adSales = ads.adSales || 0;
            const adOrders = ads.adOrders || 0;
            const acos = adSales > 0 ? (spend / adSales) * 100 : 0;
            const roas = spend > 0 ? adSales / spend : 0;
            const cvr = clicks > 0 ? (adOrders / clicks) * 100 : 0;

            const totalStock = (inv.currentStock || 0) + (inv.inboundStock || 0) - (inv.reservedStock || 0);
            const spd = (sales.orders || 0) / diffDays;
            const stockDays = spd > 0 ? totalStock / spd : 30;

            const roasValue = Math.round(roas * 10) / 10;
            const acosValue = Math.round(acos);
            const cvrValue = Math.round(cvr * 10) / 10;
            const clicksValue = Math.round(clicks);
            const stockDaysValue = Math.round(stockDays);

            let type = null;
            if (roas > 4) {
                type = "scale";
            } else if (acos > 50) {
                type = "stop";
            } else if (clicks > CLICK_THRESHOLD && cvr < 5) {
                type = "fix";
            } else if (stockDays < 5) {
                type = "optimize";
            }

            if (!type) continue;
            seenAsins.add(asin);

            let message = "";
            let smallMessage = "";
            const skuStr = item.sku || "";

            if (type === "scale") {
                message = `Increase budget to scale sales for ${skuStr}`;
                smallMessage = `(ROAS ${roasValue})`;
            } else if (type === "stop") {
                message = `Reduce bids or pause ads for ${skuStr}`;
                smallMessage = `(ACOS ${acosValue}%)`;
            } else if (type === "fix") {
                message = `Improve listing quality for ${skuStr}`;
                smallMessage = `(High clicks ${clicksValue}, Low CVR ${cvrValue}%)`;
            } else if (type === "optimize") {
                message = `Reduce ad spend to avoid stock-out for ${skuStr}`;
                smallMessage = `(Only ${stockDaysValue} days stock left)`;
            }

            insights.push({
                asin,
                type,
                message,
                smallMessage
            });
        }

        const total = insights.length;
        const pagedData = insights.slice(skip, skip + limit);

        const responsePayload = {
            isSuccess: true,
            data: pagedData,
            pagination: {
                page,
                limit,
                total,
                hasMore: (page * limit) < total
            }
        };

        try {
            await setCacheWithLog(cacheKey, JSON.stringify(responsePayload), 600);
        } catch (_) { }

        return res.status(200).send(responsePayload);

    } catch (err) {
        write_logs({ message: `[getDashboardInsights Error] ${err?.message || err} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });

        return res.status(203).send({
            isSuccess: false,
            message: err.message
        });

    }
};

exports.getGlobalInventorySettings = async (req, res) => {
    try {

        const { profileId } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const filter = { profileId: Number(profileId), isActive: true };

        let data = await globalInventorySettingSchema.findOne(filter).lean();

        if (!data) {
            data = await globalInventorySettingSchema.create({
                profileId: Number(profileId),
                createdBy: req?.user?._id,
            });
        }

        return res.status(200).send({
            isSuccess: true,
            data,
        });

    } catch (e) {
        write_logs({ message: `[getGlobalInventorySettings Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

exports.saveGlobalInventorySettings = async (req, res) => {
    try {

        const {
            profileId,
            bufferDays,
            transitDays,
            coverageDays,
            leadTimeDays,
            alertThreshold,
            isAlertActive,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const updateData = {
            updatedBy: req?.user?._id,
        };

        if (bufferDays !== undefined)
            updateData.bufferDays = bufferDays;

        if (transitDays !== undefined)
            updateData.transitDays = transitDays;

        if (coverageDays !== undefined)
            updateData.coverageDays = coverageDays;

        if (leadTimeDays !== undefined)
            updateData.leadTimeDays = leadTimeDays;

        if (alertThreshold !== undefined)
            updateData.alertThreshold = alertThreshold;

        if (isAlertActive !== undefined)
            updateData.isAlertActive = isAlertActive;

        const data = await globalInventorySettingSchema.findOneAndUpdate(
            { profileId: Number(profileId) },
            {
                $set: updateData,
                $setOnInsert: {
                    profileId: Number(profileId),
                    createdBy: req?.user?._id,
                },
            },
            {
                new: true,
                upsert: true,
            }
        ).lean();

        await logAudit("FBA_CONFIGURATION", `Global inventory settings updated successfully.`, { bufferDays, transitDays, coverageDays, alertThreshold, alertActive: isAlertActive }, req?.user?.id);

        return res.status(200).send({
            isSuccess: true,
            message: "Global inventory settings saved successfully",
            data,
        });

    } catch (e) {
        write_logs({
            message: `[saveGlobalInventorySettings Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

exports.getASINInventorySettings = async (req, res) => {
    try {

        const {
            profileId,
            asin,
            sku,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const filter = {
            profileId: Number(profileId),
            isActive: true,
            ...(asin && { asin: asin.toUpperCase() }),
            ...(sku && { sku }),
        };

        const data = await asinInventorySettingSchema.findOne(filter).lean();

        return res.status(200).send({
            isSuccess: true,
            data,
        });

    } catch (e) {
        write_logs({
            message: `[getASINInventorySettings Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

exports.saveASINInventorySettings = async (req, res) => {
    try {

        const {
            profileId,
            asin,
            sku,
            bufferDays,
            transitDays,
            coverageDays,
            leadTimeDays,
            alertThreshold,
            isAlertActive,
        } = req.body;

        if (!profileId || !asin || !sku) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id, ASIN, and SKU required!"
            });
        }

        const updateData = {
            updatedBy: req?.user?._id,
        };

        if (sku !== undefined)
            updateData.sku = sku;

        if (bufferDays !== undefined)
            updateData.bufferDays = bufferDays;

        if (transitDays !== undefined)
            updateData.transitDays = transitDays;

        if (coverageDays !== undefined)
            updateData.coverageDays = coverageDays;

        if (leadTimeDays !== undefined)
            updateData.leadTimeDays = leadTimeDays;

        if (alertThreshold !== undefined)
            updateData.alertThreshold = alertThreshold;

        if (isAlertActive !== undefined)
            updateData.isAlertActive = isAlertActive;

        const data = await asinInventorySettingSchema.findOneAndUpdate(
            {
                profileId: Number(profileId),
                asin: asin.toUpperCase(),
                sku: sku,
            },
            {
                $set: updateData,
                $setOnInsert: {
                    profileId: Number(profileId),
                    asin: asin.toUpperCase(),
                    createdBy: req?.user?._id,
                },
            },
            {
                new: true,
                upsert: true,
            }
        ).lean();

        const product = await productListingSchema?.findOne({ profileId: Number(profileId), asin })
        if (!product) return res.status(203).send({ isSuccess: false, message: "Product not found!" });

        await logAudit("FBA_CONFIGURATION", `ASIN ${asin} inventory settings updated successfully.`, { itemName: product?.itemName, asin, sku, bufferDays, transitDays, coverageDays, alertThreshold, alertActive: isAlertActive }, req?.user?.id);

        return res.status(200).send({
            isSuccess: true,
            message: "ASIN inventory settings saved successfully",
            data,
        });

    } catch (e) {
        write_logs({
            message: `[saveASINInventorySettings Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

exports.deleteASINInventorySettings = async (req, res) => {
    try {
        const { profileId, asin, sku } = req.body;

        if (!profileId || !asin) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id and ASIN required!"
            });
        }

        await asinInventorySettingSchema.deleteOne({
            profileId: Number(profileId),
            asin: asin.toUpperCase(),
            ...(sku && { sku })
        });

        return res.status(200).send({
            isSuccess: true,
            message: "Settings reset to global defaults successfully"
        });

    } catch (e) {
        write_logs({
            message: `[deleteASINInventorySettings Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

exports.inventoryForecastCommonPipeline = ({ configId, profileId, fromDate, toDate, search, status, vendorCtx = null }) => {

    const isVendor = Boolean(vendorCtx?.isVendor && vendorCtx?.activeVendorCfg);
    const allowedAsins = isVendor && Array.isArray(vendorCtx.allowedAsins) && vendorCtx.allowedAsins.length > 0
        ? vendorCtx.allowedAsins
        : null;

    // =========================================================
    // DATE LOGIC
    // =========================================================

    const endDate = toDate || moment().format("YYYY-MM-DD");
    const startDate = fromDate || moment(endDate).subtract(30, "days").format("YYYY-MM-DD");

    const last7DaysDate = moment(endDate).subtract(7, "days").format("YYYY-MM-DD");
    const last14DaysDate = moment(endDate).subtract(14, "days").format("YYYY-MM-DD");
    const last30DaysDate = moment(endDate).subtract(30, "days").format("YYYY-MM-DD");
    const last60DaysDate = moment(endDate).subtract(60, "days").format("YYYY-MM-DD");
    const last90DaysDate = moment(endDate).subtract(90, "days").format("YYYY-MM-DD");

    // =========================================================
    // MATCH QUERY
    // =========================================================

    const matchQuery = isVendor
        ? {
            profileId: Number(profileId),
            accountType: "VENDOR",
            ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
            ...(allowedAsins ? { asin: { $in: allowedAsins } } : {}),
        }
        : { configId, profileId: Number(profileId), fulfillmentType: "FBA" };

    if (search) {
        const escaped = escapeInventoryRegex(`${search}`.trim());
        matchQuery.$or = [
            { asin: { $regex: new RegExp(escaped, "i") } },
            { sku: { $regex: new RegExp(escaped, "i") } },
            { name: { $regex: new RegExp(escaped, "i") } },
        ];
    }

    const salesLookupStage = isVendor
        ? {
            $lookup: {
                from: "vendorsales",
                let: { asin: "$asin", profileId: "$profileId" },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: [
                                    { $eq: ["$asin", "$$asin"] },
                                    { $eq: ["$profileId", "$$profileId"] },
                                    ...(vendorCtx.vendorId ? [{ $eq: ["$vendorId", vendorCtx.vendorId] }] : []),
                                ],
                            },
                        },
                    },
                    { $match: { reportDate: { $gte: last90DaysDate, $lte: endDate } } },
                    {
                        $addFields: {
                            demandUnits: {
                                $cond: [
                                    { $gt: [{ $ifNull: ["$orderedUnits", 0] }, 0] },
                                    { $ifNull: ["$orderedUnits", 0] },
                                    { $ifNull: ["$shippedUnits", 0] },
                                ],
                            },
                        },
                    },
                    {
                        $group: {
                            _id: null,
                            last7DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last7DaysDate] }, "$demandUnits", 0] } },
                            last14DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last14DaysDate] }, "$demandUnits", 0] } },
                            last30DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last30DaysDate] }, "$demandUnits", 0] } },
                            last60DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last60DaysDate] }, "$demandUnits", 0] } },
                            last90DaysOrders: { $sum: "$demandUnits" },
                        },
                    },
                    {
                        $addFields: {
                            avg7Days: { $divide: ["$last7DaysOrders", 7] },
                            avg14Days: { $divide: ["$last14DaysOrders", 14] },
                            avg30Days: { $divide: ["$last30DaysOrders", 30] },
                            avg60Days: { $divide: ["$last60DaysOrders", 60] },
                            avg90Days: { $divide: ["$last90DaysOrders", 90] },
                        },
                    },
                    {
                        $addFields: {
                            weighted30: {
                                $add: [
                                    { $multiply: ["$avg7Days", 0.5] },
                                    { $multiply: ["$avg14Days", 0.3] },
                                    { $multiply: ["$avg30Days", 0.2] },
                                ],
                            },
                        },
                    },
                    {
                        $addFields: {
                            weightedADS: {
                                $cond: [
                                    { $gt: ["$weighted30", 0] },
                                    "$weighted30",
                                    { $cond: [{ $gt: ["$avg60Days", 0] }, "$avg60Days", "$avg90Days"] },
                                ],
                            },
                        },
                    },
                ],
                as: "salesData",
            },
        }
        : {
            $lookup: {
                from: "businessproductsales",
                let: { asin: "$asin", profileId: "$profileId", configId: "$configId", currentStock: "$currentStock" },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: [
                                    { $eq: ["$asin", "$$asin"] },
                                    { $eq: ["$profileId", "$$profileId"] },
                                    { $eq: ["$configId", "$$configId"] },
                                ]
                            }
                        }
                    },
                    { $match: { reportDate: { $gte: last30DaysDate, $lte: endDate } } },
                    {
                        $group: {
                            _id: null,
                            last7DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last7DaysDate] }, "$orders", 0] } },
                            last14DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last14DaysDate] }, "$orders", 0] } },
                            last30DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last30DaysDate] }, "$orders", 0] } },
                        }
                    },
                    {
                        $addFields: {
                            avg7Days: { $cond: [{ $lte: ["$$currentStock", 0] }, 0, { $divide: ["$last7DaysOrders", 7] }] },
                            avg14Days: { $cond: [{ $lte: ["$$currentStock", 0] }, 0, { $divide: ["$last14DaysOrders", 14] }] },
                            avg30Days: { $cond: [{ $lte: ["$$currentStock", 0] }, 0, { $divide: ["$last30DaysOrders", 30] }] },
                        }
                    },
                    {
                        $addFields: {
                            weightedADS: {
                                $add: [
                                    { $multiply: ["$avg7Days", 0.5] },
                                    { $multiply: ["$avg14Days", 0.3] },
                                    { $multiply: ["$avg30Days", 0.2] }
                                ]
                            }
                        }
                    }
                ],
                as: "salesData"
            }
        };

    return [
        { $match: matchQuery },
        {
            $lookup: {
                from: "productlistings",
                let: { asin: "$asin", sku: "$sku", profileId: "$profileId", configId: "$configId" },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: isVendor
                                    ? [
                                        { $eq: ["$asin", "$$asin"] },
                                        { $eq: ["$profileId", "$$profileId"] },
                                    ]
                                    : [
                                        { $eq: ["$asin", "$$asin"] },
                                        { $eq: ["$sku", "$$sku"] },
                                        { $eq: ["$profileId", "$$profileId"] },
                                        { $eq: ["$configId", "$$configId"] },
                                    ]
                            }
                        }
                    },
                    {
                        $project: {
                            itemName: 1,
                            imageURL: 1,
                            sellingPrice: 1,
                            productType: 1,
                        }
                    },
                    ...(isVendor ? [{ $limit: 1 }] : [])

                ],
                as: "productData"
            }
        },
        { $unwind: { path: "$productData", preserveNullAndEmptyArrays: true } },
        {
            $lookup: {
                from: "asininventorysettings",
                let: { asin: "$asin", profileId: "$profileId", configId: "$configId" },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: [
                                    { $eq: ["$asin", "$$asin"] },
                                    { $eq: ["$profileId", "$$profileId"] },
                                ]
                            }
                        }
                    }

                ],
                as: "asinSetting"
            }
        },
        { $unwind: { path: "$asinSetting", preserveNullAndEmptyArrays: true } },
        {
            $lookup: {
                from: "globalinventorysettings",
                let: { profileId: "$profileId", configId: "$configId" },
                pipeline: [
                    { $match: { $expr: { $and: [{ $eq: ["$profileId", "$$profileId"] }] } } }
                ],
                as: "globalSetting"
            }
        },
        { $unwind: { path: "$globalSetting", preserveNullAndEmptyArrays: true } },
        salesLookupStage,
        { $unwind: { path: "$salesData", preserveNullAndEmptyArrays: true } },
        {
            $addFields: {
                effectiveBufferDays: { $ifNull: ["$asinSetting.bufferDays", "$globalSetting.bufferDays", 7] },
                effectiveTransitDays: { $ifNull: ["$asinSetting.transitDays", "$globalSetting.transitDays", 14] },
                effectiveCoverageDays: { $ifNull: ["$asinSetting.coverageDays", "$globalSetting.coverageDays", 30] },
                effectiveLeadTimeDays: { $ifNull: ["$asinSetting.leadTimeDays", "$globalSetting.leadTimeDays", 0] },
                effectiveAlertThreshold: { $ifNull: ["$asinSetting.alertThreshold", "$globalSetting.alertThreshold", 51] },
                isAlertActive: { $ifNull: ["$asinSetting.isAlertActive", "$globalSetting.isAlertActive", true] },
                isCustomSetting: { $gt: [{ $size: { $objectToArray: { $ifNull: ["$asinSetting", {}] } } }, 0] },
            }
        },
        {
            $addFields: {
                salesPerDay: { $ifNull: ["$salesData.weightedADS", 0] },
                availableInventory: isVendor
                    ? {
                        $max: [
                            { $add: [{ $ifNull: ["$currentStock", 0] }, { $ifNull: ["$inboundStock", 0] }] },
                            0
                        ]
                    }
                    : {
                        $subtract: [
                            { $add: [{ $ifNull: ["$currentStock", 0] }, { $ifNull: ["$inboundStock", 0] }] },
                            { $ifNull: ["$reservedStock", 0] }
                        ]
                    },
            }
        },
        {
            $addFields: {
                doi: {
                    $cond: [
                        { $gt: ["$salesPerDay", 0] },
                        { $divide: ["$availableInventory", "$salesPerDay"] },
                        0
                    ]
                },
                reorderPoint: {
                    $multiply: ["$salesPerDay", { $add: ["$effectiveTransitDays", "$effectiveBufferDays"] }]
                },
            }
        },
        {
            $addFields: {
                recommendedShipmentQty: {
                    $max: [
                        {
                            $subtract: [{ $multiply: ["$salesPerDay", { $add: ["$effectiveTransitDays", "$effectiveBufferDays", "$effectiveCoverageDays"] }] }, "$availableInventory"]
                        },
                        0
                    ]
                }
            }
        },
        {
            $addFields: {
                inventoryForecastStatus: {
                    $switch: {
                        branches: [
                            {
                                case: { $lte: ["$salesPerDay", 0] },
                                then: "NO_SALES"
                            },
                            {
                                case: { $lt: ["$doi", "$effectiveTransitDays"] },
                                then: "URGENT"
                            },
                            {
                                case: { $lt: ["$doi", { $add: ["$effectiveTransitDays", "$effectiveBufferDays"] }] },
                                then: "PLAN_SHIPMENT"
                            },
                            {
                                case: { $gt: ["$doi", { $add: ["$effectiveTransitDays", "$effectiveBufferDays", "$effectiveCoverageDays"] }] },
                                then: "OVERSTOCK"
                            },
                        ],
                        default: "HEALTHY"
                    }
                },
                shouldTriggerAlert: {
                    $and: [
                        { $eq: ["$isAlertActive", true] },
                        { $gt: ["$salesPerDay", 0] },
                        { $ifNull: [{ $lt: ["$doi", "$effectiveAlertThreshold"] }, false] },
                    ]
                }
            }
        },
        ...(status ? [{ $match: { inventoryForecastStatus: status } }] : []),
        {
            $project: {

                asin: 1,
                sku: 1,

                productName: "$productData.itemName",

                imageURL: "$productData.imageURL",

                sellingPrice: "$productData.sellingPrice",

                currentStock: 1,
                inboundStock: 1,
                reservedStock: 1,

                availableInventory: 1,

                avg7DaysSales: { $round: ["$salesData.avg7Days", 2] },
                avg14DaysSales: { $round: ["$salesData.avg14Days", 2] },
                avg30DaysSales: { $round: ["$salesData.avg30Days", 2] },
                last7DaysDemand: { $ifNull: ["$salesData.last7DaysOrders", 0] },
                last14DaysDemand: { $ifNull: ["$salesData.last14DaysOrders", 0] },
                last30DaysDemand: { $ifNull: ["$salesData.last30DaysOrders", 0] },
                last60DaysDemand: { $ifNull: ["$salesData.last60DaysOrders", 0] },
                last90DaysDemand: { $ifNull: ["$salesData.last90DaysOrders", 0] },
                forecast7Days: { $round: [{ $multiply: ["$salesPerDay", 7] }, 0] },
                forecast14Days: { $round: [{ $multiply: ["$salesPerDay", 14] }, 0] },
                forecast30Days: { $round: [{ $multiply: ["$salesPerDay", 30] }, 0] },
                forecast60Days: { $round: [{ $multiply: ["$salesPerDay", 60] }, 0] },
                forecast90Days: { $round: [{ $multiply: ["$salesPerDay", 90] }, 0] },
                salesPerDay: { $round: ["$salesPerDay", 2] },
                doi: { $round: ["$doi", 2] },
                reorderPoint: { $round: ["$reorderPoint", 0] },
                recommendedShipmentQty: { $round: ["$recommendedShipmentQty", 0] },

                effectiveBufferDays: 1,
                effectiveTransitDays: 1,
                effectiveCoverageDays: 1,
                effectiveAlertThreshold: 1,
                isAlertActive: 1,
                isCustomSetting: 1,

                inventoryForecastStatus: 1,

                shouldTriggerAlert: 1,

                agingBucket: 1,
                deadInventoryStatus: 1,
                suggestion: 1,

                lastNotifiedAt: 1,
                createdAt: 1,
            }
        },
    ]

};

exports.getInventoryForecastGrid = async (req, res) => {

    const configId = req?.config?.configId;

    try {

        const {
            profileId,
            fromDate,
            toDate,
            search,
            status,
            page = 1,
            limit = 20,
            sort = "doi",
            order = -1,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const allowedSortFields = ["asin", "sku", "productName", "currentStock", "inboundStock", "reservedStock", "availableInventory", "avg7DaysSales", "avg14DaysSales", "avg30DaysSales", "salesPerDay", "doi", "reorderPoint", "recommendedShipmentQty", "inventoryForecastStatus", "createdAt"];

        const sortField = allowedSortFields.includes(sort) ? sort : "doi";

        const sortOrder = (order === "ASC" || order === 1) ? 1 : -1;
        const sortStage = { [sortField]: sortOrder, createdAt: -1 };

        // =========================================================
        // PAGINATION
        // =========================================================

        const skip = (Number(page) - 1) * Number(limit);

        const vendorCtx = await resolveVendorInventoryContext(configId, profileId);
        const isVendor = Boolean(vendorCtx?.isVendor && vendorCtx?.activeVendorCfg);

        let vendorSalesSyncInProgress = false;
        if (isVendor) {
            const vendorSalesSchema = require("../models/vendorSales.model");
            const { triggerVendorSalesBackgroundSync, isVendorSalesSyncInFlight } = require("../services/vendorSales.service");
            const tz = vendorCtx.profile?.timezone || "America/Los_Angeles";
            const maxAvail = moment().tz(tz).subtract(3, "days").format("YYYY-MM-DD");
            const effStart = moment(maxAvail).subtract(89, "days").format("YYYY-MM-DD");
            const allowedAsins = Array.isArray(vendorCtx.allowedAsins) && vendorCtx.allowedAsins.length > 0 ? vendorCtx.allowedAsins : null;

            const existingSalesCount = await vendorSalesSchema.countDocuments({
                profileId: Number(profileId),
                vendorId: vendorCtx.vendorId || "",
                reportDate: { $gte: effStart, $lte: maxAvail },
                ...(allowedAsins ? { asin: { $in: allowedAsins } } : {}),
            });
            if (existingSalesCount === 0) {
                const cooldownCutoff = new Date(Date.now() - 30 * 60 * 1000);
                const recentFatal = await reportsSchema.findOne({
                    profileId: Number(profileId),
                    adProduct: vendorCtx.vendorId || "VENDOR_SALES",
                    reportTypeId: "VENDOR_SALES_DAY",
                    status: "FATAL",
                    updatedAt: { $gte: cooldownCutoff },
                }).lean();
                if (!recentFatal) {
                    vendorSalesSyncInProgress = true;
                    triggerVendorSalesBackgroundSync(vendorCtx.profile, effStart, maxAvail, {
                        vendorId: vendorCtx.vendorId || "",
                        allowedAsins,
                    });
                }
            } else {
                vendorSalesSyncInProgress = isVendorSalesSyncInFlight(
                    vendorCtx.profile.configId,
                    vendorCtx.profile.profileId,
                    vendorCtx.vendorId || "",
                    effStart,
                    maxAvail
                );
            }
        }

        const commonPipeline = this.inventoryForecastCommonPipeline({ configId, profileId, fromDate, toDate, search, status, vendorCtx });
        const pipeline = [
            ...commonPipeline,
            { $sort: sortStage },
            {
                $facet: {
                    data: [{ $skip: skip }, { $limit: Number(limit) }],
                    totalCount: [{ $count: "count" }]
                }
            }

        ]

        const data = await inventorySchema.aggregate(pipeline);
        const rows = (data?.[0]?.data || []).map((row) => ({
            ...row,
            productName: row.productName || row.asin || row.sku,
            expectedStockoutDate: Number(row.salesPerDay) > 0 && Number(row.doi) > 0
                ? moment().add(Math.round(Number(row.doi)), "days").format("YYYY-MM-DD")
                : null,
        }));

        return res.status(200).send({
            isSuccess: true,
            accountType: isVendor ? "VENDOR" : "SELLER",
            vendorSalesSyncInProgress,
            data: rows,
            totalCount: data?.[0]?.totalCount?.[0]?.count || 0,
        });

    } catch (e) {
        write_logs({ message: `[getInventoryForecastGrid Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });

        console.log("getInventoryForecastGrid error =>", e);

        return res.status(203).send({
            isSuccess: false,
            message: e.message,
        });

    }
};

exports.getInventoryForecastCards = async (req, res) => {

    const configId = req?.config?.configId;

    try {

        const {
            profileId,
            fromDate,
            toDate,
            search,
            status,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorCtx = await resolveVendorInventoryContext(configId, profileId);
        const commonPipeline = this.inventoryForecastCommonPipeline({ configId, profileId, fromDate, toDate, search, status, vendorCtx });

        const pipeline = [
            ...commonPipeline,
            {
                $group: {
                    _id: null,
                    totalSKUs: { $sum: 1 },
                    noSalesCount: { $sum: { $cond: [{ $eq: ["$inventoryForecastStatus", "NO_SALES"] }, 1, 0] } },
                    urgentCount: { $sum: { $cond: [{ $eq: ["$inventoryForecastStatus", "URGENT"] }, 1, 0] } },
                    planCount: { $sum: { $cond: [{ $eq: ["$inventoryForecastStatus", "PLAN_SHIPMENT"] }, 1, 0] } },
                    healthyCount: { $sum: { $cond: [{ $eq: ["$inventoryForecastStatus", "HEALTHY"] }, 1, 0] } },
                    overstockCount: { $sum: { $cond: [{ $eq: ["$inventoryForecastStatus", "OVERSTOCK"] }, 1, 0] } },
                }
            },
            {
                $project: {
                    _id: 0,
                    totalSKUs: 1,
                    noSalesCount: 1,
                    urgentCount: 1,
                    planCount: 1,
                    healthyCount: 1,
                    overstockCount: 1,
                }
            }
        ];

        const data = await inventorySchema.aggregate(pipeline);

        return res.status(200).send({
            isSuccess: true,
            data: data?.[0] || {
                totalSKUs: 0,
                noSalesCount: 0,
                urgentCount: 0,
                planCount: 0,
                healthyCount: 0,
                overstockCount: 0,
            }
        });

    } catch (e) {
        write_logs({ message: `[getInventoryForecastCards Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        console.log("getInventoryForecastCards error =>", e);
        return res.status(203).send({
            isSuccess: false,
            message: e.message,
        });

    }
};

exports.getInventoryForecastGraphs = async (req, res) => {

    const configId = req?.config?.configId;

    try {

        const {
            profileId,
            fromDate,
            toDate,
            search,
            status,
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const endDate = toDate || moment().format("YYYY-MM-DD");

        const startDate = fromDate || moment(endDate).subtract(30, "days").format("YYYY-MM-DD");
        const todayDate = moment().format("YYYY-MM-DD");

        let forecastDays = moment(endDate).diff(moment(startDate), "days");

        // fallback protection
        if (forecastDays <= 0) {
            forecastDays = 30;
        }

        const vendorCtx = await resolveVendorInventoryContext(configId, profileId);
        const isVendor = Boolean(vendorCtx?.isVendor && vendorCtx?.activeVendorCfg);
        const commonPipeline = this.inventoryForecastCommonPipeline({ configId, profileId, fromDate, toDate, search, status, vendorCtx });

        const inventoryStatePipeline = [
            ...commonPipeline,
            {
                $group: {
                    _id: null,
                    totalAvailableInventory: { $sum: "$availableInventory" },
                    totalSalesPerDay: { $sum: "$salesPerDay" },

                    // Weighted average of settings across SKUs
                    avgTransitDays: { $avg: "$effectiveTransitDays" },
                    avgBufferDays: { $avg: "$effectiveBufferDays" },
                    avgCoverageDays: { $avg: "$effectiveCoverageDays" },

                    totalSKUs: { $sum: 1 },
                }
            },
            {
                $addFields: {
                    reorderPoint: {
                        $multiply: [
                            "$totalSalesPerDay",
                            { $add: ["$avgTransitDays", "$avgBufferDays"] }
                        ]
                    },
                    dangerPoint: {
                        $multiply: ["$totalSalesPerDay", "$avgTransitDays"]
                    },
                    forecastHorizonDays: {
                        $add: ["$avgTransitDays", "$avgBufferDays", "$avgCoverageDays"]
                    }
                }
            },
            {
                $project: {
                    _id: 0,
                    totalAvailableInventory: 1,
                    totalSalesPerDay: { $round: ["$totalSalesPerDay", 2] },
                    avgTransitDays: { $round: ["$avgTransitDays", 0] },
                    avgBufferDays: { $round: ["$avgBufferDays", 0] },
                    avgCoverageDays: { $round: ["$avgCoverageDays", 0] },
                    reorderPoint: { $round: ["$reorderPoint", 0] },
                    dangerPoint: { $round: ["$dangerPoint", 0] },
                    forecastHorizonDays: { $round: ["$forecastHorizonDays", 0] },
                    totalSKUs: 1,
                }
            }
        ];

        const matchedAsinsPipeline = [
            ...commonPipeline,
            {
                $group: {
                    _id: null,
                    asins: { $addToSet: "$asin" }
                }
            },
            {
                $project: { _id: 0, asins: 1 }
            }
        ];

        // Run inventory state + matched ASINs in parallel
        const [inventoryStateArr, matchedAsinsArr] = await Promise.all([
            inventorySchema.aggregate(inventoryStatePipeline),
            inventorySchema.aggregate(matchedAsinsPipeline),
        ]);

        const inventoryState = inventoryStateArr?.[0] || null;
        const matchedAsins = matchedAsinsArr?.[0]?.asins || [];

        const salesTrend = isVendor
            ? await require("../models/vendorSales.model").aggregate([
                {
                    $match: {
                        profileId: Number(profileId),
                        ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
                        asin: { $in: matchedAsins },
                        reportDate: { $gte: startDate, $lte: endDate },
                    }
                },
                {
                    $group: {
                        _id: "$reportDate",
                        totalOrders: {
                            $sum: {
                                $cond: [
                                    { $gt: [{ $ifNull: ["$orderedUnits", 0] }, 0] },
                                    { $ifNull: ["$orderedUnits", 0] },
                                    { $ifNull: ["$shippedUnits", 0] },
                                ]
                            }
                        },
                    }
                },
                { $sort: { _id: 1 } },
                {
                    $project: {
                        _id: 0,
                        date: "$_id",
                        orders: "$totalOrders",
                    }
                }
            ])
            : await businessProductSalesSchema.aggregate([
            {
                $match: {
                    configId,
                    profileId: Number(profileId),
                    asin: { $in: matchedAsins },
                    reportDate: { $gte: startDate, $lte: endDate },
                }
            },
            {
                $group: {
                    _id: "$reportDate",
                    totalOrders: { $sum: "$orders" },
                }
            },
            { $sort: { _id: 1 } },
            {
                $project: {
                    _id: 0,
                    date: "$_id",
                    orders: "$totalOrders",
                }
            }
        ]);
        ``
        let forecastCurve = [];

        if (inventoryState && inventoryState.totalSalesPerDay > 0) {

            const {
                totalAvailableInventory,
                totalSalesPerDay,
                reorderPoint,
                dangerPoint,
                forecastHorizonDays,
            } = inventoryState;

            const totalForecastDays = forecastDays + 10;

            for (let day = 0; day <= totalForecastDays; day++) {

                const projectedDate = moment(todayDate).add(day, "days").format("YYYY-MM-DD");
                const projectedStock = Math.max(totalAvailableInventory - (totalSalesPerDay * day), 0);

                let zone = "HEALTHY";
                if (totalSalesPerDay <= 0) zone = "NO_SALES";
                else if (projectedStock <= dangerPoint) zone = "URGENT";
                else if (projectedStock <= reorderPoint) zone = "PLAN_SHIPMENT";
                else if (day === 0 && projectedStock > (totalSalesPerDay * forecastHorizonDays)) zone = "OVERSTOCK";

                forecastCurve.push({
                    date: projectedDate,
                    day,
                    projectedStock: Math.round(projectedStock),
                    zone,
                });
            }
        }

        // =========================================================
        // RESPONSE
        // =========================================================

        return res.status(200).send({
            isSuccess: true,
            data: {

                // Graph 1 — Daily sales trend
                salesTrend: {
                    label: "Daily Units Sold",
                    startDate,
                    endDate,
                    data: salesTrend,  // [{ date, orders }]
                },

                inventoryForecast: {
                    label: "Projected Stock Level",
                    forecastStartDate: todayDate,
                    totalForecastDays: forecastDays,
                    currentState: inventoryState,
                    referenceLines: {
                        reorderPoint: inventoryState?.reorderPoint ?? 0,   // 🟡 Yellow
                        dangerPoint: inventoryState?.dangerPoint ?? 0,   // 🔴 Red
                    },
                    data: forecastCurve,  // [{ date, day, projectedStock, zone }]
                },

            }
        });

    } catch (e) {
        write_logs({ message: `[getInventoryForecastGraphs Error] ${e?.message || e} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        console.log("getInventoryForecastGraphs error =>", e);
        return res.status(203).send({
            isSuccess: false,
            message: e.message,
        });
    }

};

// ═══════════════════════════════════════════════════════════════════════════════
// ⭐ AGING INVENTORY TRACKER — NEW ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

// ── Get per-ASIN/SKU aging threshold config ───────────────────────────────────
exports.getAgingConfig = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getAgingConfig(req, res);
    const configId = req?.config?.configId;
    try {
        const { profileId, asin, sku } = req.body;
        if (!profileId) return res.status(203).send({ isSuccess: false, message: "Profile id required!" });

        const filter = {
            configId,
            profileId: Number(profileId),
            ...(asin && { asin }),
            ...(sku && { sku }),
        };

        const data = await inventoryAgingConfigSchema.find(filter).lean();
        return res.status(200).send({ isSuccess: true, data });
    } catch (e) {
        write_logs({
            message: `[getAgingConfig Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

// ── Save / Update per-ASIN/SKU aging threshold config ────────────────────────
exports.saveAgingConfig = async (req, res) => {
    const configId = req?.config?.configId;
    try {
        const { profileId, asin, sku, minOrders, lookbackDays, isEnabled } = req.body;
        if (!profileId || !sku) return res.status(203).send({ isSuccess: false, message: "profileId and sku are required!" });

        const product = await productListingSchema?.findOne({ profileId: Number(profileId), asin })
        if (!product) return res.status(203).send({ isSuccess: false, message: "Product not found!" });

        const previousConfig = await inventoryAgingConfigSchema.findOne({ configId, profileId: Number(profileId), sku }).lean();
        const previousValue = previousConfig ? { minOrders: previousConfig.minOrders, lookbackDays: previousConfig.lookbackDays, isEnabled: previousConfig.isEnabled } : null;
        const newValue = { minOrders, lookbackDays, isEnabled };

        await logAudit("INVENTORY_AGING_SETTINGS_UPDATED", `Aging configuration for SKU ${sku} updated successfully.`, { itemName: product?.itemName, asin, sku, minOrders, lookbackDays, isEnabled, previousValue, newValue }, req?.user?.id);

        await inventoryAgingConfigSchema.findOneAndUpdate(
            { configId, profileId: Number(profileId), sku },
            { $set: { asin, minOrders, lookbackDays, isEnabled, configId, profileId: Number(profileId) } },
            { upsert: true, new: true }
        ).lean();

        return res.status(200).send({ isSuccess: true, message: "Config saved successfully" });
    } catch (e) {
        write_logs({
            message: `[saveAgingConfig Error] ${e.message || e} [body] ${JSON.stringify(req.body)}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

// ── Aging summary card counts (bucket breakdown) ─────────────────────────────
exports.getAgingCards = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getAgingCards(req, res);
    try {
        const rows = await fetchEnrichedInventoryRows(req, { includeProductData: false, applyFulfillmentFilter: true });
        const agingData = {
            bucket30: 0,
            bucket60: 0,
            bucket90: 0,
            bucket180: 0,
            deadCount: 0,
        };

        for (const r of rows) {
            if (r.daysLeft <= 30) agingData.bucket30 += 1;
            else if (r.daysLeft <= 60) agingData.bucket60 += 1;
            else if (r.daysLeft <= 90) agingData.bucket90 += 1;
            else agingData.bucket180 += 1;

            if (r.deadInventoryStatus === "DEAD") agingData.deadCount += 1;
        }

        return res.status(200).send({ isSuccess: true, agingData });
    } catch (e) {
        write_logs({
            message: `[getAgingCards Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

// ── Aging-filtered inventory grid ─────────────────────────────────────────────
exports.getAgingInventoryList = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getAgingInventoryList(req, res);
    try {
        let {
            pageNo = 1,
            perPage = 10,
            fieldName,
            sortType,
            agingBucket,   // "30" | "60" | "90" | "180+" | undefined
            deadOnly,      // true | false
        } = req.body;

        pageNo = Number(pageNo);
        perPage = Number(perPage);

        let rows = await fetchEnrichedInventoryRows(req, { includeProductData: true, applyFulfillmentFilter: true });
        if (agingBucket) {
            rows = rows.filter((r) => r.agingBucket === agingBucket);
        }
        if (deadOnly) {
            rows = rows.filter((r) => r.deadInventoryStatus === "DEAD");
        }

        const paged = sortAndPaginateInventory(rows, {
            pageNo,
            perPage,
            fieldName,
            sortType,
            defaultSortField: "daysLeft",
            defaultAsc: false,
        });

        return res.status(200).send({
            isSuccess: true,
            data: paged.data,
            currentPageNo: paged.currentPageNo,
            totalRecords: paged.totalRecords,
            totalPages: paged.totalPages,
        });
    } catch (e) {
        write_logs({
            message: `[getAgingInventoryList Error] ${e.message || e}`,
            log_type: "error",
        });
        return res.status(203).send({ isSuccess: false, message: e.message });
    }
};

// ═══════════════════════════════════════════════════════════════════════════════
// ⭐ CRON — Detect Dead Inventory, Write Suggestions, Fire Notifications
// ═══════════════════════════════════════════════════════════════════════════════

exports.cronDetectDeadInventory = async () => {
    cron_logs({ message: `cronDetectDeadInventory started at ${moment().tz("Asia/Kolkata").format("HH:mm")}`, log_type: "info" });

    try {
        let profiles = await getActivePlanProfiles();
        const allowedProfiles = await getAllowedSyncProfiles("SELLER_CATALOG", "seller", true);
        profiles = profiles.filter((profile) => {
            return (
                allowedProfiles.some(item => item.profileId === Number(profile.profileId) && item.configId === String(profile.configId))
            );
        });
        const promises = profiles.map(profile => limit(async () => {
            if (global.updateTaskProgress) global.updateTaskProgress("Detect Dead Inventory");
            try {
                const configId = profile.configId;
                const profileId = profile.profileId;

                const currentDate = moment().tz(profile.timezone || "Asia/Kolkata").format("YYYY-MM-DD");
                const deadCronDoc = await cronJobHistorySchema.findOneAndUpdate(
                    { configId, profileId, cronName: "DetectDeadInventory", historyDate: currentDate },
                    { $set: { status: "PENDING", "details.startedAt": new Date().toISOString() } },
                    { upsert: true, new: true }
                );
                // 1. Load all aging configs for this profile into a map keyed by SKU
                const agingConfigs = await inventoryAgingConfigSchema.find({ configId, profileId }).lean();
                const configMap = {};
                agingConfigs.forEach(c => { configMap[c.sku] = c; });

                // 2. Load FBA-only inventory records (aging tracker = FBA Storage Fees Killer)
                const inventoryItems = await inventorySchema.find({ configId, profileId, fulfillmentType: "FBA" }).lean();
                if (!inventoryItems.length) return;

                const bulkOps = [];
                const deadItems = [];  // items that just became dead → for notification

                const today = moment().format("YYYY-MM-DD");

                for (const inv of inventoryItems) {
                    // Safety guard — only process FBA (cron query already filters, but be safe)
                    if (inv.fulfillmentType !== "FBA") continue;
                    // Skip out-of-stock items — nothing to suggest
                    if (!inv.currentStock || inv.currentStock <= 0) continue;

                    const cfg = configMap[inv.sku] || {};
                    const minOrders = cfg.minOrders ?? 10;
                    const lookbackDays = cfg.lookbackDays ?? 30;
                    const isEnabled = cfg.isEnabled === true;

                    if (!isEnabled) continue;

                    // 3. Compute avg daily orders over lookback window
                    const fromDate = moment().subtract(lookbackDays, "days").format("YYYY-MM-DD");

                    const salesAgg = await businessProductSalesSchema.aggregate([
                        {
                            $match: {
                                configId,
                                profileId,
                                asin: inv.asin,
                                reportDate: { $gte: fromDate, $lte: today }
                            }
                        },
                        { $group: { _id: null, totalOrders: { $sum: "$orders" } } }
                    ]);

                    const totalOrders = salesAgg[0]?.totalOrders || 0;
                    const avgDailyOrders = totalOrders / lookbackDays;

                    // 4. Classify dead or active based on TOTAL orders in the lookback period
                    const isDead = totalOrders < minOrders;
                    const deadInventoryStatus = isDead ? "DEAD" : "ACTIVE";

                    // 5. Compute daysLeft based on real-time avgDailyOrders
                    let daysLeft = 999;
                    if (avgDailyOrders > 0) {
                        // Use totalStock to be consistent with frontend daysLeft calculation
                        daysLeft = Math.round((inv.totalStock || inv.currentStock) / avgDailyOrders);
                    }

                    // 6. Compute agingBucket
                    let agingBucket = "180+";
                    if (daysLeft <= 30) agingBucket = "30";
                    else if (daysLeft <= 60) agingBucket = "60";
                    else if (daysLeft <= 90) agingBucket = "90";

                    // 7. Check notification eligibility (24h guard)
                    const wasAlreadyDead = inv.deadInventoryStatus === "DEAD";
                    const lastNotified = inv.lastNotifiedAt ? moment(inv.lastNotifiedAt) : null;
                    const shouldNotify = isDead && (!lastNotified || moment().diff(lastNotified, "hours") >= 24);

                    const updateObj = { deadInventoryStatus, agingBucket };
                    if (shouldNotify) updateObj.lastNotifiedAt = new Date();

                    bulkOps.push({
                        updateOne: {
                            filter: { _id: inv._id },
                            update: { $set: updateObj }
                        }
                    });

                    if (shouldNotify) {
                        deadItems.push({
                            sku: inv.sku,
                            asin: inv.asin,
                            name: inv.name || inv.asin,
                            avgDailyOrders: avgDailyOrders.toFixed(2),
                            daysLeft: Math.round(daysLeft),
                            currentStock: inv.currentStock,
                            totalOrders: totalOrders,
                            minOrders: minOrders,
                            lookbackDays: lookbackDays,
                        });
                    }
                }

                // 8. Bulk-write inventory updates
                if (bulkOps.length) {
                    await parallelBulkWrite(inventorySchema, bulkOps);
                    cron_logs({ message: `cronDetectDeadInventory: Profile ${profileId} → ${bulkOps.length} records updated`, log_type: "info" });
                }

                // 9. Send notifications for newly-dead items
                if (deadItems.length) {
                    // System notification (in-app)
                    await adNotificationSchema.create({
                        configId,
                        profileId,
                        notificationTitle: `⚠️ Dead Inventory Alert — ${deadItems.length} SKU${deadItems.length > 1 ? "s" : ""} need action`,
                        notificationText: `${deadItems.map(d => d.sku).join(", ")} ${deadItems.length > 1 ? "have" : "has"} low/no sales. We suggest removing stock or applying a discount.`,
                        searchable: deadItems.map(d => d.asin).join(","),
                        seen: false,
                    });

                    // Push notification
                    await sendNotificationToUser(
                        profileId,
                        `⚠️ Dead Inventory Alert`,
                        `${deadItems.length} SKU${deadItems.length > 1 ? "s" : ""} need attention — apply discount or remove stock.`
                    );

                    // Email alert
                    const tableRows = deadItems.map(d => `
                        <tr>
                            <td style="padding:12px;border-bottom:1px solid #edf2f7;vertical-align:top">
                                <div style="font-weight:700;color:#1a202c;margin-bottom:4px;font-size:14px;line-height:1.4">${d.name}</div>
                                <div style="font-size:11px;color:#718096">ASIN: ${d.asin} &nbsp;|&nbsp; SKU: ${d.sku}</div>
                            </td>
                            <td style="padding:12px;border-bottom:1px solid #edf2f7;text-align:center;vertical-align:top;font-weight:600;color:#2d3748">${d.currentStock}</td>
                            <td style="padding:12px;border-bottom:1px solid #edf2f7;text-align:center;vertical-align:top;font-weight:600;color:#2d3748">
                                ${d.minOrders} <span style="font-size:11px;font-weight:normal;color:#718096">/ ${d.lookbackDays}d</span>
                            </td>
                            <td style="padding:12px;border-bottom:1px solid #edf2f7;text-align:center;vertical-align:top">
                                <span style="background:#fff5f5;color:#c53030;padding:2px 8px;border-radius:4px;font-weight:700;font-size:12px">
                                    ${d.totalOrders}
                                </span>
                            </td>
                        </tr>`).join("");

                    const html = `
                    <div style="font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:650px;margin:20px auto;background:#f7fafc;padding:20px;border-radius:16px">
                        <div style="background:#e53e3e;padding:24px;border-radius:12px 12px 0 0;text-align:center">
                            <div style="font-size:32px;margin-bottom:8px">⚠️</div>
                            <h2 style="color:#fff;margin:0;font-size:22px;letter-spacing:-0.5px">Dead Inventory Alert</h2>
                            <p style="color:#fff5f5;margin:8px 0 0;font-size:14px;opacity:0.9">
                                ${deadItems.length} SKU${deadItems.length > 1 ? "s" : ""} fell below your configured sales threshold.
                            </p>
                        </div>
                        <div style="background:#fff;padding:0;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 12px 12px;overflow:hidden;box-shadow:0 4px 6px -1px rgba(0,0,0,0.1)">
                            <table style="width:100%;border-collapse:collapse;table-layout:fixed">
                                <thead>
                                    <tr style="background:#f8fafc">
                                        <th style="width:45%;padding:12px;text-align:left;color:#4a5568;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:1px;border-bottom:2px solid #edf2f7">Product</th>
                                        <th style="width:15%;padding:12px;text-align:center;color:#4a5568;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:1px;border-bottom:2px solid #edf2f7">Stock</th>
                                        <th style="width:20%;padding:12px;text-align:center;color:#4a5568;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:1px;border-bottom:2px solid #edf2f7">Target</th>
                                        <th style="width:20%;padding:12px;text-align:center;color:#4a5568;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:1px;border-bottom:2px solid #edf2f7">Sold</th>
                                    </tr>
                                </thead>
                                <tbody>${tableRows}</tbody>
                            </table>
                            <div style="padding:24px;background:#f8fafc;border-top:1px solid #edf2f7;text-align:center">
                                <p style="margin:0 0 16px;color:#4a5568;font-size:14px">
                                    We suggest either <strong>removing the stock</strong> or <strong>applying a discount</strong> to clear this inventory.
                                </p>
                                <a href="${process.env.FRONTEND_REDIRECT_URL}/inventory-management?search=${encodeURIComponent(deadItems.map(d => d.sku).join(","))}"
                                   style="display:inline-block;background:#3182ce;color:#fff;padding:12px 32px;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px;box-shadow:0 4px 6px rgba(49,130,206,0.2)">
                                   View in Advertise IQ →
                                </a>
                            </div>
                        </div>
                        <p style="text-align:center;font-size:12px;color:#a0aec0;margin-top:20px">
                            Sent by <strong>Advertise IQ</strong> — FBA Inventory Management
                        </p>
                    </div>`;
                    await sendEmailHelper(
                        profile?.user?.email || process.env.RECEIVER_EMAIL,
                        `⚠️ Dead Inventory Alert — ${deadItems.length} SKU${deadItems.length > 1 ? "s" : ""} need action`,
                        html
                    );

                    cron_logs({ message: `cronDetectDeadInventory: Profile ${profileId} → ${deadItems.length} dead items notified,`, log_type: "info" });
                }

            } catch (profileErr) {
                cron_logs({ message: `cronDetectDeadInventory: Profile ${profile.profileId} error → ${profileErr.message}`, log_type: "error" });
            }
        }));

        await Promise.all(promises);
        cron_logs({ message: "cronDetectDeadInventory completed", log_type: "info" });

    } catch (e) {
        cron_logs({ message: `cronDetectDeadInventory FAILED → ${e.message}`, log_type: "error" });
    }
};

exports.cronInventoryForecastAlerts = async () => {
    cron_logs({ message: `cronInventoryForecastAlerts started at ${moment().tz("Asia/Kolkata").format("HH:mm")}`, log_type: "info" });

    try {
        let profiles = await getActivePlanProfiles();
        const allowedProfiles = await getAllowedSyncProfiles("SELLER_CATALOG", "seller", true);
        profiles = profiles.filter((profile) => {
            return (
                allowedProfiles.some(item => item.profileId === Number(profile.profileId) && item.configId === String(profile.configId))
            );
        });
        const promises = profiles.map(profile => limit(async () => {
            try {
                const configId = profile.configId;
                const profileId = profile.profileId;

                const currentDate = moment().tz(profile.timezone || "Asia/Kolkata").format("YYYY-MM-DD");
                const forecastCronDoc = await cronJobHistorySchema.findOneAndUpdate(
                    { configId, profileId, cronName: "Inventory Forecast Alerts", historyDate: currentDate },
                    { $set: { status: "PENDING", "details.startedAt": new Date().toISOString() } },
                    { upsert: true, new: true }
                );
                const commonPipeline = [
                    ...this.inventoryForecastCommonPipeline({ configId, profileId }),
                    { $match: { salesPerDay: { $gt: 0 }, shouldTriggerAlert: true } }
                ];
                const allAlertItems = await inventorySchema.aggregate(commonPipeline);

                const urgentItems = [];
                const planShipmentItems = [];
                const overstockItems = [];
                const bulkOps = [];

                for (const item of allAlertItems) {

                    if (!["URGENT", "PLAN_SHIPMENT", "OVERSTOCK"].includes(item.inventoryForecastStatus)) continue;

                    const lastNotified = item.lastNotifiedAt ? moment(item.lastNotifiedAt) : null;
                    const shouldNotify = !lastNotified || moment().diff(lastNotified, "hours") >= 24;

                    if (!shouldNotify) continue;

                    // Mark lastNotifiedAt so we don't spam tomorrow if the cron re-runs
                    bulkOps.push({
                        updateOne: {
                            filter: { _id: item._id },
                            update: { $set: { lastNotifiedAt: new Date() } }
                        }
                    });

                    if (item.inventoryForecastStatus === "URGENT") urgentItems.push(item);
                    if (item.inventoryForecastStatus === "PLAN_SHIPMENT") planShipmentItems.push(item);
                    if (item.inventoryForecastStatus === "OVERSTOCK") overstockItems.push(item);
                }

                // =========================================================
                // 3. Persist lastNotifiedAt updates
                // =========================================================

                if (bulkOps.length) await parallelBulkWrite(inventorySchema, bulkOps);

                // =========================================================
                // 3b. Fulfillment Center (Warehouse) Planning Alerts
                // =========================================================
                const configuredWarehouses = await warehousePlanningSettingSchema.find({
                    profileId,
                    isActive: { $ne: false },
                }).lean();

                const warehouseAlertItems = [];
                const whBulkOps = [];

                if (configuredWarehouses.length > 0) {
                    const latestFcLedger = await fcInventoryLedgerSchema.findOne({
                        configId,
                        profileId: Number(profileId),
                        reportDate: { $exists: true, $ne: null }
                    })
                        .sort({ reportDate: -1 })
                        .select("reportDate")
                        .lean();

                    const fcReportDate = latestFcLedger?.reportDate;
                    const fcQtyMap = new Map();
                    const whVelocityMap = new Map();

                    if (fcReportDate) {
                        const fcMatch = {
                            configId,
                            profileId: Number(profileId),
                            reportDate: fcReportDate
                        };

                        const fcLedgerRows = await fcInventoryLedgerSchema.aggregate([
                            { $match: fcMatch },
                            {
                                $group: {
                                    _id: { fcCode: "$fcCode", sku: "$sku" },
                                    currentQty: { $sum: "$endingWarehouseBalance" },
                                    inTransit: { $sum: "$inTransitBetweenWarehouses" },
                                }
                            }
                        ]);

                        for (const row of fcLedgerRows) {
                            if (row._id?.fcCode && row._id?.sku) {
                                fcQtyMap.set(`${row._id.fcCode}_${row._id.sku}`, {
                                    currentQty: row.currentQty,
                                    inTransit: row.inTransit || 0
                                });
                            }
                        }

                        // Historical shipments per FC x SKU
                        const shipmentAgg = await fcInventoryLedgerSchema.aggregate([
                            { $match: { configId, profileId: Number(profileId) } },
                            {
                                $group: {
                                    _id: { fcCode: "$fcCode", sku: "$sku" },
                                    totalShipments: { $sum: { $abs: "$customerShipments" } },
                                    distinctDates: { $addToSet: "$reportDate" }
                                }
                            }
                        ]);

                        for (const row of shipmentAgg) {
                            if (row._id?.fcCode && row._id?.sku) {
                                const days = Math.max(1, row.distinctDates?.length || 1);
                                const ads = Math.round((row.totalShipments / days) * 100) / 100;
                                whVelocityMap.set(`${row._id.fcCode}_${row._id.sku}`, ads);
                            }
                        }
                    }

                    for (const wh of configuredWarehouses) {
                        const qtyKey = `${wh.warehouseId}_${wh.sku}`;
                        const stockInfo = fcQtyMap.get(qtyKey) || { currentQty: 0, inTransit: 0 };
                        const currentQty = stockInfo.currentQty;
                        const inTransit = stockInfo.inTransit;
                        const threshold = wh.alertThreshold !== null && wh.alertThreshold !== undefined ? Number(wh.alertThreshold) : null;
                        const ads = whVelocityMap.get(qtyKey) || 0;

                        const transit = Number(wh.transitDays || 14);
                        const buffer = Number(wh.bufferDays || 7);
                        const coverage = Number(wh.coverageDays || 30);
                        const totalAvailable = currentQty + inTransit;
                        const doi = ads > 0 ? (totalAvailable / ads) : (totalAvailable > 0 ? 999 : 0);
                        const rop = Math.round(ads * (transit + buffer));
                        const recommendedQty = Math.max(0, Math.round((ads * (transit + buffer + coverage)) - (currentQty + inTransit)));

                        let whStatus = "HEALTHY";
                        if (ads <= 0) {
                            whStatus = currentQty <= 0 ? "OUT_OF_STOCK" : "NO_SALES";
                        } else if (doi < transit) {
                            whStatus = "URGENT";
                        } else if (doi < (transit + buffer)) {
                            whStatus = "PLAN_SHIPMENT";
                        } else if (doi > (transit + buffer + coverage)) {
                            whStatus = "OVERSTOCK";
                        }

                        // Trigger alert if threshold is breached, stock is urgent/plan shipment, or out of stock
                        const isAlert = (threshold !== null && threshold > 0 && currentQty <= threshold) ||
                            (threshold !== null && threshold === 0 && currentQty <= 0) ||
                            (whStatus === "URGENT") ||
                            (whStatus === "PLAN_SHIPMENT") ||
                            (currentQty <= 0 && (wh.transitDays || wh.bufferDays));

                        if (isAlert) {
                            const lastNotified = wh.lastNotifiedAt ? moment(wh.lastNotifiedAt) : null;
                            const shouldNotify = !lastNotified || moment().diff(lastNotified, "hours") >= 24;

                            if (shouldNotify) {
                                warehouseAlertItems.push({
                                    asin: wh.asin,
                                    sku: wh.sku,
                                    warehouseId: wh.warehouseId,
                                    warehouseName: wh.warehouseName || wh.warehouseId,
                                    currentQty,
                                    inTransit,
                                    salesPerDay: ads,
                                    doi: doi === 999 ? "∞" : Math.round(doi * 10) / 10,
                                    reorderPoint: rop,
                                    recommendedShipmentQty: recommendedQty,
                                    inventoryForecastStatus: whStatus,
                                    alertThreshold: threshold,
                                    transitDays: wh.transitDays,
                                    bufferDays: wh.bufferDays,
                                    coverageDays: wh.coverageDays,
                                });

                                whBulkOps.push({
                                    updateOne: {
                                        filter: { _id: wh._id },
                                        update: { $set: { lastNotifiedAt: new Date() } }
                                    }
                                });
                            }
                        }
                    }

                    if (whBulkOps.length) {
                        await parallelBulkWrite(warehousePlanningSettingSchema, whBulkOps);
                    }
                }

                const totalMarketplaceAlerts = urgentItems.length + planShipmentItems.length + overstockItems.length;
                const totalAlerts = totalMarketplaceAlerts + warehouseAlertItems.length;
                if (!totalAlerts) return;

                // =========================================================
                // 5. Send in-app + push notifications (Marketplace + FC)
                // =========================================================

                if (warehouseAlertItems.length) {
                    await adNotificationSchema.create({
                        configId,
                        profileId,
                        notificationTitle: `🔴 FC Stock Alert — ${warehouseAlertItems.length} fulfillment center${warehouseAlertItems.length > 1 ? "s" : ""} below threshold`,
                        notificationText: warehouseAlertItems.map(d => `${d.sku} at ${d.warehouseId}: ${d.currentQty} units left (Alert Threshold: ${d.alertThreshold ?? 0})`).join(" · "),
                        searchable: warehouseAlertItems.map(d => d.asin).join(","),
                        seen: false,
                    });
                    await sendNotificationToUser(
                        profileId,
                        `🔴 Fulfillment Center Stock Alert`,
                        `${warehouseAlertItems.length} product${warehouseAlertItems.length > 1 ? "s are" : " is"} below fulfillment center threshold.`
                    );
                }

                if (urgentItems.length) {
                    await adNotificationSchema.create({
                        configId,
                        profileId,
                        notificationTitle: `🔴 Critical Stock Alert — ${urgentItems.length} SKU${urgentItems.length > 1 ? "s" : ""} at stockout risk`,
                        notificationText: `${urgentItems.map(d => d.sku).join(", ")} — DOI is below transit time. Ship immediately.`,
                        searchable: urgentItems.map(d => d.asin).join(","),
                        seen: false,
                    });
                    await sendNotificationToUser(
                        profileId,
                        `🔴 Critical Stock Alert`,
                        `${urgentItems.length} SKU${urgentItems.length > 1 ? "s" : ""} will stockout before your next shipment arrives.`
                    );
                }

                if (planShipmentItems.length) {
                    await adNotificationSchema.create({
                        configId,
                        profileId,
                        notificationTitle: `🟡 Shipment Reminder — ${planShipmentItems.length} SKU${planShipmentItems.length > 1 ? "s" : ""} need restocking`,
                        notificationText: `${planShipmentItems.map(d => d.sku).join(", ")} — Stock is running low. Prepare your shipment now.`,
                        searchable: planShipmentItems.map(d => d.asin).join(","),
                        seen: false,
                    });
                    await sendNotificationToUser(
                        profileId,
                        `🟡 Shipment Reminder`,
                        `${planShipmentItems.length} SKU${planShipmentItems.length > 1 ? "s" : ""} are approaching reorder point. Plan your shipment.`
                    );
                }

                if (overstockItems.length) {
                    await adNotificationSchema.create({
                        configId,
                        profileId,
                        notificationTitle: `🔵 Overstock Alert — ${overstockItems.length} SKU${overstockItems.length > 1 ? "s" : ""} risking high storage fees`,
                        notificationText: `${overstockItems.map(d => d.sku).join(", ")} — Inventory exceeds coverage target. Consider pausing shipments.`,
                        searchable: overstockItems.map(d => d.asin).join(","),
                        seen: false,
                    });
                    await sendNotificationToUser(
                        profileId,
                        `🔵 Overstock Alert`,
                        `${overstockItems.length} SKU${overstockItems.length > 1 ? "s" : ""} are overstocked and may incur excess storage fees.`
                    );
                }

                // =========================================================
                // 6. Send ONE combined email with Marketplace + FC sections
                //    Only send if at least one alert type has items
                // =========================================================

                const html = buildInventoryForecastAlertEmail({
                    urgentItems,
                    planShipmentItems,
                    overstockItems,
                    warehouseItems: warehouseAlertItems,
                    currency: profile?.countryCode
                });

                const subjectParts = [
                    warehouseAlertItems.length ? `🔴 ${warehouseAlertItems.length} FC Alert${warehouseAlertItems.length > 1 ? "s" : ""}` : "",
                    urgentItems.length ? `🔴 ${urgentItems.length} Critical` : "",
                    planShipmentItems.length ? `🟡 ${planShipmentItems.length} Plan Shipment` : "",
                    overstockItems.length ? `🔵 ${overstockItems.length} Overstock` : "",
                ].filter(Boolean).join(" · ");

                await sendEmailHelper(
                    profile?.user?.email || process.env.RECEIVER_EMAIL,
                    `📦 Inventory Alert — ${subjectParts} — ${moment().format("MMM D")}`,
                    html
                );

                cron_logs({
                    message: `cronInventoryForecastAlerts: Profile ${profileId} → FC:${warehouseAlertItems.length} Urgent:${urgentItems.length} Plan:${planShipmentItems.length} Overstock:${overstockItems.length}`,
                    log_type: "info"
                });
                if (forecastCronDoc?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(forecastCronDoc._id, {
                        status: "COMPLETED",
                        recordsCount: allAlertItems.length,
                        $set: { "details.completedAt": new Date().toISOString() }
                    });
                }

            } catch (profileErr) {
                if (forecastCronDoc?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(forecastCronDoc._id, {
                        status: "FAILED",
                        error: profileErr.message,
                        $set: { "details.failedAt": new Date().toISOString() }
                    });
                }
                cron_logs({
                    message: `cronInventoryForecastAlerts: Profile ${profile.profileId} error → ${profileErr.message}`,
                    log_type: "error"
                });
            }
        }));

        await Promise.all(promises);
        cron_logs({ message: "cronInventoryForecastAlerts completed", log_type: "info" });

    } catch (e) {
        cron_logs({ message: `cronInventoryForecastAlerts FAILED → ${e.message}`, log_type: "error" });
    }
};

/**
 * @route POST /api/seller/inventory/get-warehouse-planning
 * Fetches warehouse-wise planning configurations and current inventory for a product
 */
exports.getWarehousePlanning = async (req, res) => {
    try {
        const { profileId, asin, sku } = req.body;

        if (!profileId || (!asin && !sku)) {
            return res.status(200).json({
                isSuccess: false,
                message: "profileId and asin/sku are required.",
                data: [],
            });
        }

        const cleanProfileId = Number(profileId);
        const cleanAsin = asin ? String(asin).trim().toUpperCase() : "";
        const cleanSku = sku ? String(sku).trim() : "";

        let configId = req.body.configId || req.query?.configId || req?.config?.configId || req?.headers?.["x-config-id"];
        if (!configId) {
            const prof = await profilesSchema.findOne({ profileId: cleanProfileId }).select("configId").lean();
            if (prof?.configId) configId = prof.configId;
        }

        // 1. Fetch saved warehouse planning configurations
        const configFilter = { profileId: cleanProfileId };
        if (cleanAsin && cleanSku) {
            configFilter.$or = [{ asin: cleanAsin }, { sku: cleanSku }];
        } else if (cleanAsin) {
            configFilter.asin = cleanAsin;
        } else {
            configFilter.sku = cleanSku;
        }

        const savedConfigs = await warehousePlanningSettingSchema.find(configFilter).lean();
        const configMap = new Map();
        for (const c of savedConfigs) {
            configMap.set(c.warehouseId, c);
        }

        // Fetch global & ASIN defaults for cascading fallback
        const globalSetting = await globalInventorySettingSchema.findOne({ profileId: cleanProfileId }).lean();
        const asinSetting = cleanAsin ? await asinInventorySettingSchema.findOne({ profileId: cleanProfileId, asin: cleanAsin }).lean() : null;

        const defaultTransitDays = asinSetting?.transitDays ?? globalSetting?.transitDays ?? 14;
        const defaultBufferDays = asinSetting?.bufferDays ?? globalSetting?.bufferDays ?? 7;
        const defaultCoverageDays = asinSetting?.coverageDays ?? globalSetting?.coverageDays ?? 30;
        const defaultAlertThreshold = asinSetting?.alertThreshold ?? globalSetting?.alertThreshold ?? 51;

        const vendorCtx = await resolveVendorInventoryContext(configId, cleanProfileId);
        const isVendor = Boolean(vendorCtx?.isVendor && vendorCtx?.activeVendorCfg);

        let targetDate = null;
        const inventoryMap = new Map();
        const inTransitMap = new Map();
        let productMarketplaceAds = 0;
        const velocityMap = new Map();
        const allFcCodes = new Set();
        const poUnitsMap = new Map();

        if (isVendor) {
            const vendorSalesSchema = require("../models/vendorSales.model");
            const orderSchema = require("../models/order.model");

            // A. National Vendor stock for this ASIN
            const vInv = await inventorySchema.findOne({
                profileId: cleanProfileId,
                accountType: "VENDOR",
                ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
                ...(cleanAsin ? { asin: cleanAsin } : { sku: cleanSku }),
            }).select("currentStock inboundStock reservedStock vendorMetrics.reportDate").lean();

            const nationalCurrent = Math.max(0, Number(vInv?.currentStock || 0) - Number(vInv?.reservedStock || 0));
            const nationalInbound = Math.max(0, Number(vInv?.inboundStock || 0));
            targetDate = vInv?.vendorMetrics?.reportDate || null;

            // B. Consumer Demand ADS from vendorsales (90d lookback, weighted 7d/14d/30d + 60d/90d fallback)
            const endDate = moment().format("YYYY-MM-DD");
            const last7DaysDate = moment(endDate).subtract(7, "days").format("YYYY-MM-DD");
            const last14DaysDate = moment(endDate).subtract(14, "days").format("YYYY-MM-DD");
            const last30DaysDate = moment(endDate).subtract(30, "days").format("YYYY-MM-DD");
            const last60DaysDate = moment(endDate).subtract(60, "days").format("YYYY-MM-DD");
            const last90DaysDate = moment(endDate).subtract(90, "days").format("YYYY-MM-DD");

            const vSalesAgg = await vendorSalesSchema.aggregate([
                {
                    $match: {
                        profileId: cleanProfileId,
                        ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
                        asin: cleanAsin,
                        reportDate: { $gte: last90DaysDate, $lte: endDate },
                    },
                },
                {
                    $addFields: {
                        demandUnits: {
                            $cond: [
                                { $gt: [{ $ifNull: ["$orderedUnits", 0] }, 0] },
                                { $ifNull: ["$orderedUnits", 0] },
                                { $ifNull: ["$shippedUnits", 0] },
                            ],
                        },
                    },
                },
                {
                    $group: {
                        _id: null,
                        last7: { $sum: { $cond: [{ $gte: ["$reportDate", last7DaysDate] }, "$demandUnits", 0] } },
                        last14: { $sum: { $cond: [{ $gte: ["$reportDate", last14DaysDate] }, "$demandUnits", 0] } },
                        last30: { $sum: { $cond: [{ $gte: ["$reportDate", last30DaysDate] }, "$demandUnits", 0] } },
                        last60: { $sum: { $cond: [{ $gte: ["$reportDate", last60DaysDate] }, "$demandUnits", 0] } },
                        last90: { $sum: "$demandUnits" },
                    },
                },
            ]);

            if (vSalesAgg?.[0]) {
                const s = vSalesAgg[0];
                const w30 = (s.last7 / 7) * 0.5 + (s.last14 / 14) * 0.3 + (s.last30 / 30) * 0.2;
                const rawAds = w30 > 0 ? w30 : ((s.last60 / 60) > 0 ? (s.last60 / 60) : (s.last90 / 90));
                productMarketplaceAds = Math.round(rawAds * 100) / 100;
            }

            // C. Discover Amazon FCs from Vendor Purchase Orders (shipToParty.partyId)
            const poBaseMatch = {
                profileId: cleanProfileId,
                accountType: "VENDOR",
                ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
                "shipToParty.partyId": { $exists: true, $ne: null, $ne: "" },
            };

            let poFcRows = await orderSchema.aggregate([
                {
                    $match: {
                        ...poBaseMatch,
                        $or: [{ asin: cleanAsin }, { "vendorOrderItems.asin": cleanAsin }],
                    },
                },
                {
                    $group: {
                        _id: "$shipToParty.partyId",
                        poUnits: { $sum: { $ifNull: ["$quantityOrdered", 1] } },
                    },
                },
            ]);

            if (poFcRows.length === 0) {
                poFcRows = await orderSchema.aggregate([
                    { $match: poBaseMatch },
                    {
                        $group: {
                            _id: "$shipToParty.partyId",
                            poUnits: { $sum: { $ifNull: ["$quantityOrdered", 1] } },
                        },
                    },
                ]);
            }

            for (const row of poFcRows) {
                const fc = String(row._id || "").trim().toUpperCase();
                if (!fc) continue;
                allFcCodes.add(fc);
                poUnitsMap.set(fc, Number(row.poUnits || 0));
            }
            savedConfigs.forEach((c) => allFcCodes.add(c.warehouseId));

            const totalPoUnits = Array.from(poUnitsMap.values()).reduce((sum, v) => sum + v, 0);
            const fcCount = Math.max(1, allFcCodes.size);
            allFcCodes.forEach((fc) => {
                const poUnits = poUnitsMap.get(fc) || 0;
                const ratio = totalPoUnits > 0 ? poUnits / totalPoUnits : 1 / fcCount;
                inventoryMap.set(fc, Math.round(nationalCurrent * ratio));
                inTransitMap.set(fc, Math.round(nationalInbound * ratio));
                velocityMap.set(fc, Math.round(productMarketplaceAds * ratio * 100) / 100);
            });
        } else {
            // 2. Query warehouse inventory from fcInventoryLedger for the latest sync date (Seller FBA)
            const productCondition = {};
            if (cleanSku && cleanAsin) {
                productCondition.$or = [{ sku: cleanSku }, { asin: cleanAsin }];
            } else if (cleanSku) {
                productCondition.sku = cleanSku;
            } else if (cleanAsin) {
                productCondition.asin = cleanAsin;
            }

            const profileCondition = { profileId: cleanProfileId };
            if (configId && mongoose.Types.ObjectId.isValid(configId)) {
                profileCondition.configId = new mongoose.Types.ObjectId(configId);
            }

            // Find the profile's latest sync date (all products sync together in Amazon ledger)
            const latestLedger = await fcInventoryLedgerSchema.findOne({
                ...profileCondition,
                reportDate: { $exists: true, $ne: null }
            })
                .sort({ reportDate: -1 })
                .select("reportDate")
                .lean();

            targetDate = latestLedger?.reportDate || null;

            // ONLY aggregate for the latest sync date (never sum across multiple dates)
            if (targetDate) {
                const ledgerMatch = {
                    ...profileCondition,
                    reportDate: targetDate,
                    ...productCondition,
                };

                const ledgerRows = await fcInventoryLedgerSchema.aggregate([
                    { $match: ledgerMatch },
                    {
                        $group: {
                            _id: "$fcCode",
                            currentQty: { $sum: "$endingWarehouseBalance" },
                            inTransit: { $sum: "$inTransitBetweenWarehouses" },
                        }
                    }
                ]);

                for (const row of ledgerRows) {
                    inventoryMap.set(row._id, row.currentQty);
                    inTransitMap.set(row._id, row.inTransit);
                }
            }

            // Calculate product-level marketplace ADS (weighted 7d/14d/30d) as baseline velocity
            const endDate = moment().format("YYYY-MM-DD");
            const last7DaysDate = moment(endDate).subtract(7, "days").format("YYYY-MM-DD");
            const last14DaysDate = moment(endDate).subtract(14, "days").format("YYYY-MM-DD");
            const last30DaysDate = moment(endDate).subtract(30, "days").format("YYYY-MM-DD");

            const salesProductFilter = [];
            if (cleanAsin) salesProductFilter.push({ asin: cleanAsin });
            if (cleanSku) salesProductFilter.push({ sku: cleanSku });

            const salesMatch = {
                ...profileCondition,
                reportDate: { $gte: last30DaysDate, $lte: endDate },
                ...(salesProductFilter.length > 1 ? { $or: salesProductFilter } : salesProductFilter[0] || {})
            };

            const salesAgg = await businessProductSalesSchema.aggregate([
                { $match: salesMatch },
                {
                    $group: {
                        _id: null,
                        last7DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last7DaysDate] }, "$orders", 0] } },
                        last14DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last14DaysDate] }, "$orders", 0] } },
                        last30DaysOrders: { $sum: { $cond: [{ $gte: ["$reportDate", last30DaysDate] }, "$orders", 0] } },
                    }
                },
                {
                    $addFields: {
                        avg7Days: { $divide: ["$last7DaysOrders", 7] },
                        avg14Days: { $divide: ["$last14DaysOrders", 14] },
                        avg30Days: { $divide: ["$last30DaysOrders", 30] },
                    }
                },
                {
                    $addFields: {
                        weightedADS: {
                            $add: [
                                { $multiply: ["$avg7Days", 0.5] },
                                { $multiply: ["$avg14Days", 0.3] },
                                { $multiply: ["$avg30Days", 0.2] }
                            ]
                        }
                    }
                }
            ]);

            productMarketplaceAds = salesAgg?.[0]?.weightedADS ? Math.round(salesAgg[0].weightedADS * 100) / 100 : 0;

            // Calculate warehouse-specific daily sales velocity (ADS) from historical customer shipments (last 30 days)
            const shipmentMatch = {
                ...profileCondition,
                reportDate: { $gte: last30DaysDate, $lte: endDate },
                ...productCondition,
            };

            const shipmentRows = await fcInventoryLedgerSchema.aggregate([
                { $match: shipmentMatch },
                {
                    $group: {
                        _id: "$fcCode",
                        totalShipments: { $sum: { $abs: "$customerShipments" } },
                        distinctDates: { $addToSet: "$reportDate" }
                    }
                }
            ]);

            const totalLedgerShipments = shipmentRows.reduce((acc, row) => acc + (row.totalShipments || 0), 0);

            if (totalLedgerShipments > 0) {
                for (const s of shipmentRows) {
                    if (productMarketplaceAds > 0) {
                        const ratio = s.totalShipments / totalLedgerShipments;
                        velocityMap.set(s._id, Math.round(productMarketplaceAds * ratio * 100) / 100);
                    } else {
                        const days = Math.max(1, s.distinctDates?.length || 1);
                        const ads = Math.round((s.totalShipments / days) * 100) / 100;
                        velocityMap.set(s._id, ads);
                    }
                }
            } else if (productMarketplaceAds > 0) {
                let totalStockHeld = 0;
                inventoryMap.forEach((qty, fc) => {
                    const transit = inTransitMap.get(fc) || 0;
                    totalStockHeld += (qty + transit);
                });

                if (totalStockHeld > 0) {
                    inventoryMap.forEach((qty, fc) => {
                        const transit = inTransitMap.get(fc) || 0;
                        const stock = qty + transit;
                        if (stock > 0) {
                            const ratio = stock / totalStockHeld;
                            velocityMap.set(fc, Math.round(productMarketplaceAds * ratio * 100) / 100);
                        } else {
                            velocityMap.set(fc, 0);
                        }
                    });
                } else if (inventoryMap.size > 0) {
                    const splitAds = Math.round((productMarketplaceAds / inventoryMap.size) * 100) / 100;
                    inventoryMap.forEach((_, fc) => velocityMap.set(fc, splitAds));
                }
            }

            // 3. Collect distinct FC codes
            Array.from(inventoryMap.keys()).forEach(fc => allFcCodes.add(fc));
            Array.from(velocityMap.keys()).forEach(fc => allFcCodes.add(fc));
            savedConfigs.forEach(c => allFcCodes.add(c.warehouseId));

            // If no SKU-specific FCs found yet, discover active FCs for this profile
            if (allFcCodes.size === 0) {
                const profileFcs = await fcInventoryLedgerSchema.distinct("fcCode", profileCondition);
                profileFcs.forEach(fc => allFcCodes.add(fc));
            }
        }

        // Fallback to marketplace country master FCs if still empty
        if (allFcCodes.size === 0) {
            const profileDoc = await profilesSchema.findOne({ profileId: cleanProfileId }).lean();
            const countryCode = profileDoc?.countryCode || "IN";
            const defaultFcs = await fulfillmentCenterMasterSchema.find({
                $or: [{ country: countryCode }, { countryCode: countryCode }]
            }).limit(12).lean();
            defaultFcs.forEach(fc => allFcCodes.add(fc.fcCode));
        }

        // 4. Resolve metadata for FCs (names, cities, states)
        const fcMetadata = await fulfillmentCenterMasterSchema.find({
            fcCode: { $in: Array.from(allFcCodes) }
        }).lean();

        const metaMap = new Map();
        for (const m of fcMetadata) {
            metaMap.set(m.fcCode, m);
        }

        const missingFcCodes = Array.from(allFcCodes).filter(fc => !metaMap.has(fc));
        if (missingFcCodes.length > 0) {
            const extraMeta = await fulfillmentCenterSchema.find({
                fcCode: { $in: missingFcCodes }
            }).lean();
            for (const m of extraMeta) {
                metaMap.set(m.fcCode, m);
            }
        }

        // 5. Build response list with complete warehouse-wise calculations
        const result = Array.from(allFcCodes).map(fcCode => {
            const saved = configMap.get(fcCode);
            const meta = metaMap.get(fcCode);
            const currentQty = inventoryMap.get(fcCode) || 0;
            const inTransit = inTransitMap.get(fcCode) || 0;
            const ads = velocityMap.get(fcCode) || 0;

            const effectiveTransit = (saved?.transitDays !== undefined && saved?.transitDays !== null && saved?.transitDays !== "")
                ? Number(saved.transitDays) : defaultTransitDays;
            const effectiveBuffer = (saved?.bufferDays !== undefined && saved?.bufferDays !== null && saved?.bufferDays !== "")
                ? Number(saved.bufferDays) : defaultBufferDays;
            const effectiveCoverage = (saved?.coverageDays !== undefined && saved?.coverageDays !== null && saved?.coverageDays !== "")
                ? Number(saved.coverageDays) : defaultCoverageDays;
            const effectiveThreshold = (saved?.alertThreshold !== undefined && saved?.alertThreshold !== null && saved?.alertThreshold !== "")
                ? Number(saved.alertThreshold) : defaultAlertThreshold;

            const totalAvailable = currentQty + inTransit;
            const doi = ads > 0 ? Math.round((totalAvailable / ads) * 100) / 100 : (totalAvailable > 0 ? 999 : 0);
            const rop = Math.round(ads * (effectiveTransit + effectiveBuffer));
            const recommendedQty = Math.max(0, Math.round((ads * (effectiveTransit + effectiveBuffer + effectiveCoverage)) - (currentQty + inTransit)));

            let status = "HEALTHY";
            if (ads <= 0) {
                status = "NO_SALES";
            } else if (doi < effectiveTransit) {
                status = "URGENT";
            } else if (doi < (effectiveTransit + effectiveBuffer)) {
                status = "PLAN_SHIPMENT";
            } else if (doi > (effectiveTransit + effectiveBuffer + effectiveCoverage)) {
                status = "OVERSTOCK";
            }

            let warehouseName = fcCode;
            if (meta?.fcName && meta.fcName !== fcCode) {
                warehouseName = `${fcCode} - ${meta.fcName}`;
            } else if (meta?.city && meta?.state) {
                warehouseName = `${fcCode} - ${meta.city}, ${meta.state}`;
            } else if (meta?.city) {
                warehouseName = `${fcCode} - ${meta.city}`;
            }

            return {
                warehouseId: fcCode,
                warehouseName,
                city: meta?.city || "",
                state: meta?.state || "",
                region: meta?.region || "",
                currentQty,
                inTransit,
                inTransitBetweenWarehouses: inTransit,
                salesPerDay: ads,
                doi: doi === 999 ? "∞" : doi,
                doiNumber: doi,
                reorderPoint: rop,
                recommendedShipmentQty: recommendedQty,
                inventoryForecastStatus: status,
                effectiveTransitDays: effectiveTransit,
                effectiveBufferDays: effectiveBuffer,
                effectiveCoverageDays: effectiveCoverage,
                effectiveAlertThreshold: effectiveThreshold,
                lastSyncDate: targetDate,
                reportDate: targetDate,
                alertThreshold: (saved?.alertThreshold !== undefined && saved?.alertThreshold !== null) ? saved.alertThreshold : "",
                coverageDays: (saved?.coverageDays !== undefined && saved?.coverageDays !== null) ? saved.coverageDays : "",
                transitDays: (saved?.transitDays !== undefined && saved?.transitDays !== null) ? saved.transitDays : "",
                bufferDays: (saved?.bufferDays !== undefined && saved?.bufferDays !== null) ? saved.bufferDays : "",
                isAlertActive: saved?.isAlertActive !== undefined ? Boolean(saved.isAlertActive) : true,
            };
        });

        // Sort by currentQty desc, then salesPerDay desc
        result.sort((a, b) => b.currentQty - a.currentQty || b.salesPerDay - a.salesPerDay || a.warehouseId.localeCompare(b.warehouseId));

        const summary = {
            totalWarehouses: result.length,
            totalCurrentQty: result.reduce((sum, r) => sum + (r.currentQty || 0), 0),
            totalInTransit: result.reduce((sum, r) => sum + (r.inTransit || 0), 0),
            totalRecommendedQty: result.reduce((sum, r) => sum + (r.recommendedShipmentQty || 0), 0),
            urgentCount: result.filter(r => r.inventoryForecastStatus === "URGENT").length,
            planShipmentCount: result.filter(r => r.inventoryForecastStatus === "PLAN_SHIPMENT").length,
            healthyCount: result.filter(r => r.inventoryForecastStatus === "HEALTHY").length,
            overstockCount: result.filter(r => r.inventoryForecastStatus === "OVERSTOCK").length,
            noSalesCount: result.filter(r => r.inventoryForecastStatus === "NO_SALES").length,
        };

        return res.status(200).json({
            isSuccess: true,
            isVendor,
            isEstimatedAllocation: isVendor,
            message: "Warehouse planning data fetched successfully.",
            data: result,
            totalWarehouses: result.length,
            summary,
            lastSyncDate: targetDate,
            reportDate: targetDate,
        });
    } catch (error) {
        console.error("getWarehousePlanning error:", error);
        return res.status(500).json({
            isSuccess: false,
            message: error.message || "Failed to fetch warehouse planning data.",
        });
    }
};

/**
 * @route POST /api/seller/inventory/save-warehouse-planning
 * Saves or updates warehouse-wise planning configurations for a product
 */
exports.saveWarehousePlanning = async (req, res) => {
    try {
        const { profileId, asin, sku, warehouses } = req.body;

        if (!profileId || !asin || !sku || !Array.isArray(warehouses)) {
            return res.status(200).json({
                isSuccess: false,
                message: "profileId, asin, sku, and warehouses array are required.",
            });
        }

        const cleanProfileId = Number(profileId);
        const cleanAsin = String(asin).trim().toUpperCase();
        const cleanSku = String(sku).trim();

        const toNullableInt = (val) => {
            if (val === "" || val === null || val === undefined) return null;
            const parsed = parseInt(val, 10);
            return isNaN(parsed) ? null : Math.max(0, parsed);
        };

        // Validate values
        for (const w of warehouses) {
            if (!w.warehouseId) {
                return res.status(200).json({ isSuccess: false, message: "Each warehouse entry must have a warehouseId." });
            }
            if (w.alertThreshold !== undefined && w.alertThreshold !== null && w.alertThreshold !== "" && (isNaN(Number(w.alertThreshold)) || Number(w.alertThreshold) < 0)) {
                return res.status(200).json({ isSuccess: false, message: `Alert Threshold for ${w.warehouseId} must be >= 0.` });
            }
            if (w.coverageDays !== undefined && w.coverageDays !== null && w.coverageDays !== "" && (isNaN(Number(w.coverageDays)) || Number(w.coverageDays) < 0)) {
                return res.status(200).json({ isSuccess: false, message: `Coverage Days for ${w.warehouseId} must be >= 0.` });
            }
            if (w.transitDays !== undefined && w.transitDays !== null && w.transitDays !== "" && (isNaN(Number(w.transitDays)) || Number(w.transitDays) < 0)) {
                return res.status(200).json({ isSuccess: false, message: `Transit Days for ${w.warehouseId} must be >= 0.` });
            }
            if (w.bufferDays !== undefined && w.bufferDays !== null && w.bufferDays !== "" && (isNaN(Number(w.bufferDays)) || Number(w.bufferDays) < 0)) {
                return res.status(200).json({ isSuccess: false, message: `Buffer Days for ${w.warehouseId} must be >= 0.` });
            }
        }

        // Bulk upsert configurations
        const bulkOps = warehouses.map(w => ({
            updateOne: {
                filter: {
                    profileId: cleanProfileId,
                    asin: cleanAsin,
                    sku: cleanSku,
                    warehouseId: String(w.warehouseId).trim().toUpperCase(),
                },
                update: {
                    $set: {
                        profileId: cleanProfileId,
                        asin: cleanAsin,
                        sku: cleanSku,
                        warehouseId: String(w.warehouseId).trim().toUpperCase(),
                        warehouseName: w.warehouseName || "",
                        alertThreshold: toNullableInt(w.alertThreshold),
                        coverageDays: toNullableInt(w.coverageDays),
                        transitDays: toNullableInt(w.transitDays),
                        bufferDays: toNullableInt(w.bufferDays),
                        isAlertActive: w.isAlertActive !== undefined ? Boolean(w.isAlertActive) : true,
                        updatedBy: req?.user?._id,
                    },
                    $setOnInsert: {
                        createdBy: req?.user?._id,
                        isActive: true,
                    }
                },
                upsert: true,
            }
        }));

        if (bulkOps.length > 0) {
            await warehousePlanningSettingSchema.bulkWrite(bulkOps);
        }

        return res.status(200).json({
            isSuccess: true,
            message: "Warehouse planning settings saved successfully.",
        });
    } catch (error) {
        console.error("saveWarehousePlanning error:", error);
        return res.status(500).json({
            isSuccess: false,
            message: error.message || "Failed to save warehouse planning settings.",
        });
    }
};
