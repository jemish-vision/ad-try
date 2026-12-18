const mongoose = require("mongoose");
const moment = require("moment-timezone");
const { retryWithBackoff } = require("../helper/retryHelper");

const pLimit = require("p-limit").default;
const profileLimit = pLimit(Number(process.env.PROCESS_LIMIT) || 3);

const productListingModel = require("../models/productListing.model");
const competitorModel = require("../models/competitor.model");
const cronJobHistorySchema = require("../models/cronJobHistory.model");
const cronJobSchema = require("../models/cronJob.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const profilesSchema = require("../models/profiles.model");

const { cron_logs } = require("../../winston/cronAutomation/logger");
const { getActivePlanProfiles, getSPAccessToken, getVendorAccessToken, parallelBulkWrite, getProfile, getAllowedSyncProfiles } = require("../helper/common");
const amazonAxios = require("../helper/amazonAxios");
const { getCacheWithLog, setCacheWithLog } = require("../services/redis.service");
const { recordCronStart, recordCronSuccess, recordCronFailure } = require("../helper/cronHistory.helper");
const { product_write_logs } = require("../../winston/products/logger");
const { write_logs } = require("../../winston/utility/logger");

const vendorCompetitorRefreshes = new Map();
const VENDOR_COMPETITOR_CACHE_TTL_SECONDS = 6 * 60 * 60;

const VENDOR_COMPETITOR_CRON_NAME = "Vendor Competitor Analysis";
const readEnvNumber = (name, fallback, min) => {
    const value = Number(process.env[name]);
    if (!Number.isFinite(value) || value < min) return fallback;
    return value;
};
// Caps keep one daily run inside Amazon rate limits and inside the worker time budget.
const VENDOR_COMPETITOR_MAX_ASINS = readEnvNumber("VENDOR_COMPETITOR_MAX_ASINS", 200, 1);
const VENDOR_COMPETITOR_MAX_PAGES = readEnvNumber("VENDOR_COMPETITOR_MAX_PAGES", 1, 1);
const VENDOR_COMPETITOR_MAX_FAILURES = readEnvNumber("VENDOR_COMPETITOR_MAX_FAILURES", 5, 1);
const VENDOR_COMPETITOR_DELAY_MS = readEnvNumber("VENDOR_COMPETITOR_DELAY_MS", 1000, 0);

const getCompetitorConfigId = (configId) =>
    mongoose.Types.ObjectId.isValid(String(configId))
        ? new mongoose.Types.ObjectId(String(configId))
        : configId;

async function resolveCompetitorAuth(profile, configId) {
    const isVendor = String(profile?.type || "").toLowerCase() === "vendor";
    if (!isVendor) {
        const sellerAuth = await getSPAccessToken(profile.configId, profile.profileId);
        if (!sellerAuth?.spAccessToken) {
            return { errorMessage: "Seller Central account is not connected" };
        }

        const sellerMeta = {
            configId,
            tokenKey: "spAccessToken",
            sp: true,
            profileId: profile.profileId,
        };
        return {
            isVendor: false,
            catalogToken: sellerAuth.spAccessToken,
            catalogMeta: sellerMeta,
            pricingToken: sellerAuth.spAccessToken,
            pricingMeta: sellerMeta,
        };
    }

    const vendorAuth = await getVendorAccessToken(profile.configId, profile.profileId);
    if (!vendorAuth?.vendorAccessToken) {
        return { errorMessage: "Vendor Central account is not connected" };
    }

    let pricingToken = null;
    let pricingMeta = null;
    const siblingSeller = await profilesSchema
        .findOne({
            configId: profile.configId,
            isActive: true,
            type: { $regex: /^seller$/i },
            ...(profile.marketplaceStringId ? { marketplaceStringId: profile.marketplaceStringId } : {}),
        })
        .select("configId profileId")
        .lean();

    if (siblingSeller?.profileId) {
        const sellerAuth = await getSPAccessToken(siblingSeller.configId, siblingSeller.profileId).catch(() => null);
        if (sellerAuth?.spAccessToken) {
            pricingToken = sellerAuth.spAccessToken;
            pricingMeta = {
                configId: siblingSeller.configId,
                tokenKey: "spAccessToken",
                sp: true,
                profileId: siblingSeller.profileId,
            };
        }
    }

    return {
        isVendor: true,
        catalogToken: vendorAuth.vendorAccessToken,
        catalogMeta: {
            configId,
            tokenKey: "vendorAccessToken",
            vendor: true,
            profileId: profile.profileId,
        },
        pricingToken,
        pricingMeta,
    };
}

exports.cronFetchCompetitorsFromAmazon = async (customStartDate = null) => {

    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronFetchCompetitorsFromAmazon`,
        log_type: "info",
    });

    try {
        let pastSyncObj = null;
        let cronjobid = null;
        let recurring = true;

        if (customStartDate && typeof customStartDate === "object") {
            pastSyncObj = customStartDate;
            cronjobid = pastSyncObj.cronjobid;
            recurring = pastSyncObj.recurring;
        }

        const targetProfileId = pastSyncObj?.profileId;
        const targetConfigId = pastSyncObj?.configId;
        let profiles = await getActivePlanProfiles(targetProfileId, "sp", targetConfigId);
        const allowedProfiles = await getAllowedSyncProfiles("SELLER_CATALOG", "seller", recurring);
        profiles = profiles.filter(p =>
            allowedProfiles.some(item => item.profileId === Number(p.profileId) && item.configId === String(p.configId))
        );

        if (targetProfileId) {
            profiles = profiles.filter((p) => String(p.profileId) === String(targetProfileId));
        }
        if (targetConfigId) {
            profiles = profiles.filter((p) => String(p.configId) === String(targetConfigId));
        }

        const promises = profiles.map((profile) =>
            profileLimit(async () => {
                try {
                    const checkSPConfig = await getSPAccessToken(profile.configId, profile.profileId);

                    if (!checkSPConfig) {
                        return cron_logs({
                            message: `Account disconnected ${profile.configId}`,
                            log_type: "info",
                        });
                    }

                    const currentDate = moment().tz(profile?.timezone).format("YYYY-MM-DD");

                    let getCronData;
                    if (recurring) {
                        getCronData = await cronJobHistorySchema.findOneAndUpdate(
                            {
                                configId: profile.configId,
                                profileId: profile.profileId,
                                cronName: "Competitor Analysis",
                                historyDate: currentDate,
                            },
                            { $set: { status: "PENDING" } },
                            { upsert: true, new: true }
                        ).lean();
                    }

                    const result = await fetchCompetitorsProductData(profile, currentDate, checkSPConfig);

                    if (recurring && getCronData?._id && result !== "ERROR") {
                        await cronJobHistorySchema.findByIdAndUpdate(
                            getCronData._id,
                            { status: "COMPLETED" },
                            { new: true }
                        );
                    } else if (!recurring && cronjobid && result !== "ERROR") {
                        await cronJobHistorySchema.findByIdAndUpdate(
                            cronjobid,
                            { status: "COMPLETED" },
                            { new: true }
                        );
                    }
                } catch (profileErr) {
                    cron_logs({
                        message: `Error fetching competitors for profile ${profile.profileId} (config: ${profile.configId}): ${profileErr.stack || profileErr.message}`,
                        log_type: "error",
                    });
                }
            })
        );

        await Promise.all(promises);

        return cron_logs({
            message: "Competitor analysis reports generated successfully.",
            log_type: "info",
        });

    } catch (error) {

        return cron_logs({
            message: `Competitor analysis report err: ${error}`,
            log_type: "error",
        });
    }
};

const getProfileListingAsins = async (profile) => {
    const configId = profile.configId;
    const profileId = Number(profile.profileId);
    const targetConfigId = mongoose.Types.ObjectId.isValid(String(configId)) ? new mongoose.Types.ObjectId(String(configId)) : configId;

    const rows = await productListingModel.aggregate([
        {
            $match: {
                configId: { $in: [String(configId), targetConfigId] },
                profileId: { $in: [profileId, String(profileId)] },
            },
        },
        { $group: { _id: "$asin" } },
        { $project: { _id: 0, asin: "$_id" } },
    ]);

    return rows.map((r) => r.asin).filter(Boolean);
};

/**
 * Oldest synced ASINs first, so a profile with more ASINs than the per-run cap
 * still refreshes every product over a few days instead of the same slice.
 */
const orderAsinsByStaleness = async (profile, asins) => {
    const configId = profile.configId;
    const profileId = Number(profile.profileId);

    const rows = await competitorModel.aggregate([
        { $match: { configId: getCompetitorConfigId(configId), profileId } },
        { $group: { _id: "$myAsin", lastUpdatedAt: { $max: "$lastUpdatedAt" } } },
    ]);

    const lastSyncByAsin = new Map(rows.map((r) => [r._id, r.lastUpdatedAt || ""]));

    return [...asins].sort((a, b) => {
        const left = lastSyncByAsin.get(a) || "";
        const right = lastSyncByAsin.get(b) || "";
        if (left === right) return String(a).localeCompare(String(b));
        return left.localeCompare(right);
    });
};

/**
 * Daily Vendor competitor refresh (Option 1).
 *
 * Follows the established vendor cron pattern (cronVendorCatalogSync):
 * vendor profiles only, per-profile vendorConfig check, per-profile history row,
 * one failing profile never stops the run. Writes to the same `competitor`
 * collection the Seller cron uses, keyed by configId + profileId + myAsin.
 * It never touches Seller or Ads data.
 */
exports.cronFetchVendorCompetitors = async (pastSyncObj = null) => {
    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} [${VENDOR_COMPETITOR_CRON_NAME}] Starting execution`,
        log_type: "info",
    });

    try {
        const pausedCron = await cronJobSchema.findOne({ cronName: VENDOR_COMPETITOR_CRON_NAME, isActive: false }).lean();
        if (pausedCron) {
            cron_logs({ message: `[${VENDOR_COMPETITOR_CRON_NAME}] Cron is inactive. Skipping execution.`, log_type: "info" });
            return { isSuccess: true, skipped: true, processedProfiles: 0 };
        }

        const targetProfileId = pastSyncObj?.profileId;
        const targetConfigId = pastSyncObj?.configId;

        // Vendor profiles only. Seller profiles are never selected here.
        const vendorProfiles = await profilesSchema.find({
            isActive: true,
            isVendorSyncEnabled: { $ne: false },
            type: { $regex: /^vendor$/i },
            ...(targetProfileId ? { profileId: Number(targetProfileId) } : {}),
            ...(targetConfigId ? { configId: targetConfigId } : {}),
        }).lean();

        if (!vendorProfiles.length) {
            cron_logs({ message: `[${VENDOR_COMPETITOR_CRON_NAME}] No active Vendor profiles found to sync.`, log_type: "info" });
            return { isSuccess: true, processedProfiles: 0, successCount: 0, failCount: 0, skippedCount: 0 };
        }

        cron_logs({ message: `[${VENDOR_COMPETITOR_CRON_NAME}] Found ${vendorProfiles.length} active Vendor profile(s) to sync.`, log_type: "info" });

        let successCount = 0;
        let failCount = 0;
        let skippedCount = 0;
        let processedAsins = 0;

        for (const profile of vendorProfiles) {
            const configId = String(profile.configId || "");
            const profileId = Number(profile.profileId);

            const activeVendorConfig = await vendorConfigSchema.findOne({ configId, profileId, isActive: true }).lean();
            if (!activeVendorConfig) {
                skippedCount++;
                cron_logs({ message: `[${VENDOR_COMPETITOR_CRON_NAME}] Skipping profile=${profileId} — no active vendorConfig found.`, log_type: "warn" });
                continue;
            }

            const currentDate = moment().tz(profile.timezone || "UTC").format("YYYY-MM-DD");
            const historyDoc = await recordCronStart({
                configId,
                profileId,
                cronName: VENDOR_COMPETITOR_CRON_NAME,
                historyDate: currentDate,
                details: { vendorId: activeVendorConfig.vendorId, brandName: profile.brandName || null },
            });
            const profileStartTime = Date.now();

            try {
                const auth = await resolveCompetitorAuth(profile, profile.configId);
                if (auth.errorMessage) throw new Error(auth.errorMessage);

                const marketplaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();
                if (!marketplaceConfig?.endPoint) throw new Error("Marketplace configuration not found");

                const listingAsins = await getProfileListingAsins(profile);
                if (!listingAsins.length) {
                    cron_logs({ message: `[${VENDOR_COMPETITOR_CRON_NAME}] profile=${profileId} has no catalog ASINs. Nothing to do.`, log_type: "info" });
                    await recordCronSuccess({
                        historyId: historyDoc?._id,
                        configId,
                        profileId,
                        cronName: VENDOR_COMPETITOR_CRON_NAME,
                        historyDate: currentDate,
                        recordsCount: 0,
                        details: { message: "No catalog ASINs for this profile" },
                    });
                    continue;
                }

                const orderedAsins = await orderAsinsByStaleness(profile, listingAsins);
                const batchAsins = orderedAsins.slice(0, VENDOR_COMPETITOR_MAX_ASINS);

                let asinSuccess = 0;
                let asinFailed = 0;
                let consecutiveFailures = 0;
                let aborted = false;

                for (const asin of batchAsins) {
                    const myProductData = await fetchMyProductData(
                        asin,
                        marketplaceConfig,
                        auth.catalogToken,
                        configId,
                        profileId,
                        auth.catalogMeta
                    );

                    let refreshed = false;
                    if (myProductData?.keywords) {
                        refreshed = await searchAmazonForCompetitors(
                            asin,
                            myProductData.keywords,
                            marketplaceConfig,
                            auth,
                            configId,
                            profileId,
                            currentDate,
                            { maxPages: VENDOR_COMPETITOR_MAX_PAGES }
                        );
                    }

                    if (refreshed) {
                        asinSuccess++;
                        processedAsins++;
                        consecutiveFailures = 0;
                    } else {
                        asinFailed++;
                        consecutiveFailures++;
                    }

                    // Circuit breaker: stop before Amazon blocks the whole account.
                    if (consecutiveFailures >= VENDOR_COMPETITOR_MAX_FAILURES) {
                        aborted = true;
                        cron_logs({
                            message: `[${VENDOR_COMPETITOR_CRON_NAME}] Stopping profile=${profileId} after ${consecutiveFailures} failures in a row.`,
                            log_type: "error",
                        });
                        break;
                    }

                    if (VENDOR_COMPETITOR_DELAY_MS) {
                        await new Promise((resolve) => setTimeout(resolve, VENDOR_COMPETITOR_DELAY_MS));
                    }
                }

                // Remove rivals for ASINs that left this profile's catalog.
                const removedOrphans = await competitorModel.deleteMany({
                    configId: getCompetitorConfigId(configId),
                    profileId,
                    myAsin: { $nin: listingAsins },
                });

                const durationMs = Date.now() - profileStartTime;

                if (aborted || (asinFailed > 0 && asinSuccess === 0)) {
                    failCount++;
                    await recordCronFailure({
                        historyId: historyDoc?._id,
                        configId,
                        profileId,
                        cronName: VENDOR_COMPETITOR_CRON_NAME,
                        historyDate: currentDate,
                        error: aborted
                            ? `${consecutiveFailures} ASIN(s) failed in a row; run stopped early`
                            : `${asinFailed} ASIN(s) failed`,
                        durationMs,
                        details: {
                            vendorId: activeVendorConfig.vendorId,
                            asinsAttempted: batchAsins.length,
                            asinsSucceeded: asinSuccess,
                            asinsFailed: asinFailed,
                            totalCatalogAsins: listingAsins.length,
                            removedOrphans: removedOrphans?.deletedCount || 0,
                        },
                    });
                    continue;
                }

                successCount++;
                await recordCronSuccess({
                    historyId: historyDoc?._id,
                    configId,
                    profileId,
                    cronName: VENDOR_COMPETITOR_CRON_NAME,
                    historyDate: currentDate,
                    recordsCount: asinSuccess,
                    durationMs,
                    details: {
                        vendorId: activeVendorConfig.vendorId,
                        asinsAttempted: batchAsins.length,
                        asinsSucceeded: asinSuccess,
                        asinsFailed: asinFailed,
                        totalCatalogAsins: listingAsins.length,
                        truncated: listingAsins.length > batchAsins.length,
                        removedOrphans: removedOrphans?.deletedCount || 0,
                    },
                });
            } catch (profileErr) {
                failCount++;
                const durationMs = Date.now() - profileStartTime;
                await recordCronFailure({
                    historyId: historyDoc?._id,
                    configId,
                    profileId,
                    cronName: VENDOR_COMPETITOR_CRON_NAME,
                    historyDate: currentDate,
                    error: profileErr?.message || String(profileErr),
                    durationMs,
                    details: { vendorId: activeVendorConfig.vendorId },
                });
                cron_logs({
                    message: `[${VENDOR_COMPETITOR_CRON_NAME}] Error syncing profile=${profileId}: ${profileErr?.message || profileErr}`,
                    log_type: "error",
                });
            }
        }

        cron_logs({
            message: `[${VENDOR_COMPETITOR_CRON_NAME}] Completed: ${successCount} profile(s) succeeded, ${failCount} failed, ${skippedCount} skipped, ${processedAsins} ASIN(s) refreshed.`,
            log_type: "info",
        });

        return { isSuccess: true, processedProfiles: vendorProfiles.length, successCount, failCount, skippedCount, processedAsins };
    } catch (error) {
        cron_logs({ message: `[${VENDOR_COMPETITOR_CRON_NAME}] Error: ${error?.message || error}`, log_type: "error" });
        return { isSuccess: false, error: error?.message || String(error) };
    }
};

