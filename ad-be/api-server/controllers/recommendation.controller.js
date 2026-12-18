const { buildTargetingMetricsPipeline } = require("../helper/targetingMetricsPipeline");
const { sanitizeQueryObject } = require("../helper/sanitizeQuery");
const { mergeRecommendationCountsByRule } = require("../helper/recommendationMerge");
const moment = require("moment");
const { default: mongoose } = require("mongoose");
const crypto = require("crypto");
const { insertOperationHistory } = require("../helper/operationHistory");
const { annotateAppliedRecommendations, getPendingAppliedRecommendations } = require("../helper/recommendationAppliedStatus");
const { createTargetingView } = require("../services/recommendationTargetingView.service");

const pLimit = require("p-limit").default;
const limit = pLimit(Number(process.env.PROCESS_LIMIT));
const ExcelJS = require("exceljs");
const path = require("path");

const cronJobHistorySchema = require("../models/cronJobHistory.model");

const profileSchema = require("../models/profiles.model");
const campaignSchema = require("../models/campaign.model");
const targetingSchema = require("../models/targeting.model");
const sbCampaignsSchema = require("../models/sbCampaign.model");
const sdCampaignsSchema = require("../models/sdCampaign.model");
const sbTargetingSchema = require("../models/sbTargeting.model");
const sdTargetingSchema = require("../models/sdTargeting.model");
const placementSchema = require("../models/placement.model");
const sbPlacementSchema = require("../models/sbPlacement.model");
const sdPlacementSchema = require("../models/sdPlacement.model");
const productAdsSchema = require("../models/productAds.model");
const sbProductAdsSchema = require("../models/sbProductAds.model");
const sdProductAdsSchema = require("../models/sdProductAds.model");
const deletePatternWithLog = async (...args) => {
    const redis = require("../services/redis.service");
    return redis.deletePatternWithLog(...args);
};
const searchTermSchema = require("../models/searchTerm.model");
const recommendationSnapshotSchema = require("../models/recommendation.model");
const recommendationOrderSchema = require("../models/recommendationOrder.model");
const recommendationRuleSchema = require("../models/recomandationRules.model");
const recommandationStatusSchema = require("../models/recommandationStatus.model");
const recommandationCampaignByRuleSchema = require("../models/recommandationCampaignByRule.model");
const campaignChangeHistorySchema = require("../models/campaignChangeHistory.model");
const amazonAxios = require("../helper/amazonAxios");
const { retryWithBackoff } = require("../helper/retryHelper");

const { cron_logs } = require("../../winston/cronAutomation/logger");
const { recommendation_logs } = require("../../winston/recommendation/logger");
const { sanitizeTagIds, attachTags, mapTagIdsToConfig, resolveOrganizationId } = require("../helpers/recommendationTags.helper");
const { parseRecommendationListQuery, filterSortPaginateRecommendations } = require("../helpers/recommendationListFilter.helper");

const { getProfile, getAccessToken, getActivePlanProfiles, getRuleDate, getRuleSettings, getMarketplaceMinBid, removeCampaignIdFromQuery, safeJsonParse, isValidASIN } = require("../helper/common");
const {
    AddToTargeting,
    UpdateTargetingBid,
    UpdateTargetingStatus,
    AddToNegativeTargeting,
    UpdateCampaignBudget
} = require("../helper/recommendation");
const AD_TYPE_COLLECTIONS = require("../helper/adTypeCollections");
const { CampaignSPBudget, CampaignSBBudget, CampaignSDBudget, CampaignSPStatus, CampaignSBStatus, CampaignSDStatus, PlacementSPBid, PlacementSBBid, TargetingSPBid, TargetingSBBid, TargetingSDBid, TargetingSPStatus, TargetingSBStatus, TargetingSDStatus, AddToSPTargeting, AddToSBTargeting, AddToSDTargeting, AddToSPNegativeTargeting, AddToSBNegativeTargeting, AddToSDNegativeTargeting, SaveSearchTermRecord } = require("../services/recommandation.services");
const { logAudit, logAuditBatch } = require("../helpers/auditHelper");
const { auditValues, readAuditValues, ruleAuditFields } = require("../helpers/auditChanges");
const { checkDuplicateRecommandationRule } = require("../helper/ruleChecker");
// =========================
// 📊 COLUMN CONFIG
// =========================
const RECOMMENDATION_COLUMNS = {
    GOOD_SEARCH_TERMS: ["_id", "campaignId", "campaignName", "adGroupId", "adGroupName", "searchTerm", "clicks", "orders", "sales", "spend", "acos", "cvr", "action"],
    HIGH_ACOS_TERMS: ["_id", "campaignId", "campaignName", "adGroupId", "adGroupName", "targeting", "targetId", "clicks", "sales", "spend", "acos", "keywordBid", "suggestedBid", "action"],
    ZERO_SALES_KEYWORDS: ["_id", "campaignId", "campaignName", "adGroupId", "adGroupName", "targeting", "targetId", "clicks", "spend", "sales", "action"],
    UNIQUE_ZERO_SALE_WORDS: ["_id", "campaignId", "campaignName", "adGroupId", "adGroupName", "searchTerm", "clicks", "sales", "action"],
    GOOD_WORDS_NO_TARGET: ["_id", "campaignId", "campaignName", "adGroupId", "adGroupName", "searchTerm", "orders", "sales", "acos", "action"],
    ZERO_SALES_SEARCH_TERMS: ["_id", "campaignId", "campaignName", "adGroupId", "adGroupName", "searchTerm", "clicks", "sales", "action"],
    HIGH_ACOS_CAMPAIGNS: ["_id", "campaignId", "campaignName", "spend", "sales", "acos", "budget", "suggestedBudget", "action"],
    GROWTH_CAMPAIGNS: ["_id", "campaignId", "campaignName", "spend", "sales", "acos", "budget", "suggestedBudget", "action"],
    SMART_RECOMMENDATIONS: ["_id", "campaignId", "campaignName", "clicks", "sales", "ctr", "cvr", "pattern", "suggestion", "action"]
};

const RECOMMENDATION_TYPES = [
    "GOOD_SEARCH_TERMS",
    "HIGH_ACOS_TERMS",
    "ZERO_SALES_KEYWORDS",
    "UNIQUE_ZERO_SALE_WORDS",
    "GOOD_WORDS_NO_TARGET",
    "ZERO_SALES_SEARCH_TERMS",
    "HIGH_ACOS_CAMPAIGNS",
    "GROWTH_CAMPAIGNS",
    // "SMART_RECOMMENDATIONS"
];

const buildPipeline = (type, campaignType, configId, profileId, fromDate, toDate) => {
    let pipeline = [];
    let model = null;

    const { campaignSchema, searchTermSchema, targetingSchema } = AD_TYPE_COLLECTIONS?.[`${campaignType}Model`];
    const { campaign, adGroup } = AD_TYPE_COLLECTIONS?.[campaignType];

    switch (type) {

        case "GOOD_SEARCH_TERMS":
            model = searchTermSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                {
                    $group: {
                        _id: "$searchTerm",
                        campaignId: { $first: "$campaignId" },
                        campaignName: { $first: "$campaignName" },
                        adGroupId: { $first: "$adGroupId" },
                        adGroupName: { $first: "$adGroupName" },
                        clicks: { $sum: "$clicks" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" }
                    }
                },
                {
                    $addFields: {
                        acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] },
                        cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] }, 0] }
                    }
                },
                { $match: { orders: { $gt: 2 }, acos: { $lt: 40 }, cvr: { $gt: 10 } } },
                {
                    $project: {
                        _id: "$_id",
                        searchTerm: "$_id",
                        campaignName: 1,
                        campaignId: 1,
                        adGroupName: 1,
                        adGroupId: 1,
                        clicks: 1,
                        orders: 1,
                        sales: 1,
                        spend: 1,
                        acos: 1,
                        cvr: 1,
                        action: { $literal: "Add Exact" }
                    }
                }
            ];
            break;

        case "HIGH_ACOS_TERMS":
            model = targetingSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                { $sort: { reportDate: -1 } },
                {
                    $group: {
                        _id: "$targetId",
                        campaignId: { $first: "$campaignId" },
                        adGroupId: { $first: "$adGroupId" },
                        targeting: { $first: "$targeting" },
                        keywordBid: { $first: "$keywordBid" },
                        status: { $first: "$status" },
                        clicks: { $sum: "$clicks" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" }
                    }
                },
                {
                    $lookup: {
                        from: campaign,
                        let: { campaignId: "$campaignId" },
                        pipeline: [
                            { $match: { $expr: { $eq: ["$campaignId", "$$campaignId"] } } },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            { $project: { name: 1, campaignId: 1 } }
                        ],
                        as: "campaignData"
                    }
                },
                { $unwind: { path: "$campaignData", preserveNullAndEmptyArrays: true } },
                {
                    $lookup: {
                        from: adGroup,
                        let: { adGroupId: "$adGroupId" },
                        pipeline: [
                            { $match: { $expr: { $eq: ["$adGroupId", "$$adGroupId"] } } },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            { $project: { name: 1, adGroupId: 1 } }
                        ],
                        as: "adGroupData"
                    }
                },
                { $unwind: { path: "$adGroupData", preserveNullAndEmptyArrays: true } },
                {
                    $addFields: {
                        acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] },
                        suggestedBid: { $max: [{ $round: [{ $multiply: ["$keywordBid", 0.75] }, 2] }, 1] }
                    }
                },
                { $match: { clicks: { $gt: 10 }, acos: { $gt: 50 }, status: "ENABLED" } },
                {
                    $project: {
                        _id: "$_id",
                        targetId: "$_id",
                        targeting: 1,
                        campaignId: 1,
                        campaignName: "$campaignData.name",
                        adGroupId: 1,
                        adGroupName: "$adGroupData.name",
                        clicks: 1,
                        spend: 1,
                        sales: 1,
                        acos: 1,
                        keywordBid: 1,
                        suggestedBid: 1,
                        action: { $literal: "Reduce 25% Bid" }
                    }
                }
            ];
            break;

        case "ZERO_SALES_KEYWORDS":
            model = targetingSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                { $sort: { reportDate: -1 } },
                {
                    $group: {
                        _id: "$targetId",
                        campaignId: { $first: "$campaignId" },
                        adGroupId: { $first: "$adGroupId" },
                        targeting: { $first: "$targeting" },
                        keywordBid: { $first: "$keywordBid" },
                        status: { $first: "$status" },
                        clicks: { $sum: "$clicks" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" }
                    }
                },
                {
                    $lookup: {
                        from: campaign,
                        let: { campaignId: "$campaignId" },
                        pipeline: [
                            { $match: { $expr: { $eq: ["$campaignId", "$$campaignId"] } } },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            { $project: { name: 1, campaignId: 1 } }
                        ],
                        as: "campaignData"
                    }
                },
                { $unwind: { path: "$campaignData", preserveNullAndEmptyArrays: true } },
                {
                    $lookup: {
                        from: adGroup,
                        let: { adGroupId: "$adGroupId" },
                        pipeline: [
                            { $match: { $expr: { $eq: ["$adGroupId", "$$adGroupId"] } } },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            { $project: { name: 1, adGroupId: 1 } }
                        ],
                        as: "adGroupData"
                    }
                },
                { $unwind: { path: "$adGroupData", preserveNullAndEmptyArrays: true } },
                { $match: { clicks: { $gt: 10 }, spend: { $gt: 8 }, sales: 0, status: "ENABLED" } },
                {
                    $project: {
                        _id: "$_id",
                        targetId: "$_id",
                        targeting: 1,
                        campaignId: 1,
                        campaignName: "$campaignData.name",
                        adGroupId: 1,
                        adGroupName: "$adGroupData.name",
                        clicks: 1,
                        spend: 1,
                        sales: 1,
                        action: { $literal: "Pause or Negative" }
                    }
                }
            ];
            break;

        case "UNIQUE_ZERO_SALE_WORDS":
            model = searchTermSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                {
                    $group: {
                        _id: "$searchTerm",
                        campaignId: { $first: "$campaignId" },
                        campaignName: { $first: "$campaignName" },
                        adGroupId: { $first: "$adGroupId" },
                        adGroupName: { $first: "$adGroupName" },
                        clicks: { $sum: "$clicks" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" }
                    }
                },
                { $match: { clicks: { $gt: 10 }, sales: 0 } },
                {
                    $project: {
                        _id: "$_id",
                        searchTerm: "$_id",
                        campaignName: 1,
                        campaignId: 1,
                        adGroupName: 1,
                        adGroupId: 1,
                        clicks: 1,
                        sales: 1,
                        action: { $literal: "Negative Phrase" }
                    }
                }
            ];
            break;

        case "GOOD_WORDS_NO_TARGET":
            model = searchTermSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                {
                    $group: {
                        _id: "$searchTerm",
                        campaignId: { $first: "$campaignId" },
                        campaignName: { $first: "$campaignName" },
                        adGroupId: { $first: "$adGroupId" },
                        adGroupName: { $first: "$adGroupName" },
                        clicks: { $sum: "$clicks" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" }
                    }
                },
                {
                    $addFields: {
                        acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] }
                    }
                },
                { $match: { orders: { $gt: 2 }, acos: { $lt: 35 } } },
                {
                    $project: {
                        _id: "$_id",
                        searchTerm: "$_id",
                        campaignName: 1,
                        campaignId: 1,
                        adGroupName: 1,
                        adGroupId: 1,
                        orders: 1,
                        sales: 1,
                        acos: 1,
                        action: { $literal: "Add Keyword" }
                    }
                }
            ];
            break;

        case "ZERO_SALES_SEARCH_TERMS":
            model = searchTermSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                {
                    $group: {
                        _id: "$searchTerm",
                        campaignId: { $first: "$campaignId" },
                        campaignName: { $first: "$campaignName" },
                        adGroupId: { $first: "$adGroupId" },
                        adGroupName: { $first: "$adGroupName" },
                        clicks: { $sum: "$clicks" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" }
                    }
                },
                { $match: { clicks: { $gt: 10 }, sales: 0 } },
                {
                    $project: {
                        _id: "$_id",
                        searchTerm: "$_id",
                        campaignName: 1,
                        campaignId: 1,
                        adGroupName: 1,
                        adGroupId: 1,
                        clicks: 1,
                        sales: 1,
                        action: { $literal: "Negative keyword or product" }
                    }
                }
            ];
            break;

        case "HIGH_ACOS_CAMPAIGNS":
            model = campaignSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                { $sort: { reportDate: -1 } },
                {
                    $group: {
                        _id: "$campaignId",
                        campaignName: { $first: "$name" },
                        status: { $first: "$status" },
                        budget: { $first: "$budget" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" }
                    }
                },
                {
                    $addFields: {
                        acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] },
                        suggestedBudget: { $cond: [{ $gt: ["$budget", 0] }, { $round: [{ $multiply: ["$budget", 0.9] }, 2] }, 0] }
                    }
                },
                { $match: { spend: { $gt: 20 }, acos: { $gt: 55 }, status: "ENABLED" } },
                {
                    $project: {
                        _id: "$_id",
                        campaignId: "$_id",
                        campaignName: 1,
                        spend: 1,
                        sales: 1,
                        acos: 1,
                        budget: 1,
                        suggestedBudget: 1,
                        action: { $literal: "Reduce 10% Budget" }
                    }
                }
            ];
            break;

        case "GROWTH_CAMPAIGNS":
            model = campaignSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                {
                    $group: {
                        _id: "$campaignId",
                        campaignName: { $first: "$name" },
                        status: { $first: "$status" },
                        budget: { $first: "$budget" },
                        spend: { $sum: "$spend" },
                        sales: { $sum: "$sales" }
                    }
                },
                {
                    $addFields: {
                        acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] },
                        suggestedBudget: { $cond: [{ $gt: ["$budget", 0] }, { $round: [{ $multiply: ["$budget", 1.1] }, 2] }, 0] }
                    }
                },
                { $match: { acos: { $lt: 30 }, spend: { $lt: 300 }, status: "ENABLED" } },
                {
                    $project: {
                        _id: "$_id",
                        campaignId: "$_id",
                        campaignName: 1,
                        spend: 1,
                        sales: 1,
                        acos: 1,
                        budget: 1,
                        suggestedBudget: 1,
                        action: { $literal: "Scale 10% Campaign Budget" }
                    }
                }
            ];
            break;

        case "SMART_RECOMMENDATIONS":
            model = campaignSchema;
            pipeline = [
                { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
                {
                    $group: {
                        _id: "$campaignId",
                        campaignName: { $first: "$name" },
                        clicks: { $sum: "$clicks" },
                        sales: { $sum: "$sales" },
                        orders: { $sum: "$orders" },
                        impressions: { $sum: "$impressions" },
                        status: { $first: "$status" }
                    }
                },
                { $match: { status: "ENABLED" } },
                {
                    $addFields: {
                        ctr: { $cond: [{ $gt: ["$impressions", 0] }, { $divide: ["$clicks", "$impressions"] }, 0] },
                        cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $divide: ["$orders", "$clicks"] }, 0] }
                    }
                },
                {
                    $addFields: {
                        // Detect which pattern applies (priority order: Case 1 → 2 → 3)
                        pattern: {
                            $switch: {
                                branches: [
                                    {
                                        // Case 1: High CTR but low CVR → listing problem
                                        case: { $and: [{ $gt: ["$ctr", 0.05] }, { $lt: ["$cvr", 0.05] }] },
                                        then: "High CTR + Low CVR"
                                    },
                                    {
                                        // Case 2: High clicks + barely any sales → remarketing opportunity
                                        case: { $and: [{ $gt: ["$clicks", 20] }, { $lt: ["$sales", 5] }] },
                                        then: "High clicks + Low sales"
                                    },
                                    {
                                        // Case 3: Strong repeat purchase behavior → cross-sell opportunity
                                        case: { $and: [{ $gt: ["$orders", 5] }, { $gt: ["$cvr", 0.1] }] },
                                        then: "Repeat purchase pattern"
                                    }
                                ],
                                default: null
                            }
                        },
                        suggestion: {
                            $switch: {
                                branches: [
                                    {
                                        case: { $and: [{ $gt: ["$ctr", 0.05] }, { $lt: ["$cvr", 0.05] }] },
                                        then: "Optimize listing"
                                    },
                                    {
                                        case: { $and: [{ $gt: ["$clicks", 20] }, { $lt: ["$sales", 5] }] },
                                        then: "Add Sponsored Display"
                                    },
                                    {
                                        case: { $and: [{ $gt: ["$orders", 5] }, { $gt: ["$cvr", 0.1] }] },
                                        then: "Cross-sell campaign"
                                    }
                                ],
                                default: null
                            }
                        }
                    }
                },
                // Only return rows where a valid pattern was detected
                { $match: { pattern: { $ne: null } } },
                {
                    $project: {
                        _id: "$_id",
                        campaignId: "$_id",
                        campaignName: 1,
                        clicks: 1,
                        sales: 1,
                        ctr: { $round: [{ $multiply: ["$ctr", 100] }, 2] },
                        cvr: { $round: [{ $multiply: ["$cvr", 100] }, 2] },
                        pattern: 1,
                        suggestion: 1,
                        action: { $literal: "Apply suggestion" }
                    }
                }
            ];
            break;

        default:
            return null;
    }

    return { pipeline, model };
};

