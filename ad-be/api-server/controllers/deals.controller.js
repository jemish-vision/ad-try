const mongoose = require("mongoose");
const { withDownloadedReportFile } = require("../helper/reportFile.helper");
const { retryWithBackoff } = require("../helper/retryHelper");
const { runHistoricalSellerReport, aggregateSellerReportStatus } = require("../services/historicalSellerReport.service");

const moment = require("moment-timezone");
const fs = require("fs");
const { chain } = require("stream-chain");
const { parser } = require("stream-json");
const { pick } = require("stream-json/filters/Pick");
const { streamArray } = require("stream-json/streamers/StreamArray");

const dealPerformanceSchema = require("../models/dealPerformance.model");
const reportsSchema = require("../models/report.model");
const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const cronJobHistorySchema = require("../models/cronJobHistory.model");
const { reportRequestFailureReason, syncNotCompletedReason } = require("../helpers/cronHistoryError.helper");
const profileSchema = require("../models/profiles.model");
const { resolveVendorInventoryContext } = require("./inventory.controller");
const {
    getVendorDealsStats,
    getVendorDealsList,
    syncVendorDealsData,
} = require("../services/vendorDeals.service");
const {
    normalizeDealAccountType,
    buildDealScopeFilter,
    normalizeDealPerformance,
} = require("../helper/dealPerformance.helper");