const attr = (attributes, key) => attributes?.[key]?.[0]?.value ?? null;

const buildKeywords = (attributes, summary) => {
    const brandName = summary?.brand?.toLowerCase()?.trim() || "";
    const titleRaw = summary?.itemName || attr(attributes, "item_name") || "";
    const cleanedTitle = titleRaw.toLowerCase().replace(new RegExp(brandName, "gi"), "").replace(/[|%]/g, "").trim();
    return cleanedTitle;
};

const normalizeItem = (item) => {
    const a = item.attributes ?? {};
    const summary = item.summaries?.[0] ?? {};
    const salesRank = item.salesRanks?.[0];

    return {
        asin: item.asin,
        imageUrl: item.images?.[0]?.images?.[0]?.link ?? "",
        name: summary.itemName ?? attr(a, "item_name") ?? "Unknown",
        brand: summary.brand ?? attr(a, "brand") ?? "Unknown",
        form: attr(a, "item_form"),
        size: summary.size ?? attr(a, "size"),
        // Pack size: unit_count, else number_of_items / item_package_quantity (counted as "count")
        unitValue: a?.unit_count?.[0]?.value ?? a?.number_of_items?.[0]?.value ?? a?.item_package_quantity?.[0]?.value ?? null,
        unitType: a?.unit_count?.[0]?.type?.value ?? (a?.number_of_items?.[0]?.value || a?.item_package_quantity?.[0]?.value ? "count" : null),
        weight: a?.item_weight?.[0]?.value ?? null,
        weightUnit: a?.item_weight?.[0]?.unit ?? null,
        dietType: attr(a, "diet_type"),
        isVegetarian: a?.fssai_veg_non_veg_status?.[0]?.value === "vegetarian",
        allergens: a?.allergen_information?.map((x) => x.value) ?? [],
        ingredients: attr(a, "ingredients"),
        salesRankCategory: salesRank?.classificationRanks?.[0]?.rank ?? null,
        salesRankCategoryName: salesRank?.classificationRanks?.[0]?.title ?? null,
        salesRankOverall: salesRank?.displayGroupRanks?.[0]?.rank ?? null,
        salesRankOverallName: salesRank?.displayGroupRanks?.[0]?.title ?? null,
        price: null,
    };
};