// =========================
// 🧠 GET ALL RECOMMENDATIONS (CARDS)
// =========================
exports.getAllRecommendation = async (req, res) => {
    const configId = req?.config?.configId;
    const profileId = Number(req?.body?.profileId);

    try {
        const toDate = moment().format("YYYY-MM-DD");
        const fromDate = moment().subtract(14, "days").format("YYYY-MM-DD");

        // ---------- SEARCH TERM ----------
        const searchResult = await searchTermSchema.aggregate([
            { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
            {
                $group: {
                    _id: "$searchTerm",
                    clicks: { $sum: "$clicks" },
                    spend: { $sum: "$spend" },
                    sales: { $sum: "$sales" },
                    orders: { $sum: "$orders" }
                }
            },
            {
                $addFields: {
                    acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] },
                    cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] }, 0] }
                }
            },
            {
                $facet: {
                    goodSearchTerms: [{ $match: { orders: { $gt: 2 }, acos: { $lt: 40 }, cvr: { $gt: 10 } } }, { $count: "count" }],
                    zeroSalesSearchTerms: [{ $match: { clicks: { $gt: 10 }, sales: 0 } }, { $count: "count" }],
                    goodWordsNoTarget: [{ $match: { orders: { $gt: 2 }, acos: { $lt: 35 } } }, { $count: "count" }],
                    uniqueZeroWords: [
                        { $match: { clicks: { $gt: 10 }, sales: 0 } },
                        { $count: "count" }
                    ]
                }
            }
        ]);

        // ---------- TARGETING ----------
        const targetingResult = await targetingSchema.aggregate([
            { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
            { $sort: { reportDate: -1 } },
            {
                $group: {
                    _id: "$targetId",
                    status: { $first: "$status" },
                    clicks: { $sum: "$clicks" },
                    spend: { $sum: "$spend" },
                    sales: { $sum: "$sales" },
                }
            },
            {
                $addFields: {
                    acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] }
                }
            },
            {
                $facet: {
                    highAcosTerms: [{ $match: { clicks: { $gt: 10 }, acos: { $gt: 50 }, status: "ENABLED" } }, { $count: "count" }],
                    zeroSalesKeywords: [{ $match: { clicks: { $gt: 10 }, spend: { $gt: 8 }, sales: 0, status: "ENABLED" } }, { $count: "count" }]
                }
            }
        ]);

        // ---------- CAMPAIGN ----------
        const campaignResult = await campaignSchema.aggregate([
            { $match: { configId, profileId, reportDate: { $gte: fromDate, $lte: toDate } } },
            { $sort: { reportDate: -1 } },
            {
                $group: {
                    _id: "$campaignId",
                    status: { $first: "$status" },
                    spend: { $sum: "$spend" },
                    sales: { $sum: "$sales" },
                    clicks: { $sum: "$clicks" },
                    orders: { $sum: "$orders" },
                    impressions: { $sum: "$impressions" }
                }
            },
            {
                $addFields: {
                    acos: { $cond: [{ $gt: ["$sales", 0] }, { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 0] },
                    ctr: { $cond: [{ $gt: ["$impressions", 0] }, { $divide: ["$clicks", "$impressions"] }, 0] },
                    cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $divide: ["$orders", "$clicks"] }, 0] }
                }
            },
            {
                $facet: {
                    highAcosCampaigns: [{ $match: { spend: { $gt: 20 }, acos: { $gt: 55 }, status: "ENABLED" } }, { $count: "count" }],
                    growthCampaigns: [{ $match: { acos: { $lt: 30 }, spend: { $lt: 300 }, status: "ENABLED" } }, { $count: "count" }],
                    smart: [
                        {
                            $match: {
                                status: "ENABLED",
                                $or: [
                                    // Case 1: High CTR + Low CVR → listing issue
                                    { $and: [{ ctr: { $gt: 0.05 } }, { cvr: { $lt: 0.05 } }] },
                                    // Case 2: High clicks + Low sales → remarketing
                                    { $and: [{ clicks: { $gt: 20 } }, { sales: { $lt: 5 } }] },
                                    // Case 3: Repeat purchase pattern → cross-sell
                                    { $and: [{ orders: { $gt: 5 } }, { cvr: { $gt: 0.1 } }] }
                                ]
                            }
                        },
                        { $count: "count" }
                    ]
                }
            }
        ]);

        const s = searchResult[0];
        const t = targetingResult[0];
        const c = campaignResult[0];

        const data = [
            { key: "GOOD_SEARCH_TERMS", count: s.goodSearchTerms[0]?.count || 0 },
            { key: "HIGH_ACOS_TERMS", count: t.highAcosTerms[0]?.count || 0 },
            { key: "ZERO_SALES_KEYWORDS", count: t.zeroSalesKeywords[0]?.count || 0 },
            { key: "UNIQUE_ZERO_SALE_WORDS", count: s.uniqueZeroWords[0]?.count || 0 },
            { key: "GOOD_WORDS_NO_TARGET", count: s.goodWordsNoTarget[0]?.count || 0 },
            { key: "ZERO_SALES_SEARCH_TERMS", count: s.zeroSalesSearchTerms[0]?.count || 0 },
            { key: "HIGH_ACOS_CAMPAIGNS", count: c.highAcosCampaigns[0]?.count || 0 },
            { key: "GROWTH_CAMPAIGNS", count: c.growthCampaigns[0]?.count || 0 },
            { key: "SMART_RECOMMENDATIONS", count: c.smart[0]?.count || 0 }
        ];

        return res.status(200).json({ isSuccess: true, data });

    } catch (error) {
        recommendation_logs({ message: `[getAllRecommendation Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).json({ isSuccess: false, message: "An internal server error occurred" });
    }
};

// =========================
// 📋 GET GRID DATA
// =========================
exports.getRecommendationGrid = async (req, res) => {
    const { type } = req.body;
    const configId = req?.config?.configId;
    const profileId = Number(req?.body?.profileId);

    try {
        const toDate = moment().format("YYYY-MM-DD");
        const fromDate = moment().subtract(14, "days").format("YYYY-MM-DD");

        const { pipeline, model } = buildPipeline(type, configId, profileId, fromDate, toDate);

        if (!pipeline || !model) {
            return res.status(400).json({ isSuccess: false, message: "Invalid type" });
        }

        const data = await model.aggregate(pipeline);

        return res.status(200).json({
            isSuccess: true,
            columns: RECOMMENDATION_COLUMNS[type],
            data
        });

    } catch (error) {
        recommendation_logs({ message: `[getRecommendationGrid Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).json({ isSuccess: false, message: "An internal server error occurred" });
    }
};

exports.applyRecommendation = async (req, res) => {
    try {
        const { items = [], profileId, type } = req.body;
        const configId = req?.config?.configId;
        const adType = req?.adType;

        const profile = await getProfile(configId, profileId);
        const checkConfigAds = await getAccessToken(configId);

        if (!items.length) {
            return res.status(400).json({ isSuccess: false, message: "No items provided" });
        }

        const results = [];

        for (const item of items) {
            let response;

            switch (type) {

                // ✅ 1. GOOD SEARCH TERMS
                case "GOOD_SEARCH_TERMS":
                    response = await AddToTargeting(adType, item, profile, checkConfigAds, ["EXACT"]);
                    break;

                // ✅ 2. HIGH ACOS TERMS
                case "HIGH_ACOS_TERMS":
                    response = await UpdateTargetingBid(adType, item, profile, checkConfigAds, -25);
                    break;

                // ✅ 3. ZERO SALES KEYWORDS
                case "ZERO_SALES_KEYWORDS":
                    response = await UpdateTargetingStatus(adType, item, profile, checkConfigAds, "PAUSED");
                    break;

                // ✅ 3. ZERO SALES TERMS
                case "ZERO_SALES_SEARCH_TERMS":
                    response = await AddToNegativeTargeting(adType, item, profile, checkConfigAds, ["NEGATIVE_EXACT", "NEGATIVE_PHRASE"]);
                    break;

                // ✅ 4. UNIQUE ZERO WORDS
                case "UNIQUE_ZERO_SALE_WORDS":
                    response = await AddToNegativeTargeting(adType, item, profile, checkConfigAds, ["PHRASE"]);
                    break;

                // ✅ 5. GOOD WORDS NO TARGET (MISSING BEFORE)
                case "GOOD_WORDS_NO_TARGET":
                    response = await AddToTargeting(adType, item, profile, checkConfigAds, ["EXACT"]);
                    break;

                // ✅ 6. HIGH ACOS CAMPAIGN
                case "HIGH_ACOS_CAMPAIGNS":
                    response = await UpdateCampaignBudget(adType, item, profile, checkConfigAds, -10);
                    break;

                // ✅ 7. GROWTH CAMPAIGN
                case "GROWTH_CAMPAIGNS":
                    response = await UpdateCampaignBudget(adType, item, profile, checkConfigAds, +10);
                    break;

                // ✅ 9. SMART RECOMMENDATIONS — Routes by detected suggestion
                case "SMART_RECOMMENDATIONS":
                    if (item.suggestion === "Optimize listing") {
                        // Case 1: High CTR + Low CVR → listing/images/price needs work
                        response = {
                            isSuccess: true,
                            message: "Flagged for listing review. Check title, bullet points, images, and price competitiveness.",
                            action: "LISTING_REVIEW",
                            campaignId: item.campaignId
                        };
                    } else if (item.suggestion === "Add Sponsored Display") {
                        // Case 2: High clicks + Low sales → retarget shoppers with Sponsored Display
                        response = {
                            isSuccess: true,
                            message: "Remarketing opportunity logged. Create a Sponsored Display retargeting campaign for visitors who did not convert.",
                            action: "CREATE_SPONSORED_DISPLAY",
                            campaignId: item.campaignId
                        };
                    } else if (item.suggestion === "Cross-sell campaign") {
                        // Case 3: Repeat purchase pattern → expand to related ASINs
                        response = {
                            isSuccess: true,
                            message: "Cross-sell opportunity logged. Build a new campaign targeting complementary or accessory ASINs.",
                            action: "CREATE_CROSSSELL_CAMPAIGN",
                            campaignId: item.campaignId
                        };
                    } else {
                        response = {
                            isSuccess: true,
                            message: `Suggestion applied: ${item.suggestion || "Optimize"}`,
                            action: "GENERIC_OPTIMIZE",
                            campaignId: item.campaignId
                        };
                    }
                    break;

                default:
                    response = { isSuccess: false, message: "Invalid type" };
            }

            results.push({
                _id: item._id,
                ...response
            });
        }

        return res.status(200).json({
            isSuccess: true,
            data: results
        });

    } catch (error) {
        recommendation_logs({ message: `[applyRecommendation Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).json({
            isSuccess: false,
            message: "An internal server error occurred"
        });
    }
};

exports.runRecommendationSnapshot = async (req, res) => {
    try {

        cron_logs({
            message: `Recommendation Snapshot Started`,
            log_type: "info",
        });

        const getProfiles = await getActivePlanProfiles();
        await Promise.all(
            getProfiles.map((profile) =>

                limit(async () => {
                    const { configId, profileId } = profile;
                    const toDate = moment().format("YYYY-MM-DD");
                    const fromDate = moment().subtract(14, "days").format("YYYY-MM-DD");

                    const bulkOps = [];

                    for (const campaignType of ["SP", "SB", "SD"]) {
                        for (const type of RECOMMENDATION_TYPES) {

                            const { pipeline, model } = buildPipeline(type, campaignType, configId, profileId, fromDate, toDate);

                            const data = await model.aggregate(pipeline);

                            bulkOps.push({
                                updateOne: {
                                    filter: { configId, profileId, reportedDate: toDate, type, campaignType },
                                    update: { $set: { columns: RECOMMENDATION_COLUMNS[type], data, totalCount: data?.length } },
                                    upsert: true
                                }
                            });
                        }
                    }

                    if (bulkOps.length) {
                        await recommendationSnapshotSchema.bulkWrite(bulkOps);
                        cron_logs({
                            message: `[Sponsored Products] Profile: ${profile.name}, Date: ${fromDate} - ${toDate}`,
                            log_type: "info",
                        });
                    }
                })
            )
        )

        return cron_logs({
            message: `Recommendation Snapshot Created Successfully`,
            log_type: "info",
        });

    } catch (error) {
        return cron_logs({
            message: `Recommendation Snapshot Error: ${error.message}`,
            log_type: "error",
        });
    }
};

exports.getRecommendationSnapshots = async (req, res) => {
    try {
        const configId = req?.config?.configId;
        const profileId = Number(req?.body?.profileId);
        const adType = req?.adType;

        const page = Number(req?.body?.page || 1);
        const limit = Number(req?.body?.limit || 15);

        const skip = (page - 1) * limit;
        const sevenDaysAgo = moment().subtract(6, "days").format("YYYY-MM-DD");

        const filter = {
            configId,
            profileId,
            reportedDate: { $gte: sevenDaysAgo },
            ...(adType && { campaignType: adType }),
            totalCount: { $gt: 0 }
        };

        const data = await recommendationSnapshotSchema.aggregate([
            {
                $match: filter
            },
            {
                $sort: { reportedDate: -1, createdAt: -1 }
            },
            {
                $facet: {
                    data: [
                        { $skip: skip },
                        { $limit: limit }
                    ],
                    totalCount: [
                        { $count: "count" }
                    ]
                }
            }
        ]);

        const result = data[0];

        return res.status(200).json({
            data: result.data,
            pagination: {
                total: result.totalCount[0]?.count || 0,
                page,
                limit,
                totalPages: Math.ceil((result.totalCount[0]?.count || 0) / limit)
            }
        });

    } catch (error) {
        recommendation_logs({ message: `[getRecommendationSnapshots Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).json({
            isSuccess: false,
            message: "An internal server error occurred"
        });
    }
};

exports.deleteRecommendationSnapshot = async (req, res) => {
    try {
        const { id } = req.body;

        const deleted = await recommendationSnapshotSchema.findByIdAndDelete(id);

        if (!deleted) {
            return res.status(404).json({
                isSuccess: false,
                message: "Recommendation snapshot not found"
            });
        }

        return res.status(200).json({
            isSuccess: true,
            message: "Recommendation snapshot deleted successfully"
        });

    } catch (error) {
        recommendation_logs({ message: `[deleteRecommendationSnapshot Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).json({
            isSuccess: false,
            message: "An internal server error occurred"
        });
    }
};

const hasOutOfBudgetCondition = (rule) => {
    return Array.isArray(rule?.conditions) && rule.conditions.some(c => {
        const type = String(c?.conditionType || "").toLowerCase().replace(/[\s_]+/g, "");
        return type === "outofbudget";
    });
};
exports.hasOutOfBudgetCondition = hasOutOfBudgetCondition;

/**
 * Number of completed local days that must each contain a budget-exhaustion transition.
 * Returns 0 when the rule has no look-back configured (legacy behaviour: only "currently out of budget").
 */
const getOutOfBudgetDays = (rule) => {
    const cond = Array.isArray(rule?.conditions)
        ? rule.conditions.find(c => String(c?.conditionType || "").toLowerCase().replace(/[\s_]+/g, "") === "outofbudget")
        : null;
    if (!cond) return 0;
    const period = String(cond.oobPeriod || "").toUpperCase();
    const presets = { LAST_7_DAYS: 7, LAST_14_DAYS: 14, LAST_30_DAYS: 30 };
    if (presets[period]) return presets[period];
    if (period === "CUSTOM" && cond.oobDays) {
        const d = Math.floor(Number(cond.oobDays));
        if (d > 0) return Math.min(d, 365);
    }
    const directDays = Math.floor(Number(cond.oobDays || cond.conditionValue));
    if (directDays > 0) return Math.min(directDays, 365);
    return 0;
};
exports.getOutOfBudgetDays = getOutOfBudgetDays;

const getOutOfBudgetAggregationCondition = () => ({
    $or: [
        { $eq: ["$latestStatus.campaignStatus", "OUT_OF_BUDGET"] },
        { $eq: ["$latestStatus.campaignStatus", "out_of_budget"] },
        { $eq: ["$latestStatus.status", "OUT_OF_BUDGET"] },
        { $eq: ["$latestStatus.status", "out_of_budget"] },
        { $eq: ["$latestStatus.isOutOfBudget", true] },
        {
            $gte: [
                { $ifNull: ["$latestStatus.budgetTracking.lastUsagePercentage", { $ifNull: ["$campaign.budgetTracking.lastUsagePercentage", { $ifNull: ["$budgetTracking.lastUsagePercentage", 0] }] }] },
                100,
            ],
        },
        {
            $and: [
                { $eq: [{ $ifNull: ["$latestStatus.budgetTracking.lastUsagePercentage", { $ifNull: ["$campaign.budgetTracking.lastUsagePercentage", { $ifNull: ["$budgetTracking.lastUsagePercentage", null] }] }] }, null] },
                { $gt: [{ $ifNull: ["$latestStatus.budget", { $ifNull: ["$campaign.budget", "$budget"] }] }, 0] },
                {
                    $gte: [
                        { $ifNull: ["$latestStatus.dailySpend", { $ifNull: ["$latestStatus.spend", { $ifNull: ["$campaign.dailySpend", { $ifNull: ["$dailySpend", 0] }] }] }] },
                        { $ifNull: ["$latestStatus.budget", { $ifNull: ["$campaign.budget", "$budget"] }] },
                    ],
                },
            ],
        },
        { $eq: ["$campaign.campaignStatus", "OUT_OF_BUDGET"] },
        { $eq: ["$campaign.campaignStatus", "out_of_budget"] },
        { $eq: ["$campaign.status", "OUT_OF_BUDGET"] },
        { $eq: ["$campaign.status", "out_of_budget"] },
        { $eq: ["$status", "OUT_OF_BUDGET"] },
        { $eq: ["$status", "out_of_budget"] },
        { $eq: ["$campaign.isOutOfBudget", true] },
        { $eq: ["$isOutOfBudget", true] },
    ],
});
exports.getOutOfBudgetAggregationCondition = getOutOfBudgetAggregationCondition;

const isCampaignDocOutOfBudget = (doc) => {
    if (!doc) return false;
    const currentStatus = (doc.status || "").toUpperCase();
    const campStatusVal = (doc.campaignStatus || "").toUpperCase();
    if (currentStatus === "OUT_OF_BUDGET" || campStatusVal === "OUT_OF_BUDGET" || doc.isOutOfBudget === true) {
        return true;
    }
    const budget = Number(doc.budget) || 0;
    if (budget <= 0) return false;

    const hasUsageTracking = doc.budgetTracking && typeof doc.budgetTracking.lastUsagePercentage === "number";
    if (hasUsageTracking) {
        return doc.budgetTracking.lastUsagePercentage >= 100;
    }

    const dailySpend = doc.dailySpend !== undefined && doc.dailySpend !== null
        ? Number(doc.dailySpend)
        : (doc.spend !== undefined && doc.spend !== null ? Number(doc.spend) : null);

    return dailySpend !== null && dailySpend >= budget;
};
exports.isCampaignDocOutOfBudget = isCampaignDocOutOfBudget;

const getOutOfBudgetCampaignMap = async ({ configId, profileId, rule, adType, adTypeCampaignSchema }) => {
    if (!adTypeCampaignSchema) return { oobCampMap: new Map(), oobCampIds: [] };
    const timezone = rule?.timezone || "UTC";
    const today = moment().tz(timezone).format("YYYY-MM-DD");
    const days = getOutOfBudgetDays(rule);
    const accountId = rule?.configId || configId;
    const selectedProfileId = Number(rule?.profileId || profileId);
    const scope = {
        configId: new mongoose.Types.ObjectId(String(accountId)),
        profileId: selectedProfileId,
    };
    const rawSelectedIds = rule?.campaignIds?.[adType];
    const selectedIds = new Set(Array.isArray(rawSelectedIds) ? rawSelectedIds.map(String) : []);
    if (rule?.campaignSelectionType === "INCLUDE" && !selectedIds.size) {
        return { oobCampMap: new Map(), oobCampIds: [] };
    }
    const metadataScope = { ...scope, reportDate: { $lte: today } };
    if (rule?.campaignSelectionType === "INCLUDE") {
        metadataScope.campaignId = { $in: Array.from(selectedIds).flatMap(id => [Number(id), id]) };
    }
    const projection = {
        campaignId: 1, name: 1, status: 1, campaignStatus: 1, isOutOfBudget: 1,
        budget: 1, dailySpend: 1, spend: 1, timeInBudget: 1, budgetTracking: 1, reportDate: 1, updatedAt: 1,
    };
    // Current metadata owns archival/selection eligibility, even for historical rules.
    const latestDocs = await adTypeCampaignSchema.aggregate([
        { $match: metadataScope },
        { $project: projection },
        { $sort: { reportDate: -1, updatedAt: -1, _id: -1 } },
        { $group: { _id: { $toString: "$campaignId" }, doc: { $first: "$$ROOT" } } },
        { $replaceRoot: { newRoot: "$doc" } },
    ]).allowDiskUse(true);
    const campaigns = new Map();
    for (const doc of latestDocs) {
        const id = String(doc.campaignId);
        if ([doc.status, doc.campaignStatus].some(value => String(value).toUpperCase() === "ARCHIVED")) continue;
        if (rule?.campaignSelectionType === "INCLUDE" && !selectedIds.has(id)) continue;
        if (rule?.campaignSelectionType === "EXCLUDE" && selectedIds.has(id)) continue;
        campaigns.set(id, doc);
    }
    if (!campaigns.size) return { oobCampMap: new Map(), oobCampIds: [] };
    const { getCampaignBudgetHistoryDays, getLatestCampaignBudgetEvents } = require("../services/outOfBudgetHistory.service");
    const historyScope = {
        configId: accountId, profileId: selectedProfileId, adType,
        campaignIds: Array.from(campaigns.keys()),
    };
    const oobCampMap = new Map();
    if (days === 0) {
        const events = await getLatestCampaignBudgetEvents(historyScope);
        for (const [id, doc] of campaigns) {
            const event = events.get(id);
            let qualifies = event ? event.outOfBudget : isCampaignDocOutOfBudget(doc);
            const trackedAt = +new Date(doc.budgetTracking?.lastUpdated);
            const usage = doc.budgetTracking?.lastUsagePercentage;
            if (typeof usage === "number" && Number.isFinite(usage) &&
                Number.isFinite(trackedAt) && trackedAt <= Date.now() &&
                (!event || trackedAt > +new Date(event.createdAt))) {
                qualifies = usage >= 100;
            }
            if (qualifies) oobCampMap.set(Number(id), doc);
        }
    } else {
        const requiredDates = Array.from({ length: days }, (_, index) =>
            moment.tz(today, "YYYY-MM-DD", timezone).subtract(index + 1, "day").format("YYYY-MM-DD"));
        const fromDate = requiredDates[requiredDates.length - 1];
        const toDate = requiredDates[0];
        const historyDays = await getCampaignBudgetHistoryDays({ ...historyScope, fromDate, toDate, timezone });
        for (const [id, doc] of campaigns) {
            const evidence = historyDays.get(id);
            const qualifies = requiredDates.every(date => evidence?.get(date) === true);
            if (qualifies) oobCampMap.set(Number(id), doc);
        }
    }
    return { oobCampMap, oobCampIds: Array.from(oobCampMap.keys()) };
};
exports.getOutOfBudgetCampaignMap = getOutOfBudgetCampaignMap;

const buildRecommendationQueryFromConditions = (conditions) => {
    if (!conditions || !Array.isArray(conditions) || conditions.length === 0) return {};
    let mongoQuery = {};

    const fieldMapping = {
        'Impressions': 'impressions',
        'Clicks': 'clicks',
        'Orders': 'orders',
        'Sales': 'sales',
        'ACOS': 'acos',
        'ROAS': 'roas',
        'Spend': 'spend',
        'CPC': 'cpc',
        'CTR': 'ctr',
        'CVR': 'cvr',
    };

    conditions.forEach((cond) => {
        const { conditionType, conditionOperator, conditionValue } = cond;
        const normalizedType = String(conditionType || "").toLowerCase().replace(/[\s_]+/g, "");
        if (normalizedType === "outofbudget") {
            return;
        }
        const dbField = fieldMapping[conditionType] || (conditionType ? conditionType.toLowerCase() : null);

        if (dbField && conditionValue !== undefined && conditionValue !== null && conditionValue !== '') {
            let operator = {};
            const numVal = Number(conditionValue);

            switch (conditionOperator) {
                case 'LESS_THAN':
                    operator = { $lt: numVal };
                    break;
                case 'LESS_THAN_OR_EQUAL_TO':
                    operator = { $lte: numVal };
                    break;
                case 'GREATER_THAN_OR_EQUAL_TO':
                    operator = { $gte: numVal };
                    break;
                case 'GREATER_THAN':
                    operator = { $gt: numVal };
                    break;
                case 'EQUAL_TO':
                    operator = { $eq: numVal };
                    break;
                default:
                    operator = { $eq: numVal };
            }

            mongoQuery[dbField] = { ...(mongoQuery[dbField] || {}), ...operator };
        }
    });

    return mongoQuery;
};

const getEffectiveRuleQuery = (rule) => {
    if (rule?.conditions && Array.isArray(rule.conditions) && rule.conditions.length > 0) {
        const conditionQuery = buildRecommendationQueryFromConditions(rule.conditions);
        if (Object.keys(conditionQuery).length > 0 || hasOutOfBudgetCondition(rule)) {
            return conditionQuery;
        }
    }
    if (rule?.query) {
        return sanitizeQueryObject(safeJsonParse(rule.query));
    }
    return null;
};

/**
 * Create Rule
 */
exports.addRules = async (req, res) => {
    const configId = req?.config?.configId;
    const userId = req?.user?._id;

    const {
        profileId,
        ruleName,
        gridName,
        reportDate,
        conditions,
        actions,
        query,
        campaignSelectionType,
        campaignIds,
        tagIds,
    } = req.body;

    try {
        const getAccount = await getProfile(configId, profileId);

        if (!getAccount) {
            return res.status(203).send({
                isSuccess: false,
                message: "Please select valid account!",
            });
        }

        const sanitizedConditions = Array.isArray(conditions)
            ? conditions.map((c) => {
                const isOob = String(c?.conditionType || "").toLowerCase().replace(/[\s_]+/g, "") === "outofbudget";
                if (isOob) {
                    return {
                        ...c,
                        conditionType: "Out of Budget",
                        conditionOperator: c?.conditionOperator || "",
                        conditionValue: (c?.conditionValue !== undefined && c?.conditionValue !== "" && c?.conditionValue !== null) ? Number(c.conditionValue) : null,
                    };
                }
                return {
                    ...c,
                    conditionOperator: c?.conditionOperator || "",
                    conditionValue: (c?.conditionValue !== undefined && c?.conditionValue !== "" && c?.conditionValue !== null && !isNaN(Number(c.conditionValue))) ? Number(c.conditionValue) : (c?.conditionValue ?? null),
                };
            })
            : [];

        const queryToSave = (sanitizedConditions.length > 0)
            ? JSON.stringify(buildRecommendationQueryFromConditions(sanitizedConditions))
            : (query || "");

        const createRule = new recommendationRuleSchema({
            configId,
            userId,
            profileId,
            ruleName,
            gridName,
            reportDate,
            conditions: sanitizedConditions,
            actions: Array.isArray(actions) ? actions.filter((a) => a && a.actionName && String(a.actionName).toLowerCase() !== "none") : [],
            query: queryToSave,
            campaignSelectionType: campaignSelectionType || "ALL",
            campaignIds: campaignIds || { SP: [], SB: [], SD: [] },
            countryCode: getAccount.countryCode,
            timezone: getAccount.timezone,
            // Existing organization tags only (tags are created in Recommendation → Tag Management)
            tagIds: await sanitizeTagIds(await resolveOrganizationId({ configId, organizationId: req?.organizationId }), tagIds),
        });

        await createRule.save();

        if (userId && mongoose.Types.ObjectId.isValid(userId) && profileId) {
            try {
                await recommendationOrderSchema.updateOne(
                    {
                        userId: new mongoose.Types.ObjectId(userId),
                        profileId: String(profileId),
                    },
                    {
                        $push: {
                            ruleIds: {
                                $each: [createRule._id],
                                $position: 0,
                            },
                        },
                    }
                );
            } catch (orderErr) {
                recommendation_logs({ message: `[addRules Order Prepend Error] ${orderErr?.message || orderErr}`, log_type: "error" });
            }
        }

        await logAudit("RECOMMENDATION_RULE_CREATION", `Created recommendation rule: ${createRule?.ruleName}`, {
            ruleName: createRule?.ruleName,
            gridName: createRule?.gridName,
            reportDate: createRule?.reportDate,
            conditions: createRule?.conditions,
            actions: createRule?.actions,
            campaignSelectionType: createRule?.campaignSelectionType,
            campaignIds: createRule?.campaignIds,
        }, req?.user?.id);

        if (profileId) {
            try {
                await deletePatternWithLog(`rec_counts:*_${profileId}_*`);
            } catch (_) { }
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation Rule created successfully.",
            data: createRule,
        });
    } catch (error) {
        recommendation_logs({ message: `[addRules Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: error?.message || "Something went wrong, please try again!",
            error: error?.message || "An internal server error occurred",
        });
    }
};

/**
 * Update Rule
 */
exports.updateRules = async (req, res) => {
    const configId = req?.config?.configId;
    const ruleId = req?.params?.id;

    try {
        const updateData = { ...req?.body, isDeleted: false };
        delete updateData.userId;
        delete updateData.configId;
        delete updateData.profileId;
        delete updateData._id;
        delete updateData.isActive;
        delete updateData.tags; // display-only field from the list response
        if (Array.isArray(req?.body?.tagIds)) {
            updateData.tagIds = await sanitizeTagIds(await resolveOrganizationId({ configId, organizationId: req?.organizationId }), req.body.tagIds);
        } else {
            delete updateData.tagIds;
        }

        if (req?.body?.conditions && Array.isArray(req.body.conditions)) {
            const sanitized = req.body.conditions.map((c) => {
                const isOob = String(c?.conditionType || "").toLowerCase().replace(/[\s_]+/g, "") === "outofbudget";
                if (isOob) {
                    return {
                        ...c,
                        conditionType: "Out of Budget",
                        conditionOperator: c?.conditionOperator || "",
                        conditionValue: (c?.conditionValue !== undefined && c?.conditionValue !== "" && c?.conditionValue !== null) ? Number(c.conditionValue) : null,
                    };
                }
                return {
                    ...c,
                    conditionOperator: c?.conditionOperator || "",
                    conditionValue: (c?.conditionValue !== undefined && c?.conditionValue !== "" && c?.conditionValue !== null && !isNaN(Number(c.conditionValue))) ? Number(c.conditionValue) : (c?.conditionValue ?? null),
                };
            });
            updateData.conditions = sanitized;
            updateData.query = JSON.stringify(buildRecommendationQueryFromConditions(sanitized));
        }

        if (req?.body?.actions && Array.isArray(req.body.actions)) {
            updateData.actions = req.body.actions.filter(
                (a) => a && a.actionName && String(a.actionName).toLowerCase() !== "none"
            );
        }

        const ruleFilter = { _id: ruleId, ...(configId && { configId }) };
        const previousValue = await readAuditValues(recommendationRuleSchema, ruleFilter, ruleAuditFields);
        const updateRule = await recommendationRuleSchema.findOneAndUpdate(ruleFilter, updateData, { new: true });

        if (!updateRule) {
            return res.status(203).send({
                isSuccess: false,
                message: "Rule not found!",
            });
        }

        await logAudit("RECOMMENDATION_RULE_UPDATE", `Updated recommendation rule: ${updateRule?.ruleName}`, {
            configId: updateRule.configId, profileId: updateRule.profileId, resourceType: "rule", resourceId: String(updateRule._id),
            previousValue, newValue: auditValues(updateRule, ruleAuditFields),
            ruleName: updateRule?.ruleName,
            gridName: updateRule?.gridName,
            reportDate: updateRule?.reportDate,
            conditions: updateRule?.conditions,
            actions: updateRule?.actions,
            campaignSelectionType: updateRule?.campaignSelectionType,
            campaignIds: updateRule?.campaignIds,
        }, req?.user?.id);

        const effectiveProfileId = updateRule?.profileId || req.body?.profileId;
        if (effectiveProfileId) {
            try {
                await deletePatternWithLog(`rec_counts:*_${effectiveProfileId}_*`); await deletePatternWithLog(`rec_data:*_${effectiveProfileId}_*`);
            } catch (_) { }
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation Rule updated successfully.",
            data: updateRule,
        });
    } catch (error) {
        recommendation_logs({ message: `[updateRules Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: error?.message || "Something went wrong, please try again!",
            error: error?.message || "An internal server error occurred",
        });
    }
};

/**
 * Change Status
 */
exports.bulkUpdateRuleDateFilter = async (req, res) => {
    const configId = req?.config?.configId;
    const { ruleIds, reportDate, profileId } = req?.body;

    if (!Array.isArray(ruleIds) || ruleIds.length === 0) {
        return res.status(200).send({
            isSuccess: false,
            message: "Please select at least one recommendation rule.",
        });
    }

    if (!reportDate) {
        return res.status(200).send({
            isSuccess: false,
            message: "Date filter is required.",
        });
    }

    try {
        const query = {
            _id: { $in: ruleIds },
            isDeleted: false,
            ...(configId && { configId }),
            ...(profileId && { profileId }),
        };

        const result = await recommendationRuleSchema.updateMany(query, {
            $set: { reportDate }
        });

        if (profileId) {
            try {
                await deletePatternWithLog(`rec_counts:*_${profileId}_*`);
            } catch (_) { }
        }

        await logAudit("RECOMMENDATION_RULE_BULK_DATE_FILTER_UPDATE", `Bulk updated date filter to ${reportDate} for ${result.modifiedCount} recommendation rules`, {
            ruleIds,
            reportDate,
            modifiedCount: result.modifiedCount,
        }, req?.user?.id);

        return res.status(200).send({
            isSuccess: true,
            message: `Date filter updated successfully for ${result.modifiedCount} rule(s).`,
            modifiedCount: result.modifiedCount,
        });
    } catch (err) {
        console.error("bulkUpdateRuleDateFilter error:", err);
        return res.status(500).send({
            isSuccess: false,
            message: err.message || "Failed to update date filter for selected rules.",
        });
    }
};

const isSameRecommendationRuleConfig = (existingRule, candidateRule) => {
    if (!existingRule || !candidateRule) return false;
    if (String(existingRule.gridName || "") !== String(candidateRule.gridName || "")) return false;
    if (String(existingRule.reportDate || "") !== String(candidateRule.reportDate || "")) return false;

    const normalizeConds = (conds = []) =>
        (Array.isArray(conds) ? conds : [])
            .map((c) => {
                const rawType = String(c?.conditionType || "").trim();
                const isOob = rawType.toLowerCase().replace(/[\s_]+/g, "") === "outofbudget";
                return {
                    conditionType: isOob ? "outofbudget" : rawType.toLowerCase(),
                    conditionOperator: isOob ? "" : String(c?.conditionOperator || "").trim().toUpperCase(),
                    conditionValue: isOob
                        ? ""
                        : c?.conditionValue !== undefined && c?.conditionValue !== null && c?.conditionValue !== ""
                            ? String(Number(c.conditionValue))
                            : "",
                    oobPeriod: isOob ? String(c?.oobPeriod || "").trim().toUpperCase() : "",
                    oobDays: isOob && String(c?.oobPeriod || "").trim().toUpperCase() === "CUSTOM"
                        ? String(Number(c?.oobDays || 0))
                        : "",
                };
            })
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    const normalizeActs = (acts = []) =>
        (Array.isArray(acts) ? acts : [])
            .filter((a) => a && a.actionName && String(a.actionName).trim().toLowerCase() !== "none")
            .map((a) => ({
                actionName: String(a?.actionName || "").trim(),
                actionValue:
                    a?.actionValue !== undefined && a?.actionValue !== null && a?.actionValue !== ""
                        ? String(Number(a.actionValue))
                        : "",
                actionValueType: String(a?.actionValueType || "").trim(),
                placementType: String(a?.placementType || "").trim().toLowerCase(),
                matchType: String(a?.matchType || "").trim().toLowerCase(),
            }))
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    const c1 = normalizeConds(existingRule.conditions);
    const c2 = normalizeConds(candidateRule.conditions);
    if (JSON.stringify(c1) !== JSON.stringify(c2)) return false;

    const a1 = normalizeActs(existingRule.actions);
    const a2 = normalizeActs(candidateRule.actions);
    if (JSON.stringify(a1) !== JSON.stringify(a2)) return false;

    return true;
};

exports.copyRulesToProfiles = async (req, res) => {
    const sourceConfigId = req?.config?.configId;
    const userId = req?.user?._id || req?.user?.id;
    const { ruleIds, targetProfiles } = req?.body || {};

    if (!Array.isArray(ruleIds) || ruleIds.length === 0) {
        return res.status(200).send({
            isSuccess: false,
            message: "Please select at least one recommendation rule to copy.",
        });
    }

    if (!Array.isArray(targetProfiles) || targetProfiles.length === 0) {
        return res.status(200).send({
            isSuccess: false,
            message: "Please select at least one target profile.",
        });
    }

    try {
        const sourceRules = await recommendationRuleSchema.find({
            _id: { $in: ruleIds },
            isDeleted: { $ne: true },
            ...(sourceConfigId && { configId: sourceConfigId }),
        }).lean();

        if (!sourceRules.length) {
            return res.status(200).send({
                isSuccess: false,
                message: "Selected recommendation rule(s) not found.",
            });
        }

        const insertedList = [];
        const duplicateList = [];
        const affectedProfileIds = new Set();

        for (const target of targetProfiles) {
            const targetProfileId = Number(target?.profileId);
            const targetConfigId = target?.configId || sourceConfigId;
            if (!targetProfileId || !targetConfigId) continue;

            const profileDoc = await profileSchema.findOne({
                configId: mongoose.Types.ObjectId.isValid(targetConfigId)
                    ? new mongoose.Types.ObjectId(targetConfigId)
                    : targetConfigId,
                profileId: targetProfileId,
            }).lean();

            const profileLabel =
                target?.profileName ||
                (profileDoc ? `${profileDoc.countryCode ? `${profileDoc.countryCode} - ` : ""}${profileDoc.name || targetProfileId}` : String(targetProfileId));

            const existingRules = await recommendationRuleSchema.find({
                configId: mongoose.Types.ObjectId.isValid(targetConfigId)
                    ? new mongoose.Types.ObjectId(targetConfigId)
                    : targetConfigId,
                profileId: targetProfileId,
                isDeleted: { $ne: true },
            }).lean();

            for (const srcRule of sourceRules) {
                const isDup = existingRules.some((ex) => isSameRecommendationRuleConfig(ex, srcRule));
                if (isDup) {
                    duplicateList.push({
                        ruleId: srcRule._id,
                        ruleName: srcRule.ruleName,
                        profileId: targetProfileId,
                        profileName: profileLabel,
                    });
                    continue;
                }

                const newRuleDoc = new recommendationRuleSchema({
                    configId: mongoose.Types.ObjectId.isValid(targetConfigId)
                        ? new mongoose.Types.ObjectId(targetConfigId)
                        : targetConfigId,
                    userId: userId || srcRule.userId,
                    profileId: targetProfileId,
                    ruleName: srcRule.ruleName,
                    gridName: srcRule.gridName,
                    reportDate: srcRule.reportDate,
                    conditions: srcRule.conditions || [],
                    actions: (srcRule.actions || []).filter(
                        (a) => a && a.actionName && String(a.actionName).toLowerCase() !== "none"
                    ),
                    query: srcRule.query || JSON.stringify(buildRecommendationQueryFromConditions(srcRule.conditions || [])),
                    campaignSelectionType: "ALL",
                    campaignIds: { SP: [], SB: [], SD: [] },
                    isActive: srcRule.isActive !== undefined ? srcRule.isActive : true,
                    countryCode: profileDoc?.countryCode || srcRule.countryCode || "",
                    timezone: profileDoc?.timezone || srcRule.timezone || "UTC",
                    tagIds: await mapTagIdsToConfig(srcRule.configId || sourceConfigId, targetConfigId, srcRule.tagIds, userId),
                });

                await newRuleDoc.save();
                existingRules.push(newRuleDoc.toObject());
                affectedProfileIds.add(targetProfileId);
                insertedList.push({
                    ruleId: newRuleDoc._id,
                    ruleName: srcRule.ruleName,
                    profileId: targetProfileId,
                    profileName: profileLabel,
                });
            }
        }

        for (const pId of affectedProfileIds) {
            try {
                await deletePatternWithLog(`rec_counts:*_${pId}_*`);
                await deletePatternWithLog(`rec_data:*_${pId}_*`);
            } catch (_) { }
        }

        if (insertedList.length > 0) {
            await logAudit(
                "RECOMMENDATION_RULE_COPY_TO_PROFILES",
                `Copied ${insertedList.length} recommendation rule configuration(s) to other profile(s)`,
                {
                    inserted: insertedList,
                    skippedDuplicates: duplicateList,
                },
                req?.user?.id
            );
        }

        const dupProfiles = [...new Set(duplicateList.map((d) => d.profileName))];
        const insProfiles = [...new Set(insertedList.map((i) => i.profileName))];

        let message = "";
        if (insertedList.length > 0 && duplicateList.length === 0) {
            message = `Configuration copied successfully to ${insProfiles.join(", ")}.`;
        } else if (insertedList.length === 0 && duplicateList.length > 0) {
            message = `You already have this configuration in ${dupProfiles.join(", ")}, so we didn't add it.`;
        } else if (insertedList.length > 0 && duplicateList.length > 0) {
            message = `Configuration copied to ${insProfiles.join(", ")}. You already have this configuration in ${dupProfiles.join(", ")}, so we didn't add it there.`;
        } else {
            message = "No configurations were copied.";
        }

        return res.status(200).send({
            isSuccess: insertedList.length > 0,
            hasDuplicates: duplicateList.length > 0,
            insertedCount: insertedList.length,
            duplicateCount: duplicateList.length,
            inserted: insertedList,
            duplicates: duplicateList,
            message,
        });
    } catch (err) {
        recommendation_logs({ message: `[copyRulesToProfiles Error] ${err?.message || err} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(500).send({
            isSuccess: false,
            message: err?.message || "Failed to copy configuration to selected profile(s).",
        });
    }
};

exports.statusChange = async (req, res) => {
    try {
        const configId = req?.config?.configId;
        const { ids, isActive } = req.body;

        if (!Array.isArray(ids) || !ids.length) {
            return res.status(203).send({
                isSuccess: false,
                message: "ids array is required.",
            });
        }

        const result = await recommendationRuleSchema.updateMany({ _id: { $in: ids }, ...(configId && { configId }) }, { $set: { isActive } });

        const updatedRules = await recommendationRuleSchema.find({ _id: { $in: ids }, ...(configId && { configId }) }, "ruleName profileId");
        const ruleNames = updatedRules.map(r => r.ruleName).join(", ");

        await logAudit("RECOMMENDATION_RULE_STATUS_CHANGE", `Recommendation rule ${ruleNames} ${isActive === true ? "activated" : "paused"}`, {
            ruleNames,
        }, req?.user?.id);

        const profileIds = [...new Set(updatedRules.map(r => r.profileId).filter(Boolean))];
        for (const pId of profileIds) {
            try { await deletePatternWithLog(`rec_counts:*_${pId}_*`); await deletePatternWithLog(`rec_data:*_${pId}_*`); } catch (_) { }
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Status updated successfully.",
            updatedCount: result.modifiedCount,
        });
    } catch (error) {
        recommendation_logs({ message: `[statusChange Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

/**
 * Delete Rule
 */
exports.deleteRule = async (req, res) => {
    const configId = req?.config?.configId;
    const ruleId = req?.params?.id;

    try {
        const deleteRule = await recommendationRuleSchema.findOneAndDelete({ _id: ruleId, ...(configId && { configId }) });

        if (!deleteRule) {
            return res.status(203).send({
                isSuccess: false,
                message: "Rule not found!",
            });
        }

        await recommandationStatusSchema.deleteMany({ ruleId });
        await recommandationCampaignByRuleSchema.deleteMany({ ruleId });
        if (ruleId && mongoose.Types.ObjectId.isValid(ruleId)) {
            await recommendationOrderSchema.updateMany(
                { ruleIds: new mongoose.Types.ObjectId(ruleId) },
                { $pull: { ruleIds: new mongoose.Types.ObjectId(ruleId) } }
            ).catch(() => {});
        }

        await logAudit("RECOMMENDATION_RULE_DELETION", `Deleted recommendation rule: ${deleteRule?.ruleName}`, {
            ruleName: deleteRule?.ruleName,
        }, req?.user?.id);

        if (deleteRule?.profileId) {
            try { await deletePatternWithLog(`rec_counts:*_${deleteRule.profileId}_*`); await deletePatternWithLog(`rec_data:*_${deleteRule.profileId}_*`); } catch (_) { }
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation Rule deleted successfully.",
        });
    } catch (error) {
        recommendation_logs({ message: `[deleteRule Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

/**
 * Get Rules Listing
 */
exports.getRules = async (req, res) => {
    const configId = req?.config?.configId;
    const profileId = req.body.profileId;

    const pageNo = req.body.pageNo || 1;
    const perPage = req.body.perPage || 10;
    const { gridName, actionName, fieldName, sortType, tagIds } = req.body || {};

    try {
        const matchQuery = {
            configId,
            profileId,
        };

        // Filter by tags: rules having all of the selected tags (AND match)
        if (Array.isArray(tagIds) && tagIds.length > 0) {
            const validTagIds = tagIds.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(String(id)));
            if (validTagIds.length) matchQuery.tagIds = { $all: validTagIds };
        }

        if (Array.isArray(gridName) && gridName.length > 0) {
            matchQuery.gridName = { $in: gridName };
        } else if (typeof gridName === "string" && gridName.trim()) {
            matchQuery.gridName = gridName.trim();
        }

        if (Array.isArray(actionName) && actionName.length > 0) {
            const hasNone = actionName.includes("None");
            const normalActions = actionName.filter((a) => a && a !== "None");
            const actionOr = [];
            if (normalActions.length > 0) {
                actionOr.push({ "actions.actionName": { $in: normalActions } });
            }
            if (hasNone) {
                actionOr.push(
                    { actions: { $exists: false } },
                    { actions: null },
                    { actions: [] },
                    { "actions.actionName": "None" }
                );
            }
            if (actionOr.length > 0) {
                matchQuery.$or = actionOr;
            }
        } else if (typeof actionName === "string" && actionName.trim()) {
            const act = actionName.trim();
            if (act === "None") {
                matchQuery.$or = [
                    { actions: { $exists: false } },
                    { actions: null },
                    { actions: [] },
                    { "actions.actionName": "None" },
                ];
            } else {
                matchQuery["actions.actionName"] = act;
            }
        }

        const sortObj = {};
        if (fieldName && sortType) {
            sortObj[fieldName] = String(sortType).toUpperCase() === "ASC" ? 1 : -1;
        } else {
            sortObj.createdAt = -1;
        }

        const pipeline = [
            {
                $match: matchQuery,
            },
            {
                $sort: sortObj,
            },
            {
                $facet: {
                    data: [
                        { $skip: perPage * pageNo - perPage },
                        { $limit: perPage },
                    ],
                    totalCount: [{ $count: "count" }],
                },
            },
        ];

        const result = await recommendationRuleSchema.aggregate(pipeline);

        const data = await attachTags(result[0].data);
        const totalRecords = result[0].totalCount[0]?.count || 0;

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation Rules fetched successfully.",
            data,
            currentPageNo: pageNo,
            totalRecords,
            totalPages: Math.ceil(totalRecords / perPage),
        });
    } catch (error) {
        recommendation_logs({ message: `[getRules Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

/**
 * Get Rule By Id
 */
exports.getRuleById = async (req, res) => {
    const configId = req?.config?.configId;
    const ruleId = req.params.id;

    try {
        const getRule = await recommendationRuleSchema.findOne({ _id: ruleId, ...(configId && { configId }) }).lean();

        if (!getRule) {
            return res.status(203).send({
                isSuccess: false,
                message: "Rule not found!",
            });
        }

        const [withTags] = await attachTags([getRule]);

        return res.status(200).send({
            isSuccess: true,
            message: "Rule fetched successfully.",
            data: withTags,
        });
    } catch (error) {
        recommendation_logs({ message: `[getRuleById Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

exports.exportRecommandationRule = async (req, res) => {
    try {
        const configId = req.body.configId || req.query.configId || req?.config?.configId || req?.headers?.["x-config-id"];
        const { profileId, exportIds } = req.body;

        const query = { configId, profileId };

        // ✅ Apply ruleIds filter if provided
        if (Array.isArray(exportIds) && exportIds?.length) {
            query._id = { $in: exportIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id)) };
        }

        const rules = await recommendationRuleSchema.find(query).lean();

        const workbook = new ExcelJS.Workbook();

        const metaSheet = workbook.addWorksheet("_META");
        const secretPayload = `RECOMMENDATION_RULE`;
        const signature = crypto.createHmac("sha256", process?.env?.ENCRYPTION_KEY).update(secretPayload).digest("hex");
        metaSheet.getCell("A1").value = signature;
        metaSheet.state = "hidden";

        const sheet = workbook.addWorksheet("RecommandationRules");

        sheet.columns = [
            // { header: "Profile ID", key: "profileId", width: 18 },
            // { header: "Config ID", key: "configId", width: 18 },
            // { header: "User ID", key: "userId", width: 18 },

            { header: "Rule Name", key: "ruleName", width: 25 },
            { header: "Is Active", key: "isActive", width: 12 },

            { header: "Grid Name", key: "gridName", width: 20 },

            { header: "Query", key: "query", width: 50 },
            { header: "Conditions", key: "conditions", width: 40 },
            { header: "Actions", key: "actions", width: 40 },

            { header: "Report Date", key: "reportDate", width: 15 },
            { header: "Campaign Selection Type", key: "campaignSelectionType", width: 25 },
            { header: "Campaign IDs", key: "campaignIds", width: 35 },

            // { header: "Country Code", key: "countryCode", width: 15 },
            // { header: "Timezone", key: "timezone", width: 20 },
        ];

        // ✅ Normalize → Rows
        rules.forEach(rule => {
            sheet.addRow({
                // profileId: `${rule.profileId}`,
                // configId: rule.configId,
                // userId: rule.userId,

                ruleName: rule.ruleName,
                isActive: rule.isActive,

                gridName: rule?.gridName,

                // 🔑 Arrays / Objects → JSON STRING
                query: JSON.stringify(rule?.query ?? {}),
                conditions: JSON.stringify(rule.conditions ?? []),
                actions: JSON.stringify(rule.actions ?? []),

                reportDate: rule.reportDate ?? "",
                campaignSelectionType: rule.campaignSelectionType ?? "ALL",
                campaignIds: JSON.stringify(rule.campaignIds ?? { SP: [], SB: [], SD: [] }),

                // countryCode: rule.countryCode ?? "",
                // timezone: rule.timezone ?? "",
            });
        });

        // ✅ Styling
        sheet.eachRow((row) => { row.eachCell((cell) => { cell.alignment = { wrapText: true, vertical: "middle", horizontal: "center" } }) });
        const headerRow = sheet.getRow(1);
        headerRow.eachCell((cell) => { cell.font = { bold: true } });
        headerRow.height = 25;

        res.setHeader(
            "Content-Type",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        res.setHeader(
            "Content-Disposition",
            `attachment; filename=RecommandationRules_${profileId}.xlsx`
        );
        res.setHeader(
            "Access-Control-Expose-Headers",
            "Content-Disposition"
        );

        await workbook.xlsx.write(res);
        return res.end();

    } catch (error) {
        recommendation_logs({ message: `[exportRecommandationRule Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        console.error(error);
        return res.status(500).send({
            isSuccess: false,
            message: "Export failed",
            error: "An internal server error occurred",
        });
    }
};

exports.importRecommandationRule = async (req, res) => {
    try {
        const { _id: userId } = req.user;
        const configId = req.body.configId || req.query.configId || req?.config?.configId || req?.headers?.["x-config-id"];
        const { profileId, duplicateAction } = req.body;
        const isReplace = duplicateAction === "replace";

        if (!req.file) {
            return res.status(203).send({
                isSuccess: false,
                message: "Excel file is required",
            });
        }

        const profile = await getProfile(configId, profileId);
        if (!profile) {
            return res.status(203).send({
                isSuccess: false,
                message: "Profile not found",
            });
        }

        const workbook = new ExcelJS.Workbook();
        const filePath = path.join(__dirname, "../../public/excelImportFiles", req?.file?.filename);

        await workbook.xlsx.readFile(filePath);

        const metaSheet = workbook.getWorksheet("_META");
        const expectedPayload = `RECOMMENDATION_RULE`;

        const storedSignature = metaSheet.getCell("A1").value;
        const expectedSignature = crypto.createHmac("sha256", process?.env?.ENCRYPTION_KEY).update(expectedPayload).digest("hex");

        if (storedSignature !== expectedSignature) {
            return res.status(203).send({
                isSuccess: false,
                message: "Invalid file. Please upload a valid Recommendation Rule export file."
            });
        }

        const sheet = workbook.getWorksheet(2);
        if (!sheet) {
            return res.status(203).send({
                isSuccess: false,
                message: "Invalid Excel file",
            });
        }

        /** -----------------------------
         * 1️⃣ Collect rule names (skip header)
         * ----------------------------- */
        const ruleNames = [];

        sheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1) return;
            const name = row.getCell("A").value;
            if (name) ruleNames.push(name);
        });

        /** -----------------------------
         * 2️⃣ Fetch existing rules if SKIP
         * ----------------------------- */
        const existingRules = await recommendationRuleSchema.find({ configId, profileId, userId }, { _id: 1, conditions: 1, gridName: 1 }).lean();

        /** -----------------------------
         * 3️⃣ Build bulk ops
         * ----------------------------- */
        const bulkOps = [];
        const errors = [];
        let skippedCount = 0;

        sheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1) return; // Skip header

            try {
                const ruleName = row.getCell("A").value;
                const gridName = row.getCell("C").value;
                const conditions = safeJsonParse(row.getCell("E").value || "[]");

                if (!ruleName || !conditions.length || !gridName) {
                    skippedCount++;
                    return;
                }

                // Skip duplicate
                const matchedRule = checkDuplicateRecommandationRule(existingRules, conditions, gridName);
                if (!isReplace && matchedRule) {
                    skippedCount++;
                    return;
                }

                const data = {
                    profileId,
                    configId,
                    userId,

                    ruleName,
                    isActive: row.getCell("B").value === true,

                    gridName,

                    query: safeJsonParse(row.getCell("D").value || "{}"),
                    conditions,
                    actions: safeJsonParse(row.getCell("F").value || "[]"),

                    reportDate: row.getCell("G").value,
                    campaignSelectionType: row.getCell("H").value || "ALL",
                    campaignIds: safeJsonParse(row.getCell("I").value || "{ \"SP\": [], \"SB\": [], \"SD\": [] }"),

                    countryCode: profile?.currencyCode,
                    timezone: profile?.timezone,
                };

                // 🔁 Replace existing rule
                if (matchedRule && isReplace) {
                    bulkOps.push({
                        updateOne: {
                            filter: { _id: matchedRule?._id },
                            update: { $set: data },
                        },
                    });
                }
                // ➕ Insert new rule
                else if (!matchedRule) {
                    bulkOps.push({
                        insertOne: {
                            document: data,
                        },
                    });
                }
            } catch (err) {
                recommendation_logs({ message: `[importRecommandationRule Error] ${err?.message || err} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
                errors.push({
                    row: rowNumber,
                    message: err.message,
                });
            }
        });

        if (bulkOps.length) {
            await recommendationRuleSchema.bulkWrite(bulkOps);
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Import completed",
            successCount: bulkOps.length,
            skippedCount,
            errorCount: errors.length,
            errors,
        });

    } catch (error) {
        recommendation_logs({ message: `[importRecommandationRule Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Import failed",
            error: "An internal server error occurred",
        });
    }
};

exports.recommendationPipeline = (query, lastDate, rule, adType = "SP", options = {}) => {
    const tz = rule?.timezone || "UTC";
    const currentDate = options?.currentDate || moment().tz(tz).format("YYYY-MM-DD");
    const fromDate = query?.reportDate?.$gte ?? getRuleDate(rule?.timezone, rule?.reportDate).fromDate;
    const ruleConfigId = (rule?.configId && mongoose.Types.ObjectId.isValid(rule.configId)) ? new mongoose.Types.ObjectId(rule.configId) : rule?.configId;
    const ruleId = (rule?._id && mongoose.Types.ObjectId.isValid(rule._id)) ? new mongoose.Types.ObjectId(rule._id) : rule?._id;
    const ruleProfileId = Number(rule?.profileId) || rule?.profileId;

    if (query?.configId && mongoose.Types.ObjectId.isValid(query.configId)) {
        query.configId = new mongoose.Types.ObjectId(query.configId);
    }
    if (query?.profileId) {
        query.profileId = Number(query.profileId) || query.profileId;
    }

    // =========================
    // CAMPAIGN SELECTION (INCLUDE / EXCLUDE)
    // =========================
    if (rule?.campaignSelectionType === "INCLUDE") {
        const rawIds = rule?.campaignIds?.[adType] || [];
        const includeIds = Array.isArray(rawIds) ? rawIds.map(Number).filter(id => !isNaN(id)) : [];
        if (includeIds.length > 0) {
            if (query.campaignId !== undefined) {
                (query.$and ||= []).push({ campaignId: query.campaignId });
            }
            query.campaignId = { $in: includeIds };
        } else {
            query.campaignId = { $in: [] };
        }
    } else if (rule?.campaignSelectionType === "EXCLUDE") {
        const rawIds = rule?.campaignIds?.[adType] || [];
        const excludeIds = Array.isArray(rawIds) ? rawIds.map(Number).filter(id => !isNaN(id)) : [];
        if (excludeIds.length > 0) {
            if (query.campaignId !== undefined) {
                (query.$and ||= []).push({ campaignId: query.campaignId });
            }
            query.campaignId = { $nin: excludeIds };
        }
    }

    // =========================
    // PLACEMENT SELECTION
    // =========================
    if (rule?.gridName === "Placement") {
        const placementActions = (rule?.actions || []).filter(a => a?.placementType);
        if (placementActions.length > 0) {
            const placementTypes = placementActions.map(a => a.placementType);
            const mappedPlacements = [];
            placementTypes.forEach(pt => {
                if (typeof pt === "string") {
                    const norm = pt.toLowerCase().replace(/[^a-z0-9]/g, "");
                    if (norm.includes("top")) {
                        mappedPlacements.push("Top of Search", "Top Search", "Top of Search on-Amazon");
                    } else if (norm.includes("rest")) {
                        mappedPlacements.push("Rest of Search", "Rest Search");
                    } else if (norm.includes("product")) {
                        mappedPlacements.push("Product Pages", "Product Page", "Product Pages");
                    } else {
                        mappedPlacements.push(pt);
                    }
                }
            });
            if (mappedPlacements.length > 0) {
                query.placement = { $in: [...new Set(mappedPlacements)] };
            }
        }
    }

    let groupId = {};

    // =========================
    // GROUP ID
    // =========================

    if (rule.gridName === "Campaign") {
        groupId = {
            campaignId: "$campaignId",
            profileId: "$profileId",
        };
    }

    if (rule.gridName === "Placement") {
        groupId = {
            campaignId: "$campaignId",
            placement: "$placement",
            profileId: "$profileId",
        };
    }

    if (rule.gridName === "Search Term") {
        groupId = {
            campaignId: "$campaignId",
            adGroupId: "$adGroupId",
            keywordId: "$keywordId",
            searchTerm: "$searchTerm",
            profileId: "$profileId",
        };
    }

    if (rule.gridName === "Products") {
        groupId = {
            campaignId: "$campaignId",
            adGroupId: "$adGroupId",
            adId: "$adId",
            profileId: "$profileId",
        };
    }

    // =========================
    // UNIQUE MATCH
    // =========================

    const uniqueMatch = [];

    if (rule.gridName === "Campaign") {
        uniqueMatch.push({
            $eq: ["$campaignId", "$$campaignId"],
        });
    }

    if (rule.gridName === "Placement") {
        uniqueMatch.push(
            { $eq: ["$campaignId", "$$campaignId"] },
            { $eq: ["$placement", "$$placement"] }
        );
    }

    if (rule.gridName === "Targeting") {
        uniqueMatch.push(
            { $eq: ["$campaignId", "$$campaignId"] },
            { $eq: ["$adGroupId", "$$adGroupId"] },
            { $eq: ["$targetId", "$$targetId"] }
        );
    }

    if (rule.gridName === "Search Term") {
        uniqueMatch.push(
            { $eq: ["$campaignId", "$$campaignId"] },
            { $eq: ["$adGroupId", "$$adGroupId"] },
            { $eq: ["$keywordId", "$$keywordId"] },
            { $eq: ["$searchTerm", "$$searchTerm"] }
        );
    }

    if (rule.gridName === "Products") {
        uniqueMatch.push(
            { $eq: ["$campaignId", "$$campaignId"] },
            { $eq: ["$adGroupId", "$$adGroupId"] },
            { $eq: ["$adId", "$$adId"] }
        );
    }

    // =========================
    // EFFECTIVE RULE QUERY
    // =========================
    const effectiveQuery = getEffectiveRuleQuery(rule);
    const hasEffectiveQuery = effectiveQuery && Object.keys(effectiveQuery).length > 0;
    const isOobRule = hasOutOfBudgetCondition(rule);
    const outOfBudgetCondition = options.outOfBudgetQualified
        ? { $literal: true }
        : getOutOfBudgetAggregationCondition();

    // =========================
    // COMMON PIPELINE
    // =========================

    const reportTotalsPipeline = rule.gridName === "Targeting" ? [
        ...buildTargetingMetricsPipeline(query),
        { $addFields: { targetingBid: "$keywordBid" } },
    ] : [
        { $match: query },
        ...(options?.isCountOnly ? [
            {
                $project: {
                    campaignId: 1,
                    adGroupId: 1,
                    targetId: 1,
                    keywordId: 1,
                    adId: 1,
                    asins: 1,
                    sku: 1,
                    name: 1,
                    placement: 1,
                    targeting: 1,
                    keywordType: 1,
                    matchType: 1,
                    searchTerm: 1,
                    profileId: 1,
                    status: 1,
                    budget: 1,
                    dailySpend: 1,
                    timeInBudget: 1,
                    budgetTracking: 1,
                    isOutOfBudget: 1,
                    placementModifier: 1,
                    keywordBid: 1,
                    impressions: 1,
                    clicks: 1,
                    orders: 1,
                    spend: 1,
                    sales: 1,
                    reportDate: 1,
                }
            }
        ] : []),
        {
            $group: {
                _id: groupId,
                campaignId: { $first: "$campaignId" },
                adGroupId: { $first: "$adGroupId" },
                targetId: { $first: "$targetId" },
                keywordId: { $first: "$keywordId" },
                adId: { $first: "$adId" },
                asins: { $first: "$asins" },
                sku: { $first: "$sku" },
                productName: { $first: "$name" },
                placement: { $first: "$placement" },
                targeting: { $first: "$targeting" },
                keywordType: { $first: "$keywordType" },
                matchType: { $first: "$matchType" },
                searchTerm: { $first: "$searchTerm" },
                profileId: { $first: "$profileId" },

                status: { $first: "$status" },
                budget: { $first: "$budget" },
                dailySpend: { $first: "$dailySpend" },
                timeInBudget: { $first: "$timeInBudget" },
                budgetTracking: { $first: "$budgetTracking" },
                isOutOfBudget: { $first: "$isOutOfBudget" },
                placementBid: { $first: "$placementModifier" },
                targetingBid: { $first: "$keywordBid" },

                impressions: { $sum: "$impressions" },
                clicks: { $sum: "$clicks" },
                orders: { $sum: "$orders" },
                spend: { $sum: "$spend" },
                sales: { $sum: "$sales" },

                reportDate: { $max: "$reportDate" },
            }
        },

    ];

    const commonPipeline = [
        ...reportTotalsPipeline,
        // Calculate derived metrics early
        {
            $addFields: {
                acos: { $cond: [{ $gt: ["$sales", 0] }, { $round: [{ $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 2] }, 0] },
                roas: { $cond: [{ $gt: ["$spend", 0] }, { $round: [{ $divide: ["$sales", "$spend"] }, 2] }, 0] },
                cpc: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $divide: ["$spend", "$clicks"] }, 2] }, 0] },
                ctr: { $cond: [{ $gt: ["$impressions", 0] }, { $round: [{ $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100] }, 2] }, 0] },
                cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] }, 2] }, 0] },
            }
        },

        // Early filter: Drop records that do not match rule criteria BEFORE heavy lookups
        ...(hasEffectiveQuery ? [{ $match: effectiveQuery }] : []),

        // =========================
        // 4. CAMPAIGN LOOKUP
        // =========================

        ...(isOobRule
            ? [
                {
                    $lookup: {
                        from: AD_TYPE_COLLECTIONS?.[adType]?.["campaign"],
                        let: { cId: "$_id.campaignId", pId: "$_id.profileId", currDate: currentDate },
                        pipeline: [
                            {
                                $match: {
                                    $expr: {
                                        $and: [
                                            { $eq: ["$configId", ruleConfigId] },
                                            { $eq: ["$campaignId", "$$cId"] },
                                            { $eq: ["$profileId", "$$pId"] },
                                            { $lte: ["$reportDate", "$$currDate"] },
                                        ],
                                    },
                                },
                            },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            {
                                $project: {
                                    _id: 0,
                                    campaignId: 1,
                                    name: 1,
                                    status: 1,
                                    campaignStatus: 1,
                                    targetingType: 1,
                                    budget: 1,
                                    timeInBudget: 1,
                                    budgetTracking: 1,
                                    isOutOfBudget: 1,
                                    spend: 1,
                                    dailySpend: 1,
                                    reportDate: 1,
                                },
                            },
                        ],
                        as: "latestStatus",
                    },
                },
                { $unwind: { path: "$latestStatus", preserveNullAndEmptyArrays: true } },
            ]
            : []
        ),

        {
            $lookup: {
                from: AD_TYPE_COLLECTIONS?.[adType]?.["campaign"],
                let: { cId: "$_id.campaignId", pId: "$_id.profileId", end: lastDate },
                pipeline: [
                    { $match: { $expr: { $and: [{ $eq: ["$configId", ruleConfigId] }, { $eq: ["$campaignId", "$$cId"] }, { $eq: ["$profileId", "$$pId"] }, { $lte: ["$reportDate", "$$end"] }] } } },
                    { $sort: { reportDate: -1 } },
                    { $limit: 1 },
                    { $project: { _id: 0, campaignId: 1, name: 1, status: 1, targetingType: 1, budget: 1, timeInBudget: 1, budgetTracking: 1, isOutOfBudget: 1, spend: 1, dailySpend: 1 } },
                ],
                as: "campaign",
            },
        },
        { $unwind: { path: "$campaign", preserveNullAndEmptyArrays: true } },
        ...(isOobRule
            ? [
                {
                    $match: {
                        $and: [
                            {
                                $expr: {
                                    $ne: [
                                        { $toUpper: { $ifNull: ["$latestStatus.status", { $ifNull: ["$campaign.status", "$status"] }] } },
                                        "ARCHIVED",
                                    ],
                                },
                            },
                            ...(!options.outOfBudgetQualified
                                ? [
                                    { $expr: getOutOfBudgetAggregationCondition() }
                                ]
                                : []),
                        ],
                    },
                },
            ]
            : [
                { $match: { "campaign.status": "ENABLED" } },
            ]
        ),
        ...(
            rule?.gridName === "Search Term" && rule?.actions?.some(a => a?.actionName === "AddAsTargeting")
                ? [{ $match: { "campaign.targetingType": "MANUAL" } }]
                : []
        ),
        ...(["Targeting", "Search Term", "Products"].includes(rule.gridName) ?
            [
                {
                    $lookup: {
                        from: AD_TYPE_COLLECTIONS?.[adType]?.["adGroup"],
                        let: { agId: "$_id.adGroupId", pId: "$_id.profileId", end: lastDate },
                        pipeline: [
                            { $match: { $expr: { $and: [{ $eq: ["$configId", ruleConfigId] }, { $eq: ["$adGroupId", "$$agId"] }, { $eq: ["$profileId", "$$pId"] }, { $lte: ["$reportDate", "$$end"] }] } } },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            { $project: { _id: 0, adGroupId: 1, name: 1, status: 1 } },
                        ],
                        as: "adGroup",
                    },
                },
                { $unwind: { path: "$adGroup", preserveNullAndEmptyArrays: true } },
                { $match: { "adGroup.status": "ENABLED" } }
            ]
            : []
        ),

        // =========================
        // 6B. PRODUCT AD STATUS CHECK
        // Products only
        // =========================
        ...(rule.gridName === "Products"
            ? [
                {
                    $lookup: {
                        from: AD_TYPE_COLLECTIONS?.[adType]?.["productAds"],
                        let: {
                            cId: { $ifNull: ["$campaignId", "$_id.campaignId"] },
                            agId: { $ifNull: ["$adGroupId", "$_id.adGroupId"] },
                            pId: { $ifNull: ["$profileId", "$_id.profileId"] },
                            aId: { $ifNull: ["$adId", "$_id.adId"] },
                            currDate: currentDate,
                        },
                        pipeline: [
                            {
                                $match: {
                                    $expr: {
                                        $and: [
                                            { $eq: ["$configId", ruleConfigId] },
                                            { $eq: ["$profileId", "$$pId"] },
                                            { $eq: ["$campaignId", "$$cId"] },
                                            { $eq: ["$adGroupId", "$$agId"] },
                                            { $eq: ["$adId", "$$aId"] },
                                            { $lte: ["$reportDate", "$$currDate"] },
                                        ],
                                    },
                                },
                            },
                            { $sort: { reportDate: -1 } },
                            { $limit: 1 },
                            { $project: { _id: 0, adId: 1, status: 1, asins: 1, sku: 1, name: 1 } },
                        ],
                        as: "productAdData",
                    },
                },
                {
                    $set: {
                        productStatus: {
                            $toUpper: {
                                $ifNull: [{ $arrayElemAt: ["$productAdData.status", 0] }, { $ifNull: ["$status", "ENABLED"] }],
                            },
                        },
                        status: {
                            $toUpper: {
                                $ifNull: [{ $arrayElemAt: ["$productAdData.status", 0] }, { $ifNull: ["$status", "ENABLED"] }],
                            },
                        },
                        asins: { $ifNull: [{ $arrayElemAt: ["$productAdData.asins", 0] }, "$asins"] },
                        sku: { $ifNull: [{ $arrayElemAt: ["$productAdData.sku", 0] }, "$sku"] },
                        productName: { $ifNull: [{ $arrayElemAt: ["$productAdData.name", 0] }, "$productName"] },
                    },
                },
                {
                    $match: { productStatus: { $ne: "ARCHIVED" } },
                },
                ...(!options?.isCountOnly
                    ? [
                        {
                            $lookup: {
                                from: "products",
                                let: { asinVal: "$asins", skuVal: "$sku", pId: { $ifNull: ["$profileId", "$_id.profileId"] } },
                                pipeline: [
                                    {
                                        $match: {
                                            $expr: {
                                                $and: [
                                                    { $eq: ["$configId", ruleConfigId] },
                                                    { $eq: ["$profileId", "$$pId"] },
                                                    {
                                                        $or: [
                                                            { $and: [{ $ne: ["$$asinVal", null] }, { $ne: ["$$asinVal", ""] }, { $eq: ["$asin", "$$asinVal"] }] },
                                                            { $and: [{ $ne: ["$$skuVal", null] }, { $ne: ["$$skuVal", ""] }, { $eq: ["$sku", "$$skuVal"] }] },
                                                        ],
                                                    },
                                                ],
                                            },
                                        },
                                    },
                                    { $sort: { reportDate: -1 } },
                                    { $limit: 1 },
                                    { $project: { _id: 0, title: 1 } },
                                ],
                                as: "productCatalog",
                            },
                        },
                        {
                            $lookup: {
                                from: "productlistings",
                                let: { asinVal: "$asins", skuVal: "$sku", pId: { $ifNull: ["$profileId", "$_id.profileId"] } },
                                pipeline: [
                                    {
                                        $match: {
                                            $expr: {
                                                $and: [
                                                    { $eq: ["$configId", ruleConfigId] },
                                                    { $eq: ["$profileId", "$$pId"] },
                                                    {
                                                        $or: [
                                                            { $and: [{ $ne: ["$$asinVal", null] }, { $ne: ["$$asinVal", ""] }, { $eq: ["$asin", "$$asinVal"] }] },
                                                            { $and: [{ $ne: ["$$skuVal", null] }, { $ne: ["$$skuVal", ""] }, { $eq: ["$sku", "$$skuVal"] }] },
                                                        ],
                                                    },
                                                ],
                                            },
                                        },
                                    },
                                    { $sort: { reportDate: -1 } },
                                    { $limit: 1 },
                                    { $project: { _id: 0, itemName: 1 } },
                                ],
                                as: "productListing",
                            },
                        },
                        {
                            $set: {
                                productName: {
                                    $ifNull: [
                                        { $arrayElemAt: ["$productCatalog.title", 0] },
                                        {
                                            $ifNull: [
                                                { $arrayElemAt: ["$productListing.itemName", 0] },
                                                { $ifNull: ["$productName", "$asins"] },
                                            ],
                                        },
                                    ],
                                },
                            },
                        },
                    ]
                    : []),
            ]
            : []
        ),

        // =========================
        // 7. TARGETING STATUS CHECK
        // Targeting only
        // =========================

        ...(rule.gridName === "Targeting"
            ? [
                {
                    $lookup: {
                        from: AD_TYPE_COLLECTIONS?.[adType]?.["targeting"],

                        let: {
                            campaignId: { $ifNull: ["$campaignId", "$_id.campaignId"] },
                            adGroupId: { $ifNull: ["$adGroupId", "$_id.adGroupId"] },
                            profileId: { $ifNull: ["$profileId", "$_id.profileId"] },
                            targetId: { $ifNull: ["$targetId", "$_id.targetId"] },
                            targeting: "$targeting",
                            matchType: "$matchType",
                            currDate: currentDate
                        },

                        pipeline: [
                            {
                                $match: {
                                    $expr: {
                                        $and: [
                                            {
                                                $eq: [
                                                    "$campaignId",
                                                    "$campaignId"
                                                ]
                                            },
                                            {
                                                $eq: [
                                                    "$adGroupId",
                                                    "$adGroupId"
                                                ]
                                            },
                                            {
                                                $eq: [
                                                    "$profileId",
                                                    "$profileId"
                                                ]
                                            },
                                            ...(isOobRule ? [] : [
                                                {
                                                    $lte: [
                                                        "$reportDate",
                                                        "$currDate"
                                                    ]
                                                }
                                            ]),
                                            {
                                                $cond: [
                                                    { $ne: [{ $ifNull: ["$$targetId", null] }, null] },
                                                    { $eq: ["$targetId", "$$targetId"] },
                                                    {
                                                        $and: [
                                                            { $eq: ["$targeting", "$$targeting"] },
                                                            { $eq: ["$matchType", "$$matchType"] }
                                                        ]
                                                    }
                                                ]
                                            },
                                            {
                                                $eq: [
                                                    "$status",
                                                    "ENABLED"
                                                ]
                                            }
                                        ]
                                    }
                                }
                            },

                            {
                                $sort: {
                                    reportDate: -1
                                }
                            },

                            {
                                $limit: 1
                            },

                            {
                                $project: {
                                    _id: 0,
                                    targetId: 1,
                                    status: 1,
                                    targeting: 1,
                                    keywordType: 1,
                                    matchType: 1,
                                    keywordBid: 1
                                }
                            }
                        ],

                        as: "targetingData"
                    }
                },

                // Targeting must exist and be ENABLED
                {
                    $match: {
                        "targetingData.0": {
                            $exists: true
                        },
                        "targetingData.0.status": "ENABLED"
                    }
                },

                // Take targetId/status/etc from targeting collection
                {
                    $set: {
                        targetId: {
                            $arrayElemAt: [
                                "$targetingData.targetId",
                                0
                            ]
                        },
                        status: {
                            $arrayElemAt: [
                                "$targetingData.status",
                                0
                            ]
                        },
                        targeting: {
                            $ifNull: [
                                { $arrayElemAt: ["$targetingData.targeting", 0] },
                                "$targeting"
                            ]
                        },
                        keywordStatus: {
                            $arrayElemAt: [
                                "$targetingData.status",
                                0
                            ]
                        },
                        keywordType: {
                            $arrayElemAt: [
                                "$targetingData.keywordType",
                                0
                            ]
                        },
                        matchType: {
                            $arrayElemAt: [
                                "$targetingData.matchType",
                                0
                            ]
                        },
                        targetingBid: {
                            $arrayElemAt: [
                                "$targetingData.keywordBid",
                                0
                            ]
                        }
                    }
                }
            ]
            : []
        ),

        // =========================
        // 8. SEARCH TERM
        // CHECK IF ALREADY TARGETING
        // =========================
        ...(
            rule.gridName === "Search Term"
                ? [
                    {
                        $lookup: {
                            from: AD_TYPE_COLLECTIONS?.[adType]?.["targeting"],
                            let: { cId: "$_id.campaignId", agId: "$_id.adGroupId", pId: "$_id.profileId", st: "$searchTerm" },
                            pipeline: [
                                { $match: { $expr: { $and: [{ $eq: ["$campaignId", "$$cId"] }, { $eq: ["$adGroupId", "$$agId"] }, { $eq: ["$profileId", "$$pId"] }, { $lte: ["$reportDate", lastDate] }, { $eq: ["$targeting", "$$st"] }, { $eq: ["$status", "ENABLED"] }] } } },
                                // The snapshot only checks for existence, so it can stop at the first match.
                                ...(options.searchTermSnapshot ? [] : [{ $sort: { reportDate: -1, updatedAt: -1 } }]),
                                { $limit: 1 },
                                { $project: { _id: 0, targetId: 1 } },
                            ],
                            as: "existsInTargeting",
                        },
                    },

                    // Search term must NOT already
                    // exist as enabled targeting
                    { $match: { existsInTargeting: { $size: 0 } } },

                    {
                        $lookup: {
                            from: "recommandationcampaignbyrules",
                            let: { cId: "$_id.campaignId", agId: "$_id.adGroupId", st: "$searchTerm" },
                            pipeline: [
                                {
                                    $match: {
                                        $expr: {
                                            $and: [
                                                { $eq: ["$profileId", ruleProfileId] },
                                                { $eq: ["$campaignId", "$$cId"] },
                                                { $eq: ["$adGroupId", "$$agId"] },
                                                { $eq: ["$searchTerm", "$$st"] },
                                                { $ne: ["$isReverted", true] },
                                                { $ne: ["$isDeleted", true] }
                                            ]
                                        }
                                    }
                                },
                                { $limit: 1 },
                                { $project: { _id: 1 } }
                            ],
                            as: "alreadyAppliedByRule",
                        }
                    },
                    { $match: { alreadyAppliedByRule: { $size: 0 } } },
                ]
                : []
        ),

        // =========================
        // 9. EXISTING RECOMMENDATION
        // =========================

        ...(options?.hasExistingNotNew === false
            ? []
            : [
                {
                    $lookup: {
                        from: "recommandationstatuses",

                        let: {
                            campaignId: { $ifNull: ["$campaignId", "$_id.campaignId"] },
                            adGroupId: { $ifNull: ["$adGroupId", "$_id.adGroupId"] },
                            targetId: { $ifNull: ["$targetId", "$_id.targetId"] },
                            keywordId: { $ifNull: ["$keywordId", "$_id.keywordId"] },
                            adId: { $ifNull: ["$adId", "$_id.adId"] },
                            placement: { $ifNull: ["$placement", "$_id.placement"] },
                            searchTerm: { $ifNull: ["$searchTerm", "$_id.searchTerm"] },
                            profileId: { $ifNull: ["$profileId", "$_id.profileId"] },
                        },

                        pipeline: [
                            {
                                $match: {
                                    $expr: {
                                        $and: [
                                            { $eq: ["$configId", ruleConfigId] },
                                            { $eq: ["$profileId", "$$profileId"] },
                                            { $eq: ["$ruleId", ruleId] },
                                            { $eq: ["$campaignId", "$$campaignId"] },
                                            ...(rule.gridName === "Campaign" ? [] : [
                                                { $eq: ["$adGroupId", "$$adGroupId"] }
                                            ]),
                                            ...(rule.gridName === "Targeting" ? [
                                                { $eq: ["$targetId", "$$targetId"] }
                                            ] : []),
                                            ...(rule.gridName === "Search Term" ? [
                                                { $eq: ["$keywordId", "$$keywordId"] },
                                                { $eq: ["$searchTerm", "$$searchTerm"] }
                                            ] : []),
                                            ...(rule.gridName === "Placement" ? [
                                                { $eq: ["$placement", "$$placement"] }
                                            ] : []),
                                            ...(rule.gridName === "Products" ? [
                                                { $eq: ["$adId", "$$adId"] }
                                            ] : []),
                                            { $gte: ["$reportDate", fromDate] },
                                            { $lte: ["$reportDate", lastDate] },
                                            { $eq: ["$isNew", false] },
                                        ]
                                    }
                                }
                            },
                            { $limit: 1 },
                            { $project: { _id: 1, isNew: 1 } }
                        ],

                        as: "existingRecommendation",
                    },
                }
            ]
        ),

        // =========================
        // 10. FINAL RESPONSE
        // =========================

        ...(options?.isCountOnly
            ? []
            : [
                {
                    $project: {

                        profileId: 1,
                        campaignId: 1,
                        adGroupId: 1,
                        targetId: 1,
                        keywordId: 1,
                        adId: 1,
                        asins: 1,
                        sku: 1,
                        productName: 1,
                        productStatus: 1,
                        placement: 1,
                        targeting: 1,
                        keywordType: 1,
                        matchType: 1,
                        searchTerm: 1,

                        impressions: 1,
                        clicks: 1,
                        orders: 1,
                        spend: 1,
                        sales: 1,
                        budget: { $ifNull: ["$latestStatus.budget", { $ifNull: ["$campaign.budget", "$budget"] }] },
                        placementBid: 1,
                        targetingBid: 1,
                        keywordStatus: 1,
                        status: (isOobRule && (rule.gridName === "Campaign" || rule.gridName === "Placement" || rule.gridName === "Targeting")) ? {
                            $cond: [
                                outOfBudgetCondition,
                                "OUT_OF_BUDGET",
                                { $ifNull: ["$latestStatus.status", "$status"] }
                            ]
                        } : "$status",

                        campaignName: { $ifNull: ["$latestStatus.name", { $ifNull: ["$campaign.name", ""] }] },
                        campaignStatus: isOobRule ? {
                            $cond: [
                                outOfBudgetCondition,
                                "OUT_OF_BUDGET",
                                { $ifNull: ["$latestStatus.status", { $ifNull: ["$campaign.status", ""] }] }
                            ]
                        } : { $ifNull: ["$campaign.status", "$latestStatus.status"] },
                        isOutOfBudget: isOobRule ? {
                            $cond: [
                                outOfBudgetCondition,
                                true,
                                false
                            ]
                        } : { $literal: false },

                        adGroupName: "$adGroup.name",
                        adGroupStatus: "$adGroup.status",

                        acos: 1,
                        roas: 1,
                        cpc: 1,
                        ctr: 1,
                        cvr: 1,

                        // New recommendation
                        isNew: options?.hasExistingNotNew === false ? { $literal: true } : { $eq: [{ $size: "$existingRecommendation" }, 0] },
                    }
                }
            ]
        )
    ];

    return commonPipeline;
};

// Page-level performance dates override rule presets without changing the rule.
// Treat a partial or malformed range as an error rather than silently falling back.
const getRecommendationDateOverride = (input = {}) => {
    const { fromDate, toDate } = input;
    if (fromDate === undefined && toDate === undefined) return null;
    const validDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        moment(value, "YYYY-MM-DD", true).isValid();
    if (!validDate(fromDate) || !validDate(toDate) || fromDate > toDate) {
        const error = new Error("fromDate and toDate must be valid YYYY-MM-DD dates, with fromDate on or before toDate.");
        error.code = "INVALID_RECOMMENDATION_DATE_RANGE";
        throw error;
    }
    return { fromDate, toDate };
};

async function* streamRecommendationRows(aggregate, batchSize = 500) {
    const cursor = aggregate.cursor({ batchSize });
    try {
        yield* cursor;
    } finally {
        await cursor.close();
    }
}

const computeRecommendationCounts = async ({ configId, profileId, adType, models, dateRange }) => {
    const configObjectId = configId && mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId;
    const numProfileId = Number(profileId) || profileId;
    const { adTypeCampaignSchema, adTypeAdGroupSchema, adTypePlacementSchema, adTypeTargetingSchema, adTypeSearchTermSchema, adTypeProductAdsSchema } = models;
    const rules = await recommendationRuleSchema.find({ configId: configObjectId, profileId: numProfileId, isActive: true, isDeleted: { $ne: true } }).lean();

    if (!rules.length) {
        return [];
    }

    // Current eligibility is identical for rules ending on the same date. Read it
    // once instead of running three correlated lookups for every matching target.
    const targetingEligibility = new Map();
    const identity = (...parts) => JSON.stringify(parts);

    const findLatestActiveDate = async (schema, baseFilter, date) => {
        if (!schema) return null;
        if (date) {
            let q = schema.find({ ...baseFilter, reportDate: { $lte: date } }, { reportDate: 1 });
            if (typeof q.sort === "function") q = q.sort({ reportDate: -1 });
            if (typeof q.limit === "function") q = q.limit(1);
            const rows = await q.lean();
            if (rows?.[0]?.reportDate) return rows[0].reportDate;
        }
        let qAny = schema.find(baseFilter, { reportDate: 1 });
        if (typeof qAny.sort === "function") qAny = qAny.sort({ reportDate: -1 });
        if (typeof qAny.limit === "function") qAny = qAny.limit(1);
        const anyRows = await qAny.lean();
        return anyRows?.[0]?.reportDate;
    };

    const getTargetingEligibility = (date) => {
        if (!targetingEligibility.has(date)) {
            targetingEligibility.set(date, (async () => {
                const scope = { configId, profileId, reportDate: date };
                const [campaigns, adGroups, targets] = await Promise.all([
                    adTypeCampaignSchema.find(scope, { campaignId: 1, status: 1 }).lean(),
                    adTypeAdGroupSchema.find(scope, { adGroupId: 1, status: 1 }).lean(),
                    adTypeTargetingSchema.find({ ...scope, status: "ENABLED" }, {
                        campaignId: 1, adGroupId: 1, targetId: 1, targeting: 1, matchType: 1
                    }).lean(),
                ]);
                // The detail pipeline takes the first current campaign/ad group.
                const firstStatus = (rows, field) => {
                    const result = new Map();
                    for (const row of rows) {
                        if (row.status && !result.has(row[field])) result.set(row[field], row.status);
                    }
                    return result;
                };

                const campStatusMap = firstStatus(campaigns, "campaignId");
                const agStatusMap = firstStatus(adGroups, "adGroupId");

                if (campStatusMap.size < campaigns.length || campaigns.length === 0) {
                    const latestDate = await findLatestActiveDate(adTypeCampaignSchema, { configId, profileId, status: { $exists: true, $ne: null } }, date);
                    if (latestDate) {
                        const fallbackCamps = await adTypeCampaignSchema.find(
                            { configId, profileId, reportDate: latestDate, status: { $exists: true, $ne: null } },
                            { campaignId: 1, status: 1 }
                        ).lean();
                        for (const row of (fallbackCamps || [])) {
                            if (!campStatusMap.has(row.campaignId)) campStatusMap.set(row.campaignId, row.status);
                        }
                    }
                }

                if (agStatusMap.size < adGroups.length || adGroups.length === 0) {
                    const latestDate = await findLatestActiveDate(adTypeAdGroupSchema, { configId, profileId, status: { $exists: true, $ne: null } }, date);
                    if (latestDate) {
                        const fallbackAgs = await adTypeAdGroupSchema.find(
                            { configId, profileId, reportDate: latestDate, status: { $exists: true, $ne: null } },
                            { adGroupId: 1, status: 1 }
                        ).lean();
                        for (const row of (fallbackAgs || [])) {
                            if (!agStatusMap.has(row.adGroupId)) agStatusMap.set(row.adGroupId, row.status);
                        }
                    }
                }
                let effectiveTargets = targets;
                if (effectiveTargets.length === 0 && adTypeTargetingSchema) {
                    const latestDate = await findLatestActiveDate(adTypeTargetingSchema, { configId, profileId, status: "ENABLED" }, date);
                    if (latestDate) {
                        effectiveTargets = await adTypeTargetingSchema.find(
                            { configId, profileId, reportDate: latestDate, status: "ENABLED" },
                            { campaignId: 1, adGroupId: 1, targetId: 1, targeting: 1, matchType: 1 }
                        ).lean() || [];
                    }
                }

                const pendingCampFetches = new Map();
                const pendingAgFetches = new Map();

                const resolveCampStatuses = async (campIds) => {
                    const needed = (campIds || []).filter(id => id != null && !campStatusMap.has(id));
                    if (needed.length === 0 || !adTypeCampaignSchema) return;
                    const toFetch = needed.filter(id => !pendingCampFetches.has(id));
                    if (toFetch.length > 0) {
                        const fetchPromise = (async () => {
                            const rows = await adTypeCampaignSchema.find(
                                { configId, profileId, campaignId: { $in: toFetch }, status: { $exists: true, $ne: null } },
                                { campaignId: 1, status: 1, reportDate: 1 }
                            ).sort({ reportDate: -1 }).lean();
                            for (const row of (rows || [])) {
                                if (!campStatusMap.has(row.campaignId)) {
                                    campStatusMap.set(row.campaignId, row.status);
                                }
                            }
                            for (const id of toFetch) {
                                if (!campStatusMap.has(id)) campStatusMap.set(id, null);
                            }
                        })();
                        for (const id of toFetch) pendingCampFetches.set(id, fetchPromise);
                    }
                    await Promise.all(needed.map(id => pendingCampFetches.get(id)));
                };

                const resolveAgStatuses = async (agIds) => {
                    const needed = (agIds || []).filter(id => id != null && !agStatusMap.has(id));
                    if (needed.length === 0 || !adTypeAdGroupSchema) return;
                    const toFetch = needed.filter(id => !pendingAgFetches.has(id));
                    if (toFetch.length > 0) {
                        const fetchPromise = (async () => {
                            const rows = await adTypeAdGroupSchema.find(
                                { configId, profileId, adGroupId: { $in: toFetch }, status: { $exists: true, $ne: null } },
                                { adGroupId: 1, status: 1, reportDate: 1 }
                            ).sort({ reportDate: -1 }).lean();
                            for (const row of (rows || [])) {
                                if (!agStatusMap.has(row.adGroupId)) {
                                    agStatusMap.set(row.adGroupId, row.status);
                                }
                            }
                            for (const id of toFetch) {
                                if (!agStatusMap.has(id)) agStatusMap.set(id, null);
                            }
                        })();
                        for (const id of toFetch) pendingAgFetches.set(id, fetchPromise);
                    }
                    await Promise.all(needed.map(id => pendingAgFetches.get(id)));
                };

                return {
                    campaigns: campStatusMap,
                    adGroups: agStatusMap,
                    targets: new Set(effectiveTargets.map(t => identity(t.campaignId, t.adGroupId, t.targetId))),
                    fallbackTargets: new Set(effectiveTargets.map(t => identity(t.campaignId, t.adGroupId, t.targeting, t.matchType))),
                    resolveCampStatuses,
                    resolveAgStatuses,
                };
            })());
        }
        return targetingEligibility.get(date);
    };

    const hasSearchTerm = adType !== "SD" && rules.some(r => r.gridName === "Search Term");
    let enabledCampIds = null;
    let enabledAgIds = null;
    let enabledTgtSet = null;
    const appliedNegAdGroupSet = new Set();
    const appliedNegCampSet = new Set();
    const appliedRuleSet = new Set();
    const appliedTgtSet = new Set();

    if (hasSearchTerm && adTypeSearchTermSchema) {
        try {
            const sampleRule = rules.find(r => r.gridName === "Search Term");
            const today = dateRange?.toDate || moment.tz(sampleRule?.timezone || "America/Los_Angeles").format("YYYY-MM-DD");
            let [enabledCampaigns, enabledAdGroups, enabledTargetings, appliedRecords, appliedHistory] = await Promise.all([
                adTypeCampaignSchema ? adTypeCampaignSchema.find({ configId: configObjectId, profileId: numProfileId, reportDate: today, status: 'ENABLED' }, { campaignId: 1 }).lean() : [],
                adTypeAdGroupSchema ? adTypeAdGroupSchema.find({ configId: configObjectId, profileId: numProfileId, reportDate: today, status: 'ENABLED' }, { adGroupId: 1 }).lean() : [],
                adTypeTargetingSchema ? adTypeTargetingSchema.find({ configId: configObjectId, profileId: numProfileId, reportDate: today, status: 'ENABLED' }, { adGroupId: 1, targeting: 1 }).lean() : [],
                recommandationCampaignByRuleSchema.find({
                    configId: configObjectId,
                    profileId: numProfileId,
                    $or: [
                        { ruleSchema: "SearchTerm" },
                        { searchTerm: { $exists: true, $ne: null } }
                    ],
                    isReverted: { $ne: true },
                    isDeleted: { $ne: true }
                }, { campaignId: 1, adGroupId: 1, searchTerm: 1, changed: 1, ruleId: 1 }).lean(),
                campaignChangeHistorySchema.find({
                    configId: configObjectId,
                    profileId: numProfileId,
                    changeType: { $in: ["Add Negative Target", "Add Target"] }
                }, { changeLevel: 1, targeting: 1, changeType: 1, newValue: 1 }).lean()
            ]);

            let effectiveCampaigns = enabledCampaigns;
            if (effectiveCampaigns.length === 0 && adTypeCampaignSchema) {
                const latestDate = await findLatestActiveDate(adTypeCampaignSchema, { configId: configObjectId, profileId: numProfileId, status: "ENABLED" }, today);
                if (latestDate) {
                    effectiveCampaigns = await adTypeCampaignSchema.find({ configId: configObjectId, profileId: numProfileId, reportDate: latestDate, status: "ENABLED" }, { campaignId: 1 }).lean();
                }
            }
            enabledCampIds = Array.from(new Set((effectiveCampaigns || []).map(c => c.campaignId)));

            let effectiveAdGroups = enabledAdGroups;
            if (effectiveAdGroups.length === 0 && adTypeAdGroupSchema) {
                const latestDate = await findLatestActiveDate(adTypeAdGroupSchema, { configId: configObjectId, profileId: numProfileId, status: "ENABLED" }, today);
                if (latestDate) {
                    effectiveAdGroups = await adTypeAdGroupSchema.find({ configId: configObjectId, profileId: numProfileId, reportDate: latestDate, status: "ENABLED" }, { adGroupId: 1 }).lean();
                }
            }
            enabledAgIds = Array.from(new Set((effectiveAdGroups || []).map(a => a.adGroupId)));

            let effectiveTargetings = enabledTargetings;
            if (effectiveTargetings.length === 0 && adTypeTargetingSchema) {
                const latestDate = await findLatestActiveDate(adTypeTargetingSchema, { configId: configObjectId, profileId: numProfileId, status: "ENABLED" }, today);
                if (latestDate) {
                    effectiveTargetings = await adTypeTargetingSchema.find({ configId: configObjectId, profileId: numProfileId, reportDate: latestDate, status: "ENABLED" }, { adGroupId: 1, targeting: 1 }).lean();
                }
            }
            enabledTgtSet = new Set((effectiveTargetings || []).map(t => `${t.adGroupId}:::${(t.targeting || '').toLowerCase().trim()}`));

            for (const rec of (appliedRecords || [])) {
                const term = (rec.searchTerm || "").toLowerCase().trim();
                if (!term) continue;
                const cId = rec.campaignId != null ? String(rec.campaignId) : "";
                const agId = rec.adGroupId != null ? String(rec.adGroupId) : "";
                const rId = rec.ruleId != null ? String(rec.ruleId) : "";

                if (rId) {
                    if (cId && agId) appliedRuleSet.add(`${rId}_${cId}_${agId}_${term}`);
                    if (cId) appliedRuleSet.add(`${rId}_${cId}_${term}`);
                }

                const changedVal = String(rec.changed || "").toLowerCase();
                const isNeg = changedVal.includes("negative") || rec.changed === "AddAsNegativeTargeting";
                const isTgt = changedVal.includes("targeting") || rec.changed === "AddAsTargeting";

                if (isNeg) {
                    if (cId && agId) appliedNegAdGroupSet.add(`${cId}_${agId}_${term}`);
                    if (cId) appliedNegCampSet.add(`${cId}_${term}`);
                }
                if (isTgt) {
                    if (cId && agId) appliedTgtSet.add(`${cId}_${agId}_${term}`);
                    if (cId) appliedTgtSet.add(`${cId}_${term}`);
                }
            }

            for (const hist of (appliedHistory || [])) {
                const term = (hist.targeting || "").toLowerCase().trim();
                if (!term) continue;
                const level = hist.changeLevel != null ? String(hist.changeLevel) : "";
                const isNeg = hist.changeType === "Add Negative Target" || (hist.newValue && /negative/i.test(hist.newValue));
                if (isNeg && level) {
                    appliedNegCampSet.add(`${level}_${term}`);
                }
                if (hist.changeType === "Add Target" && level) {
                    appliedTgtSet.add(`${level}_${term}`);
                }
            }
        } catch (e) {
            // graceful fallback if error fetching pre-cached sets
        }
    }

    const getCountWindow = rule => {
        const match = { configId: rule.configId, profileId: rule.profileId };
        let { fromDate, toDate } = dateRange || getRuleDate(rule?.timezone, rule?.reportDate);
        if (dateRange || rule?.reportDate !== "LIFETIME") match.reportDate = { $gte: fromDate, $lte: toDate };
        else toDate = moment.tz(rule?.timezone).format("YYYY-MM-DD");
        return { match, fromDate, toDate };
    };
    const candidateFields = { _id: 1, campaignId: 1, adGroupId: 1, targetId: 1, targeting: 1, matchType: 1 };
    const targetingCountGroups = new Map();
    const targetingCountWindows = new Map();
    if (adTypeTargetingSchema) {
        for (const rule of rules) {
            if (rule.gridName !== "Targeting" || hasOutOfBudgetCondition(rule)) continue;
            let window;
            try {
                window = getCountWindow(rule);
            } catch {
                // Keep invalid individual rule windows on the per-rule error path.
                continue;
            }
            targetingCountWindows.set(rule, window);
            const { match, toDate } = window;
            const pipeline = exports.recommendationPipeline(match, toDate, rule, adType, {
                hasExistingNotNew: false, isCountOnly: true,
            });
            const stages = pipeline.slice(0, pipeline.findIndex(stage => stage.$lookup));
            const filter = stages.at(-1)?.$match;
            const prefix = filter ? stages.slice(0, -1) : stages;
            const scope = JSON.stringify(prefix);
            const entries = targetingCountGroups.get(scope) || [];
            entries.push({ rule, prefix, filter });
            targetingCountGroups.set(scope, entries);
        }
    }
    const targetingBatchForRule = new Map();
    for (const entries of targetingCountGroups.values()) {
        for (let offset = 0; offset < entries.length; offset += 10) {
            const batch = entries.slice(offset, offset + 10);
            if (batch.length < 2) continue;
            // Bound the BSON result; a rule that reaches the sentinel runs its
            // original query to keep its full candidate set.
            const maxCandidates = 300;
            let result;
            const loadBatch = () => {
                result ||= (async () => {
                    const facet = Object.fromEntries(batch.map(({ filter }, index) => [`rule${index}`, [
                        ...(filter ? [{ $match: filter }] : []),
                        { $project: candidateFields },
                        { $limit: maxCandidates + 1 },
                    ]]));
                    try {
                        const [rows] = await adTypeTargetingSchema.aggregate([
                            ...batch[0].prefix, { $facet: facet },
                        ]).allowDiskUse(true);
                        return rows;
                    } catch {
                        // A failed batch must not suppress otherwise valid rules.
                        // The standalone query reports any per-rule error.
                        return undefined;
                    }
                })();
                return result;
            };
            batch.forEach(({ rule }, index) => targetingBatchForRule.set(rule, async () => {
                const rows = (await loadBatch())?.[`rule${index}`];
                return rows && rows.length <= maxCandidates ? rows : undefined;
            }));
        }
    }

    const countRule = pLimit(2);
    const computedRules = await Promise.all(
        rules.map(rule => countRule(async () => {
            try {
                let model = null;

                if (rule.gridName === "Campaign") model = adTypeCampaignSchema;
                if (rule.gridName === "Placement") model = adTypePlacementSchema;
                if (rule.gridName === "Targeting") model = adTypeTargetingSchema;
                if (rule.gridName === "Search Term") model = adType === "SD" ? null : adTypeSearchTermSchema;
                if (rule.gridName === "Products") model = adTypeProductAdsSchema;

                if (!model) return null;

                const { match: matchQuery, fromDate, toDate } = targetingCountWindows.get(rule) || getCountWindow(rule);

                const notNewRecords = await recommandationStatusSchema.find({
                    configId: rule.configId,
                    profileId: rule.profileId,
                    ruleId: rule._id,
                    isNew: false,
                    reportDate: { $gte: fromDate, $lte: toDate }
                }, { campaignId: 1, adGroupId: 1, keywordId: 1, targetId: 1, placement: 1, searchTerm: 1 }).lean();

                const hasNotNew = notNewRecords.length > 0;

                if (rule.gridName === "Targeting") {
                    const isOobRule = hasOutOfBudgetCondition(rule);
                    if (isOobRule) {
                        const targetingDetails = await getTargetingRecommendationDetails({
                            query: matchQuery,
                            fromDate,
                            toDate,
                            rule,
                            adType,
                            models: {
                                adTypeCampaignSchema,
                                adTypeAdGroupSchema,
                                adTypeTargetingSchema: model,
                            }
                        });
                        const count = targetingDetails.length;
                        const newCount = targetingDetails.filter(item => item.isNew).length;
                        return { rule, fromDate, toDate, count, newCount };
                    }

                    const loadCandidates = async () => {
                        const batched = await targetingBatchForRule.get(rule)?.();
                        if (batched !== undefined) return batched;
                        const pipeline = exports.recommendationPipeline(matchQuery, toDate, rule, adType, {
                            hasExistingNotNew: false, isCountOnly: true,
                        });
                        return model.aggregate([
                            ...pipeline.slice(0, pipeline.findIndex(stage => stage.$lookup)),
                            { $project: candidateFields },
                        ]).allowDiskUse(true);
                    };
                    const [candidates, eligibility] = await Promise.all([
                        loadCandidates(),
                        getTargetingEligibility(toDate),
                    ]);
                    const notNew = new Set(notNewRecords.map(r => identity(r.campaignId, r.adGroupId, r.targetId)));

                    if (candidates.length === 0) {
                        return { rule, fromDate, toDate, count: 0, newCount: 0 };
                    }

                    const missingCampIds = Array.from(new Set(
                        candidates.map(c => (c?._id?.campaignId ?? c?.campaignId)).filter(cId => cId != null && !eligibility.campaigns.has(cId))
                    ));
                    if (missingCampIds.length > 0) {
                        if (typeof eligibility.resolveCampStatuses === "function") {
                            await eligibility.resolveCampStatuses(missingCampIds);
                        } else if (adTypeCampaignSchema) {
                            const fallbackCamps = await adTypeCampaignSchema.find(
                                { configId: rule.configId, profileId: rule.profileId, campaignId: { $in: missingCampIds }, status: { $exists: true, $ne: null } },
                                { campaignId: 1, status: 1, reportDate: 1 }
                            ).sort({ reportDate: -1 }).lean();
                            for (const row of (fallbackCamps || [])) {
                                if (!eligibility.campaigns.has(row.campaignId)) {
                                    eligibility.campaigns.set(row.campaignId, row.status);
                                }
                            }
                        }
                    }

                    const missingAgIds = Array.from(new Set(
                        candidates.map(c => (c?._id?.adGroupId ?? c?.adGroupId)).filter(agId => agId != null && !eligibility.adGroups.has(agId))
                    ));
                    if (missingAgIds.length > 0) {
                        if (typeof eligibility.resolveAgStatuses === "function") {
                            await eligibility.resolveAgStatuses(missingAgIds);
                        } else if (adTypeAdGroupSchema) {
                            const fallbackAgs = await adTypeAdGroupSchema.find(
                                { configId: rule.configId, profileId: rule.profileId, adGroupId: { $in: missingAgIds }, status: { $exists: true, $ne: null } },
                                { adGroupId: 1, status: 1, reportDate: 1 }
                            ).sort({ reportDate: -1 }).lean();
                            for (const row of (fallbackAgs || [])) {
                                if (!eligibility.adGroups.has(row.adGroupId)) {
                                    eligibility.adGroups.set(row.adGroupId, row.status);
                                }
                            }
                        }
                    }

                    const missingTargets = candidates.filter(item => {
                        const id = item?._id || item || {};
                        return !((id.targetId != null && eligibility.targets.has(identity(id.campaignId, id.adGroupId, id.targetId)))
                            || eligibility.fallbackTargets.has(identity(id.campaignId, id.adGroupId, item.targeting, item.matchType)));
                    });
                    if (missingTargets.length > 0 && adTypeTargetingSchema) {
                        const targetIds = Array.from(new Set(missingTargets.map(t => (t?._id?.targetId ?? t?.targetId)).filter(id => id != null)));
                        const campIdsForTgt = Array.from(new Set(missingTargets.map(t => (t?._id?.campaignId ?? t?.campaignId)).filter(id => id != null)));
                        const tgtFallbackFilter = {
                            configId: rule.configId,
                            profileId: rule.profileId,
                            status: "ENABLED",
                        };
                        if (targetIds.length > 0) {
                            tgtFallbackFilter.targetId = { $in: targetIds };
                        } else if (campIdsForTgt.length > 0) {
                            tgtFallbackFilter.campaignId = { $in: campIdsForTgt };
                        }
                        if (targetIds.length > 0 || campIdsForTgt.length > 0) {
                            // Counts use identity membership across historical
                            // enabled snapshots. Dates and duplicate copies
                            // carry no information for either membership key.
                            const fallbackTgts = await adTypeTargetingSchema.aggregate([
                                { $match: tgtFallbackFilter },
                                { $group: {
                                    _id: {
                                        campaignId: "$campaignId", adGroupId: "$adGroupId", targetId: "$targetId",
                                        targeting: "$targeting", matchType: "$matchType",
                                    },
                                } },
                                { $replaceWith: "$_id" },
                            ]).allowDiskUse(true);
                            for (const t of (fallbackTgts || [])) {
                                eligibility.targets.add(identity(t.campaignId, t.adGroupId, t.targetId));
                                eligibility.fallbackTargets.add(identity(t.campaignId, t.adGroupId, t.targeting, t.matchType));
                            }
                        }
                    }

                    let count = 0;
                    let newCount = 0;
                    for (const item of candidates) {
                        const id = item?._id || item || {};
                        const campId = item.campaignId || id.campaignId;
                        const agId = item.adGroupId || id.adGroupId;
                        const tgtId = item.targetId || id.targetId;
                        if (eligibility.campaigns.get(campId) !== "ENABLED" ||
                            eligibility.adGroups.get(agId) !== "ENABLED") continue;
                        const enabled = (tgtId != null && eligibility.targets.has(identity(campId, agId, tgtId)))
                            || eligibility.fallbackTargets.has(identity(campId, agId, item.targeting, item.matchType));
                        if (!enabled) continue;
                        count++;
                        if (!notNew.has(identity(campId, agId, tgtId))) newCount++;
                    }
                    return { rule, fromDate, toDate, count, newCount };
                }

                if (rule.gridName === "Search Term" && enabledCampIds && enabledAgIds && enabledTgtSet) {
                    const effectiveQuery = getEffectiveRuleQuery(rule);
                    const hasEffectiveQuery = effectiveQuery && Object.keys(effectiveQuery).length > 0;
                    const queryStr = JSON.stringify(effectiveQuery || {});
                    const needsDerived = queryStr.includes('"acos"') || queryStr.includes('"roas"') || queryStr.includes('"cpc"') || queryStr.includes('"ctr"') || queryStr.includes('"cvr"');

                    const groupFields = {};
                    if (hasEffectiveQuery) {
                        if (queryStr.includes('"spend"') || queryStr.includes('"acos"') || queryStr.includes('"roas"') || queryStr.includes('"cpc"')) {
                            groupFields.spend = { $sum: "$spend" };
                        }
                        if (queryStr.includes('"sales"') || queryStr.includes('"acos"') || queryStr.includes('"roas"')) {
                            groupFields.sales = { $sum: "$sales" };
                        }
                        if (queryStr.includes('"orders"') || queryStr.includes('"cvr"')) {
                            groupFields.orders = { $sum: "$orders" };
                        }
                        if (queryStr.includes('"clicks"') || queryStr.includes('"cpc"') || queryStr.includes('"ctr"') || queryStr.includes('"cvr"')) {
                            groupFields.clicks = { $sum: "$clicks" };
                        }
                        if (queryStr.includes('"impressions"') || queryStr.includes('"ctr"')) {
                            groupFields.impressions = { $sum: "$impressions" };
                        }
                    }

                    const enabledAgSet = new Set(enabledAgIds);
                    const p = [
                        {
                            $match: {
                                ...matchQuery,
                                campaignId: { $in: enabledCampIds },
                                ...(enabledAgSet.size > 0 && { adGroupId: { $in: enabledAgIds } })
                            }
                        },
                        {
                            $group: {
                                _id: {
                                    campaignId: "$campaignId",
                                    adGroupId: "$adGroupId",
                                    keywordId: "$keywordId",
                                    searchTerm: "$searchTerm",
                                },
                                ...groupFields,
                            }
                        }
                    ];

                    if (needsDerived) {
                        p.push({
                            $addFields: {
                                acos: { $cond: [{ $gt: ["$sales", 0] }, { $round: [{ $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 2] }, 0] },
                                roas: { $cond: [{ $gt: ["$spend", 0] }, { $round: [{ $divide: ["$sales", "$spend"] }, 2] }, 0] },
                                cpc: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $divide: ["$spend", "$clicks"] }, 2] }, 0] },
                                ctr: { $cond: [{ $gt: ["$impressions", 0] }, { $round: [{ $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100] }, 2] }, 0] },
                                cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] }, 2] }, 0] },
                            }
                        });
                    }

                    if (hasEffectiveQuery) {
                        p.push({ $match: effectiveQuery });
                    }

                    p.push({ $project: { _id: 1 } });

                    const notNewSet = new Set(notNewRecords.map(r => `${r.campaignId}_${r.adGroupId}_${r.keywordId}_${r.searchTerm}`));
                    const checkAppliedTargeting = appliedTgtSet.size > 0 && rule?.actions?.some(a => a?.actionName === "AddAsTargeting");
                    const checkApplied = appliedRuleSet.size > 0 || appliedNegAdGroupSet.size > 0 || appliedNegCampSet.size > 0 || checkAppliedTargeting;
                    const rId = String(rule._id || "");

                    let total = 0;
                    let newCount = 0;
                    // Consume each MongoDB batch synchronously to avoid awaiting a
                    // Mongoose cursor wrapper for every grouped search term.
                    const candidates = model.collection.aggregate(p, { allowDiskUse: true, batchSize: 1000 });
                    try {
                        for (let first = await candidates.next(); first !== null; first = await candidates.next()) {
                            for (const { _id: id } of [first, ...candidates.readBufferedDocuments()]) {
                                const term = (id.searchTerm || "").toLowerCase().trim();
                                if (enabledTgtSet.has(`${id.adGroupId}:::${term}`)) continue;

                                if (checkApplied) {
                                    const cId = String(id.campaignId || "");
                                    const agId = String(id.adGroupId || "");
                                    const fullKey = `${cId}_${agId}_${term}`;
                                    const campKey = `${cId}_${term}`;
                                    const agKey = `${agId}_${term}`;
                                    if (appliedRuleSet.has(`${rId}_${fullKey}`) || appliedRuleSet.has(`${rId}_${campKey}`)) continue;
                                    if (appliedNegAdGroupSet.has(fullKey) || appliedNegCampSet.has(campKey) || appliedNegCampSet.has(agKey)) continue;
                                    if (checkAppliedTargeting && (appliedTgtSet.has(fullKey) || appliedTgtSet.has(campKey) || appliedTgtSet.has(agKey))) continue;
                                }

                                total++;
                                if (notNewSet.size === 0 || !notNewSet.has(`${id.campaignId}_${id.adGroupId}_${id.keywordId}_${id.searchTerm}`)) {
                                    newCount++;
                                }
                            }
                        }
                    } finally {
                        await candidates.close();
                    }

                    return {
                        rule,
                        fromDate,
                        toDate,
                        count: total,
                        newCount,
                    };
                }

                if ((rule.gridName === "Placement" || rule.gridName === "Campaign") && hasOutOfBudgetCondition(rule)) {
                    const { oobCampIds } = await getOutOfBudgetCampaignMap({
                        configId: rule.configId,
                        profileId: rule.profileId,
                        rule,
                        adType,
                        adTypeCampaignSchema
                    });
                    if (oobCampIds.length === 0) {
                        return { rule, fromDate, toDate, count: 0, newCount: 0 };
                    }
                    matchQuery.campaignId = { $in: oobCampIds };
                }

                if (rule.gridName === "Placement") {
                    const isOobRule = hasOutOfBudgetCondition(rule);
                    const pipeline = exports.recommendationPipeline(matchQuery, toDate, rule, adType, {
                        hasExistingNotNew: false, isCountOnly: true, outOfBudgetQualified: isOobRule,
                    });
                    const lookupIndex = pipeline.findIndex(stage => stage.$lookup);
                    const [candidates, eligibility] = await Promise.all([
                        model.aggregate([
                            ...(lookupIndex !== -1 ? pipeline.slice(0, lookupIndex) : pipeline),
                            { $project: { _id: 1, campaignId: 1, placement: 1 } },
                        ]).allowDiskUse(true),
                        getTargetingEligibility(toDate),
                    ]);
                    const notNew = new Set(notNewRecords.map(r => identity(r.campaignId, r.placement)));
                    let count = 0;
                    let newCount = 0;
                    for (const item of candidates) {
                        const id = item._id;
                        const campId = item.campaignId || id?.campaignId;
                        const placement = item.placement || id?.placement;
                        const campStatus = eligibility.campaigns.get(campId);
                        if (!isOobRule && campStatus !== "ENABLED") continue;
                        count++;
                        if (!notNew.has(identity(campId, placement))) newCount++;
                    }
                    return { rule, fromDate, toDate, count, newCount };
                }

                if (rule.gridName === "Campaign") {
                    const isOobRule = hasOutOfBudgetCondition(rule);
                    const pipeline = exports.recommendationPipeline(matchQuery, toDate, rule, adType, {
                        hasExistingNotNew: false, isCountOnly: true, outOfBudgetQualified: isOobRule,
                    });
                    const lookupIndex = pipeline.findIndex(stage => stage.$lookup);
                    const [candidates, eligibility] = await Promise.all([
                        model.aggregate([
                            ...(lookupIndex !== -1 ? pipeline.slice(0, lookupIndex) : pipeline),
                            { $project: { _id: 1, campaignId: 1 } },
                        ]).allowDiskUse(true),
                        getTargetingEligibility(toDate),
                    ]);
                    const notNew = new Set(notNewRecords.map(r => String(r.campaignId)));
                    let count = 0;
                    let newCount = 0;
                    for (const item of candidates) {
                        const id = item._id;
                        const campId = item.campaignId || id?.campaignId;
                        const campStatus = eligibility.campaigns.get(campId);
                        if (!isOobRule && campStatus !== "ENABLED") continue;
                        count++;
                        if (!notNew.has(String(campId))) newCount++;
                    }
                    return { rule, fromDate, toDate, count, newCount };
                }

                // Fallback for other rule types
                const pipeline = exports.recommendationPipeline(matchQuery, toDate, rule, adType, {
                    hasExistingNotNew: hasNotNew,
                    isCountOnly: true
                });

                if (!hasNotNew) {
                    pipeline.push({ $count: "count" });
                    const result = await model.aggregate(pipeline).allowDiskUse(true);
                    const total = result?.[0]?.count || 0;
                    return {
                        rule,
                        fromDate,
                        toDate,
                        count: total,
                        newCount: total,
                    };
                } else {
                    pipeline.push({
                        $facet: {
                            total: [{ $count: "count" }],
                            newCount: [{ $match: { isNew: true } }, { $count: "count" }],
                        }
                    });
                    const result = await model.aggregate(pipeline).allowDiskUse(true);
                    const total = result?.[0]?.total?.[0]?.count || 0;
                    const newCount = result?.[0]?.newCount?.[0]?.count || 0;
                    return {
                        rule,
                        fromDate,
                        toDate,
                        count: total,
                        newCount,
                    };
                }
            } catch (err) {
                recommendation_logs({ message: `[computeRecommendationCounts Rule Error] ${err?.message || err} [ruleId] ${rule?._id}`, log_type: "error" });
                return null;
            }
        }))
    );

    return computedRules.filter(Boolean);
};