// Node 22 has no RegExp.escape. Keep a local fallback so Deals search does not depend on another controller.
const escapeRegExp = (value) => {
    const text = String(value ?? "");
    if (typeof RegExp.escape === "function") return RegExp.escape(text);
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

const {
    getSPAccessToken,
    getVendorAccessToken,
    getActivePlanProfiles,
    parallelBulkWrite,
    downloadFile,
    getAllowedSyncProfiles
} = require("../helper/common");

const { cron_logs } = require("../../winston/cronAutomation/logger");
const amazonAxios = require("../helper/amazonAxios");
const { write_logs } = require("../../winston/utility/logger");

exports.cronSyncDealPerformance = async (customStartDate = null, customEndDate = null) => {
    const reportPhase = customStartDate?.reportPhase;
    const phaseResults = [];
    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronSyncDealPerformance`,
        log_type: "info",
    });

    try {
        let pastSyncObj = null;
        let startDateParam = null;
        let endDateParam = null;
        let cronjobid = null;
        let recurring = true;

        if (customStartDate && typeof customStartDate === "object") {
            pastSyncObj = customStartDate;
            cronjobid = pastSyncObj.cronjobid;
            startDateParam = pastSyncObj.startDate;
            endDateParam = pastSyncObj.endDate;
            recurring = pastSyncObj.recurring ?? true;
        } else {
            startDateParam = customStartDate;
            endDateParam = customEndDate;
        }

        const targetProfileId = pastSyncObj?.profileId || "ALL";
        const targetConfigId = pastSyncObj?.configId;
        const [sellerProfiles, vendorProfiles] = await Promise.all([
            getActivePlanProfiles(targetProfileId, "sp", targetConfigId),
            getActivePlanProfiles(targetProfileId, "vendor", targetConfigId),
        ]);
        const allowedSellerProfiles = await getAllowedSyncProfiles("SELLER_CATALOG", "seller", recurring);
        const eligibleSellerProfiles = (sellerProfiles || []).filter(p =>
            allowedSellerProfiles.some(item => item.profileId === Number(p.profileId) && item.configId === String(p.configId))
        );
        const profileMap = new Map();
        [...eligibleSellerProfiles, ...(vendorProfiles || [])].forEach((profile) => {
            profileMap.set(`${String(profile.configId)}:${Number(profile.profileId)}`, profile);
        });
        const profiles = Array.from(profileMap.values());

        if (!profiles || profiles.length === 0) {
            if (cronjobid) {
                await cronJobHistorySchema.findByIdAndUpdate(
                    cronjobid,
                    { status: "FAILED", error: syncNotCompletedReason("SELLER_CATALOG", "seller") },
                    { new: true }
                );
            }
            if (reportPhase) return "ERROR";
            return cron_logs({
                message: `Cron Deals sync stopped: No active Seller or Vendor profiles found for configId: ${targetConfigId || "any"}, profileId: ${targetProfileId || "any"}.`,
                log_type: "warn"
            });
        }

        for (const profile of profiles) {
            let cronData;
            const accountType = normalizeDealAccountType(profile);
            try {
                const now = moment().tz(profile.timezone || "UTC");
                const currentDate = now.format("YYYY-MM-DD");

                if (recurring) {
                    cronData = await cronJobHistorySchema.findOneAndUpdate(
                        {
                            configId: profile.configId,
                            profileId: profile.profileId,
                            cronName: "Sync Deals Dashboard",
                            historyDate: currentDate
                        },
                        { $set: { status: "PENDING" } },
                        { upsert: true, new: true }
                    ).lean();
                }

                const token = accountType === "VENDOR"
                    ? await getVendorAccessToken(profile.configId, profile.profileId)
                    : await getSPAccessToken(profile.configId, profile.profileId);
                if (!token || (accountType === "VENDOR" ? !token.vendorAccessToken : !token.spAccessToken)) {
                    const message = `${accountType} account token is unavailable for profile ${profile.profileId}.`;
                    if (recurring && cronData?._id) {
                        await cronJobHistorySchema.findByIdAndUpdate(cronData._id, { status: "FAILED", error: message });
                    } else if (!recurring && cronjobid) {
                        await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: "FAILED", error: message }, { new: true });
                    }
                    if (reportPhase) phaseResults.push("ERROR");
                    cron_logs({ message, log_type: "error" });
                    continue;
                }

                const vendorContext = accountType === "VENDOR"
                    ? await resolveVendorInventoryContext(profile.configId, profile.profileId)
                    : null;

                let syncStatus;
                if (accountType === "VENDOR") {
                    syncStatus = await syncVendorDealsData(profile, startDateParam, endDateParam);
                } else {
                    // Sync logic: Request last 90 days to ensure updates are caught, and 60 days into the future to fetch Upcoming scheduled deals.
                    let startDate, endDate;
                    if (startDateParam && endDateParam) {
                        startDate = startDateParam;
                        endDate = endDateParam;
                    } else {
                        startDate = now.clone().subtract(90, "days").format("YYYY-MM-DD");
                        endDate = now.clone().add(60, "days").format("YYYY-MM-DD");
                    }

                    syncStatus = await syncDealsReport(profile, token, startDate, endDate, recurring, {
                        phase: reportPhase,
                        accountType,
                        vendorId: vendorContext?.vendorId || token.vendorId || "",
                        allowedAsins: vendorContext?.allowedAsins ?? null,
                    });
                }
                if (reportPhase) phaseResults.push(syncStatus);

                const syncFailed = ["FAILED", "ERROR", "FATAL"].includes(syncStatus);
                if (recurring && cronData?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronData._id, syncFailed
                        ? { status: "FAILED", error: `Deals report sync ${syncStatus.toLowerCase()} for ${accountType} profile ${profile.profileId}.` }
                        : { status: "COMPLETED", error: null });
                } else if (!reportPhase && !recurring && cronjobid && syncStatus === "COMPLETED") {
                    await cronJobHistorySchema.findByIdAndUpdate(
                        cronjobid,
                        { status: "COMPLETED" },
                        { new: true }
                    );
                }
            } catch (err) {
                if (reportPhase) phaseResults.push("ERROR");
                const message = err?.message || String(err);
                if (recurring && cronData?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronData._id, { status: "FAILED", error: message });
                } else if (!recurring && cronjobid) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: "FAILED", error: message }, { new: true });
                }
                cron_logs({ message: `Err for profile ${profile.profileId}: ${err}`, log_type: "error" });
            }
        }

        if (reportPhase) {
            const result = aggregateSellerReportStatus(phaseResults);
            if (cronjobid) await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: result === "ERROR" ? "FAILED" : result });
            return result;
        }
        return cron_logs({ message: "Deals Dashboard sync completed.", log_type: "info" });
    } catch (error) {
        if (reportPhase) {
            if (customStartDate?.cronjobid) await cronJobHistorySchema.findByIdAndUpdate(customStartDate.cronjobid, { status: "FAILED" });
            return "ERROR";
        }
        return cron_logs({ message: `Deals Dashboard cron err: ${error}`, log_type: "error" });
    }
};


const syncDealsReport = async (profile, token, startDate, endDate, recurring = true, options = {}) => {
    const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();
    if (!marketPlaceConfig) return "FAILED";

    const accountType = options.accountType === "VENDOR" ? "VENDOR" : "SELLER";
    const isVendor = accountType === "VENDOR";
    const reportName = isVendor ? "Vendor Deals Performance" : "Deals Performance";
    const accessToken = isVendor ? token?.vendorAccessToken : token?.spAccessToken;
    if (!accessToken) return "FAILED";
    const requestMeta = {
        configId: profile.configId,
        profileId: profile.profileId,
        tokenKey: isVendor ? "vendorAccessToken" : "spAccessToken",
        ...(isVendor ? { vendor: true } : { sp: true }),
    };

    const reportTypeId = "GET_PROMOTION_PERFORMANCE_REPORT";
    if (options.phase) {
        return runHistoricalSellerReport({
            phase: options.phase,
            identity: { configId: profile.configId, profileId: profile.profileId, reportName, reportTypeId, startDate, endDate },
            createRequest: () => syncDealsReport(profile, token, startDate, endDate, false, {
                createOnly: true,
                accountType,
                vendorId: options.vendorId,
                allowedAsins: options.allowedAsins,
            }),
            processReport: report => syncDealsReport(profile, token, startDate, endDate, false, {
                report,
                accountType,
                vendorId: options.vendorId,
                allowedAsins: options.allowedAsins,
            }),
        });
    }

    // Check for existing pending report
    let existing = options.report || null;
    if (options.report || options.createOnly) {
        // Explicit phases consume the locked exact report or create under the request lease.
    } else if (recurring) {
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        existing = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            reportName,
            reportTypeId: reportTypeId,
            status: { $in: ["PENDING"] },
            createdAt: { $gte: twentyFourHoursAgo },
        }).lean().sort({ createdAt: -1 });
    } else {
        existing = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            reportName,
            startDate,
            endDate,
            reportTypeId: reportTypeId
        }).lean().sort({ createdAt: -1 });
        if (existing && existing.status == "COMPLETED") return "COMPLETED";
        if (existing && !["PENDING", "IN_PROGRESS", "PROCESSING"].includes(existing?.status)) {
            existing = null;
        }
    }

    let reportId = existing?.reportId;

    if (!existing) {
        const createResp = await retryWithBackoff(() => amazonAxios({
            method: "POST",
            url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports`,
            headers: {
                "x-amz-access-token": accessToken,
                "Content-Type": "application/json",
            },
            data: {
                reportType: reportTypeId,
                marketplaceIds: [profile?.marketplaceStringId],
                dataStartTime: `${startDate}T00:00:00Z`,
                dataEndTime: `${endDate}T23:59:59Z`,
                reportOptions: {
                    promotionStartDateFrom: `${startDate}T00:00:00Z`,
                    promotionStartDateTo: `${endDate}T23:59:59Z`
                }
            },
            meta: requestMeta
        }));

        if (!createResp?.data?.reportId) return "FAILED";

        reportId = createResp.data.reportId;
        cron_logs({ message: `Report requested successfully. ReportId: ${reportId}`, log_type: "info" });

        const createdReport = await reportsSchema.create({
            profileId: profile.profileId,
            configId: profile.configId,
            reportId: reportId,
            startDate: startDate,
            endDate: endDate,
            reportName,
            reportTypeId: reportTypeId,
            status: "PENDING"
        });

        return options.createOnly ? createdReport : "PENDING";
    }

    // Polling Status
    const statusRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports/${reportId}`,
        headers: {
            "x-amz-access-token": accessToken,
            "Content-Type": "application/json",
        },
        meta: requestMeta
    }));

    if (statusRes?.data?.processingStatus === "FATAL" || (options.report && ["FAILED", "ERROR"].includes(statusRes?.data?.processingStatus))) {
        await reportsSchema.updateOne({ reportId }, { $set: { status: "FATAL" } });
        cron_logs({ message: `Report FATAL: ${reportId}`, log_type: "error" });
        return "FAILED";
    }
    if (options.report && statusRes?.data?.processingStatus === "CANCELLED") {
        await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: "CANCELLED" } });
        return "COMPLETED";
    }

    if (statusRes?.data?.processingStatus !== "DONE") {
        cron_logs({ message: `Report ${reportId} is still ${statusRes?.data?.processingStatus} on Amazon. Waiting for next cron cycle.`, log_type: "info" });
        return "PENDING";
    }

    // GET DOCUMENT
    cron_logs({ message: `Report ${reportId} is DONE. Preparing to download...`, log_type: "info" });
    const docRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/documents/${statusRes?.data?.reportDocumentId}`,
        headers: {
            "x-amz-access-token": accessToken,
            "Content-Type": "application/json",
        },
        meta: requestMeta
    }));

    if (!docRes?.data?.url) return "FAILED";

    await withDownloadedReportFile(docRes.data.url, downloadFile, (filePath) =>
        processDealsReport(filePath, {
            configId: profile.configId,
            profileId: profile.profileId,
            accountType,
            vendorId: options.vendorId,
            allowedAsins: options.allowedAsins,
        })
    );

    await reportsSchema.updateOne({ reportId }, { $set: { status: "COMPLETED" } });
    return "COMPLETED";
};