const fetchPricing = async (asins, marketplaceConfig, accessToken, configId, profileId, requestMeta = null) => {
    const priceMap = {};
    if (!asins.length || !accessToken) return priceMap;
    const url = `${marketplaceConfig.endPoint}/products/pricing/v0/competitivePrice?Asins=${asins?.join(",")}&ItemType=Asin&MarketplaceId=${marketplaceConfig.marketPlaceId}`;

    try {
        let config = {
            method: 'get',
            url,
            headers: { 'x-amz-access-token': accessToken },
            meta: requestMeta || { configId, tokenKey: "spAccessToken", sp: true, profileId, isBackgroundWorker: true },
        };
        const res = await retryWithBackoff(() => amazonAxios(config));

        if (res.status === 200 && res.data?.payload) {
            res.data.payload.forEach((item) => {
                if (item.status !== "Success") return;

                const prices = item.Product?.CompetitivePricing?.CompetitivePrices ?? [];
                const listed = prices.find((p) => p.CompetitivePriceId === "1");

                if (listed) {
                    priceMap[item.ASIN] = { amount: listed.Price?.LandedPrice?.Amount ?? listed.Price?.ListingPrice?.Amount ?? null, currency: listed.Price?.LandedPrice?.CurrencyCode ?? "INR" };
                }
            });
        }
    } catch (err) {
        cron_logs({ message: `Pricing fetch failed [${asins.join(",")}]: ${err.message}`, log_type: "error" });
    }
    return priceMap;
};