const inflightRecComputes = new Map();

const computeRecommendationCountsWithDedupe = async (params) => {
    const key = JSON.stringify([String(params.configId), String(params.profileId), params.adType, params.dateRange?.fromDate || null, params.dateRange?.toDate || null]);
    if (inflightRecComputes.has(key)) {
        return inflightRecComputes.get(key);
    }
    const promise = computeRecommendationCounts(params).finally(() => {
        inflightRecComputes.delete(key);
    });
    inflightRecComputes.set(key, promise);
    return promise;
};

// Resolve the per-rule counts for a request. Under "All" (req.isAllAdTypes) the
// counts are computed once per ad type (each rule's count is aggregated against
// that type's partitioned collections) and merged by rule. A single ad type
// keeps the existing single-compute path unchanged.
const computeRecommendationCountsForRequest = async (req) => {
    const configId = req?.config?.configId || req?.headers?.["x-config-id"] || req?.body?.configId;
    const profileId = req?.body?.profileId;
    const dateRange = getRecommendationDateOverride(req?.body);
    if (req?.isAllAdTypes && req?.modelsByType) {
        const types = (req.adTypes && req.adTypes.length) ? req.adTypes : ["SP", "SB", "SD"];
        const perType = await Promise.all(
            types.map((t) =>
                computeRecommendationCountsWithDedupe({ configId, profileId, adType: t, models: req.modelsByType[t], dateRange })
            )
        );
        return mergeRecommendationCountsByRule(perType);
    }
    return computeRecommendationCountsWithDedupe({ configId, profileId, adType: req?.adType, models: req.models, dateRange });
};