const processDealsReport = async (filePath, scope) => {
    const BULK_SIZE = Math.max(1, Number(process.env.BATCH) || 100);
    const pipeline = chain([
        fs.createReadStream(filePath),
        parser(),
        pick({ filter: "promotions" }),
        streamArray(),
    ]);

    let bulkOps = [];
    for await (const { value } of pipeline) {
        const document = normalizeDealPerformance(value, scope);
        if (!document) continue;

        bulkOps.push({
            updateOne: {
                filter: {
                    configId: scope.configId,
                    profileId: scope.profileId,
                    accountType: scope.accountType,
                    promotionId: document.promotionId,
                },
                update: { $set: document },
                upsert: true,
            },
        });

        if (bulkOps.length >= BULK_SIZE) {
            await parallelBulkWrite(dealPerformanceSchema, bulkOps);
            bulkOps = [];
        }
    }

    if (bulkOps.length > 0) {
        await parallelBulkWrite(dealPerformanceSchema, bulkOps);
    }
};

async function resolveDealsRequestScope(configId, profileId) {
    const profileFilter = {
        profileId: Number(profileId),
        isActive: true,
        ...(configId ? { configId } : {}),
    };
    const profile = await profileSchema.findOne(profileFilter).lean();
    if (!profile) return null;

    const effectiveConfigId = profile.configId;
    const accountType = normalizeDealAccountType(profile);
    const vendorContext = accountType === "VENDOR"
        ? await resolveVendorInventoryContext(effectiveConfigId, profileId)
        : null;

    return {
        profile,
        accountType,
        configId: effectiveConfigId,
        vendorId: vendorContext?.vendorId || "",
        allowedAsins: vendorContext?.allowedAsins ?? null,
    };
}