const fetchMyProductData = async (asin, marketplaceConfig, token, configId, profileId, requestMeta = null) => {
    try {
        const { marketPlaceId: mktId, endPoint: baseEP } = marketplaceConfig;
        const url = `${baseEP}/catalog/2022-04-01/items/${asin}?marketplaceIds=${mktId}&includedData=summaries,attributes`;
        const headers = { "x-amz-access-token": token };
        let config = {
            method: 'get',
            url,
            headers,
            meta: requestMeta || { configId, tokenKey: "spAccessToken", sp: true, profileId, isBackgroundWorker: true },
        };

        const res = await retryWithBackoff(() => amazonAxios(config));
        if (res?.status !== 200) return null;

        const myAttrs = res.data.attributes ?? {};
        const mySummary = res.data.summaries?.[0] ?? {};
        const keywords = buildKeywords(myAttrs, mySummary);

        return { myAttrs, mySummary, keywords };
    } catch (err) {
        const is404 = err.response?.status === 404 || err.message?.includes("404");
        // Some transport errors (for example a Redis/CONNECT aggregate error) have no message.
        const reason = err?.message || err?.code || err?.name || String(err) || "Unknown Amazon error";
        cron_logs({
            message: `fetchMyProductData ${is404 ? "ASIN not found in Amazon Catalog (404)" : "error"} for ASIN ${asin}: ${reason}`,
            log_type: is404 ? "warn" : "error"
        });
        return null;
    }
};

