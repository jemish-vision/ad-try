const moment = require("moment");
const { withDownloadedReportFile } = require("../helper/reportFile.helper");
const { retryWithBackoff } = require("../helper/retryHelper");
const { runHistoricalSellerReport, aggregateSellerReportStatus } = require("../services/historicalSellerReport.service");

const fs = require("fs");
const { chain } = require("stream-chain");
const { parser } = require("stream-json");
const { pick } = require("stream-json/filters/Pick");
const { streamArray } = require("stream-json/streamers/StreamArray");

const pLimit = require("p-limit").default;
const limit = pLimit(Number(process.env.PROCESS_LIMIT));

const couponSchema = require("../models/coupons.model");
const cronJobHistorySchema = require("../models/cronJobHistory.model");
const { reportRequestFailureReason, syncNotCompletedReason } = require("../helpers/cronHistoryError.helper");
const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const reportsSchema = require("../models/report.model");

const { cron_logs } = require("../../winston/cronAutomation/logger");
const { getActivePlanProfiles, getSPAccessToken, getVendorAccessToken, parallelBulkWrite, getRuleDate, downloadFile, getAllowedSyncProfiles } = require("../helper/common");
const vendorConfigSchema = require("../models/vendorConfig.model");
const profilesSchema = require("../models/profiles.model");
const { resolveVendorInventoryContext } = require("./inventory.controller");
const amazonAxios = require("../helper/amazonAxios");
const { write_logs } = require("../../winston/utility/logger");

const mapCouponStatus = (coupon) => {
    const now = new Date();

    const start = coupon.startDateTime ? new Date(coupon.startDateTime) : null;
    const end = coupon.endDateTime ? new Date(coupon.endDateTime) : null;

    if (!start || !end) return "UPCOMING";
    if (coupon.isCancelled) return "CANCELLED";
    if (now < start) return "UPCOMING";
    if (now > end) return "EXPIRED";

    const diffHours = (end - now) / (1000 * 60 * 60);
    if (diffHours <= 24) return "EXPIRING_SOON";

    return "RUNNING";
};

const calculateCouponPerformance = (coupon) => {
    const revenue = coupon.sales || 0;
    const couponCost = coupon.budgetSpent || 0;

    const profit = revenue - couponCost;
    const roi = couponCost > 0 ? revenue / couponCost : 0;
    const margin = revenue > 0 ? (profit / revenue) * 100 : 0;

    let performanceTag = "NO_DATA";

    if (revenue === 0 && couponCost === 0) performanceTag = "NO_DATA";
    else if (profit > 0 && roi >= 2) performanceTag = "PROFITABLE";
    else if (profit < 0) performanceTag = "LOSS_MAKING";
    else if (roi >= 1 && roi < 2) performanceTag = "BREAKEVEN";
    else performanceTag = "OPTIMIZATION_NEEDED";

    return { performanceTag, performanceMetrics: { revenue, couponCost, profit, roi, margin } };
};