/**
 * API Endpoint: Get Dashboard Stats
 */
exports.getDealsDashboardStats = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getDealsDashboardStats(req, res);
    try {
        const configId = req?.config?.configId;
        const { profileId, startDate, endDate } = req.query;
        if (!profileId) return res.status(203).json({ isSuccess: false, message: "Profile ID required" });

        const scope = await resolveDealsRequestScope(configId, profileId);
        if (!scope) return res.status(203).json({ isSuccess: false, message: "Access denied or profile not found" });

        if (scope.accountType === "VENDOR") {
            const vendorResult = await getVendorDealsStats({
                configId: scope.configId,
                profileId,
                profile: scope.profile,
                allowedAsins: scope.allowedAsins,
                startDate,
                endDate,
            });
            return res.json({ isSuccess: true, accountType: "VENDOR", data: vendorResult });
        }

        const timezone = scope.profile?.timezone ?? "Asia/Kolkata";
        const filter = buildDealScopeFilter({
            configId: scope.configId,
            profileId,
            accountType: scope.accountType,
            vendorId: scope.vendorId,
        });

        if (startDate && endDate) {
            const startDt = moment.tz(startDate, timezone).startOf("day").toDate();
            const endDt = moment.tz(endDate, timezone).endOf("day").toDate();
            filter.startDateTime = { $gte: startDt, $lte: endDt };
        }

        const statsPipeline = [{ $match: filter }];
        if (scope.accountType === "VENDOR" && Array.isArray(scope.allowedAsins)) {
            statsPipeline.push(
                { $unwind: "$includedProducts" },
                { $match: { "includedProducts.asin": { $in: scope.allowedAsins } } },
                {
                    $group: {
                        _id: null,
                        totalSales: { $sum: "$includedProducts.productRevenue" },
                        totalUnits: { $sum: "$includedProducts.productUnitsSold" },
                        totalViews: { $sum: "$includedProducts.productGlanceViews" },
                    },
                }
            );
        } else {
            statsPipeline.push({
                $group: {
                    _id: null,
                    totalSales: { $sum: "$revenue" },
                    totalUnits: { $sum: "$unitsSold" },
                    totalViews: { $sum: "$glanceViews" },
                },
            });
        }

        const stats = await dealPerformanceSchema.aggregate(statsPipeline);

        const result = stats[0] || { totalSales: 0, totalUnits: 0, totalViews: 0 };
        // Conversion Rate calculation
        result.conversionRate = result.totalViews > 0 ? ((result.totalUnits / result.totalViews) * 100).toFixed(2) : 0;

        res.json({ isSuccess: true, data: result });
    } catch (error) {
        write_logs({ message: `[getDealsDashboardStats Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        res.status(500).json({ isSuccess: false, message: "An internal server error occurred" });
    }
};

/**
 * API Endpoint: Get Deals List
 */
exports.getDealsList = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").getDealsList(req, res);
    try {
        const configId = req?.config?.configId;
        const { profileId, pageNo = 1, perPage = 10, search, status, type, startDate, endDate, sortColumn, sortOrder } = req.query;
        if (!profileId) return res.status(203).json({ isSuccess: false, message: "Profile ID required" });

        const scope = await resolveDealsRequestScope(configId, profileId);
        if (!scope) return res.status(203).json({ isSuccess: false, message: "Access denied or profile not found" });

        if (scope.accountType === "VENDOR") {
            const vendorList = await getVendorDealsList({
                configId: scope.configId,
                profileId,
                profile: scope.profile,
                allowedAsins: scope.allowedAsins,
                startDate,
                endDate,
                search,
                pageNo,
                perPage,
                sortColumn,
                sortOrder,
            });
            return res.json({
                isSuccess: true,
                accountType: "VENDOR",
                totalRecords: vendorList.totalRecords,
                data: vendorList.data,
                window: vendorList.window,
            });
        }

        const timezone = scope.profile?.timezone ?? "Asia/Kolkata";

        const filter = buildDealScopeFilter({
            configId: scope.configId,
            profileId,
            accountType: scope.accountType,
            vendorId: scope.vendorId,
        });
        const now = moment().tz(timezone).toDate();
        const andConditions = [];

        if (status) {
            switch (status) {
                case "Running":
                    filter.status = "APPROVED";
                    filter.startDateTime = { $lte: now };
                    filter.endDateTime = { $gte: now };
                    break;
                case "Upcoming":
                    filter.status = "APPROVED";
                    filter.startDateTime = { $gt: now };
                    break;
                case "Ended":
                    andConditions.push({
                        $or: [
                            { status: "EXPIRED" },
                            { status: "APPROVED", endDateTime: { $lt: now } }
                        ]
                    });
                    break;
                case "Canceled":
                    filter.status = "CANCELLED";
                    break;
                case "Needs Attention":
                    filter.status = { $nin: ["APPROVED", "EXPIRED", "CANCELLED"] };
                    break;
                default:
                    filter.status = status;
            }
        }

        if (type) filter.type = type;

        const hasVendorAsinScope = scope.accountType === "VENDOR" && Array.isArray(scope.allowedAsins);
        if (hasVendorAsinScope) {
            filter["includedProducts.asin"] = { $in: scope.allowedAsins };
        }

        if (startDate && endDate) {
            const startDt = moment.tz(startDate, timezone).startOf("day").toDate();
            const endDt = moment.tz(endDate, timezone).endOf("day").toDate();
            andConditions.push({
                startDateTime: { $gte: startDt, $lte: endDt }
            });
        }

        if (search) {
            const searchTerm = `${search}`.trim();
            const asinSearch = hasVendorAsinScope
                ? {
                    "includedProducts.asin": {
                        $in: scope.allowedAsins.filter(asin =>
                            String(asin || "").toLowerCase().includes(searchTerm.toLowerCase())
                        ),
                    },
                }
                : {
                    "includedProducts.asin": {
                        $regex: new RegExp(escapeRegExp(searchTerm), "i"),
                    },
                };
            andConditions.push({
                $or: [
                    { promotionName: { $regex: new RegExp(escapeRegExp(searchTerm), "i") } },
                    { promotionId: { $regex: new RegExp(escapeRegExp(searchTerm), "i") } },
                    asinSearch,
                ]
            });
        }

        if (andConditions.length > 0) {
            filter.$and = andConditions;
        }

        const sort = {};
        if (sortColumn) {
            sort[sortColumn] = sortOrder === "asc" ? 1 : -1;
        } else {
            sort.startDateTime = -1;
        }

        const totalRecords = await dealPerformanceSchema.countDocuments(filter);
        const dealsPipeline = [{ $match: filter }];
        if (hasVendorAsinScope) {
            dealsPipeline.push(
                {
                    $addFields: {
                        includedProducts: {
                            $filter: {
                                input: { $ifNull: ["$includedProducts", []] },
                                as: "product",
                                cond: { $in: ["$$product.asin", scope.allowedAsins] },
                            },
                        },
                    },
                },
                {
                    $addFields: {
                        glanceViews: { $sum: "$includedProducts.productGlanceViews" },
                        unitsSold: { $sum: "$includedProducts.productUnitsSold" },
                        revenue: { $sum: "$includedProducts.productRevenue" },
                    },
                }
            );
        }
        dealsPipeline.push(
            {
                $addFields: {
                    conversionRate: {
                        $cond: [
                            { $gt: ["$glanceViews", 0] },
                            { $round: [{ $multiply: [{ $divide: ["$unitsSold", "$glanceViews"] }, 100] }, 2] },
                            0
                        ]
                    }
                }
            },
            { $sort: sort },
            { $skip: (Number(pageNo) - 1) * Number(perPage) },
            { $limit: Number(perPage) }
        );

        const deals = await dealPerformanceSchema.aggregate(dealsPipeline);

        res.json({
            isSuccess: true,
            accountType: scope.accountType,
            totalRecords,
            data: deals
        });
    } catch (error) {
        write_logs({ message: `[getDealsList Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        res.status(500).json({ isSuccess: false, message: "An internal server error occurred" });
    }
};