const searchAmazonForCompetitors = async (asin, keywords, marketplaceConfig, auth, configId, profileId, currentDate, options = {}) => {
    try {
        const { marketPlaceId: mktId, endPoint: baseEP } = marketplaceConfig;
        const headers = { "x-amz-access-token": auth.catalogToken };
        const maxPages = options.maxPages || Infinity;

        let nextToken = null;
        let pageCount = 0;
        let completed = false;

        do {
            pageCount++;
            let searchUrl = `${baseEP}/catalog/2022-04-01/items?marketplaceIds=${mktId}&includedData=summaries,attributes,salesRanks,images&keywords=${encodeURIComponent(keywords)}&pageSize=20`;
            if (nextToken) {
                searchUrl += `&pageToken=${encodeURIComponent(nextToken)}`;
            }

            let searchConfig = {
                method: 'get',
                url: searchUrl,
                headers,
                meta: auth.catalogMeta,
            };
            const searchRes = await retryWithBackoff(() => amazonAxios(searchConfig));

            if (searchRes?.status !== 200) return false;

            const rawItems = searchRes.data.items ?? [];
            nextToken = searchRes.data.pagination?.nextToken ?? null;

            let competitors = rawItems.map(normalizeItem).filter((item) => item.asin !== asin);

            // Fetch + merge pricing inline
            if (competitors.length > 0) {
                const priceMeta = auth.pricingMeta;
                const priceMap = await fetchPricing(
                    competitors.map((c) => c.asin),
                    marketplaceConfig,
                    auth.pricingToken,
                    priceMeta?.configId || configId,
                    priceMeta?.profileId || profileId,
                    priceMeta
                );

                // UPSERT competitors in DB
                const bulkOps = [];
                const configIdObj = getCompetitorConfigId(configId);
                const profileIdNum = Number(profileId);

                for (const c of competitors) {
                    bulkOps.push({
                        updateOne: {
                            filter: { configId: configIdObj, profileId: profileIdNum, myAsin: asin, asin: c?.asin },
                            update: {
                                $set: {
                                    brand: c?.brand,
                                    classification: c?.salesRankCategoryName || c?.salesRankCategory,
                                    classificationRanks: c?.salesRankCategory || c?.salesRankOverall,
                                    price: priceMap?.[c?.asin]?.amount ?? (auth.pricingToken ? 0 : null),
                                    itemForm: c?.form,
                                    lastUpdatedAt: currentDate
                                }
                            },
                            upsert: true
                        }
                    });
                }

                if (bulkOps.length) {
                    cron_logs({ message: `Upserted ${bulkOps?.length} competitors for ASIN ${asin} (Page ${pageCount})`, log_type: "info" });
                    await parallelBulkWrite(competitorModel, bulkOps);
                };
            }

            completed = !nextToken || pageCount >= maxPages;
            if (nextToken && pageCount < maxPages) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
        } while (nextToken && pageCount < maxPages);

        if (completed && options.cleanupStale !== false) {
            const configIdObj = getCompetitorConfigId(configId);
            const profileIdNum = Number(profileId);
            await competitorModel.deleteMany({
                configId: configIdObj,
                profileId: profileIdNum,
                myAsin: asin,
                lastUpdatedAt: { $ne: currentDate }
            });
        }

        return completed;
    } catch (err) {
        const reason = err?.message || err?.code || err?.name || String(err) || "Unknown Amazon error";
        cron_logs({ message: `searchAmazonForCompetitors error for ASIN ${asin}: ${reason}`, log_type: "error" });
        return false;
    }
};