exports.getRecommendation = async (req, res) => {
    const configId = req?.config?.configId || req?.headers?.["x-config-id"] || req?.body?.configId;
    const profileId = req?.body?.profileId;
    const adType = req?.adType;
    // Server-side filters (Affected Parameter, Action, Tags) + pagination; the optional
    // fromDate/toDate override is applied while computing the counts.
    const listQuery = parseRecommendationListQuery(req?.body);

    try {
        getRecommendationDateOverride(req?.body);
        if (req.user?.isMockUser || req.isMockTestingUser) return require("../services/mockTestingData.service").getRecommendations(req, res);
        if (!profileId) {
            return res.status(203).send({
                isSuccess: false,
                message: "profileId is required.",
            });
        }

        const computed = await computeRecommendationCountsForRequest(req);

        // Fetch custom order for this user and profile
        let orderMap = null;
        const userId = req.user?.id || req.user?._id;
        if (userId && mongoose.Types.ObjectId.isValid(userId) && profileId) {
            try {
                const orderDoc = await recommendationOrderSchema.findOne({
                    userId: new mongoose.Types.ObjectId(userId),
                    profileId: String(profileId),
                }).lean();
                if (orderDoc?.ruleIds?.length) {
                    orderMap = new Map(orderDoc.ruleIds.map((id, idx) => [String(id), idx]));
                }
            } catch (err) {
                recommendation_logs({ message: `[getRecommendation Order Fetch Error] ${err?.message || err}`, log_type: "error" });
            }
        }

        const { items: paged, total, totalUnfiltered, page, limit, totalPages, hasMore } =
            filterSortPaginateRecommendations(computed, listQuery, orderMap);

        const finalResponse = await attachTags(paged.map((item) => ({
            _id: item.rule._id,
            ...item.rule,
            ruleName: item.rule.ruleName,
            gridName: item.rule.gridName,
            actions: item.rule.actions,
            fromDate: item.fromDate,
            toDate: item.toDate,
            count: item.count,
            newCount: item.newCount,
        })));

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation data fetched successfully.",
            data: finalResponse,
            rulesWithNew: computed.filter(item => item.newCount > 0).length,
            pagination: {
                page,
                limit,
                total,
                totalPages,
                hasMore,
                // Rules with recommendations before the filters (empty state: "no matches" vs "none yet")
                totalUnfiltered,
            },
        });
    } catch (error) {
        if (error?.code === "INVALID_RECOMMENDATION_DATE_RANGE") {
            return res.status(400).send({ isSuccess: false, message: error.message });
        }
        recommendation_logs({ message: `[getRecommendation Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

exports.reorderRecommendations = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        const profileId = req.body?.profileId;
        const incomingRuleIds = req.body?.ruleIds;

        if (!userId) {
            return res.status(203).send({ isSuccess: false, message: "User is required." });
        }
        if (!profileId) {
            return res.status(203).send({ isSuccess: false, message: "profileId is required." });
        }
        if (!Array.isArray(incomingRuleIds)) {
            return res.status(203).send({ isSuccess: false, message: "ruleIds array is required." });
        }

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(200).send({
                isSuccess: true,
                message: "Recommendation order saved successfully.",
                data: incomingRuleIds,
            });
        }

        const validRuleIds = incomingRuleIds
            .map((id) => String(id))
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        const userObjectId = new mongoose.Types.ObjectId(userId);
        const existing = await recommendationOrderSchema.findOne({
            userId: userObjectId,
            profileId: String(profileId),
        }).lean();

        let finalRuleIds;
        if (!existing?.ruleIds?.length) {
            finalRuleIds = validRuleIds;
        } else {
            const existingStr = existing.ruleIds.map((id) => String(id));
            const incomingStr = validRuleIds.map((id) => String(id));
            const incomingSet = new Set(incomingStr);

            let incomingIdx = 0;
            const updated = [];
            for (const id of existingStr) {
                if (incomingSet.has(id)) {
                    if (incomingIdx < incomingStr.length) {
                        updated.push(incomingStr[incomingIdx++]);
                    }
                } else {
                    updated.push(id);
                }
            }
            while (incomingIdx < incomingStr.length) {
                updated.push(incomingStr[incomingIdx++]);
            }
            finalRuleIds = updated
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id));
        }

        await recommendationOrderSchema.findOneAndUpdate(
            {
                userId: userObjectId,
                profileId: String(profileId),
            },
            {
                $set: {
                    ruleIds: finalRuleIds,
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation order saved successfully.",
            data: finalRuleIds,
        });
    } catch (error) {
        recommendation_logs({
            message: `[reorderRecommendations Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`,
            log_type: "error",
        });
        return res.status(203).send({
            isSuccess: false,
            message: "Failed to save recommendation order.",
            error: error?.message,
        });
    }
};

const getTargetingRecommendationDetails = async ({ query, fromDate, toDate, rule, adType, models, processBatch, batchSize = 500, includeSeenStatus = true, modalView = false }) => {
    const { adTypeCampaignSchema, adTypeAdGroupSchema, adTypeTargetingSchema } = models;
    const isOobRule = hasOutOfBudgetCondition(rule);
    const scope = { configId: rule.configId, profileId: rule.profileId, reportDate: toDate };

    let oobCampMap = null;
    if (isOobRule) {
        const oobRes = await getOutOfBudgetCampaignMap({
            configId: rule.configId,
            profileId: rule.profileId,
            rule,
            adType,
            adTypeCampaignSchema,
        });
        oobCampMap = oobRes.oobCampMap;
        const oobCampIds = oobRes.oobCampIds;
        if (oobCampIds.length === 0) {
            return processBatch ? { count: 0, newCount: 0 } : [];
        }
        query.campaignId = { $in: oobCampIds };
    }

    const pipeline = exports.recommendationPipeline(query, toDate, rule, adType, {
        hasExistingNotNew: false, isCountOnly: true, outOfBudgetQualified: isOobRule,
    });
    const candidateQuery = adTypeTargetingSchema.aggregate(pipeline.slice(0, pipeline.findIndex(stage => stage.$lookup))).allowDiskUse(true);

    const targetFilter = isOobRule ? { ...scope, campaignId: query.campaignId, status: "ENABLED" } : { ...scope, status: "ENABLED" };
    const adGroupFilter = isOobRule ? { ...scope, campaignId: query.campaignId } : scope;

    const [candidates, campaigns, adGroups, targets, dismissed] = await Promise.all([
        processBatch ? [] : candidateQuery,
        isOobRule ? [] : adTypeCampaignSchema.find(scope, { campaignId: 1, name: 1, status: 1 }).lean(),
        adTypeAdGroupSchema.find(adGroupFilter, { campaignId: 1, adGroupId: 1, name: 1, status: 1 }).lean(),
        adTypeTargetingSchema.find(targetFilter, {
            campaignId: 1, adGroupId: 1, targetId: 1, status: 1,
            targeting: 1, matchType: 1, keywordType: 1, keywordBid: 1,
        }).lean(),
        includeSeenStatus ? recommandationStatusSchema.find({
            configId: rule.configId, profileId: rule.profileId, ruleId: rule._id,
            isNew: false, reportDate: { $gte: fromDate, $lte: toDate },
        }, { campaignId: 1, adGroupId: 1, targetId: 1 }).lean() : [],
    ]);
    const key = (...parts) => JSON.stringify(parts);
    const firstBy = (rows, getKey) => {
        const map = new Map();
        for (const row of rows) {
            const id = getKey(row);
            if (!map.has(id)) map.set(id, row);
        }
        return map;
    };
    const campaignMap = isOobRule ? oobCampMap : firstBy(campaigns, row => row.campaignId);
    const adGroupMap = firstBy(adGroups, row => row.adGroupId);

    const checkedCampaignIds = new Set();
    const checkedAdGroupIds = new Set();
    const resolveMetadata = async source => {
        const load = async ({ field, map, checked, schema, extraScope }) => {
            const ids = [...new Set(source.map(row => row?._id?.[field] ?? row?.[field]))]
                .filter(id => id != null && !checked.has(id) && !map.get(id)?.status);
            if (ids.length === 0 || !schema) return;
            const rows = await schema.find(
                { configId: rule.configId, profileId: rule.profileId, ...extraScope, [field]: { $in: ids }, status: { $exists: true, $ne: null } },
                { [field]: 1, name: 1, status: 1, reportDate: 1 }
            ).sort({ reportDate: -1 }).lean();
            for (const row of rows || []) {
                const existing = map.get(row[field]);
                if (!existing) map.set(row[field], row);
                else if (!existing.status && row.status) existing.status = row.status;
            }
            for (const id of ids) checked.add(id);
        };
        await Promise.all([
            isOobRule ? null : load({ field: "campaignId", map: campaignMap, checked: checkedCampaignIds, schema: adTypeCampaignSchema }),
            load({
                field: "adGroupId", map: adGroupMap, checked: checkedAdGroupIds, schema: adTypeAdGroupSchema,
                extraScope: isOobRule ? { campaignId: query.campaignId } : undefined,
            }),
        ]);
    };

    if (!modalView) await resolveMetadata(candidates);
    const targetMap = firstBy(targets, row => key(row.campaignId, row.adGroupId, row.targetId));
    const fallbackMap = firstBy(targets, row => key(row.campaignId, row.adGroupId, row.targeting, row.matchType));

    const resolveCandidatesLatestTargets = async (candidatesList) => {
        if (!adTypeTargetingSchema || !Array.isArray(candidatesList) || candidatesList.length === 0) return;
        const candidateTargetConditions = [];
        const candidateFallbackConditions = [];
        for (const c of candidatesList) {
            const tgtId = c.targetId ?? c._id?.targetId;
            const campId = c.campaignId ?? c._id?.campaignId;
            const agId = c.adGroupId ?? c._id?.adGroupId;
            const k = key(campId, agId, tgtId);
            const fk = key(campId, agId, c.targeting, c.matchType);
            if (!targetMap.has(k) && !fallbackMap.has(fk)) {
                if (tgtId != null) {
                    candidateTargetConditions.push({
                        campaignId: campId,
                        adGroupId: agId,
                        targetId: tgtId,
                    });
                } else if (c.targeting && c.matchType) {
                    candidateFallbackConditions.push({
                        campaignId: campId,
                        adGroupId: agId,
                        targeting: c.targeting,
                        matchType: c.matchType,
                    });
                }
            }
        }

        const orClauses = [...candidateTargetConditions, ...candidateFallbackConditions];
        if (orClauses.length > 0) {
            const chunkSize = 100;
            for (let i = 0; i < orClauses.length; i += chunkSize) {
                const chunk = orClauses.slice(i, i + chunkSize);
                const filter = {
                    configId: rule.configId,
                    profileId: rule.profileId,
                    ...(isOobRule ? { campaignId: query.campaignId } : {}),
                    $or: chunk,
                    status: { $exists: true, $ne: null },
                };
                const projection = {
                    campaignId: 1, adGroupId: 1, targetId: 1, status: 1, targeting: 1,
                    matchType: 1, keywordType: 1, keywordBid: 1, reportDate: 1,
                };
                const latestTargets = modalView ? await adTypeTargetingSchema.aggregate([
                    { $match: filter },
                    { $project: projection },
                    { $sort: { reportDate: -1, _id: 1 } },
                    // Keep the newest row for every historical alias. Both the
                    // target ID and text/match keys still need their own winner.
                    { $group: {
                        _id: {
                            campaignId: "$campaignId", adGroupId: "$adGroupId", targetId: "$targetId",
                            targeting: "$targeting", matchType: "$matchType",
                        },
                        row: { $first: "$$ROOT" },
                    } },
                    { $replaceWith: "$row" },
                    { $sort: { reportDate: -1, _id: 1 } },
                ]).allowDiskUse(true) : await adTypeTargetingSchema.find(filter, projection).lean();
                if (!modalView) {
                    latestTargets.sort((a, b) => (b.reportDate > a.reportDate ? 1 : b.reportDate < a.reportDate ? -1 : 0));
                }

                for (const row of latestTargets) {
                    const k = key(row.campaignId, row.adGroupId, row.targetId);
                    if (!targetMap.has(k)) targetMap.set(k, row);
                    const fk = key(row.campaignId, row.adGroupId, row.targeting, row.matchType);
                    if (!fallbackMap.has(fk)) fallbackMap.set(fk, row);
                }
            }
        }
    };

    if (Array.isArray(candidates) && candidates.length > 0) {
        await resolveCandidatesLatestTargets(candidates);
    }
    const dismissedSet = new Set(dismissed.map(row => key(row.campaignId, row.adGroupId, row.targetId)));
    const fields = ["profileId", "campaignId", "adGroupId", "keywordId", "placement", "targeting", "searchTerm",
        "impressions", "clicks", "orders", "spend", "sales", "budget", "placementBid", "acos", "roas", "cpc", "ctr", "cvr"];
    const items = [];
    let count = 0;
    let newCount = 0;
    const cursor = processBatch ? candidateQuery.cursor({ batchSize }) : null;
    const isEligible = candidate => {
        const campaign = campaignMap.get(candidate.campaignId || candidate._id?.campaignId);
        const adGroup = adGroupMap.get(candidate.adGroupId || candidate._id?.adGroupId);
        return (isOobRule ? Boolean(campaign) : campaign?.status === "ENABLED") && adGroup?.status === "ENABLED";
    };
    async function* pagedCandidates() {
        let batch = [];
        const prepare = async () => {
            await resolveMetadata(batch);
            const eligible = batch.filter(isEligible);
            // Resolve historical targets in bulk only for candidates whose
            // campaign and ad group can supply a recommendation.
            await resolveCandidatesLatestTargets(eligible);
            return eligible;
        };
        for await (const candidate of cursor) {
            batch.push(candidate);
            if (batch.length === batchSize) {
                yield* await prepare();
                batch = [];
            }
        }
        if (batch.length) yield* await prepare();
    }
    const source = modalView ? pagedCandidates() : cursor || candidates;
    try {
        for await (const candidate of source) {
            const id = candidate?._id || candidate || {};
            const campId = candidate.campaignId || id.campaignId;
            const agId = candidate.adGroupId || id.adGroupId;
            const tgtId = candidate.targetId || id.targetId;
            if (processBatch && !modalView) {
                const k = key(campId, agId, tgtId);
                const fk = key(campId, agId, candidate.targeting, candidate.matchType);
                if (!targetMap.has(k) && !fallbackMap.has(fk)) {
                    await resolveCandidatesLatestTargets([candidate]);
                }
            }
            const campaign = campaignMap.get(campId);
            const adGroup = adGroupMap.get(agId);
            if (isOobRule) {
                if (!campaign || adGroup?.status !== "ENABLED") continue;
            } else {
                if (campaign?.status !== "ENABLED" || adGroup?.status !== "ENABLED") continue;
            }
            const target = tgtId != null
                ? targetMap.get(key(campId, agId, tgtId))
                : fallbackMap.get(key(campId, agId, candidate.targeting, candidate.matchType));
            if (!target && !candidate.targeting) continue;
            if (!isOobRule && target?.status && target.status !== "ENABLED") continue;
            const item = {
                _id: id,
                campaignId: campId,
                adGroupId: agId,
                targetId: tgtId,
            };
            for (const field of fields) {
                if (Object.prototype.hasOwnProperty.call(candidate, field)) item[field] = candidate[field];
            }
            const resolvedTargetId = target?.targetId || tgtId;
            Object.assign(item, {
                targetId: resolvedTargetId,
                targeting: target?.targeting || candidate.targeting || "",
                keywordText: target?.targeting || candidate.targeting || "",
                status: target?.status || "ENABLED",
                keywordStatus: target?.status || "ENABLED",
                keywordType: target?.keywordType || candidate.keywordType || "",
                matchType: target?.matchType || candidate.matchType || "",
                targetingBid: target?.keywordBid != null ? target.keywordBid : candidate.targetingBid,
                campaignName: campaign.name,
                campaignStatus: isOobRule ? "OUT_OF_BUDGET" : campaign.status,
                isOutOfBudget: isOobRule ? true : false,
                adGroupName: adGroup.name,
                adGroupStatus: adGroup.status,
                isNew: !dismissedSet.has(key(campId, agId, resolvedTargetId)),
            });
            items.push(item);
            count++;
            if (item.isNew) newCount++;
            if (processBatch && items.length === batchSize) {
                await processBatch(items);
                items.length = 0;
            }
        }
        if (processBatch && items.length) await processBatch(items);
    } finally {
        if (cursor) await cursor.close();
    }
    if (processBatch) return { count, newCount };
    // Stable ties keep page boundaries consistent across fresh aggregations.
    return items.sort((a, b) => Number(b.isNew) - Number(a.isNew) || key(a._id).localeCompare(key(b._id)));
};
exports.getTargetingRecommendationDetails = getTargetingRecommendationDetails;

const calculateUpdatedValue = (item, actions = [], gridName = "") => {
    if (!item) return null;
    if (!actions || !actions.length) return null;

    // 1. Campaign: budget column
    if (gridName === "Campaign" || (!gridName && (item?.budget != null || item?.dailyBudget != null) && !item?.targeting && !item?.placement)) {
        const rawBudget = item?.budget != null ? item.budget : item?.dailyBudget;
        if (rawBudget == null || isNaN(parseFloat(rawBudget))) return null;
        const curr = parseFloat(rawBudget);
        const action = (actions || []).find((a) => ['SetBudget', 'IncreaseBudget', 'DecreaseBudget'].includes(a?.actionName));
        if (!action) return curr;

        const actionVal = parseFloat(action.actionValue || 0);
        let diff = actionVal;
        if (action.actionValueType === "Percentage") {
            diff = (curr * actionVal) / 100;
        }

        let next = curr;
        if (action.actionName === "IncreaseBudget") next = curr + diff;
        if (action.actionName === "DecreaseBudget") next = Math.max(1, curr - diff);
        if (action.actionName === "SetBudget") next = actionVal;
        return next;
    }

    // 2. Targeting: keyword bid column
    if (gridName === "Targeting" || (!gridName && (item?.targetingBid != null || item?.keywordBid != null || item?.targeting != null))) {
        const rawBid = item?.targetingBid != null ? item.targetingBid : (item?.keywordBid != null ? item.keywordBid : item?.bid);
        if (rawBid == null || isNaN(parseFloat(rawBid))) return null;
        const curr = parseFloat(rawBid);
        const action = (actions || []).find((a) => ['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(a?.actionName));
        if (!action) return curr;

        const actionVal = parseFloat(action.actionValue || 0);
        let diff = actionVal;
        if (action.actionValueType === "Percentage") {
            diff = (curr * actionVal) / 100;
        }

        let next = curr;
        if (action.actionName === "IncreaseBid") next = curr + diff;
        if (action.actionName === "DecreaseBid") next = Math.max(0.02, curr - diff);
        if (action.actionName === "SetBid") next = actionVal;
        return next;
    }

    // 3. Placement: placement bid column
    if (gridName === "Placement" || (!gridName && (item?.placement != null || item?.placementBid != null))) {
        const rawBid = item?.placementBid != null ? item.placementBid : item?.bid;
        if (rawBid == null || isNaN(parseFloat(rawBid))) return null;
        const curr = parseFloat(rawBid);
        const action = (actions || []).find((a) => a?.placementType === item?.placement || (!a?.placementType && ['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(a?.actionName)));
        if (!action) return curr;

        const actionVal = parseFloat(action.actionValue || 0);
        let diff = actionVal;
        if (action.actionValueType === "Percentage") {
            diff = curr === 0 ? actionVal : (curr * actionVal) / 100;
        }

        let next = curr;
        if (action.actionName === "IncreaseBid") next = curr + diff;
        if (action.actionName === "DecreaseBid") next = Math.max(0, curr - diff);
        if (action.actionName === "SetBid") next = actionVal;
        return next;
    }

    return null;
};
exports.calculateUpdatedValue = calculateUpdatedValue;

exports.getRecommendationData = async (req, res) => {
    const configId = req?.config?.configId;
    const profileId = req?.body?.profileId;
    const ruleId = req?.params?.ruleId;

    const { adTypeCampaignSchema, adTypeAdGroupSchema, adTypePlacementSchema, adTypeTargetingSchema, adTypeSearchTermSchema, adTypeProductAdsSchema } = req.models;

    const adType = req?.adType;

    try {
        const dateRange = getRecommendationDateOverride(req?.body);
        if (!ruleId) {
            return res.status(203).send({
                isSuccess: false,
                message: "ruleId is required.",
            });
        }

        /** Get Rule */
        const rule = await recommendationRuleSchema.findOne({ _id: ruleId, configId, profileId, isActive: true }).lean();
        if (!rule) {
            return res.status(203).send({ isSuccess: false, message: "Rule not found." });
        }

        /** Select model */
        let model = null;

        if (rule.gridName === "Campaign") model = adTypeCampaignSchema;
        if (rule.gridName === "Placement") model = adTypePlacementSchema;
        if (rule.gridName === "Targeting") model = adTypeTargetingSchema;
        if (rule.gridName === "Search Term") model = adTypeSearchTermSchema;
        if (rule.gridName === "Products") model = adTypeProductAdsSchema;

        if (!model) {
            return res.status(203).send({ isSuccess: false, message: "Invalid grid type." });
        }

        const currentDate = moment.tz(rule?.timezone).format("YYYY-MM-DD");

        /** Base Query */
        let query = { configId: rule.configId, profileId: rule.profileId };

        let { fromDate, toDate } = dateRange || getRuleDate(rule?.timezone, rule?.reportDate);

        if (dateRange || rule?.reportDate !== "LIFETIME") query.reportDate = { $gte: fromDate, $lte: toDate };
        else toDate = currentDate;

        const page = Number(req?.body?.page || req?.body?.pageNo || req?.query?.page);
        const perPage = Number(req?.body?.perPage || req?.body?.limit || req?.query?.perPage || req?.query?.limit);

        const filterType = req?.body?.filterType || req?.query?.filterType || "all";
        const targetingModal = rule.gridName === "Targeting" && req?.body?.targetingModal === true;
        const selectAll = targetingModal && req.body.selectAll === true;
        const pendingQuery = getPendingAppliedRecommendations({ rule, adType, receiptModel: recommandationCampaignByRuleSchema })
            .catch(error => {
                recommendation_logs({ message: `[Applied tag status] ${error.message}`, log_type: "error" });
                return { receipts: [] };
            });
        let items = [];
        if (rule.gridName === "Targeting") {
            if (!targetingModal) {
                items = await getTargetingRecommendationDetails({ query, fromDate, toDate, rule, adType, models: req.models });
            }
        } else if ((rule.gridName === "Placement" || rule.gridName === "Campaign") && hasOutOfBudgetCondition(rule)) {
            const { oobCampIds } = await getOutOfBudgetCampaignMap({
                configId: rule.configId,
                profileId: rule.profileId,
                rule,
                adType,
                adTypeCampaignSchema
            });
            if (oobCampIds.length > 0) {
                query.campaignId = { $in: oobCampIds };
                const hasNotNew = await recommandationStatusSchema.exists({
                    configId,
                    profileId,
                    ruleId: rule._id,
                    isNew: false,
                    reportDate: { $gte: fromDate, $lte: toDate }
                });
                const pipeline = exports.recommendationPipeline(query, toDate, rule, adType, {
                    hasExistingNotNew: !!hasNotNew, outOfBudgetQualified: true,
                });
                items = streamRecommendationRows(model.aggregate(pipeline).allowDiskUse(true));
            }
        } else if (rule.gridName === "Search Term" && adTypeCampaignSchema && adTypeAdGroupSchema && adTypeTargetingSchema) {
            const isNegativeRule = rule?.actions?.some(a => a?.actionName === "AddAsNegativeTargeting");
            const isTargetingRule = rule?.actions?.some(a => a?.actionName === "AddAsTargeting");
            const appliedNegAdGroupSet = new Set();
            const appliedNegCampSet = new Set();
            const appliedRuleSet = new Set();
            const appliedTgtSet = new Set();
            const rId = String(rule._id || "");

            const campFilter = { configId, profileId, reportDate: toDate, status: "ENABLED" };
            if (isTargetingRule) {
                campFilter.targetingType = "MANUAL";
            }

            let [enabledCampaigns, enabledAdGroups, enabledTargetings, notNewRecords, appliedRecords, appliedHistory] = await Promise.all([
                adTypeCampaignSchema.find(campFilter, { campaignId: 1, name: 1, status: 1 }).lean(),
                adTypeAdGroupSchema.find({ configId, profileId, reportDate: toDate, status: "ENABLED" }, { adGroupId: 1, name: 1, status: 1 }).lean(),
                adTypeTargetingSchema.find({ configId, profileId, reportDate: toDate, status: "ENABLED" }, { campaignId: 1, adGroupId: 1, targeting: 1 }).lean(),
                recommandationStatusSchema.find({
                    configId,
                    profileId,
                    ruleId: rule._id,
                    isNew: false,
                    reportDate: { $gte: fromDate, $lte: toDate }
                }, { campaignId: 1, adGroupId: 1, keywordId: 1, searchTerm: 1 }).lean(),
                recommandationCampaignByRuleSchema.find({
                    configId,
                    profileId,
                    $or: [
                        { ruleSchema: "SearchTerm" },
                        { searchTerm: { $exists: true, $ne: null } }
                    ],
                    isReverted: { $ne: true },
                    isDeleted: { $ne: true }
                }, { campaignId: 1, adGroupId: 1, searchTerm: 1, changed: 1, ruleId: 1 }).lean(),
                campaignChangeHistorySchema.find({
                    configId,
                    profileId: Number(profileId),
                    $or: [
                        { changeType: "Add Negative Target" },
                        { newValue: { $regex: /negative/i } },
                        { changeType: "Add Target" }
                    ]
                }, { changeLevel: 1, targeting: 1, changeType: 1, newValue: 1 }).lean()
            ]);

            if (!enabledCampaigns.length && adTypeCampaignSchema) {
                const latestCamp = await adTypeCampaignSchema.findOne(
                    { configId, profileId, reportDate: { $lte: toDate }, status: "ENABLED", ...(isTargetingRule ? { targetingType: "MANUAL" } : {}) },
                    { reportDate: 1 }
                ).sort({ reportDate: -1 }).lean();
                if (latestCamp?.reportDate) {
                    const fbCampFilter = { configId, profileId, reportDate: latestCamp.reportDate, status: "ENABLED" };
                    if (isTargetingRule) fbCampFilter.targetingType = "MANUAL";
                    enabledCampaigns = await adTypeCampaignSchema.find(fbCampFilter, { campaignId: 1, name: 1, status: 1 }).lean();
                } else {
                    const fbCampFilter = { configId, profileId, status: "ENABLED" };
                    if (isTargetingRule) fbCampFilter.targetingType = "MANUAL";
                    enabledCampaigns = await adTypeCampaignSchema.find(fbCampFilter, { campaignId: 1, name: 1, status: 1 }).limit(5000).lean();
                }
            }

            if (!enabledAdGroups.length && adTypeAdGroupSchema) {
                const latestAg = await adTypeAdGroupSchema.findOne(
                    { configId, profileId, reportDate: { $lte: toDate }, status: "ENABLED" },
                    { reportDate: 1 }
                ).sort({ reportDate: -1 }).lean();
                if (latestAg?.reportDate) {
                    enabledAdGroups = await adTypeAdGroupSchema.find({ configId, profileId, reportDate: latestAg.reportDate, status: "ENABLED" }, { adGroupId: 1, name: 1, status: 1 }).lean();
                } else {
                    enabledAdGroups = await adTypeAdGroupSchema.find({ configId, profileId, status: "ENABLED" }, { adGroupId: 1, name: 1, status: 1 }).limit(5000).lean();
                }
            }

            if (!enabledTargetings.length && adTypeTargetingSchema) {
                const latestTgt = await adTypeTargetingSchema.findOne(
                    { configId, profileId, reportDate: { $lte: toDate }, status: "ENABLED" },
                    { reportDate: 1 }
                ).sort({ reportDate: -1 }).lean();
                if (latestTgt?.reportDate) {
                    enabledTargetings = await adTypeTargetingSchema.find({ configId, profileId, reportDate: latestTgt.reportDate, status: "ENABLED" }, { campaignId: 1, adGroupId: 1, targeting: 1 }).lean();
                } else {
                    enabledTargetings = await adTypeTargetingSchema.find({ configId, profileId, status: "ENABLED" }, { campaignId: 1, adGroupId: 1, targeting: 1 }).limit(5000).lean();
                }
            }

            for (const rec of (appliedRecords || [])) {
                const term = (rec.searchTerm || "").toLowerCase().trim();
                if (!term) continue;
                const cId = rec.campaignId != null ? String(rec.campaignId) : "";
                const agId = rec.adGroupId != null ? String(rec.adGroupId) : "";
                const recRuleId = rec.ruleId != null ? String(rec.ruleId) : "";

                if (recRuleId) {
                    if (cId && agId) appliedRuleSet.add(`${recRuleId}_${cId}_${agId}_${term}`);
                    if (cId) appliedRuleSet.add(`${recRuleId}_${cId}_${term}`);
                }
                if (cId && agId) appliedRuleSet.add(`${cId}_${agId}_${term}`);
                if (cId) appliedRuleSet.add(`${cId}_${term}`);

                const changedVal = String(rec.changed || "").toLowerCase();
                const isNeg = changedVal.includes("negative") || rec.changed === "AddAsNegativeTargeting";
                const isTgt = changedVal.includes("targeting") || rec.changed === "AddAsTargeting";

                if (isNeg) {
                    if (cId && agId) appliedNegAdGroupSet.add(`${cId}_${agId}_${term}`);
                    if (cId) appliedNegCampSet.add(`${cId}_${term}`);
                }
                if (isTgt) {
                    if (cId && agId) appliedTgtSet.add(`${cId}_${agId}_${term}`);
                    if (cId) appliedTgtSet.add(`${cId}_${term}`);
                }
            }

            for (const hist of (appliedHistory || [])) {
                const term = (hist.targeting || "").toLowerCase().trim();
                if (!term) continue;
                const level = hist.changeLevel != null ? String(hist.changeLevel) : "";
                const isNeg = hist.changeType === "Add Negative Target" || (hist.newValue && /negative/i.test(hist.newValue));
                if (isNeg && level) {
                    appliedNegCampSet.add(`${level}_${term}`);
                }
                if (hist.changeType === "Add Target" && level) {
                    appliedTgtSet.add(`${level}_${term}`);
                }
            }

            let currentCampaigns = enabledCampaigns;
            if (currentCampaigns.length === 0 && adTypeCampaignSchema) {
                const latestCamp = await adTypeCampaignSchema.findOne({ configId, profileId, status: "ENABLED", ...(isTargetingRule ? { targetingType: "MANUAL" } : {}) }, { reportDate: 1 }).sort({ reportDate: -1 }).lean();
                if (latestCamp?.reportDate) {
                    currentCampaigns = await adTypeCampaignSchema.find({ configId, profileId, reportDate: latestCamp.reportDate, status: "ENABLED", ...(isTargetingRule ? { targetingType: "MANUAL" } : {}) }, { campaignId: 1, name: 1, status: 1 }).lean();
                }
            }
            let currentAdGroups = enabledAdGroups;
            if (currentAdGroups.length === 0 && adTypeAdGroupSchema) {
                const latestAg = await adTypeAdGroupSchema.findOne({ configId, profileId, status: "ENABLED" }, { reportDate: 1 }).sort({ reportDate: -1 }).lean();
                if (latestAg?.reportDate) {
                    currentAdGroups = await adTypeAdGroupSchema.find({ configId, profileId, reportDate: latestAg.reportDate, status: "ENABLED" }, { adGroupId: 1, name: 1, status: 1 }).lean();
                }
            }
            const campMap = new Map(currentCampaigns.map(c => [c.campaignId, c]));
            const agMap = new Map(currentAdGroups.map(a => [a.adGroupId, a]));

            const enabledCampIds = Array.from(campMap.keys());
            const enabledAgIds = Array.from(agMap.keys());

            if (enabledCampIds.length && enabledAgIds.length) {
                let currentTargetings = enabledTargetings;
                if (currentTargetings.length === 0 && adTypeTargetingSchema) {
                    const latestTgts = await adTypeTargetingSchema.find({ configId, profileId, status: "ENABLED" }, { reportDate: 1 }).sort({ reportDate: -1 }).limit(1).lean();
                    const latestDate = latestTgts?.[0]?.reportDate;
                    if (latestDate) {
                        currentTargetings = await adTypeTargetingSchema.find(
                            { configId, profileId, reportDate: latestDate, status: "ENABLED" },
                            { campaignId: 1, adGroupId: 1, targeting: 1 }
                        ).lean();
                    }
                }
                const enabledTgtSet = new Set(currentTargetings.map(t => `${t.campaignId}_${t.adGroupId}_${(t.targeting || "").toLowerCase().trim()}`));
                const notNewSet = new Set(notNewRecords.map(r => `${r.campaignId}_${r.adGroupId}_${r.keywordId}_${r.searchTerm}`));

                const effectiveQuery = getEffectiveRuleQuery(rule);
                const hasEffectiveQuery = effectiveQuery && Object.keys(effectiveQuery).length > 0;

                const matchStage = {
                    ...query,
                    campaignId: { $in: enabledCampIds },
                    adGroupId: { $in: enabledAgIds }
                };

                const candidates = streamRecommendationRows(adTypeSearchTermSchema.aggregate([
                    { $match: matchStage },
                    {
                        $group: {
                            _id: {
                                campaignId: "$campaignId",
                                adGroupId: "$adGroupId",
                                keywordId: "$keywordId",
                                searchTerm: "$searchTerm",
                                profileId: "$profileId",
                            },
                            targeting: { $first: "$targeting" },
                            keywordType: { $first: "$keywordType" },
                            matchType: { $first: "$matchType" },
                            status: { $first: "$status" },
                            impressions: { $sum: "$impressions" },
                            clicks: { $sum: "$clicks" },
                            orders: { $sum: "$orders" },
                            spend: { $sum: "$spend" },
                            sales: { $sum: "$sales" },
                        }
                    },
                    {
                        $addFields: {
                            acos: { $cond: [{ $gt: ["$sales", 0] }, { $round: [{ $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, 2] }, 0] },
                            roas: { $cond: [{ $gt: ["$spend", 0] }, { $round: [{ $divide: ["$sales", "$spend"] }, 2] }, 0] },
                            cpc: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $divide: ["$spend", "$clicks"] }, 2] }, 0] },
                            ctr: { $cond: [{ $gt: ["$impressions", 0] }, { $round: [{ $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100] }, 2] }, 0] },
                            cvr: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] }, 2] }, 0] },
                        }
                    },
                    ...(hasEffectiveQuery ? [{ $match: effectiveQuery }] : [])
                ]).allowDiskUse(true));

                items = (async function* () {
                    for await (const item of candidates) {
                        const id = item._id;
                        const cId = String(id.campaignId || "");
                        const agId = String(id.adGroupId || "");
                        const term = (id.searchTerm || "").toLowerCase().trim();

                        const fullKey = `${cId}_${agId}_${term}`;
                        const campKey = `${cId}_${term}`;
                        const agKey = `${agId}_${term}`;

                        // Skip if already targeted as an enabled target in this ad group
                        if (enabledTgtSet.has(fullKey)) continue;

                        // Skip if already applied specifically for this rule
                        if (appliedRuleSet.has(`${rId}_${fullKey}`) || appliedRuleSet.has(`${rId}_${campKey}`) || appliedRuleSet.has(fullKey) || appliedRuleSet.has(campKey)) continue;

                        // Skip if this is a negative rule (or negative keyword applied) and already applied as negative targeting
                        if (isNegativeRule || appliedNegAdGroupSet.has(fullKey) || appliedNegCampSet.has(campKey) || appliedNegCampSet.has(agKey)) {
                            if (appliedNegAdGroupSet.has(fullKey) || appliedNegCampSet.has(campKey) || appliedNegCampSet.has(agKey)) {
                                continue;
                            }
                        }

                        // Skip if this is a targeting rule and already applied as positive target
                        if (isTargetingRule && (appliedTgtSet.has(fullKey) || appliedTgtSet.has(campKey) || appliedTgtSet.has(agKey))) {
                            continue;
                        }

                        const notNewKey = `${id.campaignId}_${id.adGroupId}_${id.keywordId}_${id.searchTerm}`;
                        const isNew = !notNewSet.has(notNewKey);
                        const camp = campMap.get(id.campaignId);
                        const ag = agMap.get(id.adGroupId);
                        yield {
                            _id: id,
                            campaignId: id.campaignId,
                            adGroupId: id.adGroupId,
                            targetId: null,
                            keywordId: id.keywordId,
                            placement: null,
                            targeting: item.targeting || null,
                            keywordType: item.keywordType || null,
                            matchType: item.matchType || null,
                            searchTerm: id.searchTerm,
                            profileId: id.profileId,
                            status: item.status || "ENABLED",
                            budget: null,
                            placementBid: null,
                            targetingBid: null,
                            impressions: item.impressions,
                            clicks: item.clicks,
                            orders: item.orders,
                            spend: item.spend,
                            sales: item.sales,
                            acos: item.acos,
                            roas: item.roas,
                            cpc: item.cpc,
                            ctr: item.ctr,
                            cvr: item.cvr,
                            campaignName: camp?.name || "",
                            campaignStatus: camp?.status || "",
                            adGroupName: ag?.name || "",
                            adGroupStatus: ag?.status || "",
                            isNew
                        };
                    }
                })();
            }
        } else {
            const hasNotNew = await recommandationStatusSchema.exists({
                configId,
                profileId,
                ruleId: rule._id,
                isNew: false,
                reportDate: { $gte: fromDate, $lte: toDate }
            });
            const pipeline = exports.recommendationPipeline(query, toDate, rule, adType, { hasExistingNotNew: !!hasNotNew });
            items = streamRecommendationRows(model.aggregate(pipeline).allowDiskUse(true));
        }

        const pending = await pendingQuery;
        const pendingKeys = new Set(pending.receipts.map(receipt => pending.keyForRow(receipt)));
        const pendingRows = new Map();
        const observePending = item => {
            if (!pendingKeys.size) return;
            const key = pending.keyForRow(item);
            if (pendingKeys.has(key)) {
                const previous = pendingRows.get(key);
                // The stable new-first sort makes the final seen row win.
                if (!previous || !item.isNew || previous.isNew) pendingRows.set(key, item);
            }
        };
        const isPaged = page > 0 && perPage > 0;
        const offset = isPaged ? (page - 1) * perPage : 0;
        const end = isPaged ? offset + perPage : Infinity;
        const retainedLimit = offset < 0 ? Infinity : end;
        const newRows = [];
        const seenRows = [];
        let totalAllRecords = 0;
        let newCount = 0;
        let validCount = 0;
        let lessThanOneCount = 0;
        let totalRecords = 0;
        let targetingPage;
        const requestedTargetingSize = Number.isSafeInteger(perPage) && perPage > 0 ? perPage : 25;
        const targetingPageSize = req.internalItemListPrefix ? requestedTargetingSize : Math.min(200, requestedTargetingSize);
        if (targetingModal) {
            const view = createTargetingView({
                body: req.body,
                page: Number.isSafeInteger(page) && page > 0 ? page : 1,
                perPage: targetingPageSize,
                rule,
                observe: observePending,
            });
            await getTargetingRecommendationDetails({
                query, fromDate, toDate, rule, adType, models: req.models, modalView: true, processBatch: view.append,
            });
            targetingPage = view.finish();
            ({ totalAllRecords, newCount, validCount, lessThanOneCount, totalRecords } = targetingPage);
        }
        for await (const item of items) {
            totalAllRecords++;
            if (item.isNew) newCount++;
            observePending(item);

            const val = calculateUpdatedValue(item, rule?.actions, rule?.gridName);
            const lessThanOne = rule.gridName !== "Placement" && val !== null && Number(val.toFixed(2)) < 1;
            if (lessThanOne) lessThanOneCount++;
            else validCount++;

            if (filterType !== "raw_all" && (filterType === "less_than_one" ? !lessThanOne : lessThanOne)) continue;
            totalRecords++;
            const bucket = item.isNew ? newRows : seenRows;
            if (bucket.length < retainedLimit) bucket.push(item);
        }

        try {
            await annotateAppliedRecommendations({
                rows: [...pendingRows.values()], rule, adType, models: req.models, pending,
                receiptModel: recommandationCampaignByRuleSchema,
                persistSettled: !selectAll,
                onCleanupError: error => recommendation_logs({ message: `[Applied tag cleanup] ${error.message}`, log_type: "error" })
            });
        } catch (error) {
            recommendation_logs({ message: `[Applied tag status] ${error.message}`, log_type: "error" });
        }

        const data = targetingModal ? targetingPage.data : [...newRows, ...seenRows].slice(offset, end);

        const newItemsToUpdate = data.filter((item) => item.isNew);
        if (!targetingModal && newItemsToUpdate.length) {
            const bulkOps = newItemsToUpdate.map((item) => ({
                updateMany: {
                    filter: {
                        configId,
                        profileId,
                        ruleId: rule._id,
                        ...recommendationStatusIdentity(item),
                        isNew: true
                    },
                    update: {
                        $set: { isNew: false }
                    },
                    upsert: false,
                }
            }));
            await recommandationStatusSchema.bulkWrite(bulkOps);
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation rule data fetched successfully.",
            rule: (await attachTags([{
                _id: rule._id,
                ...rule,
                ruleName: rule.ruleName,
                gridName: rule.gridName,
                actions: rule.actions,
                fromDate,
                toDate,
            }]))[0],
            count: totalRecords,
            totalRecords,
            newCount,
            validCount,
            lessThanOneCount,
            totalAllRecords,
            currentPage: targetingModal ? targetingPage.currentPage : page || 1,
            perPage: targetingModal ? (selectAll ? totalRecords : targetingPageSize) : perPage || totalRecords,
            totalPages: targetingModal ? targetingPage.totalPages : page > 0 && perPage > 0 ? (Math.ceil(totalRecords / perPage) || 1) : 1,
            ...(targetingModal && { serverPaginated: !selectAll }),
            data,
        });
    } catch (error) {
        if (error?.code === "INVALID_RECOMMENDATION_DATE_RANGE") {
            return res.status(400).send({ isSuccess: false, message: error.message });
        }
        recommendation_logs({ message: `[getRecommendationData Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

exports.fetchRecommendationData = async ({ configId, profileId, ruleId, models, adType, fromDate, toDate, onBatch, batchSize = 500, includeSeenStatus = true, preloadedRule }) => {

    if (onBatch && (!Number.isInteger(batchSize) || batchSize < 1)) throw new Error("Invalid recommendation batch size.");

    const { campaignSchema, placementSchema, targetingSchema, searchTermSchema, productAdsSchema: modelProductAdsSchema } = models;
    const { adTypeCampaignSchema, adTypePlacementSchema, adTypeTargetingSchema, adTypeSearchTermSchema, adTypeProductAdsSchema } = models;

    const rule = preloadedRule ?? await recommendationRuleSchema.findOne({ _id: ruleId, configId, profileId, isActive: true }).lean();

    if (!rule) throw new Error("Rule not found.");

    let model = null;

    if (rule.gridName === "Campaign") model = campaignSchema ?? adTypeCampaignSchema;
    if (rule.gridName === "Placement") model = placementSchema ?? adTypePlacementSchema;
    if (rule.gridName === "Targeting") model = targetingSchema ?? adTypeTargetingSchema;
    if (rule.gridName === "Search Term") model = searchTermSchema ?? adTypeSearchTermSchema;
    if (rule.gridName === "Products") model = modelProductAdsSchema ?? adTypeProductAdsSchema;

    if (!model) throw new Error("Invalid grid type.");

    let query = {
        configId: rule.configId,
        profileId: rule.profileId
    };

    const currentDate = moment.tz(rule.timezone).format("YYYY-MM-DD");

    const dateRange = getRecommendationDateOverride({ fromDate, toDate });
    if (!dateRange) {
        const ruleDates = getRuleDate(rule.timezone, rule.reportDate);
        fromDate = ruleDates?.fromDate;
        toDate = ruleDates?.toDate;
    }

    if (dateRange || rule.reportDate !== "LIFETIME") {
        query.reportDate = { $gte: fromDate, $lte: toDate };
    } else {
        toDate = currentDate;
    }

    if (rule.gridName === "Targeting") {
        const result = await getTargetingRecommendationDetails({
            query, fromDate, toDate, rule, adType,
            processBatch: onBatch ? items => onBatch(items, { rule, fromDate, toDate }) : undefined,
            batchSize, includeSeenStatus,
            models: {
                adTypeCampaignSchema: campaignSchema ?? adTypeCampaignSchema,
                adTypeAdGroupSchema: models.adGroupSchema ?? models.adTypeAdGroupSchema,
                adTypeTargetingSchema: model,
            },
        });
        if (onBatch) return { rule, fromDate, toDate, data: [], ...result };
        return { rule, fromDate, toDate, data: result, newCount: result.filter(item => item.isNew).length };
    }

    if ((rule.gridName === "Placement" || rule.gridName === "Campaign") && hasOutOfBudgetCondition(rule)) {
        const { oobCampIds } = await getOutOfBudgetCampaignMap({
            configId: rule.configId,
            profileId: rule.profileId,
            rule,
            adType,
            adTypeCampaignSchema: campaignSchema ?? adTypeCampaignSchema
        });
        if (oobCampIds.length === 0) {
            return { rule, fromDate, toDate, data: [], count: 0, newCount: 0 };
        }
        query.campaignId = { $in: oobCampIds };
    }

    const searchTermSnapshot = Boolean(onBatch && !includeSeenStatus && adType === "SP" && rule.gridName === "Search Term");
    const pipeline = exports.recommendationPipeline(query, toDate, rule, adType, {
        hasExistingNotNew: includeSeenStatus ? undefined : false,
        searchTermSnapshot,
        outOfBudgetQualified: hasOutOfBudgetCondition(rule) && ["Campaign", "Placement"].includes(rule.gridName),
    });

    if (onBatch) {
        const cursor = model.aggregate(pipeline).allowDiskUse(true).cursor({ batchSize });
        let batch = [];
        let count = 0;
        let newCount = 0;
        let phase = "reading the first aggregate batch";
        try {
            for await (const item of cursor) {
                phase = "reading aggregate cursor batches";
                batch.push(item);
                count++;
                if (item.isNew) newCount++;
                if (batch.length === batchSize) {
                    await onBatch(batch, { rule, fromDate, toDate });
                    batch = [];
                }
            }
            if (batch.length) {
                phase = "writing the final snapshot batch";
                await onBatch(batch, { rule, fromDate, toDate });
            }
        } catch (error) {
            if (searchTermSnapshot) throw new Error(`SP Search Term snapshot failed while ${phase}: ${error.message}`, { cause: error });
            throw error;
        } finally {
            await cursor.close();
        }
        return { rule, fromDate, toDate, data: [], count, newCount };
    }

    pipeline.push({ $facet: { data: [], newCount: [{ $match: { isNew: true } }, { $count: "count" }] } });

    const result = await model.aggregate(pipeline).allowDiskUse(true);

    const data = result?.[0]?.data || [];
    const newCount = result?.[0]?.newCount?.[0]?.count || 0;

    return {
        rule,
        fromDate,
        toDate,
        data,
        newCount,
    };
};

exports.getTotalRecommendationCount = async (req, res) => {
    try {
        const configId = req?.config?.configId || req?.headers?.["x-config-id"] || req?.body?.configId;
        const profileId = req?.body?.profileId;
        const adType = req?.adType;

        if (!profileId) {
            return res.status(203).send({ isSuccess: false, message: "profileId is required." });
        }

        const computed = await computeRecommendationCountsForRequest(req);

        if (!computed.length) {
            return res.status(200).send({
                isSuccess: true,
                message: "No active rules found.",
                totalRules: 0,
                rulesWithNew: 0,
                totalNewCount: 0,
            });
        }

        const results = computed.map((item) => ({
            ruleId: item.rule._id,
            ruleName: item.rule.ruleName,
            gridName: item.rule.gridName,
            count: item.count,
            newCount: item.newCount,
        }));

        const rulesWithNew = results.filter((r) => r.newCount > 0).length;
        const totalNewCount = results.reduce((sum, r) => sum + r.newCount, 0);

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation count fetched successfully.",
            totalRules: results.length,
            rulesWithNew,
            totalNewCount,
            rules: results,
        });

    } catch (error) {
        if (error?.code === "INVALID_RECOMMENDATION_DATE_RANGE") {
            return res.status(400).send({ isSuccess: false, message: error.message });
        }
        recommendation_logs({ message: `[getTotalRecommendationCount Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};


exports.deleteRecommendation = async (req, res) => {
    const configId = req?.config?.configId;
    const profileId = req?.body?.profileId;
    const ruleId = req?.params?.ruleId;

    try {
        if (!ruleId) {
            return res.status(203).send({
                isSuccess: false,
                message: "ruleId is required.",
            });
        }

        if (!profileId) {
            return res.status(203).send({ isSuccess: false, message: "profileId is required." });
        }

        // Bound payload size and await each batch before requesting more rows.
        let deletionTime;
        const persistBatch = async (data, { rule }) => {
            deletionTime ??= moment.tz(rule?.timezone);
            const currentDate = deletionTime.format("YYYY-MM-DD");
            const currentTime = deletionTime.format("HH:mm:ss");
            const auditEntries = data.map((item) => ({
                event: "RECOMMENDATION_DISMISSED",
                message: `Recommendation dismissed: ${rule?.ruleName}`,
                userId: req?.user?.id,
                configId, profileId, resourceType: "recommendation rule", resourceId: String(ruleId),
                operationId: req.auditOperationId,
                metadata: {
                    ruleName: rule?.ruleName,
                    gridName: rule?.gridName,
                    fromDate: rule?.fromDate,
                    toDate: rule?.toDate,
                    campaignName: item?.campaignName ?? null,
                    adGroupName: item?.adGroupName ?? null,
                    keywordType: item?.keywordType ?? null,
                    targeting: item?.targeting ?? null,
                    matchType: item?.matchType ?? null,
                    placement: item?.placement ?? null,
                    searchTerm: item?.searchTerm ?? null,
                    budget: item?.budget ?? null,
                    placementBid: item?.placementBid ?? null,
                    targetingBid: item?.targetingBid ?? null,
                    impressions: item?.impressions ?? null,
                    clicks: item?.clicks ?? null,
                    spend: item?.spend ?? null,
                    sales: item?.sales ?? null,
                    cpc: item?.cpc ?? null,
                    ctr: item?.ctr ?? null,
                    cvr: item?.cvr ?? null,
                    orders: item?.orders ?? null,
                    acos: item?.acos ?? null,
                    roas: item?.roas ?? null
                },
            }));

            // 2. Prepare bulk insert/update rows
            const bulkOps = data.map((item) => ({
                updateOne: {
                    filter: {
                        configId: rule.configId,
                        profileId: rule.profileId,
                        userId: rule.userId,
                        ruleSchema: rule.gridName,
                        ruleId: rule._id,
                        ruleDate: currentDate,
                        ruleTime: currentTime,
                        type: req?.adType,
                        campaignId: item?.campaignId || null,
                        adGroupId: item?.adGroupId || null,
                        keywordId: item?.keywordId || null,
                        adId: item?.adId || null,
                        asins: item?.asins || null,
                        sku: item?.sku || null,
                        targetId: item?.targetId || null,
                        placement: item?.placement || null,
                        searchTerm: item?.searchTerm || null
                    },
                    update: {
                        $set: {
                            name: item?.campaignName || item?.name || "",
                            adGroupName: item?.adGroupName || "",
                            targetName: item?.targeting || "",
                            targetType: item?.matchType || "",
                            changed: "Deleted",
                            oldValue: "",
                            newValue: "",
                            isDeleted: true
                        }
                    },
                    upsert: true
                }
            }));

            // 3. Insert all rows
            if (bulkOps.length) {
                await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);
                await logAuditBatch(auditEntries);
            }

        };
        await exports.fetchRecommendationData({
            configId, profileId, ruleId, models: req?.models, adType: req?.adType,
            batchSize: 500, onBatch: persistBatch,
        });

        if (typeof recommendationRuleSchema?.findOneAndDelete === "function") {
            const deletedRule = await recommendationRuleSchema.findOneAndDelete({
                _id: ruleId,
                ...(configId && { configId }),
            });
            if (deletedRule && typeof logAudit === "function") {
                await logAudit("RECOMMENDATION_RULE_DELETION", `Deleted recommendation rule: ${deletedRule?.ruleName}`, {
                    ruleName: deletedRule?.ruleName,
                }, req?.user?.id);
            }
        }

        if (typeof recommandationStatusSchema?.deleteMany === "function") {
            await recommandationStatusSchema.deleteMany({ ruleId });
        }
        if (typeof recommandationCampaignByRuleSchema?.deleteMany === "function") {
            await recommandationCampaignByRuleSchema.deleteMany({ ruleId });
        }

        if (profileId) {
            try { await deletePatternWithLog(`rec_counts:*_${profileId}_*`); } catch (_) { }
        }

        return res.status(200).send({
            isSuccess: true,
            message: "Recommendation deleted successfully.",
        });

    } catch (error) {
        recommendation_logs({ message: `[deleteRecommendation Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

exports.applyRuleRecommendation = async (req, res) => {
    const configId = req?.config?.configId;
    const ruleId = req?.params?.ruleId;
    const { profileId, items = [], operationId: requestedOperationId } = req?.body
    const operationId = JSON.stringify([ruleId,
        typeof requestedOperationId === "string" && requestedOperationId.length <= 200 && requestedOperationId.trim()
            ? requestedOperationId.trim() : crypto.randomUUID()]);
    const adType = req?.adType;

    try {
        if (!ruleId) return res.status(203).send({ isSuccess: false, message: "Rule Id is required." });

        const rule = await recommendationRuleSchema.findOne({ _id: ruleId, configId, profileId, isActive: true, isDeleted: false, }).lean();
        if (!rule) return res.status(203).send({ isSuccess: false, message: "Rule not found." });

        if (!rule?.actions || !rule.actions.filter((a) => a && a.actionName && String(a.actionName).toLowerCase() !== "none").length) {
            return res.status(200).send({
                isSuccess: true,
                message: "No actions configured for this recommendation.",
                data: [],
            });
        }

        const profile = await getProfile(configId, profileId);
        if (!profile) return res.status(203).send({ isSuccess: false, message: "Profile not found." });

        const checkConfigAds = await getAccessToken(configId);
        if (!checkConfigAds) return res.status(203).send({ isSuccess: false, message: "Access token not found. Please try again later." });

        if (!items.length) return res.status(203).send({ isSuccess: false, message: "Items not found." });

        let result = [];

        /** Grid based handler */
        if (rule?.gridName === "Campaign") {
            result = await applyCampaignRecommendation(rule, items, profile, checkConfigAds, adType, operationId);
        }

        if (rule.gridName === "Placement") {
            result = await applyPlacementRecommendation(rule, items, profile, checkConfigAds, adType, operationId);
        }

        if (rule.gridName === "Targeting") {
            result = await applyTargetingRecommendation(rule, items, profile, checkConfigAds, adType, operationId);
        }

        if (rule.gridName === "Search Term") {
            result = await applySearchTermRecommendation(rule, items, profile, checkConfigAds, adType, operationId);
        }

        if (rule.gridName === "Products") {
            result = await applyProductRecommendation(rule, items, profile, checkConfigAds, adType, operationId);
        }

        const appliedKeys = new Set((result?.appliedItems || []).map(item => JSON.stringify(item)));
        const auditEntries = items.filter((item) => appliedKeys.has(
            JSON.stringify(getRecommendationApplyIdentity(item, adType))
        )).map((item) => ({
            event: "RECOMMENDATION_APPLIED",
            message: `Recommendation applied: ${rule?.ruleName}`,
            userId: req?.user?.id,
            configId, profileId, resourceType: "recommendation rule", resourceId: String(ruleId),
            operationId: req.auditOperationId,
            metadata: {
                ruleName: rule?.ruleName,
                gridName: rule?.gridName,
                fromDate: rule?.fromDate,
                toDate: rule?.toDate,
                campaignName: item?.campaignName ?? null,
                adGroupName: item?.adGroupName ?? null,
                keywordType: item?.keywordType ?? null,
                targeting: item?.targeting ?? null,
                matchType: item?.matchType ?? null,
                placement: item?.placement ?? null,
                searchTerm: item?.searchTerm ?? null,
                budget: item?.budget ?? null,
                placementBid: item?.placementBid ?? null,
                targetingBid: item?.targetingBid ?? null,
                impressions: item?.impressions ?? null,
                clicks: item?.clicks ?? null,
                spend: item?.spend ?? null,
                sales: item?.sales ?? null,
                cpc: item?.cpc ?? null,
                ctr: item?.ctr ?? null,
                cvr: item?.cvr ?? null,
                orders: item?.orders ?? null,
                acos: item?.acos ?? null,
                roas: item?.roas ?? null,
                targetId: item?.targetId ?? null,
                adId: item?.adId ?? null,
                asins: item?.asins ?? null,
                sku: item?.sku ?? null,
            }
        }));

        if (auditEntries.length) {
            await logAuditBatch(auditEntries);
        }

        if (profileId) {
            try { await deletePatternWithLog(`rec_counts:*_${profileId}_*`); } catch (_) { }
        }

        return res.status(200).send({
            isSuccess: Boolean(result?.isSuccess),
            message: result?.message || "Recommendation action was not confirmed.",
            data: result,
        });

    } catch (error) {
        recommendation_logs({ message: `[applyRuleRecommendation Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
        return res.status(203).send({
            isSuccess: false,
            message: "Something went wrong, please try again!",
            error: "An internal server error occurred",
        });
    }
};

const { confirmedRecommendationIndexes } = require("../helper/recommendationAmazonConfirmation");

const getRecommendationApplyIdentity = (item, adType) => ({
    adType,
    campaignId: item?.campaignId,
    adGroupId: item?.adGroupId,
    adId: item?.adId,
    targetId: item?.targetId,
    targeting: item?.targeting,
    placement: item?.placement,
    searchTerm: item?.searchTerm,
    keywordId: item?.keywordId
});

const confirmRecommendationChunk = (response, payload, chunk, results, options) => {
    const confirmed = confirmedRecommendationIndexes(response, payload, options).map(index => chunk[index]);
    if (confirmed.length < chunk.length) {
        results.push({ isSuccess: false, count: chunk.length - confirmed.length, message: "Amazon did not confirm every item" });
    }
    return confirmed;
};

const summarizeRecommendationApply = (items, confirmedItems, results, adType, subject) => {
    const appliedItems = Array.from(confirmedItems, item => getRecommendationApplyIdentity(item, adType));
    const appliedCount = appliedItems.length;
    const failed = results.some(result => !result?.isSuccess) || appliedCount < items.length;
    return {
        isSuccess: appliedCount > 0,
        message: appliedCount === 0
            ? 'Failed to apply recommendation to ' + subject
            : failed ? 'Applied to ' + appliedCount + ' of ' + items.length + ' ' + subject
                : 'Applied to all ' + appliedCount + ' ' + subject,
        appliedItems,
        appliedCount
    };
};

const chunkArray = (array, size = 1000) => {
    const chunks = [];
    for (let i = 0; i < array.length; i += size) {
        chunks.push(array.slice(i, i + size));
    }
    return chunks;
};

const SP_PLACEMENT_MAP = {
    "Top of Search": "PLACEMENT_TOP",
    "Rest of Search": "PLACEMENT_REST_OF_SEARCH",
    "Product Pages": "PLACEMENT_PRODUCT_PAGE",
    "Product Page": "PLACEMENT_PRODUCT_PAGE",
};

const safeInsertRecommendationHistory = (docs, operationId) =>
    insertOperationHistory(campaignChangeHistorySchema, docs, operationId);

const applyCampaignRecommendation = async (rule, items, profile, checkConfigAds, adType, operationId) => {
    const action = rule?.actions?.[0] ?? null;
    if (!action) return { isSuccess: false, message: "No action found" };

    const budgetThreshold = await getRuleSettings(rule?.configId, rule?.profileId, "budgetRuleSetting");
    const now = moment().tz(profile.timezone || "UTC");
    const currentDate = now.format("YYYY-MM-DD");
    const currentTime = now.format("HH:mm");

    const results = [];
    const appliedItems = new Set();

    // ─── BUDGET ACTIONS (SetBudget, IncreaseBudget, DecreaseBudget) ─────────
    if (['SetBudget', 'IncreaseBudget', 'DecreaseBudget'].includes(action?.actionName)) {
        const validCampaigns = [];

        for (const item of items) {
            let actionValue = parseFloat(action?.actionValue ?? 0);
            if (action?.actionValueType === "Percentage") {
                actionValue = (parseFloat(item?.budget ?? 0) * actionValue) / 100;
            }
            if (action?.actionName === "IncreaseBudget") {
                actionValue = parseFloat(item?.budget ?? 0) + actionValue;
            }
            if (action?.actionName === "DecreaseBudget") {
                actionValue = parseFloat(item?.budget ?? 0) - actionValue;
            }
            if (budgetThreshold?.maxBudget && actionValue > budgetThreshold?.maxBudget) {
                actionValue = budgetThreshold?.maxBudget;
            }
            if (budgetThreshold?.minBudget && actionValue < budgetThreshold?.minBudget) {
                actionValue = budgetThreshold?.minBudget;
            }
            if (actionValue < 1) actionValue = 1;
            actionValue = parseFloat(Number(actionValue).toFixed(2));

            if (actionValue > 0) {
                validCampaigns.push({ item, actionValue });
            }
        }

        if (!validCampaigns.length) {
            return { isSuccess: false, message: "No valid campaign budget adjustments found" };
        }

        if (adType === "SP") {
            const chunks = chunkArray(validCampaigns, 1000);
            for (const chunk of chunks) {
                try {
                    const payload = {
                        campaigns: chunk.map(({ item, actionValue }) => ({
                            campaignId: String(item.campaignId),
                            budget: { budget: actionValue, budgetType: "DAILY" },
                        }))
                    };
                    const response = await retryWithBackoff(() => amazonAxios({
                        method: "PUT",
                        url: `${profile.amazonUrl}/sp/campaigns`,
                        headers: {
                            "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                            "Amazon-Advertising-API-Scope": profile.profileId,
                            "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                            "Prefer": "return=representation",
                            "Accept": "application/vnd.spCampaign.v3+json",
                            "Content-Type": "application/vnd.spCampaign.v3+json",
                        },
                        data: payload,
                        meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                    }));

                    const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                    if (confirmed.length) {
                        const bulkOps = confirmed.map(({ item, actionValue }) => ({
                            updateOne: {
                                filter: {
                                    configId: rule.configId,
                                    profileId: rule.profileId,
                                    userId: rule.userId,
                                    ruleSchema: "Campaign",
                                    ruleId: rule?._id,
                                    ruleDate: currentDate,
                                    ruleTime: currentTime,
                                    type: "SP",
                                    campaignId: item?.campaignId
                                },
                                update: {
                                    $set: {
                                        name: item?.campaignName,
                                        oldValue: item?.budget,
                                        newValue: actionValue,
                                        pendingSyncOperationId: operationId,
                                        changed: "Budget"
                                    }
                                },
                                upsert: true
                            }
                        }));
                        await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                        const historyDocs = confirmed.map(({ item, actionValue }) => ({
                            configId: profile?.configId,
                            profileId: profile?.profileId,
                            changeLevel: item?.campaignId,
                            changeType: "Update Camapign Budget",
                            oldValue: item?.budget,
                            newValue: actionValue,
                            updatedFrom: "Campaign",
                            userId: rule?.userId,
                            type: "SP",
                            source: "RECOMMENDATION",
                            createdAt: new Date(),
                        }));
                        await safeInsertRecommendationHistory(historyDocs, operationId);

                        const campBulkOps = confirmed.map(({ item, actionValue }) => ({
                            updateMany: {
                                filter: {
                                    configId: profile?.configId,
                                    profileId: profile?.profileId,
                                    campaignId: item?.campaignId,
                                },
                                update: {
                                    $set: {
                                        budget: Number(actionValue),
                                        dailyBudget: Number(actionValue),
                                        isOutOfBudget: false,
                                        status: "ENABLED",
                                        campaignStatus: "ENABLED",
                                        "budgetTracking.lastUsagePercentage": 0,
                                        "budgetTracking.lastUpdated": new Date(),
                                    }
                                }
                            }
                        }));
                        await campaignSchema.bulkWrite(campBulkOps).catch(() => { });

                        confirmed.forEach(({ item }) => appliedItems.add(item));
                    }
                } catch (err) {
                    if (err?.historyPersistenceFailure) throw err;
                    recommendation_logs({
                        log_type: "error",
                        message: `[applyCampaignRecommendation SP Budget Batch Error] ${err?.message || err}`
                    });
                    results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                }
            }
        } else {
            for (const { item, actionValue } of validCampaigns) {
                const res = adType === "SB"
                    ? await CampaignSBBudget(profile, checkConfigAds, rule, item, actionValue, operationId)
                    : await CampaignSDBudget(profile, checkConfigAds, rule, item, actionValue, operationId);
                results.push(res);
                if (res?.isSuccess) appliedItems.add(item);
            }
        }
    }
    // ─── STATUS ACTIONS (CampaignEnable, CampaignPause) ─────────────────────
    else if (['CampaignEnable', 'CampaignPause'].includes(action?.actionName)) {
        const newStatus = action?.actionName === "CampaignEnable" ? "ENABLED" : "PAUSED";

        if (adType === "SP") {
            const chunks = chunkArray(items, 1000);
            for (const chunk of chunks) {
                try {
                    const payload = {
                        campaigns: chunk.map(item => ({
                            campaignId: String(item.campaignId),
                            state: newStatus
                        }))
                    };
                    const response = await retryWithBackoff(() => amazonAxios({
                        method: "PUT",
                        url: `${profile.amazonUrl}/sp/campaigns`,
                        headers: {
                            "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                            "Amazon-Advertising-API-Scope": profile.profileId,
                            "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                            "Prefer": "return=representation",
                            "Accept": "application/vnd.spCampaign.v3+json",
                            "Content-Type": "application/vnd.spCampaign.v3+json",
                        },
                        data: payload,
                        meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                    }));

                    const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                    if (confirmed.length) {
                        const bulkOps = confirmed.map(item => ({
                            updateOne: {
                                filter: {
                                    configId: rule.configId,
                                    profileId: rule.profileId,
                                    userId: rule.userId,
                                    ruleSchema: "Campaign",
                                    ruleId: rule?._id,
                                    ruleDate: currentDate,
                                    ruleTime: currentTime,
                                    type: "SP",
                                    campaignId: item?.campaignId
                                },
                                update: {
                                    $set: {
                                        name: item?.campaignName,
                                        oldValue: item?.campaignStatus || item?.status,
                                        newValue: newStatus,
                                        pendingSyncOperationId: operationId,
                                        changed: "Status"
                                    }
                                },
                                upsert: true
                            }
                        }));
                        await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                        const historyDocs = confirmed.map(item => ({
                            configId: profile?.configId,
                            profileId: profile?.profileId,
                            changeLevel: item?.campaignId,
                            changeType: "Update Campaign Status",
                            oldValue: item?.campaignStatus || item?.status,
                            newValue: newStatus,
                            updatedFrom: "Campaign",
                            userId: rule?.userId,
                            type: "SP",
                            source: "RECOMMENDATION",
                            createdAt: new Date(),
                        }));
                        await safeInsertRecommendationHistory(historyDocs, operationId);

                        const campBulkOps = confirmed.map(item => ({
                            updateMany: {
                                filter: {
                                    configId: profile?.configId,
                                    profileId: profile?.profileId,
                                    campaignId: item?.campaignId,
                                },
                                update: {
                                    $set: {
                                        state: newStatus,
                                        status: newStatus,
                                        campaignStatus: newStatus,
                                        isOutOfBudget: false,
                                    }
                                }
                            }
                        }));
                        await campaignSchema.bulkWrite(campBulkOps).catch(() => { });

                        confirmed.forEach(item => appliedItems.add(item));
                    }
                } catch (err) {
                    if (err?.historyPersistenceFailure) throw err;
                    recommendation_logs({
                        log_type: "error",
                        message: `[applyCampaignRecommendation SP Status Batch Error] ${err?.message || err}`
                    });
                    results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                }
            }
        } else {
            for (const item of items) {
                const res = adType === "SB"
                    ? await CampaignSBStatus(profile, checkConfigAds, rule, item, newStatus, operationId)
                    : await CampaignSDStatus(profile, checkConfigAds, rule, item, newStatus, operationId);
                results.push(res);
                if (res?.isSuccess) appliedItems.add(item);
            }
        }
    } else {
        return { isSuccess: false, message: "Invalid action type" };
    }

    return summarizeRecommendationApply(items, appliedItems, results, adType, "campaigns");
};

const computeBidValue = (currentBid, action, bidThreshold) => {
    let actionValue = parseFloat(action?.actionValue ?? 0);
    const base = parseFloat(currentBid ?? 0);

    if (action?.actionValueType === "Percentage") {
        actionValue = base === 0 ? actionValue : (base * actionValue) / 100;
    }

    if (action?.actionName === "IncreaseBid") actionValue = base + actionValue;
    if (action?.actionName === "DecreaseBid") actionValue = Math.max(0, base - actionValue);
    if (action?.actionName === "SetBid") actionValue = actionValue;

    if (bidThreshold?.maxBid && actionValue > bidThreshold?.maxBid) actionValue = bidThreshold?.maxBid;
    if (bidThreshold?.minBid && actionValue < bidThreshold?.minBid) actionValue = bidThreshold?.minBid;

    return parseInt(actionValue, 10);
};

const applyPlacementRecommendation = async (rule, items, profile, checkConfigAds, adType, operationId) => {
    const actions = rule?.actions ?? [];
    const bidThreshold = await getRuleSettings(rule?.configId, rule?.profileId, "placementRuleSetting");
    const now = moment().tz(profile.timezone || "UTC");
    const currentDate = now.format("YYYY-MM-DD");
    const currentTime = now.format("HH:mm");

    const validEntries = [];
    for (const item of items) {
        const action = actions.find((a) => a?.placementType === item?.placement) ?? null;
        if (!action) continue;
        if (["IncreaseBid", "DecreaseBid", "SetBid"].includes(action?.actionName)) {
            const newBid = computeBidValue(item?.placementBid, action, bidThreshold);
            if (newBid >= 0) {
                const placementPredicate = SP_PLACEMENT_MAP[item?.placement] || item?.placement;
                validEntries.push({ item, action, newBid, placementPredicate });
            }
        }
    }

    if (!validEntries.length) {
        return { isSuccess: false, message: "No valid placement adjustments found" };
    }

    const results = [];
    const appliedItems = new Set();

    if (adType === "SP") {
        const chunks = chunkArray(validEntries, 1000);
        for (const chunk of chunks) {
            try {
                const payload = {
                    campaigns: chunk.map(({ item, placementPredicate, newBid }) => ({
                        campaignId: String(item.campaignId),
                        dynamicBidding: {
                            placementBidding: [
                                { placement: placementPredicate, percentage: newBid }
                            ]
                        }
                    }))
                };
                const response = await retryWithBackoff(() => amazonAxios({
                    method: "PUT",
                    url: `${profile.amazonUrl}/sp/campaigns`,
                    headers: {
                        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                        "Amazon-Advertising-API-Scope": profile.profileId,
                        "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                        "Prefer": "return=representation",
                        "Accept": "application/vnd.spCampaign.v3+json",
                        "Content-Type": "application/vnd.spCampaign.v3+json",
                    },
                    data: payload,
                    meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                }));

                const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                if (confirmed.length) {
                    const bulkOps = confirmed.map(({ item, newBid }) => ({
                        updateOne: {
                            filter: {
                                configId: rule?.configId,
                                profileId: rule?.profileId,
                                userId: rule?.userId,
                                ruleSchema: "Placement",
                                ruleId: rule?._id,
                                ruleDate: currentDate,
                                ruleTime: currentTime,
                                type: "SP",
                                campaignId: item?.campaignId,
                                placement: item?.placement,
                            },
                            update: {
                                $set: {
                                    name: item?.campaignName,
                                    oldValue: item?.placementBid,
                                    newValue: newBid,
                                    pendingSyncOperationId: operationId,
                                    changed: "PlacementBid",
                                }
                            },
                            upsert: true
                        }
                    }));
                    await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                    const historyDocs = confirmed.map(({ item, newBid }) => ({
                        configId: profile?.configId,
                        profileId: profile?.profileId,
                        changeLevel: item?.campaignId,
                        changeType: `Update ${item?.placement || "Placement"} Placement Bid`,
                        oldValue: item?.placementBid,
                        newValue: newBid,
                        updatedFrom: "Placement",
                        userId: rule?.userId,
                        type: "SP",
                        source: "RECOMMENDATION",
                        createdAt: new Date(),
                    }));
                    await safeInsertRecommendationHistory(historyDocs, operationId);

                    const placementBulkOps = confirmed.map(({ item, newBid }) => ({
                        updateMany: {
                            filter: {
                                configId: profile?.configId,
                                profileId: profile?.profileId,
                                campaignId: item?.campaignId,
                                placement: item?.placement,
                            },
                            update: {
                                $set: {
                                    placementModifier: Number(newBid),
                                    percentage: Number(newBid),
                                }
                            }
                        }
                    }));
                    await placementSchema.bulkWrite(placementBulkOps).catch(() => { });

                    confirmed.forEach(({ item }) => appliedItems.add(item));
                }
            } catch (err) {
                if (err?.historyPersistenceFailure) throw err;
                recommendation_logs({
                    log_type: "error",
                    message: `[applyPlacementRecommendation SP Batch Error] ${err?.message || err}`
                });
                results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
            }
        }
    } else {
        for (const { item, newBid } of validEntries) {
            const res = await PlacementSBBid(profile, checkConfigAds, rule, item, newBid, operationId);
            results.push(res);
            if (res?.isSuccess) appliedItems.add(item);
        }
    }

    return summarizeRecommendationApply(items, appliedItems, results, adType, "placements");
};

const applyTargetingRecommendation = async (rule, items, profile, checkConfigAds, adType, operationId) => {
    const action = rule?.actions?.[0] ?? null;
    if (!action) return { isSuccess: false, message: "No action found" };

    const bidThreshold = await getRuleSettings(rule?.configId, rule?.profileId, "targetingRuleSetting");
    const now = moment().tz(profile.timezone || "UTC");
    const currentDate = now.format("YYYY-MM-DD");
    const currentTime = now.format("HH:mm");

    const results = [];
    const appliedItems = new Set();

    // ─── BID ACTIONS (IncreaseBid, DecreaseBid, SetBid) ─────────────────────
    if (['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(action?.actionName)) {
        const validEntries = [];
        const marketMin = getMarketplaceMinBid(profile?.currencyCode, profile?.countryCode);
        const minAllowed = Math.max(marketMin, (bidThreshold?.minBid && Number(bidThreshold.minBid) > 0) ? Number(bidThreshold.minBid) : marketMin);

        for (const item of items) {
            let actionValue = parseFloat(action?.actionValue ?? 0);
            if (action?.actionValueType === "Percentage") {
                actionValue = (parseFloat(item?.targetingBid ?? 0) * actionValue) / 100;
            }
            if (action?.actionName === "IncreaseBid") actionValue = parseFloat(item?.targetingBid ?? 0) + actionValue;
            if (action?.actionName === "DecreaseBid") actionValue = parseFloat(item?.targetingBid ?? 0) - actionValue;

            if (bidThreshold?.maxBid && actionValue > Number(bidThreshold.maxBid)) actionValue = Number(bidThreshold.maxBid);
            if (actionValue < minAllowed) actionValue = minAllowed;
            actionValue = parseFloat(Number(actionValue).toFixed(2));

            validEntries.push({ item, actionValue });
        }

        if (adType === "SP") {
            const targetEntries = validEntries.filter(e => e.item?.targetId?.startsWith("T-"));
            const keywordEntries = validEntries.filter(e => e.item?.targetId?.startsWith("K-"));

            if (targetEntries.length) {
                const chunks = chunkArray(targetEntries, 1000);
                for (const chunk of chunks) {
                    try {
                        const payload = {
                            targetingClauses: chunk.map(({ item, actionValue }) => ({
                                targetId: item.targetId.replace("T-", ""),
                                bid: Number(actionValue)
                            }))
                        };
                        const response = await retryWithBackoff(() => amazonAxios({
                            method: "PUT",
                            url: `${profile.amazonUrl}/sp/targets`,
                            headers: {
                                "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                "Amazon-Advertising-API-Scope": profile.profileId,
                                "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                "Content-Type": "application/vnd.sptargetingClause.v3+json",
                                "Accept": "application/vnd.sptargetingClause.v3+json",
                            },
                            data: payload,
                            meta: { configId: rule.configId, tokenKey: "adsAccessToken" }
                        }));
                        const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                        if (confirmed.length) {
                            const bulkOps = confirmed.map(({ item, actionValue }) => ({
                                updateOne: {
                                    filter: {
                                        configId: rule?.configId,
                                        profileId: rule?.profileId,
                                        userId: rule?.userId,
                                        ruleSchema: "Targeting",
                                        ruleId: rule?._id,
                                        ruleDate: currentDate,
                                        ruleTime: currentTime,
                                        type: "SP",
                                        campaignId: item?.campaignId,
                                        adGroupId: item?.adGroupId,
                                        targetId: item?.targetId,
                                    },
                                    update: {
                                        $set: {
                                            name: item?.campaignName,
                                            adGroupName: item?.adGroupName,
                                            targetName: item?.targeting,
                                            targetType: item?.matchType || item?.targetType || item?.keywordType,
                                            oldValue: item?.targetingBid,
                                            newValue: actionValue,
                                            pendingSyncOperationId: operationId,
                                            changed: "TargetingBid",
                                        }
                                    },
                                    upsert: true
                                }
                            }));
                            await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                            const historyDocs = confirmed.map(({ item, actionValue }) => ({
                                configId: profile?.configId,
                                profileId: profile?.profileId,
                                changeLevel: item?.campaignId,
                                changeType: "Update Targeting Bid",
                                targeting: item?.targeting,
                                matchType: item?.matchType || item?.targetType || item?.keywordType,
                                targetId: item?.targetId ? String(item.targetId).replace(/^[TK]-/, "") : null,
                                historyEntityId: item?.targetId,
                                adGroupId: item?.adGroupId,
                                oldValue: item?.targetingBid,
                                newValue: actionValue,
                                updatedFrom: "Targeting",
                                userId: rule?.userId,
                                type: "SP",
                                source: "RECOMMENDATION",
                                createdAt: new Date(),
                            }));
                            await safeInsertRecommendationHistory(historyDocs, operationId);

                            const targetBulkOps = confirmed.map(({ item, actionValue }) => {
                                return {
                                    updateMany: {
                                        filter: {
                                            configId: profile?.configId,
                                            profileId: profile?.profileId,
                                            campaignId: item?.campaignId ?? null,
                                            adGroupId: item?.adGroupId ?? null,
                                            targetId: item.targetId,
                                        },
                                        update: {
                                            $set: {
                                                keywordBid: Number(actionValue),
                                                bid: Number(actionValue),
                                            }
                                        }
                                    }
                                };
                            });
                            await targetingSchema.bulkWrite(targetBulkOps).catch(() => { });

                            confirmed.forEach(({ item }) => appliedItems.add(item));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applyTargetingRecommendation SP Target Bid Batch Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }

            if (keywordEntries.length) {
                const chunks = chunkArray(keywordEntries, 1000);
                for (const chunk of chunks) {
                    try {
                        const payload = {
                            keywords: chunk.map(({ item, actionValue }) => ({
                                keywordId: item.targetId.replace("K-", ""),
                                bid: Number(actionValue)
                            }))
                        };
                        const response = await retryWithBackoff(() => amazonAxios({
                            method: "PUT",
                            url: `${profile.amazonUrl}/sp/keywords`,
                            headers: {
                                "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                "Amazon-Advertising-API-Scope": profile.profileId,
                                "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                "Content-Type": "application/vnd.spKeyword.v3+json",
                                "Accept": "application/vnd.spKeyword.v3+json",
                            },
                            data: payload,
                            meta: { configId: rule.configId, tokenKey: "adsAccessToken" }
                        }));
                        const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                        if (confirmed.length) {
                            const bulkOps = confirmed.map(({ item, actionValue }) => ({
                                updateOne: {
                                    filter: {
                                        configId: rule?.configId,
                                        profileId: rule?.profileId,
                                        userId: rule?.userId,
                                        ruleSchema: "Targeting",
                                        ruleId: rule?._id,
                                        ruleDate: currentDate,
                                        ruleTime: currentTime,
                                        type: "SP",
                                        campaignId: item?.campaignId,
                                        adGroupId: item?.adGroupId,
                                        targetId: item?.targetId,
                                    },
                                    update: {
                                        $set: {
                                            name: item?.campaignName,
                                            adGroupName: item?.adGroupName,
                                            targetName: item?.targeting,
                                            targetType: item?.matchType || item?.targetType || item?.keywordType,
                                            oldValue: item?.targetingBid,
                                            newValue: actionValue,
                                            pendingSyncOperationId: operationId,
                                            changed: "TargetingBid",
                                        }
                                    },
                                    upsert: true
                                }
                            }));
                            await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                            const historyDocs = confirmed.map(({ item, actionValue }) => ({
                                configId: profile?.configId,
                                profileId: profile?.profileId,
                                changeLevel: item?.campaignId,
                                changeType: "Update Targeting Bid",
                                targeting: item?.targeting,
                                matchType: item?.matchType || item?.targetType || item?.keywordType,
                                targetId: item?.targetId ? String(item.targetId).replace(/^[TK]-/, "") : null,
                                historyEntityId: item?.targetId,
                                adGroupId: item?.adGroupId,
                                oldValue: item?.targetingBid,
                                newValue: actionValue,
                                updatedFrom: "Targeting",
                                userId: rule?.userId,
                                type: "SP",
                                source: "RECOMMENDATION",
                                createdAt: new Date(),
                            }));
                            await safeInsertRecommendationHistory(historyDocs, operationId);

                            const keywordBulkOps = confirmed.map(({ item, actionValue }) => {
                                return {
                                    updateMany: {
                                        filter: {
                                            configId: profile?.configId,
                                            profileId: profile?.profileId,
                                            campaignId: item?.campaignId ?? null,
                                            adGroupId: item?.adGroupId ?? null,
                                            targetId: item.targetId,
                                        },
                                        update: {
                                            $set: {
                                                keywordBid: Number(actionValue),
                                                bid: Number(actionValue),
                                            }
                                        }
                                    }
                                };
                            });
                            await targetingSchema.bulkWrite(keywordBulkOps).catch(() => { });

                            confirmed.forEach(({ item }) => appliedItems.add(item));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applyTargetingRecommendation SP Keyword Bid Batch Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }
        } else {
            for (const { item, actionValue } of validEntries) {
                const res = adType === "SB"
                    ? await TargetingSBBid(profile, checkConfigAds, rule, item, actionValue, operationId)
                    : await TargetingSDBid(profile, checkConfigAds, rule, item, actionValue, operationId);
                results.push(res);
                if (res?.isSuccess) appliedItems.add(item);
            }
        }
    }
    // ─── STATUS ACTIONS (EnableTargeting, PauseTargeting) ───────────────────
    else if (['EnableTargeting', 'PauseTargeting'].includes(action?.actionName)) {
        const newStatus = action?.actionName === "EnableTargeting" ? "ENABLED" : "PAUSED";

        if (adType === "SP") {
            const targetEntries = items.filter(it => it?.targetId?.startsWith("T-"));
            const keywordEntries = items.filter(it => it?.targetId?.startsWith("K-"));

            if (targetEntries.length) {
                const chunks = chunkArray(targetEntries, 1000);
                for (const chunk of chunks) {
                    try {
                        const payload = {
                            targetingClauses: chunk.map(item => ({
                                targetId: item.targetId.replace("T-", ""),
                                state: newStatus
                            }))
                        };
                        const response = await retryWithBackoff(() => amazonAxios({
                            method: "PUT",
                            url: `${profile.amazonUrl}/sp/targets`,
                            headers: {
                                "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                "Amazon-Advertising-API-Scope": profile.profileId,
                                "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                "Content-Type": "application/vnd.sptargetingClause.v3+json",
                                "Accept": "application/vnd.sptargetingClause.v3+json",
                            },
                            data: payload,
                            meta: { configId: rule.configId, tokenKey: "adsAccessToken" }
                        }));
                        const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                        if (confirmed.length) {
                            const bulkOps = confirmed.map(item => ({
                                updateOne: {
                                    filter: {
                                        configId: rule?.configId,
                                        profileId: rule?.profileId,
                                        userId: rule?.userId,
                                        ruleSchema: "Targeting",
                                        ruleId: rule?._id,
                                        ruleDate: currentDate,
                                        ruleTime: currentTime,
                                        type: "SP",
                                        campaignId: item?.campaignId,
                                        adGroupId: item?.adGroupId,
                                        targetId: item?.targetId,
                                    },
                                    update: {
                                        $set: {
                                            name: item?.campaignName,
                                            adGroupName: item?.adGroupName,
                                            targetName: item?.targeting,
                                            targetType: item?.matchType || item?.targetType || item?.keywordType,
                                            oldValue: item?.keywordStatus || item?.status,
                                            newValue: newStatus,
                                            pendingSyncOperationId: operationId,
                                            changed: "TargetingStatus",
                                        }
                                    },
                                    upsert: true
                                }
                            }));
                            await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                            const historyDocs = confirmed.map(item => ({
                                configId: profile?.configId,
                                profileId: profile?.profileId,
                                changeLevel: item?.campaignId,
                                changeType: "Update Targeting Status",
                                targeting: item?.targeting,
                                matchType: item?.matchType || item?.targetType || item?.keywordType,
                                targetId: item?.targetId ? String(item.targetId).replace(/^[TK]-/, "") : null,
                                historyEntityId: item?.targetId,
                                adGroupId: item?.adGroupId,
                                oldValue: item?.keywordStatus || item?.status,
                                newValue: newStatus,
                                updatedFrom: "Targeting",
                                userId: rule?.userId,
                                type: "SP",
                                source: "RECOMMENDATION",
                                createdAt: new Date(),
                            }));
                            await safeInsertRecommendationHistory(historyDocs, operationId);

                            const statusBulkOps = confirmed.map(item => {
                                return {
                                    updateMany: {
                                        filter: {
                                            configId: profile?.configId,
                                            profileId: profile?.profileId,
                                            campaignId: item?.campaignId ?? null,
                                            adGroupId: item?.adGroupId ?? null,
                                            targetId: item.targetId,
                                        },
                                        update: {
                                            $set: {
                                                status: newStatus,
                                                state: newStatus,
                                            }
                                        }
                                    }
                                };
                            });
                            await targetingSchema.bulkWrite(statusBulkOps).catch(() => { });


                            confirmed.forEach(item => appliedItems.add(item));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applyTargetingRecommendation SP Target Status Batch Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }

            if (keywordEntries.length) {
                const chunks = chunkArray(keywordEntries, 1000);
                for (const chunk of chunks) {
                    try {
                        const payload = {
                            keywords: chunk.map(item => ({
                                keywordId: item.targetId.replace("K-", ""),
                                state: newStatus
                            }))
                        };
                        const response = await retryWithBackoff(() => amazonAxios({
                            method: "PUT",
                            url: `${profile.amazonUrl}/sp/keywords`,
                            headers: {
                                "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                "Amazon-Advertising-API-Scope": profile.profileId,
                                "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                "Content-Type": "application/vnd.spKeyword.v3+json",
                                "Accept": "application/vnd.spKeyword.v3+json",
                            },
                            data: payload,
                            meta: { configId: rule.configId, tokenKey: "adsAccessToken" }
                        }));
                        const confirmed = confirmRecommendationChunk(response, payload, chunk, results);
                        if (confirmed.length) {
                            const bulkOps = confirmed.map(item => ({
                                updateOne: {
                                    filter: {
                                        configId: rule?.configId,
                                        profileId: rule?.profileId,
                                        userId: rule?.userId,
                                        ruleSchema: "Targeting",
                                        ruleId: rule?._id,
                                        ruleDate: currentDate,
                                        ruleTime: currentTime,
                                        type: "SP",
                                        campaignId: item?.campaignId,
                                        adGroupId: item?.adGroupId,
                                        targetId: item?.targetId,
                                    },
                                    update: {
                                        $set: {
                                            name: item?.campaignName,
                                            adGroupName: item?.adGroupName,
                                            targetName: item?.targeting,
                                            targetType: item?.matchType || item?.targetType || item?.keywordType,
                                            oldValue: item?.keywordStatus || item?.status,
                                            newValue: newStatus,
                                            pendingSyncOperationId: operationId,
                                            changed: "TargetingStatus",
                                        }
                                    },
                                    upsert: true
                                }
                            }));
                            await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                            const historyDocs = confirmed.map(item => ({
                                configId: profile?.configId,
                                profileId: profile?.profileId,
                                changeLevel: item?.campaignId,
                                changeType: "Update Targeting Status",
                                targeting: item?.targeting,
                                matchType: item?.matchType || item?.targetType || item?.keywordType,
                                targetId: item?.targetId ? String(item.targetId).replace(/^[TK]-/, "") : null,
                                historyEntityId: item?.targetId,
                                adGroupId: item?.adGroupId,
                                oldValue: item?.keywordStatus || item?.status,
                                newValue: newStatus,
                                updatedFrom: "Targeting",
                                userId: rule?.userId,
                                type: "SP",
                                source: "RECOMMENDATION",
                                createdAt: new Date(),
                            }));
                            await safeInsertRecommendationHistory(historyDocs, operationId);

                            const keywordStatusBulkOps = confirmed.map(item => {
                                return {
                                    updateMany: {
                                        filter: {
                                            configId: profile?.configId,
                                            profileId: profile?.profileId,
                                            campaignId: item?.campaignId ?? null,
                                            adGroupId: item?.adGroupId ?? null,
                                            targetId: item.targetId,
                                        },
                                        update: {
                                            $set: {
                                                status: newStatus,
                                                state: newStatus,
                                            }
                                        }
                                    }
                                };
                            });
                            await targetingSchema.bulkWrite(keywordStatusBulkOps).catch(() => { });

                            confirmed.forEach(item => appliedItems.add(item));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applyTargetingRecommendation SP Keyword Status Batch Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }
        } else {
            for (const item of items) {
                const res = adType === "SB"
                    ? await TargetingSBStatus(profile, checkConfigAds, rule, item, newStatus, operationId)
                    : await TargetingSDStatus(profile, checkConfigAds, rule, item, newStatus, operationId);
                results.push(res);
                if (res?.isSuccess) appliedItems.add(item);
            }
        }
    } else {
        return { isSuccess: false, message: "Invalid action type" };
    }

    return summarizeRecommendationApply(items, appliedItems, results, adType, "targets");
};

const applySearchTermRecommendation = async (rule, items, profile, checkConfigAds, adType, operationId) => {
    const actions = rule?.actions ?? [];

    recommendation_logs({
        log_type: "info",
        message: `[ApplySearchTermRecommendation Start] RuleId: ${rule?._id} | AdType: ${adType} | ProfileId: ${profile?.profileId} | ItemsCount: ${items?.length} | ActionsCount: ${actions?.length}`
    });

    const now = moment().tz(profile.timezone || "UTC");
    const currentDate = now.format("YYYY-MM-DD");
    const currentTime = now.format("HH:mm");

    const results = [];
    const appliedItems = new Set();

    if (!actions.length) {
        return { isSuccess: false, message: "No actions configured for this rule" };
    }

    for (const action of actions) {
        const rawMatch = (action?.matchType || "EXACT").toUpperCase();
        const asinItems = items.filter(it => it && it.campaignId && isValidASIN(it?.searchTerm));
        const keywordItems = items.filter(it => it && it.campaignId && !isValidASIN(it?.searchTerm));

        let successfulItems = [];

        // ─── AddAsNegativeTargeting ──────────────────────────────────────
        if (action?.actionName === "AddAsNegativeTargeting") {
            const spNegativeMatchType = rawMatch.includes("PHRASE") ? "NEGATIVE_PHRASE" : "NEGATIVE_EXACT";
            const sbNegativeMatchType = rawMatch.includes("PHRASE") ? "negativePhrase" : "negativeExact";

            // 1. Process Negative Keywords
            if (keywordItems.length) {
                const chunks = chunkArray(keywordItems, 1000);
                for (const chunk of chunks) {
                    try {
                        if (adType === "SP") {
                            const payload = {
                                negativeKeywords: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    keywordText: it.searchTerm,
                                    matchType: spNegativeMatchType,
                                    state: "ENABLED",
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sp/negativeKeywords`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/vnd.spNegativeKeyword.v3+json",
                                    "Accept": "application/vnd.spNegativeKeyword.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        } else if (adType === "SB") {
                            const payload = {
                                negativeKeywords: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    keywordText: it.searchTerm,
                                    matchType: sbNegativeMatchType,
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sb/negativeKeywords`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/json",
                                    "Accept": "application/vnd.sbkeywordresponse.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applySearchTermRecommendation Batch Negative Keywords Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }

            // 2. Process Negative Product Targets (ASINs)
            if (asinItems.length) {
                const chunks = chunkArray(asinItems, 1000);
                for (const chunk of chunks) {
                    try {
                        if (adType === "SP") {
                            const payload = {
                                negativeTargetingClauses: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    expression: [{ type: "ASIN_SAME_AS", value: `${it.searchTerm}`.toUpperCase() }],
                                    state: "ENABLED",
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sp/negativeTargets`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/vnd.spNegativeTargetingClause.v3+json",
                                    "Accept": "application/vnd.spNegativeTargetingClause.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        } else if (adType === "SB") {
                            const payload = {
                                negativeTargets: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    expression: [{ type: "asinSameAs", value: `${it.searchTerm}`.toUpperCase() }],
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sb/negativeTargets`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/json",
                                    "Accept": "application/vnd.sbcreatenegativetargetsrequest.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applySearchTermRecommendation Batch Negative ASINs Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }

            // 3. Save DB & history for successful items in bulk
            if (successfulItems.length) {
                const bulkOps = successfulItems.map(item => ({
                    updateOne: {
                        filter: {
                            configId: rule?.configId,
                            profileId: rule?.profileId,
                            userId: rule?.userId,
                            ruleSchema: "SearchTerm",
                            ruleId: rule?._id,
                            ruleDate: currentDate,
                            ruleTime: currentTime,
                            type: adType,
                            campaignId: item?.campaignId,
                            adGroupId: item?.adGroupId,
                            keywordId: item?.keywordId,
                            searchTerm: item?.searchTerm,
                        },
                        update: {
                            $set: {
                                name: item?.campaignName,
                                adGroupName: item?.adGroupName,
                                searchTerm: item?.searchTerm,
                                targetType: action?.matchType,
                                pendingSyncOperationId: operationId,
                                changed: action?.actionName,
                            }
                        },
                        upsert: true
                    }
                }));
                await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);
                successfulItems.forEach(item => appliedItems.add(item));

                const historyDocs = successfulItems.map(item => ({
                    configId: rule?.configId,
                    profileId: rule?.profileId,
                    changeLevel: item?.campaignId,
                    changeType: "Add Negative Target",
                    targeting: item?.searchTerm,
                    matchType: action?.matchType || "EXACT",
                    targetId: item?.targetId ? String(item.targetId).replace(/^[TK]-/, "") : null,
                    historyEntityId: item?.targetId,
                    adGroupId: item?.adGroupId,
                    oldValue: "—",
                    newValue: `Negative (${action?.matchType || "EXACT"})`,
                    updatedFrom: "Search Term",
                    userId: rule?.userId,
                    type: adType || "SP",
                    source: "RECOMMENDATION",
                    createdAt: new Date(),
                }));
                await safeInsertRecommendationHistory(historyDocs, operationId);

                const statusBulkOps = successfulItems.map(item => ({
                    updateOne: {
                        filter: {
                            configId: rule?.configId,
                            profileId: rule?.profileId,
                            ruleId: rule?._id,
                            campaignId: item?.campaignId,
                            adGroupId: item?.adGroupId,
                            searchTerm: item?.searchTerm,
                        },
                        update: {
                            $set: { isNew: false }
                        }
                    }
                }));
                await recommandationStatusSchema.bulkWrite(statusBulkOps).catch(() => { });
            }
        }

        // ─── AddAsTargeting ──────────────────────────────────────────────
        else if (action?.actionName === "AddAsTargeting") {
            if (keywordItems.length) {
                const chunks = chunkArray(keywordItems, 1000);
                for (const chunk of chunks) {
                    try {
                        if (adType === "SP") {
                            const payload = {
                                keywords: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    keywordText: it.searchTerm,
                                    matchType: rawMatch,
                                    bid: Number(it?.suggestedBid || 1),
                                    state: "ENABLED",
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sp/keywords`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/vnd.spKeyword.v3+json",
                                    "Accept": "application/vnd.spKeyword.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        } else if (adType === "SB") {
                            const payload = {
                                keywords: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    keywordText: it.searchTerm,
                                    matchType: rawMatch.toLowerCase(),
                                    bid: Number(it?.suggestedBid || 1),
                                    state: "ENABLED",
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sb/keywords`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/json",
                                    "Accept": "application/vnd.sbkeywordresponse.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applySearchTermRecommendation Batch Target Keywords Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }

            if (asinItems.length) {
                const chunks = chunkArray(asinItems, 1000);
                for (const chunk of chunks) {
                    try {
                        if (adType === "SP") {
                            const payload = {
                                targetingClauses: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    expression: [{ type: "ASIN_SAME_AS", value: it.searchTerm }],
                                    expressionType: "MANUAL",
                                    bid: Number(it?.suggestedBid || 1),
                                    state: "ENABLED",
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sp/targets`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/vnd.spTargetingClause.v3+json",
                                    "Accept": "application/vnd.spTargetingClause.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        } else if (adType === "SB") {
                            const payload = {
                                targets: chunk.map(it => ({
                                    campaignId: String(it.campaignId),
                                    adGroupId: String(it.adGroupId),
                                    expressions: [{ type: "asinSameAs", value: it.searchTerm }],
                                    bid: Number(it?.suggestedBid || 1),
                                }))
                            };
                            const response = await retryWithBackoff(() => amazonAxios({
                                method: "POST",
                                url: `${profile.amazonUrl}/sb/targets`,
                                headers: {
                                    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                                    "Amazon-Advertising-API-Scope": profile.profileId,
                                    "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                                    "Content-Type": "application/json",
                                    "Accept": "application/vnd.sbcreatetargetsrequest.v3+json",
                                },
                                data: payload,
                                meta: { configId: checkConfigAds?._id, tokenKey: "adsAccessToken" }
                            }));
                            successfulItems.push(...confirmRecommendationChunk(response, payload, chunk, results, { create: true }));
                        }
                    } catch (err) {
                        if (err?.historyPersistenceFailure) throw err;
                        recommendation_logs({
                            log_type: "error",
                            message: `[applySearchTermRecommendation Batch Target ASINs Error] ${err?.message || err}`
                        });
                        results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
                    }
                }
            }

            if (successfulItems.length) {
                const bulkOps = successfulItems.map(item => ({
                    updateOne: {
                        filter: {
                            configId: rule?.configId,
                            profileId: rule?.profileId,
                            userId: rule?.userId,
                            ruleSchema: "SearchTerm",
                            ruleId: rule?._id,
                            ruleDate: currentDate,
                            ruleTime: currentTime,
                            type: adType,
                            campaignId: item?.campaignId,
                            adGroupId: item?.adGroupId,
                            keywordId: item?.keywordId,
                            searchTerm: item?.searchTerm,
                        },
                        update: {
                            $set: {
                                name: item?.campaignName,
                                adGroupName: item?.adGroupName,
                                searchTerm: item?.searchTerm,
                                targetType: action?.matchType,
                                pendingSyncOperationId: operationId,
                                changed: action?.actionName,
                            }
                        },
                        upsert: true
                    }
                }));
                await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);
                successfulItems.forEach(item => appliedItems.add(item));

                const historyDocs = successfulItems.map(item => ({
                    configId: rule?.configId,
                    profileId: rule?.profileId,
                    changeLevel: item?.campaignId,
                    changeType: "Add Target",
                    targeting: item?.searchTerm,
                    matchType: action?.matchType || "EXACT",
                    targetId: item?.targetId ? String(item.targetId).replace(/^[TK]-/, "") : null,
                    historyEntityId: item?.targetId,
                    adGroupId: item?.adGroupId,
                    oldValue: "—",
                    newValue: `Target (${action?.matchType || "EXACT"})`,
                    updatedFrom: "Search Term",
                    userId: rule?.userId,
                    type: adType || "SP",
                    source: "RECOMMENDATION",
                    createdAt: new Date(),
                }));
                await safeInsertRecommendationHistory(historyDocs, operationId);

                const statusBulkOps = successfulItems.map(item => ({
                    updateOne: {
                        filter: {
                            configId: rule?.configId,
                            profileId: rule?.profileId,
                            ruleId: rule?._id,
                            campaignId: item?.campaignId,
                            adGroupId: item?.adGroupId,
                            searchTerm: item?.searchTerm,
                        },
                        update: {
                            $set: { isNew: false }
                        }
                    }
                }));
                await recommandationStatusSchema.bulkWrite(statusBulkOps).catch(() => { });
            }
        }
    }

    return summarizeRecommendationApply(items, appliedItems, results, adType, "search terms");
};

const applyProductRecommendation = async (rule, items, profile, checkConfigAds, adType, operationId) => {
    const action = (rule?.actions || []).find((a) => a && ["EnableProduct", "DisableProduct"].includes(a.actionName)) ?? null;
    if (!action) return { isSuccess: false, message: "No valid product action found" };

    const newStatus = action.actionName === "EnableProduct" ? "ENABLED" : "PAUSED";
    const now = moment().tz(profile.timezone || "UTC");
    const currentDate = now.format("YYYY-MM-DD");
    const currentTime = now.format("HH:mm");

    const effectiveAdType = adType || "SP";
    const targetModel =
        effectiveAdType === "SB" ? sbProductAdsSchema
            : effectiveAdType === "SD" ? sdProductAdsSchema
                : productAdsSchema;

    const validItems = (items || []).filter((it) => it?.adId != null);
    if (!validItems.length) {
        return { isSuccess: false, message: "No valid product ad items found (adId missing)" };
    }

    const results = [];
    const confirmedItems = [];
    const chunks = chunkArray(validItems, 1000);

    for (const chunk of chunks) {
        try {
            let apiOptions;
            if (effectiveAdType === "SB") {
                apiOptions = {
                    method: "PUT",
                    url: `${profile.amazonUrl}/sb/v4/ads`,
                    headers: {
                        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                        "Amazon-Advertising-API-Scope": profile.profileId,
                        "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                        "Prefer": "return=representation",
                        "Content-Type": "application/vnd.sbadresource.v4+json",
                        "Accept": "application/vnd.sbadresource.v4+json",
                    },
                    data: {
                        ads: chunk.map((item) => ({
                            adId: String(item.adId),
                            state: newStatus,
                        })),
                    },
                    meta: { configId: rule.configId, tokenKey: "adsAccessToken" },
                };
            } else if (effectiveAdType === "SD") {
                apiOptions = {
                    method: "PUT",
                    url: `${profile.amazonUrl}/sd/productAds`,
                    headers: {
                        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                        "Amazon-Advertising-API-Scope": profile.profileId,
                        "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                        "Content-Type": "application/json",
                    },
                    data: chunk.map((item) => ({
                        adId: Number(item.adId) || String(item.adId),
                        state: newStatus.toLowerCase(),
                    })),
                    meta: { configId: rule.configId, tokenKey: "adsAccessToken" },
                };
            } else {
                apiOptions = {
                    method: "PUT",
                    url: `${profile.amazonUrl}/sp/productAds`,
                    headers: {
                        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
                        "Amazon-Advertising-API-Scope": profile.profileId,
                        "Authorization": `Bearer ${checkConfigAds.adsAccessToken}`,
                        "Prefer": "return=representation",
                        "Content-Type": "application/vnd.spProductAd.v3+json",
                        "Accept": "application/vnd.spProductAd.v3+json",
                    },
                    data: {
                        productAds: chunk.map((item) => ({
                            adId: String(item.adId),
                            state: newStatus,
                        })),
                    },
                    meta: { configId: rule.configId, tokenKey: "adsAccessToken" },
                };
            }

            const response = await retryWithBackoff(() => amazonAxios(apiOptions));

            if (response?.status === 207 || response?.status === 200) {
                const confirmed = confirmRecommendationChunk(response, apiOptions.data, chunk, results);
                if (!confirmed.length) continue;

                const bulkOps = confirmed.map((item) => ({
                    updateOne: {
                        filter: {
                            configId: rule?.configId,
                            profileId: rule?.profileId,
                            userId: rule?.userId,
                            ruleSchema: "Products",
                            ruleId: rule?._id,
                            ruleDate: currentDate,
                            ruleTime: currentTime,
                            type: effectiveAdType,
                            campaignId: item?.campaignId,
                            adGroupId: item?.adGroupId,
                            adId: Number(item?.adId) || item?.adId,
                        },
                        update: {
                            $set: {
                                name: item?.campaignName || "",
                                adGroupName: item?.adGroupName || "",
                                asins: item?.asins || "",
                                sku: item?.sku || "",
                                targetName: item?.asins || item?.sku || item?.productName || String(item?.adId || ""),
                                oldValue: item?.productStatus || item?.status || "",
                                newValue: newStatus,
                                changed: "ProductStatus",
                            },
                        },
                        upsert: true,
                    },
                }));
                await recommandationCampaignByRuleSchema.bulkWrite(bulkOps);

                const historyDocs = confirmed.map((item) => ({
                    configId: profile?.configId,
                    profileId: profile?.profileId,
                    changeLevel: item?.campaignId,
                    changeType: "Update Product Status",
                    targeting: item?.asins || item?.sku || item?.productName || String(item?.adId || ""),
                    targetId: item?.adId != null ? String(item.adId) : null,
                    historyEntityId: item?.adId != null ? String(item.adId) : null,
                    adGroupId: item?.adGroupId,
                    oldValue: item?.productStatus || item?.status || "",
                    newValue: newStatus,
                    updatedFrom: "Products",
                    userId: rule?.userId,
                    type: effectiveAdType,
                    source: "RECOMMENDATION",
                    createdAt: new Date(),
                }));
                await safeInsertRecommendationHistory(historyDocs, operationId);

                const productBulkOps = confirmed.map((item) => ({
                    updateMany: {
                        filter: {
                            configId: profile?.configId,
                            profileId: profile?.profileId,
                            adId: Number(item.adId) || item.adId,
                        },
                        update: {
                            $set: {
                                status: newStatus,
                            },
                        },
                    },
                }));
                await targetModel.bulkWrite(productBulkOps).catch(() => { });

                const statusBulkOps = confirmed.map((item) => ({
                    updateOne: {
                        filter: {
                            configId: rule?.configId,
                            profileId: rule?.profileId,
                            ruleId: rule?._id,
                            campaignId: item?.campaignId,
                            adGroupId: item?.adGroupId,
                            adId: Number(item?.adId) || item?.adId,
                        },
                        update: {
                            $set: { isNew: false },
                        },
                    },
                }));
                await recommandationStatusSchema.bulkWrite(statusBulkOps).catch(() => { });

                confirmedItems.push(...confirmed);
            } else {
                results.push({ isSuccess: false, count: chunk.length, message: `Status: ${response?.status}` });
            }
        } catch (err) {
            if (err?.historyPersistenceFailure) throw err;
            recommendation_logs({
                log_type: "error",
                message: `[applyProductRecommendation ${effectiveAdType} Batch Error] ${err?.message || err}`
            });
            results.push({ isSuccess: false, message: err?.message || "Amazon API error" });
        }
    }

    return summarizeRecommendationApply(items, confirmedItems, results, adType, "products");
};

function recommendationStatusIdentity(item) {
    return {
        campaignId: item.campaignId || null,
        adGroupId: item.adGroupId || null,
        targetId: item.targetId || null,
        keywordId: item.keywordId || null,
        placement: item.placement || "",
        searchTerm: item.searchTerm || "",
        adId: item.adId || null,
    };
}

const RECOMMENDATION_SNAPSHOT_BATCH_SIZE = 500;

exports.cronRecommendationSnapshot = async (req, res) => {
    cron_logs({
        message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronRecommendationSnapshot`,
        log_type: "info",
    });

    try {
        const adTypeMap = ["SP", "SB", "SD"];

        const profiles = await profileSchema.find({ isActive: true }, { configId: 1, profileId: 1, timezone: 1 }).lean();

        const outcomes = await Promise.all(
            profiles.map((profile) =>
                limit(async () => {
                    try {
                        const currentDate = moment.tz(profile.timezone || "Asia/Kolkata").format("YYYY-MM-DD");
                        const rules = await recommendationRuleSchema.find({
                            configId: profile.configId,
                            profileId: profile.profileId,
                            isActive: true,
                            isDeleted: false
                        }).lean();

                        const failures = [];
                        let recordsCount = 0;
                        for (const rule of rules) {
                            const persistBatch = async (rows) => {
                                const bulkOps = rows.map((item) => ({
                                    updateOne: {
                                        filter: {
                                            configId: rule.configId,
                                            profileId: rule.profileId,
                                            ruleId: rule._id,
                                            ...recommendationStatusIdentity(item),
                                            reportDate: currentDate,
                                        },
                                        update: {
                                            $set: {
                                                targeting: item.targeting || "",
                                                keywordType: item.keywordType || "",
                                                matchType: item.matchType || "",
                                                asins: item.asins || "",
                                                sku: item.sku || "",
                                                status: item.status || "",
                                                budget: item.budget || 0,
                                                placementBid: item.placementBid || 0,
                                                targetingBid: item.targetingBid || 0,
                                                impression: item.impressions ?? item.impression ?? 0,
                                                clicks: item.clicks || 0,
                                                orders: item.orders || 0,
                                                sales: item.sales || 0,
                                                spend: item.spend || 0,
                                            },
                                            $setOnInsert: { isNew: true },
                                        },
                                        upsert: true,
                                    },
                                }));
                                await recommandationStatusSchema.bulkWrite(bulkOps);
                                recordsCount += rows.length;
                            };

                            for (const adType of adTypeMap) {
                                try {
                                    const isTargeting = rule.gridName === "Targeting";
                                    const result = await exports.fetchRecommendationData({
                                        configId: profile.configId,
                                        profileId: profile.profileId,
                                        ruleId: rule._id,
                                        models: AD_TYPE_COLLECTIONS[`${adType}Model`],
                                        adType,
                                        preloadedRule: rule,
                                        includeSeenStatus: false,
                                        batchSize: RECOMMENDATION_SNAPSHOT_BATCH_SIZE,
                                        onBatch: isTargeting ? undefined : persistBatch,
                                    });
                                    // Targeting qualifies rows using batched campaign, ad group, and target lookups.
                                    for (let i = 0; i < result.data.length; i += RECOMMENDATION_SNAPSHOT_BATCH_SIZE) {
                                        await persistBatch(result.data.slice(i, i + RECOMMENDATION_SNAPSHOT_BATCH_SIZE));
                                    }
                                } catch (error) {
                                    const message = `Rule ${rule._id} ${adType} Error: ${error.message}`;
                                    failures.push(message);
                                    cron_logs({ message, log_type: "error" });
                                }
                            }
                        }

                        await cronJobHistorySchema.create({
                            configId: profile.configId,
                            profileId: profile.profileId,
                            cronName: "Recommendation Snapshot",
                            status: failures.length ? "FAILED" : "COMPLETED",
                            historyDate: currentDate,
                            recordsCount,
                            ...(failures.length && {
                                error: failures[0],
                                details: { failedRuleRuns: failures.length },
                            }),
                        });
                        return { recordsCount, failed: failures.length > 0 };
                    } catch (error) {
                        cron_logs({
                            message: `Profile ${profile.profileId} Error: ${error.message}`,
                            log_type: "error",
                        });
                        return { recordsCount: 0, failed: true };
                    }
                })
            )
        );

        const failedProfiles = outcomes.filter(outcome => outcome.failed).length;
        if (failedProfiles) throw new Error(`Recommendation Snapshot failed for ${failedProfiles} of ${profiles.length} profiles; see per-profile cron history and logs.`);
        const recordsCount = outcomes.reduce((total, outcome) => total + outcome.recordsCount, 0);
        cron_logs({
            message: "Recommendation Snapshot completed successfully",
            log_type: "info",
        });
        if (res) return res.status(200).send({ isSuccess: true, message: "Recommendation Snapshot completed successfully", recordsCount });
        return { recordsCount };

    } catch (error) {
        cron_logs({
            message: `cronRecommendationSnapshot error: ${error.message}`,
            log_type: "error",
        });
        if (res) return res.status(500).send({ isSuccess: false, message: "Recommendation Snapshot failed. See cron history for details." });
        throw error;
    }
};