exports.cronListCouponFromAmazon = async (customStartDate = null, customEndDate = null) => {
    const reportPhase = customStartDate?.reportPhase;
    const phaseResults = [];
    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronListCouponFromAmazon`,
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
            recurring = pastSyncObj.recurring;
        } else {
            startDateParam = customStartDate;
            endDateParam = customEndDate;
        }

        const targetProfileId = pastSyncObj?.profileId;
        const targetConfigId = pastSyncObj?.configId;
        let profiles = await getActivePlanProfiles(targetProfileId, "sp", targetConfigId);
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
            if (reportPhase) return "ERROR";
            return cron_logs({
                message: `Cron Coupon Listing stopped: No active profiles found with matching permissions for configId: ${targetConfigId || 'any'}, profileId: ${targetProfileId || 'any'}.`,
                log_type: "warn"
            });
        }

        const promises = profiles.map((profile) =>
            limit(async () => {
                const checkSPConfig = await getSPAccessToken(profile.configId, profile.profileId);

                if (!checkSPConfig) {
                    if (reportPhase) phaseResults.push("ERROR");
                    return cron_logs({
                        message: `Account disconnected ${profile.configId}`,
                        log_type: "info",
                    });
                }

                const now = moment().tz(profile.timezone);
                const currentDate = now.format("YYYY-MM-DD");

                let getCronData;
                if (recurring) {
                    getCronData = await cronJobHistorySchema.findOneAndUpdate(
                        {
                            configId: profile.configId,
                            profileId: profile.profileId,
                            cronName: "Coupon Listing",
                            historyDate: currentDate
                        },
                        { $set: { status: "PENDING" } },
                        { upsert: true, new: true }
                    ).lean();
                }

                let startDate, endDate;
                if (startDateParam && endDateParam) {
                    startDate = startDateParam;
                    endDate = endDateParam;
                } else {
                    const defaultDates = getRuleDate(profile.timezone, "THIS_MONTH");
                    startDate = defaultDates.fromDate;
                    endDate = defaultDates.toDate;
                }
                const reportSpResponse = await generateSPReport(
                    profile,
                    startDate,
                    endDate,
                    checkSPConfig,
                    recurring,
                    { phase: reportPhase }
                );
                if (reportPhase) phaseResults.push(reportSpResponse);
                if (recurring && getCronData?._id && reportSpResponse !== "ERROR") {

                    await cronJobHistorySchema.findByIdAndUpdate(
                        getCronData._id,
                        { status: "COMPLETED" },
                        { new: true }
                    );
                }

                else if (!reportPhase && !recurring && cronjobid && reportSpResponse == "COMPLETED") {
                    await cronJobHistorySchema.findByIdAndUpdate(
                        cronjobid,
                        { status: "COMPLETED" },
                        { new: true },
                    );
                }
            })
        );

        if (reportPhase) {
            await Promise.all(promises.map(promise => promise.catch(() => { phaseResults.push("ERROR"); })));
        } else {
            await Promise.all(promises);
        }

        if (reportPhase) {
            const result = aggregateSellerReportStatus(phaseResults);
            if (cronjobid) await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: result === "ERROR" ? "FAILED" : result });
            return result;
        }
        return cron_logs({
            message: "Coupon reports generated successfully.",
            log_type: "info",
        });
    }
    catch (error) {
        if (reportPhase) {
            if (customStartDate?.cronjobid) await cronJobHistorySchema.findByIdAndUpdate(customStartDate.cronjobid, { status: "FAILED" });
            return "ERROR";
        }
        return cron_logs({
            message: `Coupon reports err: ${error}`,
            log_type: "error",
        });
    }
};

async function generateSPReport(profile, startDate, endDate, token, recurring = true, options = {}) {
    if (options.phase) {
        return runHistoricalSellerReport({
            phase: options.phase,
            identity: { configId: profile.configId, profileId: profile.profileId, reportTypeId: "COUPON", startDate, endDate },
            createRequest: () => generateSPReport(profile, startDate, endDate, token, false, { createOnly: true }),
            processReport: report => generateSPReport(profile, startDate, endDate, token, false, { report }),
        });
    }
    let existing = options.report || null;
    if (options.report || options.createOnly) {
        // Explicit phases consume the locked exact report or create under the request lease.
    } else if (recurring) {
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        existing = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            reportTypeId: "COUPON",
            status: "PENDING",
            createdAt: { $gte: twentyFourHoursAgo },
        }).sort({ createdAt: -1 }).lean();
    }
    else {
        existing = await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            startDate: startDate,
            endDate: endDate,
            reportTypeId: "COUPON"
        }).lean();
        if (existing && existing.status == "COMPLETED") return "COMPLETED";
        if (existing && !["PENDING", "IN_PROGRESS", "PROCESSING"].includes(existing?.status)) {
            existing = null;
        }
    }

    const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile?.marketplaceStringId }).lean();

    // ✅ CREATE REPORT
    if (!existing) {
        const createResp = await retryWithBackoff(() => amazonAxios({
            method: "POST",
            url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports`,
            headers: {
                "x-amz-access-token": token?.spAccessToken,
                "Content-Type": "application/json",
            },
            data: {
                reportType: "GET_COUPON_PERFORMANCE_REPORT",
                marketplaceIds: [profile.marketplaceStringId],
                dataStartTime: `${startDate}T00:00:00Z`,
                dataEndTime: `${endDate}T23:59:59Z`,
                reportOptions: { campaignStartDateFrom: `${startDate}T00:00:00Z`, campaignStartDateTo: `${endDate}T23:59:59Z` }
            },
            meta: { configId: profile.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
        }));

        if (options.createOnly && !createResp?.data?.reportId) return null;
        const createdReport = await reportsSchema.create({
            profileId: profile.profileId,
            configId: profile.configId,
            reportId: createResp?.data?.reportId,
            startDate: startDate,
            endDate: endDate,
            reportTypeId: "COUPON",
            status: "PENDING"
        });

        return options.createOnly ? createdReport : "PENDING";
    }

    // ✅ CHECK STATUS
    const statusRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports/${existing.reportId}`,
        headers: {
            "x-amz-access-token": token?.spAccessToken,
            "Content-Type": "application/json",
        },
        meta: { configId: profile.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
    }));

    if (options.report && ["FATAL", "FAILED", "ERROR", "CANCELLED"].includes(statusRes?.data?.processingStatus)) {
        const cancelled = statusRes.data.processingStatus === "CANCELLED";
        await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: cancelled ? "CANCELLED" : "FAILED" } });
        return cancelled ? "COMPLETED" : "ERROR";
    }
    if (statusRes?.data?.processingStatus !== "DONE") {
        return "PENDING";
    }

    // ✅ GET DOCUMENT
    const docRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/documents/${statusRes.data.reportDocumentId}`,
        headers: {
            "x-amz-access-token": token?.spAccessToken,
            "Content-Type": "application/json",
        },
        meta: { configId: profile.configId, tokenKey: "spAccessToken", sp: true, profileId: profile?.profileId }
    }));

    await withDownloadedReportFile(docRes.data.url, downloadFile,
      filePath => processCouponReportStream(couponSchema, filePath, { profileId: profile.profileId, configId: profile.configId }));

    await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: "COMPLETED" } });

    return "COMPLETED";
}