const ensureVendorCompetitorData = async ({ profile, auth, asin, marketplaceConfig, currentDate }) => {
    const configId = String(profile.configId);
    const profileId = Number(profile.profileId);
    const cacheKey = `vendorCompetitors_${configId}_${profileId}_${asin}`;
    if (vendorCompetitorRefreshes.has(cacheKey)) {
        return vendorCompetitorRefreshes.get(cacheKey);
    }

    const refreshPromise = (async () => {
        // Option 1: the daily vendor competitor cron is the normal writer.
        // If today's rows already exist, do not call Amazon from the request path.
        const todayRow = await competitorModel.findOne({
            configId: getCompetitorConfigId(configId),
            profileId,
            myAsin: asin,
            lastUpdatedAt: currentDate,
        }).select("_id").lean();
        if (todayRow) return { isSuccess: true, fromCron: true };

        if (await getCacheWithLog(cacheKey)) return { isSuccess: true };

        const cachedData = await competitorModel.findOne({
            configId: getCompetitorConfigId(configId),
            profileId,
            myAsin: asin,
        }).select("_id updatedAt").sort({ updatedAt: -1 }).lean();
        const cacheCutoff = Date.now() - VENDOR_COMPETITOR_CACHE_TTL_SECONDS * 1000;
        if (cachedData?.updatedAt && new Date(cachedData.updatedAt).getTime() >= cacheCutoff) {
            await setCacheWithLog(cacheKey, "complete", VENDOR_COMPETITOR_CACHE_TTL_SECONDS);
            return { isSuccess: true };
        }

        const myProductData = await fetchMyProductData(
            asin,
            marketplaceConfig,
            auth.catalogToken,
            configId,
            profileId,
            auth.catalogMeta
        );
        if (!myProductData) {
            return {
                isSuccess: Boolean(cachedData),
                myProductData: null,
                message: "Unable to load this product from the Amazon catalog",
            };
        }

        if (myProductData.keywords) {
            const refreshed = await searchAmazonForCompetitors(
                asin,
                myProductData.keywords,
                marketplaceConfig,
                auth,
                configId,
                profileId,
                currentDate,
                { maxPages: 1, cleanupStale: false }
            );
            if (!refreshed) {
                return {
                    isSuccess: Boolean(cachedData),
                    myProductData,
                    message: "Unable to refresh Vendor competitor data from Amazon",
                };
            }
        }

        await setCacheWithLog(cacheKey, "complete", VENDOR_COMPETITOR_CACHE_TTL_SECONDS);
        return { isSuccess: true, myProductData };
    })();

    vendorCompetitorRefreshes.set(cacheKey, refreshPromise);
    try {
        return await refreshPromise;
    } finally {
        vendorCompetitorRefreshes.delete(cacheKey);
    }
};

const getCompetitorRequestContext = async ({ configId, profileId, asin }) => {
    const profile = await getProfile(configId, Number(profileId));
    if (!profile) return { errorMessage: "Profile not found or inactive" };

    const auth = await resolveCompetitorAuth(profile, configId);
    if (auth.errorMessage) return auth;

    const marketplaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId }).lean();
    if (!marketplaceConfig?.endPoint) {
        return { errorMessage: "Marketplace configuration not found" };
    }

    let vendorDiscovery = null;
    if (auth.isVendor) {
        vendorDiscovery = await ensureVendorCompetitorData({
            profile,
            auth,
            asin,
            marketplaceConfig,
            currentDate: moment().tz(profile.timezone || "UTC").format("YYYY-MM-DD"),
        });
        if (!vendorDiscovery.isSuccess) {
            return { errorMessage: vendorDiscovery.message || "Unable to load Vendor competitor data" };
        }
    }

    const myProductData = vendorDiscovery?.myProductData || await fetchMyProductData(
        asin,
        marketplaceConfig,
        auth.catalogToken,
        configId,
        Number(profileId),
        auth.catalogMeta
    );

    return { profile, auth, marketplaceConfig, myProductData };
};

const fetchCompetitorsProductData = async (profile, currentDate, checkSPConfig) => {
    try {
        const { configId, profileId } = profile;
        const token = checkSPConfig?.spAccessToken;

        const marketplaceConfig = await marketPlaceConfigSchema.findOne({ marketPlaceId: profile.marketplaceStringId, }).lean();
        if (!marketplaceConfig) return "ERROR";

        const targetConfigId = mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId;
        const targetProfileId = Number(profileId);

        // Fetch all product listings for this profile
        const productPipelines = [
            {
                $match: {
                    configId: { $in: [String(configId), targetConfigId] },
                    profileId: { $in: [Number(profileId), String(profileId)] }
                }
            },
            { $group: { _id: { configId: "$configId", profileId: "$profileId", asin: "$asin" } } },
            { $project: { _id: 0, configId: "$_id.configId", profileId: "$_id.profileId", asin: "$_id.asin" } }
        ];
        const products = await productListingModel.aggregate(productPipelines);

        // Loop over products serially to avoid strict Amazon API rate limits
        const productLimit = pLimit(1);
        await Promise.all(
            products.map((p) =>
                productLimit(async () => {
                    try {

                        // Delay to respect Amazon Catalog API limits
                        await new Promise((resolve) => setTimeout(resolve, 1000));

                        const asin = p?.asin;
                        if (!asin) return;

                        // Step 1: Fetch My Product Data
                        const myProductData = await fetchMyProductData(asin, marketplaceConfig, token, configId, profileId);
                        if (!myProductData || !myProductData?.keywords) return;

                        // Step 2: Search Amazon for Competitors + Pagination + UPSERT
                        await searchAmazonForCompetitors(
                            asin,
                            myProductData.keywords,
                            marketplaceConfig,
                            {
                                catalogToken: token,
                                catalogMeta: { configId, tokenKey: "spAccessToken", sp: true, profileId, isBackgroundWorker: true },
                                pricingToken: token,
                                pricingMeta: { configId, tokenKey: "spAccessToken", sp: true, profileId, isBackgroundWorker: true },
                            },
                            configId,
                            profileId,
                            currentDate
                        );

                    } catch (err) {
                        cron_logs({
                            message: `Competitor fetch loop error for ASIN ${p?.asin}: ${err.message}`,
                            log_type: "error",
                        });
                    }
                })
            )
        );

        return "SUCCESS";

    } catch (error) {
        cron_logs({
            message: `fetchCompetitorsProductData err: ${error}`,
            log_type: "error",
        });
        return "ERROR";
    }
};