const processCouponReportStream = async (schema, filePath, { profileId, configId }) => {
    const BULK_SIZE = Number(process.env.BATCH || 500);

    return new Promise((resolve, reject) => {

        const pipeline = chain([fs.createReadStream(filePath), parser(), pick({ filter: "coupons" }), streamArray()]);

        let bulkOps = [];

        pipeline.on("data", async ({ value }) => {
            pipeline.pause();

            const { performanceTag, performanceMetrics } = calculateCouponPerformance(value);

            bulkOps.push({
                updateOne: {
                    filter: {
                        configId,
                        profileId,
                        couponId: value.couponId
                    },
                    update: {
                        $set: {
                            configId,
                            profileId,

                            couponId: value?.couponId,
                            merchantId: value?.merchantId,
                            marketplaceId: value?.marketplaceId,

                            name: value?.name,
                            websiteMessage: value?.websiteMessage,

                            currencyCode: value?.currencyCode,

                            discountType: value?.discountType,
                            discountAmount: value?.discountAmount,

                            startDateTime: value?.startDateTime ? new Date(value?.startDateTime) : null,
                            endDateTime: value?.endDateTime ? new Date(value?.endDateTime) : null,

                            budget: value?.budget,
                            budgetSpent: value?.budgetSpent,
                            budgetRemaining: value?.budgetRemaining,

                            clips: value?.clips,
                            redemptions: value?.redemptions,
                            sales: value?.sales,

                            asins: value?.asins?.map(a => a.asin) || [],

                            status: mapCouponStatus(value),

                            performanceTag,
                            performanceMetrics,
                        }
                    },
                    upsert: true
                }
            });

            if (bulkOps.length >= BULK_SIZE) {
                await parallelBulkWrite(schema, bulkOps.splice(0));
            }

            pipeline.resume();
        });

        pipeline.on("end", async () => {
            if (bulkOps.length) {
                await parallelBulkWrite(schema, bulkOps);
            }
            resolve();
        });

        pipeline.on("error", reject);
    });
};