exports.getCompetitorBrands = async (req, res) => {
    try {
        const configId = req?.config?.configId || req.body.configId;
        const profileId = req.body.profileId;
        const { asin } = req.body;

        if (!configId || !profileId) return res.status(200).send({ isSuccess: false, message: "configId and profileId are required" });
        if (!asin) return res.status(200).send({ isSuccess: false, message: "ASIN is required" });

        const context = await getCompetitorRequestContext({ configId, profileId, asin });
        if (context.errorMessage) {
            return res.status(200).send({ isSuccess: false, message: context.errorMessage });
        }

        const { auth, myProductData } = context;
        const itemForm = myProductData?.myAttrs?.item_form?.[0]?.value ?? null;
        const matchQuery = {
            configId: getCompetitorConfigId(configId),
            profileId: Number(profileId),
            myAsin: asin,
            brand: { $nin: [null, ""] },
            ...(!auth.isVendor ? { price: { $nin: [null, 0] } } : {}),
            ...(itemForm ? { itemForm } : {}),
        };

        const brandPipelines = [
            { $match: matchQuery },
            { $group: { _id: "$brand", count: { $sum: 1 } } },
            { $project: { _id: 0, brand: "$_id", count: 1 } },
            { $sort: { count: -1 } },
        ];
        const brands = await competitorModel.aggregate(brandPipelines);

        return res.status(200).send({
            isSuccess: true,
            message: "Brands fetched successfully",
            data: brands,
        });

    } catch (error) {
        write_logs({ message: `[getCompetitorBrands Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).send({
            isSuccess: false,
            message: "Something went wrong",
            error: "An internal server error occurred"
        });
    }
};

exports.getCompetitorsData = async (req, res) => {
    try {
        const configId = req?.config?.configId || req.body.configId;
        const profileId = req.body.profileId;
        const { asin, minPrice, maxPrice, brands, fieldName = "price", sortOrder = 1, page = 1, limit = 10 } = req.body;

        if (!configId || !profileId) return res.status(200).send({ isSuccess: false, message: "configId and profileId are required" });
        if (!asin) return res.status(200).send({ isSuccess: false, message: "ASIN is required" });

        const context = await getCompetitorRequestContext({ configId, profileId, asin });
        if (context.errorMessage) {
            return res.status(200).send({ isSuccess: false, message: context.errorMessage });
        }

        const { profile, auth, marketplaceConfig, myProductData } = context;
        const itemForm = myProductData?.myAttrs?.item_form?.[0]?.value ?? null;
        const normalizedPage = Math.max(1, Number.parseInt(page, 10) || 1);
        const normalizedLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
        const normalizedSortOrder = Number(sortOrder) === -1 ? -1 : 1;
        const normalizedFieldName = ["price", "classificationRanks", "brand"].includes(fieldName) ? fieldName : "price";
        const hasPriceFilter =
            (minPrice !== undefined && minPrice !== null && minPrice !== "") ||
            (maxPrice !== undefined && maxPrice !== null && maxPrice !== "");
        const canIncludeUnpricedVendorItems = auth.isVendor && !hasPriceFilter;
        const priceMatch = canIncludeUnpricedVendorItems
            ? {}
            : {
                price: {
                    ...(minPrice !== undefined && minPrice !== null && minPrice !== "" ? { $gte: Number(minPrice) } : {}),
                    ...(maxPrice !== undefined && maxPrice !== null && maxPrice !== "" ? { $lte: Number(maxPrice) } : {}),
                    $nin: [null, 0],
                },
            };
        const matchQuery = {
            configId: getCompetitorConfigId(configId),
            profileId: Number(profileId),
            myAsin: asin,
            ...priceMatch,
            ...(brands && Array.isArray(brands) && brands?.length > 0 ? { brand: { $in: brands } } : {}),
            ...(itemForm ? { itemForm } : {})
        };

        const pipeline = [
            { $match: matchQuery },
            {
                $addFields: {
                    // Unranked products (missing / null / "") sort last when sorting by rank
                    classificationRankSort: {
                        $cond: [{ $or: [{ $eq: [{ $ifNull: ["$classificationRanks", null] }, null] }, { $eq: ["$classificationRanks", ""] }] }, Number.MAX_SAFE_INTEGER, "$classificationRanks"]
                    },
                    priceMissingSort: {
                        $cond: [{ $or: [{ $eq: [{ $ifNull: ["$price", null] }, null] }, { $eq: ["$price", 0] }] }, 1, 0]
                    },
                    priceSort: { $ifNull: ["$price", 0] },
                }
            },
            {
                $facet: {
                    lists: [
                        {
                            $sort: normalizedFieldName === "classificationRanks"
                                ? { classificationRankSort: normalizedSortOrder, priceMissingSort: 1, priceSort: 1 }
                                : normalizedFieldName === "price"
                                    ? { priceMissingSort: 1, priceSort: normalizedSortOrder, classificationRankSort: 1 }
                                    : { [normalizedFieldName]: normalizedSortOrder, priceMissingSort: 1, classificationRankSort: 1 }
                        },
                        { $skip: (normalizedPage - 1) * normalizedLimit },
                        { $limit: normalizedLimit }
                    ],
                    totalCount: [{ $count: "count" }]
                }
            },
            { $project: { lists: 1, totalRecords: { $ifNull: [{ $arrayElemAt: ["$totalCount.count", 0] }, 0] } } }
        ];

        const result = await competitorModel.aggregate(pipeline);

        const data = result?.[0] || { lists: [], totalRecords: 0 };
        let lists = data?.lists || [];
        lists = lists.map(({ classificationRankSort, priceMissingSort, priceSort, ...item }) => item);

        const latestSync = await competitorModel
            .findOne(matchQuery)
            .sort({ lastUpdatedAt: -1 })
            .select("lastUpdatedAt")
            .lean();

        // Fetch latest Amazon data
        if (lists.length > 0) {
            const asins = lists.map(x => x?.asin);

            const amazonConfig = {
                method: "get",
                url: `${marketplaceConfig?.endPoint}/catalog/2022-04-01/items?marketplaceIds=${marketplaceConfig.marketPlaceId}&identifiers=${asins.join(",")}&identifiersType=ASIN&includedData=summaries,attributes,salesRanks,images`,
                headers: { "x-amz-access-token": auth.catalogToken },
                meta: auth.catalogMeta,
            };

            const amazonMap = {};
            try {
                const amazonRes = await retryWithBackoff(() => amazonAxios(amazonConfig));
                if (amazonRes?.status === 200) {
                    const normalized = (amazonRes?.data?.items || []).map(normalizeItem);
                    const priceMeta = auth.pricingMeta;
                    const priceMap = await fetchPricing(
                        asins,
                        marketplaceConfig,
                        auth.pricingToken,
                        priceMeta?.configId || configId,
                        priceMeta?.profileId || Number(profileId),
                        priceMeta
                    );

                    normalized.forEach(item => {
                        amazonMap[item.asin] = { ...item, price: priceMap?.[item.asin] || null };
                    });
                }
            } catch (error) {
                if (!auth.isVendor) throw error;
                write_logs({
                    message: `[getCompetitorsData] Vendor catalog enrichment unavailable profile=${profileId}: ${error?.message || error}`,
                    log_type: "warn",
                });
            }

            lists = lists.map(item => ({
                ...item,
                amazonData: amazonMap[item?.asin] || {
                    asin: item?.asin,
                    name: item?.asin || "Unknown",
                    brand: item?.brand || "Unknown",
                    imageUrl: "",
                    price: item?.price ? { amount: item.price, currency: profile.currencyCode || null } : null,
                },
            }));
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Competitors fetched successfully",
            data: {
                lists,
                totalRecords: data.totalRecords,
                currentPage: normalizedPage,
                totalPages: Math.ceil(data.totalRecords / normalizedLimit),
                showUnpriced: auth.isVendor,
                // Vendor accounts only see prices when a sibling Seller profile can price offers.
                priceAvailable: !auth.isVendor || Boolean(auth.pricingToken),
                isVendor: auth.isVendor,
                dataUpdatedOn: latestSync?.lastUpdatedAt || null,
            }
        });

    } catch (error) {
        write_logs({ message: `[getCompetitorsData Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).send({
            isSuccess: false,
            message: "Something went wrong",
            error: "An internal server error occurred"
        });
    }
};