exports.listCouponsGrid = async (req, res) => {
    if (req.user?.isMockUser) return require("../services/mockTestingData.service").listCouponsGrid(req, res);
    const configId = req?.config?.configId;

    try {
        let {
            profileId,
            pageNo = 1,
            perPage = 10,
            searchName,
            status,
            performanceTag,
            fromDate,
            toDate,
            sortType,
            fieldName
        } = req.body;

        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile id required!"
            });
        }

        const vendorCtx = await resolveVendorInventoryContext(configId, profileId);
        const isVendor = Boolean(vendorCtx?.isVendor && vendorCtx?.activeVendorCfg);
        const allowedAsins = isVendor && Array.isArray(vendorCtx.allowedAsins)
            ? vendorCtx.allowedAsins
            : null;

        const filter = {
            configId,
            profileId: Number(profileId),
            ...(isVendor
                ? {
                    accountType: "VENDOR",
                    ...(vendorCtx.vendorId ? { vendorId: vendorCtx.vendorId } : {}),
                    ...(allowedAsins ? { asins: { $in: allowedAsins } } : {}),
                }
                : { accountType: { $ne: "VENDOR" } }),

            ...(status && { status }),
            ...(performanceTag && { performanceTag }),

            ...(fromDate && toDate && (isVendor
                ? {
                    $or: [
                        { startDateTime: { $lte: new Date(toDate) }, endDateTime: { $gte: new Date(fromDate) } },
                        { startDateTime: { $gte: new Date(fromDate), $lte: new Date(toDate) } },
                    ],
                }
                : {
                    startDateTime: {
                        $gte: new Date(fromDate),
                        $lte: new Date(toDate)
                    }
                }))
        };

        const trimmedSearch = searchName ? String(searchName).trim() : "";
        const searchRegex = trimmedSearch
            ? new RegExp(trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
            : null;

        const pipeline = [
            { $match: filter },

            {
                $lookup: {
                    from: "productlistings",
                    let: { asinList: { $ifNull: ["$asins", []] } },
                    pipeline: [
                        {
                            $match: {
                                profileId: Number(profileId),
                                $expr: {
                                    $in: ["$asin", "$$asinList"]
                                }
                            }
                        },
                        {
                            $project: {
                                asin: 1,
                                itemName: 1,
                                imageURL: 1,
                                sku: 1
                            }
                        }
                    ],
                    as: "productData"
                }
            },

            ...(searchRegex ? [{
                $match: {
                    $or: [
                        { name: { $regex: searchRegex } },
                        { asins: { $regex: searchRegex } },
                        { vendorCode: { $regex: searchRegex } },
                        { couponId: { $regex: searchRegex } },
                        { "productData.itemName": { $regex: searchRegex } },
                        { "productData.sku": { $regex: searchRegex } }
                    ]
                }
            }] : []),

            {
                $project: {
                    _id: 0,
                    couponId: 1,
                    name: 1,
                    websiteMessage: 1,

                    status: 1,
                    performanceTag: 1,

                    discountType: 1,
                    discountAmount: 1,

                    startDateTime: 1,
                    endDateTime: 1,

                    budget: 1,
                    budgetSpent: { $round: ["$budgetSpent", 2] },
                    budgetRemaining: { $round: ["$budgetRemaining", 2] },

                    clips: 1,
                    redemptions: 1,
                    sales: { $round: ["$sales", 2] },

                    performanceMetrics: 1,

                    asins: 1,
                    productData: 1,

                    createdAt: 1
                }
            },

            ...(sortType && fieldName
                ? [{ $sort: { [fieldName]: sortType === "ASC" ? 1 : -1 } }]
                : [{ $sort: { startDateTime: -1 } }]),

            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [
                        { $skip: (pageNo - 1) * perPage },
                        { $limit: perPage }
                    ]
                }
            }
        ];

        const result = await couponSchema.aggregate(pipeline);

        const totalRecords = result[0]?.metadata[0]?.total || 0;
        const data = result[0]?.data || [];

        return res.status(200).send({
            isSuccess: true,
            data,
            currentPageNo: pageNo,
            totalRecords,
            totalPages: Math.ceil(totalRecords / perPage)
        });

    } catch (error) {
        write_logs({ message: `[listCouponsGrid Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong",
            error: "An internal server error occurred"
        });
    }
};

/**
 * Parse Vendor Coupon report JSON (`vendorCouponReport.json` -> `campaigns` array, with `coupons` fallback)
 * and bulk-upsert into `coupons` isolated by `accountType: "VENDOR"` + `vendorId`.
 */
const processVendorCouponReportStream = async (filePath, { profileId, configId, vendorId, marketplaceId, allowedAsins }) => {
    const raw = await fs.promises.readFile(filePath, "utf-8");
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (parseErr) {
        write_logs({ message: `[processVendorCouponReportStream] JSON parse error: ${parseErr.message}`, log_type: "error" });
        return 0;
    }

    const rawCampaigns = Array.isArray(parsed?.campaigns)
        ? parsed.campaigns
        : (Array.isArray(parsed?.coupons) ? parsed.coupons : []);

    if (rawCampaigns.length === 0) return 0;

    // Flatten nested campaign.coupons[] (official vendorCouponReport.json structure)
    // while inheriting campaign-level vendorCode, budgetType, totals, and currencyCode.
    const rows = [];
    for (const camp of rawCampaigns) {
        if (Array.isArray(camp?.coupons) && camp.coupons.length > 0) {
            for (const c of camp.coupons) {
                rows.push({
                    ...c,
                    vendorCode: c.vendorCode || camp.vendorCode || "",
                    marketplaceId: c.marketplaceId || camp.marketplaceId || "",
                    budgetType: c.budgetType || camp.budgetType || "",
                    currencyCode: c.currencyCode || camp.currencyCode || "",
                    totalBudget: c.totalBudget ?? c.budgetAllocated ?? c.budget ?? camp.totalBudget ?? 0,
                    totalBudgetSpent: c.totalBudgetSpent ?? c.budgetSpent ?? camp.totalBudgetSpent ?? 0,
                    totalBudgetRemaining: c.totalBudgetRemaining ?? c.budgetRemaining ?? camp.totalBudgetRemaining,
                    totalClips: c.totalClips ?? c.clips ?? camp.totalClips ?? 0,
                    totalRedemptions: c.totalRedemptions ?? c.redemptions ?? camp.totalRedemptions ?? 0,
                });
            }
        } else {
            rows.push(camp);
        }
    }

    if (rows.length === 0) return 0;

    const allowedSet = Array.isArray(allowedAsins) && allowedAsins.length > 0
        ? new Set(allowedAsins.map((a) => String(a).trim()))
        : null;

    const bulkOps = [];
    for (const item of rows) {
        const couponId = String(item.couponId || item.campaignId || "").trim();
        if (!couponId) continue;

        const firstAsinObj = Array.isArray(item.asins) && item.asins.length > 0 && typeof item.asins[0] === "object"
            ? item.asins[0]
            : null;
        const rawAsins = Array.isArray(item.asins)
            ? item.asins.map((a) => (typeof a === "string" ? a : a?.asin)).filter(Boolean)
            : [];

        if (allowedSet && rawAsins.length > 0 && !rawAsins.some((a) => allowedSet.has(a))) {
            continue;
        }

        const startDt = item.startDateTime || item.startDate || null;
        const endDt = item.endDateTime || item.endDate || null;
        const sales = Number(item.sales?.amount ?? item.sales ?? 0);
        const budgetSpent = Number(item.budgetSpent?.amount ?? item.budgetSpent ?? item.totalBudgetSpent ?? 0);
        const budget = Number(item.budgetAllocated?.amount ?? item.budget?.amount ?? item.budgetAllocated ?? item.budget ?? item.totalBudget ?? 0);
        const budgetRemaining = Number(item.budgetRemaining?.amount ?? item.budgetRemaining ?? item.totalBudgetRemaining ?? Math.max(0, budget - budgetSpent));

        const normalized = {
            startDateTime: startDt,
            endDateTime: endDt,
            isCancelled: Boolean(item.isCancelled),
            sales,
            budgetSpent,
        };
        const { performanceTag, performanceMetrics } = calculateCouponPerformance(normalized);

        bulkOps.push({
            updateOne: {
                filter: {
                    configId,
                    profileId: Number(profileId),
                    accountType: "VENDOR",
                    vendorId: vendorId || "",
                    couponId,
                },
                update: {
                    $set: {
                        configId,
                        profileId: Number(profileId),
                        accountType: "VENDOR",
                        vendorId: vendorId || "",
                        vendorCode: item.vendorCode || "",
                        couponId,
                        marketplaceId: item.marketplaceId || marketplaceId || "",
                        name: item.campaignName || item.name || "",
                        websiteMessage: item.websiteMessage || "",
                        currencyCode: item.currencyCode || item.sales?.currencyCode || item.budgetSpent?.currencyCode || "",
                        discountType: item.discountType || firstAsinObj?.discountType || "",
                        discountAmount: Number(item.discountAmount ?? firstAsinObj?.discountAmount ?? 0),
                        budgetType: item.budgetType || "",
                        startDateTime: startDt ? new Date(startDt) : null,
                        endDateTime: endDt ? new Date(endDt) : null,
                        budget,
                        budgetSpent,
                        budgetRemaining,
                        clips: Number(item.totalClips ?? item.clips ?? 0),
                        redemptions: Number(item.totalRedemptions ?? item.redemptions ?? 0),
                        sales,
                        asins: rawAsins,
                        status: mapCouponStatus(normalized),
                        performanceTag,
                        performanceMetrics,
                    },
                },
                upsert: true,
            },
        });
    }

    if (bulkOps.length > 0) {
        await parallelBulkWrite(couponSchema, bulkOps);
    }
    return bulkOps.length;
};

/**
 * Sync Vendor Coupon Campaign & Performance report (`GET_COUPON_PERFORMANCE_REPORT`)
 * for a single Vendor profile using non-blocking `reportsSchema` tracking.
 */
async function syncVendorCouponForProfile(profile, startDate, endDate, tokenCfg, recurring = true) {
    const { vendorId, allowedAsins } = await resolveVendorInventoryContext(profile.configId, profile.profileId);
    const vendorScope = vendorId || "VENDOR_COUPON";

    const marketPlaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile?.marketplaceStringId }).lean();
    if (!marketPlaceConfig?.endPoint) {
        return { status: "SKIPPED", reason: "Marketplace endpoint not configured" };
    }

    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    let existing = recurring
        ? await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            reportTypeId: "VENDOR_COUPON",
            adProduct: vendorScope,
            status: { $in: ["PENDING", "IN_QUEUE", "IN_PROGRESS", "PROCESSING"] },
            createdAt: { $gte: twentyFourHoursAgo },
        }).sort({ createdAt: -1 }).lean()
        : await reportsSchema.findOne({
            profileId: profile.profileId,
            configId: profile.configId,
            reportTypeId: "VENDOR_COUPON",
            adProduct: vendorScope,
            startDate,
            endDate,
        }).sort({ createdAt: -1 }).lean();

    if (existing && existing.status === "COMPLETED" && !recurring) {
        return { status: "COMPLETED", count: 0 };
    }
    if (existing && !["PENDING", "IN_QUEUE", "IN_PROGRESS", "PROCESSING"].includes(existing.status)) {
        const cooldownCutoff = new Date(Date.now() - 30 * 60 * 1000);
        if (existing.status === "FATAL" && new Date(existing.updatedAt) >= cooldownCutoff) {
            return { status: "FATAL_COOLDOWN", count: 0 };
        }
        existing = null;
    }

    if (!existing) {
        try {
            const createResp = await retryWithBackoff(() => amazonAxios({
                method: "POST",
                url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports`,
                headers: {
                    "x-amz-access-token": tokenCfg.vendorAccessToken,
                    "Content-Type": "application/json",
                },
                data: {
                    reportType: "GET_COUPON_PERFORMANCE_REPORT",
                    marketplaceIds: [profile.marketplaceStringId],
                    reportOptions: {
                        campaignStartDateFrom: `${startDate}T00:00:00Z`,
                        campaignStartDateTo: `${endDate}T23:59:59Z`,
                    },
                },
                meta: { configId: profile.configId, tokenKey: "vendorAccessToken", vendor: true, profileId: profile.profileId },
            }));

            if (!createResp?.data?.reportId) {
                return { status: "ERROR", reason: "No reportId returned" };
            }

            existing = await reportsSchema.create({
                profileId: profile.profileId,
                configId: profile.configId,
                reportId: createResp.data.reportId,
                startDate,
                endDate,
                adProduct: vendorScope,
                reportTypeId: "VENDOR_COUPON",
                reportName: "VENDOR_COUPON",
                status: "PENDING",
            });
            // Non-blocking: let Amazon generate in background; check once immediately or recover on next run
        } catch (err) {
            const msg = err?.response?.data?.errors?.[0]?.message || err?.message || "Report request failed";
            cron_logs({ message: `[Vendor Coupon] Request failed for profile ${profile.profileId}: ${msg}`, log_type: "warn" });
            return { status: "ERROR", reason: msg };
        }
    }

    const statusRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/reports/${existing.reportId}`,
        headers: {
            "x-amz-access-token": tokenCfg.vendorAccessToken,
            "Content-Type": "application/json",
        },
        meta: { configId: profile.configId, tokenKey: "vendorAccessToken", vendor: true, profileId: profile.profileId },
    }));

    const procStatus = statusRes?.data?.processingStatus;
    if (["FATAL", "FAILED", "ERROR", "CANCELLED"].includes(procStatus)) {
        const finalStatus = procStatus === "CANCELLED" ? "CANCELLED" : "FATAL";
        await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: finalStatus } });
        return { status: finalStatus, count: 0 };
    }

    if (procStatus !== "DONE" || !statusRes?.data?.reportDocumentId) {
        return { status: "PENDING", reportId: existing.reportId };
    }

    const docRes = await retryWithBackoff(() => amazonAxios({
        method: "GET",
        url: `${marketPlaceConfig.endPoint}/reports/2021-06-30/documents/${statusRes.data.reportDocumentId}`,
        headers: {
            "x-amz-access-token": tokenCfg.vendorAccessToken,
            "Content-Type": "application/json",
        },
        meta: { configId: profile.configId, tokenKey: "vendorAccessToken", vendor: true, profileId: profile.profileId },
    }));

    let syncedCount = 0;
    await withDownloadedReportFile(docRes.data.url, downloadFile, async (filePath) => {
        syncedCount = await processVendorCouponReportStream(filePath, {
            profileId: profile.profileId,
            configId: profile.configId,
            vendorId: vendorId || "",
            marketplaceId: profile.marketplaceStringId,
            allowedAsins,
        });
    });

    await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: "COMPLETED" } });
    return { status: "COMPLETED", count: syncedCount, reportId: existing.reportId };
}

/**
 * Cron & manual trigger: Sync Amazon Vendor Coupon Performance Reports (`GET_COUPON_PERFORMANCE_REPORT`)
 * for all active Vendor profiles using existing `cronJobHistorySchema` and `reportsSchema` patterns.
 */
exports.cronListVendorCouponFromAmazon = async (customParam1 = null, customParam2 = null) => {
    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronListVendorCouponFromAmazon`,
        log_type: "info",
    });

    try {
        let pastSyncObj = null;
        let startDateParam = null;
        let endDateParam = null;
        let cronjobid = null;
        let recurring = true;

        if (customParam1 && typeof customParam1 === "object" && !customParam1.status) {
            pastSyncObj = customParam1;
            cronjobid = pastSyncObj.cronjobid;
            startDateParam = pastSyncObj.startDate;
            endDateParam = pastSyncObj.endDate;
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
                message: `Cron Sync Vendor Coupons: No active vendor profiles found.`,
                log_type: "warn",
            });
        }

        const results = [];
        await Promise.all(profiles.map((profile) => limit(async () => {
            try {
                if (global.updateTaskProgress) global.updateTaskProgress("Sync Vendor Coupons");
                const tokenCfg = await getVendorAccessToken(profile.configId, profile.profileId);
                if (!tokenCfg?.vendorAccessToken) {
                    results.push({ profileId: profile.profileId, status: "NO_TOKEN" });
                    return;
                }

                const tz = profile.timezone || "America/Los_Angeles";
                const currentDate = moment().tz(tz).format("YYYY-MM-DD");
                const endDate = endDateParam || currentDate;
                const startDate = startDateParam || moment(endDate).subtract(365, "days").format("YYYY-MM-DD");

                let cronData = null;
                if (recurring) {
                    cronData = await cronJobHistorySchema.findOneAndUpdate(
                        {
                            configId: profile.configId,
                            profileId: profile.profileId,
                            cronName: "Sync Vendor Coupons",
                            historyDate: currentDate,
                        },
                        { $set: { status: "PENDING" } },
                        { upsert: true, new: true }
                    ).lean();
                }

                const res = await syncVendorCouponForProfile(profile, startDate, endDate, tokenCfg, recurring);
                results.push({ profileId: profile.profileId, ...res });

                const finalCronStatus = res.status === "COMPLETED" || res.status === "CANCELLED"
                    ? "COMPLETED"
                    : (res.status === "PENDING" ? "PENDING" : "FAILED");

                if (recurring && cronData?._id) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronData._id, { status: finalCronStatus });
                } else if (!recurring && cronjobid) {
                    await cronJobHistorySchema.findByIdAndUpdate(cronjobid, { status: finalCronStatus }, { new: true });
                }
            } catch (profErr) {
                write_logs({ message: `[cronListVendorCouponFromAmazon] Profile ${profile?.profileId} error: ${profErr?.message || profErr}`, log_type: "error" });
                results.push({ profileId: profile?.profileId, status: "ERROR", reason: profErr?.message });
            }
        })));

        return results;
    } catch (error) {
        if (customParam1?.cronjobid) {
            await cronJobHistorySchema.findByIdAndUpdate(customParam1.cronjobid, { status: "FAILED" }).catch(() => {});
        }
        cron_logs({ message: `Vendor Coupon cron error: ${error?.message || error}`, log_type: "error" });
        return "ERROR";
    }
};
