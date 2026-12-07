const { runHistoricalAdsReportPhase } = require("../services/historicalAdsReportPhase.service");
const { reserveAiCredits } = require("../services/aiCredits/withAiCredits");
const { sendAiAccessError } = require("../services/aiKeys/aiKeyRouting");
const moment = require("moment-timezone");
const fs = require("fs");
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Types;
const axios = require("axios");
const sbManualCollection = require("../helpers/sbManualCollection.helper");
const sbCreationRecovery = require("../helpers/sbCreationRecovery.helper");
const { Buffer } = require("buffer");
const pLimit = require("p-limit").default;
const limit = pLimit(Number(process.env.PROCESS_LIMIT) || 10);
const amsLimit = pLimit(50);
const { chain } = require("stream-chain");
const { parser } = require("stream-json");
const { streamArray } = require("stream-json/streamers/StreamArray");
const { SQSClient, GetQueueAttributesCommand } = require("@aws-sdk/client-sqs");
const sift = require("sift").default;

const campaignsSchema = require("../models/campaign.model");
const cronJobHistorySchema = require("../models/cronJobHistory.model");
const { reportRequestFailureReason, syncNotCompletedReason } = require("../helpers/cronHistoryError.helper");
const averageAOVSchema = require("../models/averageAOV.model");
const defaultTargetAcosSchema = require("../models/defaultTargetAcos.model");
const profileSchema = require("../models/profiles.model");
const reportsSchema = require("../models/report.model");
const { getOrCreateReportRequest } = require("../services/reportRequest.service");
const placementSchema = require("../models/placement.model");
const adGroupsSchema = require("../models/adGroups.model");
const keywordSchema = require("../models/keyword.model");
const targetingSchema = require("../models/targeting.model");
const camapignSetting = require("../models/camapignSetting.model");
const campaignChangeHistorySchema = require("../models/campaignChangeHistory.model");
const { randomUUID, createHash } = require("crypto");
const { insertOperationHistory } = require("../helper/operationHistory");
const limitedCPCSchema = require("../models/limitedCPC.model");
const productAdsSchema = require("../models/productAds.model");
const searchTermReportSchema = require("../models/searchTerm.model");
const keywordsHourlyPerformanceSchema = require("../models/keywordsHourlyPerformanceSchema.model");
const orderSchema = require("../models/order.model");
const SQSMessageSchema = require("../models/sqsMessages.model");
const processedSQSMessageSchema = require("../models/processedSQSMessage.model");
const cronJobSchema = require("../models/cronJob.model");
const adNotificationSchema = require("../models/adNotification.model");
const adNotificationSettingSchema = require("../models/adNotificationSetting.model");
const campaignBidThresholdSchema = require("../models/campaignBidThreshold.model");
const bidDataSchema = require("../models/bidData.model");
const budgetRulesSchema = require("../models/budgetRules.model");
const targetingRuleSchema = require("../models/targetingRuleSchema.model");
const placementRulesSchema = require("../models/placementRules.model");
const profitLossHistorySchema = require("../models/profitLossHistory.model");
const healthScoreSettingSchema = require("../models/healthScoreSetting.model");
const pageSchema = require("../models/superAdmin/pages.model");
const filterSchema = require("../models/filter.model");
const performanceScoreSettingSchema = require("../models/performanceScoreSetting.model");
const profileBasedPermissionModel = require("../models/profileBasedPermission.model");

const sbCampaignsSchema = require("../models/sbCampaign.model");
const sbPlacementSchema = require("../models/sbPlacement.model");
const sbTargetingSchema = require("../models/sbTargeting.model");
const { write_logs } = require("../../winston/campaigns/logger");
const sdCampaignsSchema = require("../models/sdCampaign.model");
const sdTargetingSchema = require("../models/sdTargeting.model");
const sdAdGroupSchema = require("../models/sdAdGroups.model");
const targetingHistorySchema = require("../models/targetingHistory.model");

const {
  getProfile,
  getAccessToken,
  parallelBulkWrite,
  downloadFile,
  calcMetrics,
  parseStrictMetric,
  safeJSON,
  getActivePlanProfiles,
  getRuleDate,
  autoAssignCampaignToAllRuleTypes,
  safeJsonParse,
  getAllowedSyncProfiles,
  getAxiosErrorMessage,
} = require("../helper/common");
const { stageDownloadedAdsReport } = require("../services/adsReportImport.service");
const { processStagedReportBatches } = require("../services/reportBatchWriter.service");
const { linkReportHistory, finalizeReportHistory } = require("../services/reportHistoryCompletion.service");
const mockTestingDataService = require("../services/mockTestingData.service");
const { getCacheWithLog, setCacheWithLog, deletePatternWithLog } = require("../services/redis.service");

const { write_logs: ams_write_logs } = require("../../winston/ams/logger");
const { cron_logs } = require("../../winston/cronAutomation/logger");
const { ARN_MAP } = require("../helper/amsArn");
const {
  acquireMessageLease,
  releaseMessageLease,
  markMessageCompleted,
  isDuplicateKeyError,
  trafficInstructions,
  applyHourlyTraffic,
  applyHourlyConversion,
  recomputeCampaignTotals,
} = require("../../ams-worker/realtimeBatch.cjs");

const {
  buildSqsQueueAlertEmail,
} = require("../../emailTemplate/buildSqsQueueAlertEmail");
const {
  buildSqsConfirmationEmail,
} = require("../../emailTemplate/buildSqsConfirmationEmail");
const { sendNotificationToUser } = require("../helper/sendNotification");
const { sendEmailHelper } = require("../helper/emailHelper");

const {
  generatePlacementAndTargetingAnalysis,
  generateSearchTermsAnalysis,
} = require("../helper/chatgpt");
const amazonAxios = require("../helper/amazonAxios");
const unifiedReadSwitch = require("../helper/unifiedReadSwitch");
const AD_TYPE_COLLECTIONS = require("../helper/adTypeCollections");
const { applyBidHistoryAcos, bidKind, describeBid, placementKey } = require("../helper/historyBidAcos");
const { retryWithBackoff } = require("../helper/retryHelper");
const {
  addHealthScoreSettingQuery,
  addCampaignSettingPipelineQuery,
} = require("../helper/generateQuery");
const {
  AddToTargeting,
  AddToNegativeTargeting,
} = require("../helper/recommendation");
const {
  fetchBrands,
  fetchPortfolios,
  fetchStores,
  fetchStorePages,
  fetchFirstSBAd,
  fetchSDCreativePreview,
  fetchSDCreatives,
} = require("../helper/amazonBrandApi");
const { logAudit, logAuditBatch } = require("../helpers/auditHelper");
const { auditValues, readAuditValues } = require("../helpers/auditChanges");
const { sanitizeQueryObject } = require("../helper/sanitizeQuery");
const { syncAmazonCampaignStatusHistory, syncProfileCampaignStatusHistory, syncProfileEntityChangeHistory } = require("../services/amazonHistory.service");
const { observeCampaignStatus, eventDate, normalizeCampaignAdType } = require("../services/campaignStatusHistory.service");

RegExp.escape = function (string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

// Unified Campaign Status Update in Amazon Advertising
exports.updateCampaignStatus = async (req, res) => {
  const configId = req?.config?.configId;
  const userId = req?.user?._id;
  try {
    const { profileId, campaignId, status } = req.body;
    const adType = req.body.adType || req.adType || req.headers?.adtype || "SP";

    if (!profileId || !campaignId || !status) {
      return res.status(203).send({
        isSuccess: false,
        message: "Profile ID, Campaign ID, and status are required.",
      });
    }

    // Validate status
    const validStatuses = ["ENABLED", "PAUSED", "ARCHIVED"];
    if (!validStatuses.includes(status.toUpperCase())) {
      return res.status(203).send({
        isSuccess: false,
        message: `Invalid status. Valid statuses are: ${validStatuses.join(", ")}`,
      });
    }

    const checkConfigAds = await getAccessToken(configId);
    if (!checkConfigAds || !checkConfigAds.adsAccessToken) {
      return res.status(203).send({
        isSuccess: false,
        message: "Account disconnected. Please reconnect your Amazon account.",
      });
    }

    const getAccount = await getProfile(configId, profileId);
    if (!getAccount) {
      return res.status(203).send({
        isSuccess: false,
        message: "Profile not found.",
      });
    }

    const numericCampaignId = parseInt(campaignId);
    const numericProfileId = Number(profileId) || profileId;
    const normalizedAdType = normalizeCampaignAdType(adType);

    let endpointUrl = `${getAccount.amazonUrl}/sp/campaigns`;
    let acceptHeader = "application/vnd.spCampaign.v3+json";
    let updateBodyData = {
      campaigns: [
        {
          campaignId: numericCampaignId,
          state: status.toUpperCase(),
        },
      ],
    };

    if (normalizedAdType === "SB") {
      endpointUrl = `${getAccount.amazonUrl}/sb/v4/campaigns`;
      acceptHeader = "application/vnd.sbcampaign.v4+json";
    } else if (normalizedAdType === "SD") {
      endpointUrl = `${getAccount.amazonUrl}/sd/campaigns`;
      acceptHeader = "application/json";
      updateBodyData = [
        {
          campaignId: numericCampaignId,
          state: status.toLowerCase(),
        },
      ];
    }

    const updateOptions = {
      method: "PUT",
      url: endpointUrl,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": String(profileId),
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": acceptHeader,
        Accept: acceptHeader,
      },
      data: updateBodyData,
      meta: { configId, tokenKey: "adsAccessToken" },
    };

    const adTypeSchema = normalizedAdType === "SB" ? sbCampaignsSchema : normalizedAdType === "SD" ? sdCampaignsSchema : campaignsSchema;
    const existingCamp = await adTypeSchema.findOne({
      configId,
      profileId: numericProfileId,
      campaignId: numericCampaignId,
    }).sort({ reportDate: -1, createdAt: -1 }).lean();

    const previousStatus = existingCamp?.status || "—";
    const hasStatusChange = String(previousStatus).trim().toUpperCase() !== status.toUpperCase();
    const snapshotTimestamp = existingCamp?.updatedAt || existingCamp?.createdAt;
    // A completed reversal advances this anchor even within one millisecond.
    const priorArrivals = hasStatusChange && existingCamp?._id && snapshotTimestamp
      ? await campaignChangeHistorySchema.countDocuments({
        configId,
        profileId: numericProfileId,
        changeLevel: numericCampaignId,
        type: normalizedAdType,
        source: "MANUAL",
        changeType: "Update Campaign Status",
        newValue: String(previousStatus).trim().toUpperCase(),
      })
      : null;
    const snapshotOperation = priorArrivals === null
      ? randomUUID()
      : JSON.stringify(["manual-campaign-status", String(existingCamp._id), String(snapshotTimestamp), priorArrivals]);

    const response = await retryWithBackoff(() => amazonAxios(updateOptions));

    const resultBody = response?.data;
    const results = Array.isArray(resultBody) ? resultBody : resultBody?.campaigns?.success;
    const errors = Array.isArray(resultBody) ? resultBody.filter(row => !["SUCCESS", "200"].includes(String(row.code).toUpperCase())) : resultBody?.campaigns?.error;
    const successful = Array.isArray(results) && results.some(row => String(row.campaignId ?? row.campaign?.campaignId) === String(numericCampaignId)
      && (!Array.isArray(resultBody) || ["SUCCESS", "200"].includes(String(row.code).toUpperCase())));
    if ([200, 207].includes(response?.status) && successful && !errors?.length) {
      const currentDate = moment().tz(getAccount.timezone || "UTC").format("YYYY-MM-DD");
      // Record status change in campaignChangeHistory
      if (hasStatusChange) {
        await insertOperationHistory(campaignChangeHistorySchema, [{
          configId,
          userId: userId || undefined,
          profileId: numericProfileId,
          changeLevel: numericCampaignId,
          changeType: "Update Campaign Status",
          oldValue: previousStatus,
          newValue: status.toUpperCase(),
          updatedFrom: "AdvertiseIQ UI",
          source: "MANUAL",
          type: normalizedAdType,
          statusHistoryEvent: true,
        }], snapshotOperation);
      }

      await adTypeSchema.updateMany(
        {
          configId,
          profileId: numericProfileId,
          campaignId: numericCampaignId,
          reportDate: currentDate,
        },
        {
          $set: {
            status: status.toUpperCase(),
            updatedAt: new Date(),
          },
        }
      );

      write_logs({
        message: `Campaign status updated to ${status.toUpperCase()} - Config ID: ${configId}, Profile: ${profileId}, Campaign: ${campaignId}`,
        log_type: "info",
      });
      req.auditChange = { configId, profileId: numericProfileId,
        previousValue: { status: existingCamp?.status ?? null }, newValue: { status: status.toUpperCase() } };

      return res.status(200).send({
        isSuccess: true,
        message: `Campaign ${status.toLowerCase()} successfully in Amazon Advertising.`,
      });
    } else {
      return res.status(203).send({
        isSuccess: false,
        message: `Failed to ${status.toLowerCase()} campaign in Amazon Advertising.`,
        error: response?.data,
      });
    }
  } catch (error) {
    write_logs({
      message: `Update campaign status error - Config ID: ${configId}, Error: ${error?.response?.data || error?.message || error}`,
      log_type: "error",
    });

    return res.status(203).send({
      message: "Something went wrong while updating campaign status, please try again!",
      isSuccess: false,
      error: error?.message || "An internal server error occurred",
    });
  }
};

// Sync Historical Status Changes from Amazon Ads API (POST /history)
exports.syncCampaignStatusHistory = async (req, res) => {
  const configId = req?.config?.configId;
  try {
    const { profileId, campaignId, fromDate, toDate, adType = "SP" } = req.body;

    if (!profileId) {
      return res.status(400).send({
        isSuccess: false,
        message: "Profile ID is required.",
      });
    }

    const checkConfigAds = await getAccessToken(configId);
    if (!checkConfigAds?.adsAccessToken) {
      return res.status(203).send({
        isSuccess: false,
        message: "Account disconnected. Please reconnect your Amazon account.",
      });
    }

    const getAccount = await getProfile(configId, profileId);
    if (!getAccount) {
      return res.status(203).send({
        isSuccess: false,
        message: "Profile not found.",
      });
    }

    const campaignIds = campaignId ? [campaignId] : [];
    const result = await syncAmazonCampaignStatusHistory({
      profile: {
        ...getAccount,
        configId,
      },
      checkConfigAds,
      campaignIds,
      fromDate: fromDate ? new Date(fromDate).getTime() : undefined,
      toDate: toDate ? new Date(toDate).getTime() : undefined,
      adType,
    });

    return res.status(200).send({
      isSuccess: true,
      message: "Campaign status history synced from Amazon successfully.",
      data: result,
    });
  } catch (error) {
    write_logs({
      message: `[syncCampaignStatusHistory Error] Config ID: ${configId}, Error: ${error?.message || error}`,
      log_type: "error",
    });

    return res.status(500).send({
      isSuccess: false,
      message: error?.message || "Failed to sync campaign status history from Amazon.",
    });
  }
};

async function resolveMatchingCampaignIdsByStatus({
  adTypeCampaignSchema,
  configId,
  profileId,
  timezone,
  effectiveStatusFilter,
}) {
  if (!effectiveStatusFilter) return null;

  const todayDate = moment().tz(timezone || "UTC").format("YYYY-MM-DD");
  const effectiveStatusMaxDate = todayDate;
  const statusReportDateMin = moment(todayDate).subtract(14, "days").format("YYYY-MM-DD");
  const queryConfigId = mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId;
  const queryProfileId = !isNaN(Number(profileId)) ? Number(profileId) : profileId;

  const latestStatusMap = new Map();
  try {
    let aggQuery = adTypeCampaignSchema.aggregate([
      {
        $match: {
          configId: queryConfigId,
          profileId: queryProfileId,
          reportDate: { $gte: statusReportDateMin, $lte: effectiveStatusMaxDate },
        },
      },
      {
        $sort: { reportDate: -1, updatedAt: -1 },
      },
      {
        $group: {
          _id: "$campaignId",
          status: { $first: "$status" },
          campaignStatus: { $first: "$campaignStatus" },
          isOutOfBudget: { $first: "$isOutOfBudget" },
          budget: { $first: "$budget" },
          dailySpend: { $first: { $ifNull: ["$dailySpend", "$spend"] } },
          timeInBudget: { $first: "$timeInBudget" },
          budgetTracking: { $first: "$budgetTracking" },
          latestReportDate: { $first: "$reportDate" },
        },
      },
    ]);

    if (aggQuery && typeof aggQuery.allowDiskUse === "function") {
      aggQuery = aggQuery.allowDiskUse(true);
    }
    const latestStatusDocs = await aggQuery;

    const matchingCampaignIds = [];
    for (const doc of latestStatusDocs || []) {
      latestStatusMap.set(doc._id, doc);
      latestStatusMap.set(String(doc._id), doc);
      latestStatusMap.set(Number(doc._id), doc);

      const currentStatus = (doc.status || "").toUpperCase();
      const campaignStatusVal = (doc.campaignStatus || "").toUpperCase();
      const dailySpend = doc.dailySpend !== undefined && doc.dailySpend !== null ? Number(doc.dailySpend) : null;
      const budget = Number(doc.budget) || 0;
      const timeInBudget = doc.timeInBudget !== undefined && doc.timeInBudget !== null ? Number(doc.timeInBudget) : undefined;
      const estSpend = Number(doc.budgetTracking?.estimatedSpend) || 0;
      const usagePct = Number(doc.budgetTracking?.lastUsagePercentage) || 0;

      const isDocOob = Boolean(
        currentStatus === "OUT_OF_BUDGET" ||
        campaignStatusVal === "OUT_OF_BUDGET" ||
        doc.isOutOfBudget === true ||
        (currentStatus === "ENABLED" && budget > 0 && (
          usagePct >= 100 ||
          estSpend >= budget ||
          (dailySpend !== null && dailySpend >= budget) ||
          (timeInBudget !== undefined && timeInBudget > 0 && timeInBudget < 100 && (
            (dailySpend !== null && dailySpend >= budget * 0.8) ||
            (estSpend >= budget * 0.8)
          ))
        ))
      );

      if (effectiveStatusFilter === "OUT_OF_BUDGET" || effectiveStatusFilter === "out_of_budget") {
        if (isDocOob) {
          matchingCampaignIds.push(doc._id);
        }
      } else if (effectiveStatusFilter === "NOT_ARCHIVED") {
        if (currentStatus !== "ARCHIVED") {
          matchingCampaignIds.push(doc._id);
        }
      } else if (effectiveStatusFilter === "ENABLED") {
        if (currentStatus === "ENABLED") {
          matchingCampaignIds.push(doc._id);
        }
      } else if (effectiveStatusFilter === "PAUSED") {
        if (currentStatus === "PAUSED") {
          matchingCampaignIds.push(doc._id);
        }
      } else if (effectiveStatusFilter === "ARCHIVED") {
        if (currentStatus === "ARCHIVED") {
          matchingCampaignIds.push(doc._id);
        }
      } else if (currentStatus === String(effectiveStatusFilter).toUpperCase()) {
        matchingCampaignIds.push(doc._id);
      }
    }

    const numericAndStringMatchingIds = matchingCampaignIds.flatMap(id => [id, !isNaN(Number(id)) ? Number(id) : null, String(id)].filter(Boolean));
    return {
      matchingCampaignIds: numericAndStringMatchingIds,
      latestStatusMap,
    };
  } catch (err) {
    write_logs({ message: `[resolveMatchingCampaignIdsByStatus error] ${err?.message || err}`, log_type: "error" });
    return {
      matchingCampaignIds: [],
      latestStatusMap,
    };
  }
}

exports.getCampaigns = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaigns(req, res);
  }
  const configId = req?.config?.configId;
  const { adTypeCampaignSchema, adTypePlacementSchema } = req.models;

  try {
    let {
      fromDate,
      toDate,
      profileId,
      pageNo = 1,
      perPage = 10,
      type,
      status,
      searchName,
      fieldName,
      fieldOperator,
      fieldValue,
      conditions,
      extraFieldOperator,
      extraFieldValue,
      sortType,
      customFilter,
      filteredCampaignIds,
      profitFilter,
    } = req.body;
    customFilter = sanitizeQueryObject(safeJSON(customFilter));

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required." });
    }

    const profile = await getProfile(configId, profileId);
    const timezone = profile.timezone;
    const hasActiveCampaigns = await campaignsSchema.exists({
      configId,
      profileId: Number(profileId),
      status: "ENABLED",
      reportDate: { $gte: moment().subtract(2, "days").format("YYYY-MM-DD") }
    });

    const reportDate = {
      $gte: fromDate || moment().tz(timezone).format("YYYY-MM-DD"),
      $lte: toDate || moment().tz(timezone).format("YYYY-MM-DD"),
    };

    const cpSetting = await camapignSetting.findOne({ profileId, ...(configId && { configId }) }).lean();
    const healthScore = await healthScoreSettingSchema
      .find({
        configId: configId,
        profileId: profileId,
      })
      .lean();

    const performanceScore = await performanceScoreSettingSchema
      .find({
        configId: configId,
        profileId: profileId,
      })
      .lean();

    const healthScoreBranches = healthScore.map((hs) => ({
      case: addCampaignSettingPipelineQuery(hs.conditions, cpSetting),
      then: hs.scoreName,
    }));

    const performanceScoreBranches = performanceScore.map((hs) => ({
      case: addCampaignSettingPipelineQuery(hs.conditions, cpSetting),
      then: hs.scoreName,
    }));

    const queryConfigId = mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : configId;
    const queryProfileId = !isNaN(Number(profileId)) ? Number(profileId) : profileId;
    const cleanFilteredCampaignIds = Array.isArray(filteredCampaignIds) && filteredCampaignIds.length > 0
      ? filteredCampaignIds.flatMap((id) => [id, !isNaN(Number(id)) ? Number(id) : null, String(id)].filter(Boolean))
      : [];

    const todayDate = moment().tz(timezone || "UTC").format("YYYY-MM-DD");
    const yesterdayDate = moment().tz(timezone || "UTC").subtract(1, "days").format("YYYY-MM-DD");
    // Campaign delivery status must reflect today's current status, not historical status from toDate
    const effectiveStatusMaxDate = todayDate;
    const statusReportDateMin = moment(todayDate).subtract(14, "days").format("YYYY-MM-DD");

    // Base match stage
    const matchStage = {
      $match: {
        configId: queryConfigId,
        profileId: queryProfileId,
        reportDate,
        ...(cleanFilteredCampaignIds.length > 0 && {
          campaignId: { $in: cleanFilteredCampaignIds },
        }),
        ...(type && { type }),
        ...(searchName && {
          name: {
            $regex: new RegExp(RegExp.escape(`${searchName}`?.trim()), "i"),
          },
        }),
      },
    };

    let effectiveStatusFilter = status;
    if (!effectiveStatusFilter && customFilter?.$or && Array.isArray(customFilter.$or)) {
      if (customFilter.$or.some(c => c.status === "OUT_OF_BUDGET" || c.status === "out_of_budget")) {
        effectiveStatusFilter = "OUT_OF_BUDGET";
      }
    }
    if (customFilter && customFilter.$or && Array.isArray(customFilter.$or)) {
      if (customFilter.$or.some(c => c.status === "OUT_OF_BUDGET" || c.status === "out_of_budget")) {
        delete customFilter.$or;
      }
    }
    if (customFilter?.status) {
      if (!effectiveStatusFilter) effectiveStatusFilter = customFilter.status?.$eq || customFilter.status;
      delete customFilter.status;
    }

    let latestStatusMap = new Map();

    if (effectiveStatusFilter) {
      const statusRes = await resolveMatchingCampaignIdsByStatus({
        adTypeCampaignSchema,
        configId: queryConfigId,
        profileId: queryProfileId,
        timezone,
        effectiveStatusFilter,
      });

      if (statusRes) {
        latestStatusMap = statusRes.latestStatusMap;
        const numericAndStringMatchingIds = statusRes.matchingCampaignIds;

        if (matchStage.$match.campaignId?.$in) {
          matchStage.$match.campaignId.$in = matchStage.$match.campaignId.$in.filter(id => numericAndStringMatchingIds.includes(id));
        } else {
          matchStage.$match.campaignId = { $in: numericAndStringMatchingIds };
        }
      }
    }

    const commonPipeline = [
      matchStage,
      { $sort: { reportDate: -1 } },
      {
        $group: {
          _id: { campaignId: "$campaignId" },
          campaign: { $first: "$$ROOT" },
          spend: { $sum: "$spend" },
          sales: { $sum: "$sales" },
          impressions: { $sum: "$impressions" },
          clicks: { $sum: "$clicks" },
          orders: { $sum: "$orders" },
          timeInBudget: { $last: "$timeInBudget" },
          keywordBid: { $first: "$keywordBid" },
        },
      },
      {
        $project: {
          _id: 0,
          budgetType: "$campaign.budgetType",
          startDate: "$campaign.startDate",
          endDate: "$campaign.endDate",
          type: "$campaign.type",
          campaignId: "$_id.campaignId",
          targetingType: "$campaign.targetingType",
          costType: "$campaign.costType",
          name: "$campaign.name",
          status: "$campaign.status",
          budget: "$campaign.budget",
          keywordBid: 1,
          impressions: 1,
          clicks: 1,
          orders: 1,
          sales: { $round: ["$sales", 2] },
          spend: { $round: ["$spend", 2] },
          timeInBudget: 1,
          conversion: {
            $cond: [
              { $gt: ["$clicks", 0] },
              {
                $round: [
                  { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] },
                  2,
                ],
              },
              0,
            ],
          },
          cpc: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$clicks", 0] },
                  then: { $divide: ["$spend", "$clicks"] },
                  else: 0,
                },
              },
              2,
            ],
          },
          ctr: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$impressions", 0] },
                  then: { $divide: ["$clicks", "$impressions"] },
                  else: 0,
                },
              },
              2,
            ],
          },
          acos: {
            $round: [
              {
                $cond: {
                  if: {
                    $gt: ["$sales", 0],
                  },
                  then: {
                    $multiply: [
                      {
                        $divide: ["$spend", "$sales"],
                      },
                      100,
                    ],
                  },
                  else: 0,
                },
              },
              2,
            ],
          },
          roas: {
            $round: [
              {
                $cond: {
                  if: {
                    $gt: ["$spend", 0],
                  },
                  then: {
                    $divide: ["$sales", "$spend"],
                  },
                  else: 9999,
                },
              },
              2,
            ],
          },
        },
      },
      ...((status && !effectiveStatusFilter)
        ? [
          {
            $match: status === "OUT_OF_BUDGET"
              ? {
                $or: [
                  { status: "OUT_OF_BUDGET" },
                  { status: "out_of_budget" },
                ]
              }
              : hasActiveCampaigns
                ? { status: status }
                : {
                  $or: [
                    { status: status },
                    { spend: { $gt: 0 } },
                    { clicks: { $gt: 0 } },
                  ],
                },
          },
        ]
        : []),
      {
        $addFields: {
          healthScore: healthScoreBranches?.length
            ? { $switch: { branches: healthScoreBranches, default: "" } }
            : "",
        },
      },
      {
        $addFields: {
          performanceCategory: performanceScoreBranches?.length
            ? { $switch: { branches: performanceScoreBranches, default: "" } }
            : "",
        },
      },
      ...(customFilter && Object.keys(customFilter).length > 0
        ? [{ $match: customFilter }]
        : []),
    ];

    if (profitFilter) {
      commonPipeline.push({ $match: { performanceCategory: profitFilter } });
    }

    // Add field filtering to the pipeline
    if (fieldName && fieldOperator && fieldValue !== undefined) {
      const fieldFilter = { [fieldName]: { [fieldOperator]: fieldValue } };

      if (conditions && extraFieldOperator && extraFieldValue !== undefined) {
        const extraFieldFilter = {
          [fieldName]: { [extraFieldOperator]: extraFieldValue },
        };

        // Create proper MongoDB logical operator
        const logicalOperator = {
          [`$${conditions.toLowerCase()}`]: [fieldFilter, extraFieldFilter],
        };

        commonPipeline.push({ $match: logicalOperator });
      } else {
        commonPipeline.push({ $match: fieldFilter });
      }
    }

    // Add sorting
    const sortStage = {};
    if (sortType === "ASC") {
      sortStage[fieldName] = 1;
    } else if (sortType === "DESC") {
      sortStage[fieldName] = -1;
    } else {
      sortStage.acos = -1;
      sortStage.updatedAt = -1;
    }

    // Main pipeline with facet
    const pipeline = [
      ...commonPipeline,
      {
        $group: {
          _id: null,
          data: { $push: "$$ROOT" },
          totalBudget: { $sum: "$budget" },
          totalSpend: { $sum: "$spend" },
          totalSales: { $sum: "$sales" },
          totalOrders: { $sum: "$orders" },
          totalImpressions: { $sum: "$impressions" },
          totalClicks: { $sum: "$clicks" },
          avgTimeInBudget: { $avg: "$timeInBudget" },
          count: { $sum: 1 },
        },
      },
      {
        $project: {
          totalRow: {
            action: "Total",
            name: "Total",
            budget: { $round: ["$totalBudget", 2] },
            timeInBudget: { $round: ["$avgTimeInBudget", 2] },
            impressions: { $round: ["$totalImpressions", 2] },
            clicks: { $round: ["$totalClicks", 2] },
            orders: { $round: ["$totalOrders", 2] },
            spend: { $round: ["$totalSpend", 2] },
            sales: { $round: ["$totalSales", 2] },
            acos: {
              $round: [
                {
                  $cond: {
                    if: {
                      $gt: ["$totalSales", 0],
                    },
                    then: {
                      $multiply: [
                        {
                          $divide: ["$totalSpend", "$totalSales"],
                        },
                        100,
                      ],
                    },
                    else: 0,
                  },
                },
                2,
              ],
            },
            roas: {
              $round: [
                {
                  $cond: {
                    if: {
                      $gt: ["$totalSpend", 0],
                    },
                    then: {
                      $divide: ["$totalSales", "$totalSpend"],
                    },
                    else: 0,
                  },
                },
                2,
              ],
            },
            cpc: {
              $round: [
                {
                  $cond: {
                    if: { $gt: ["$totalClicks", 0] },
                    then: { $divide: ["$totalSpend", "$totalClicks"] },
                    else: 0,
                  },
                },
                2,
              ],
            },
            ctr: {
              $round: [
                {
                  $cond: {
                    if: { $gt: ["$totalImpressions", 0] },
                    then: { $divide: ["$totalClicks", "$totalImpressions"] },
                    else: 0,
                  },
                },
                2,
              ],
            },
            isTotalRow: true,
          },
          data: 1,
          count: 1,
        },
      },
      {
        $project: {
          totalRow: 1,
          totalRecords: "$count",
          // Paginate here
          data: {
            $slice: [
              {
                $sortArray: {
                  input: "$data",
                  sortBy: sortStage,
                },
              },
              (pageNo - 1) * perPage,
              perPage,
            ],
          },
        },
      },
    ];
    const result = await adTypeCampaignSchema.aggregate(pipeline);

    let campaignResult = result[0]?.data || [];
    const totalRecords = result[0]?.totalRecords || 0;
    const totalRow = result[0]?.totalRow || { action: "Total", name: "Total", budget: 0, timeInBudget: 0, impressions: 0, clicks: 0, orders: 0, spend: 0, sales: 0, acos: 0, roas: 0, cpc: 0, ctr: 0 };

    const campaignIds = campaignResult.map((campaign) => campaign?.campaignId);

    const getData = [
      {
        $match: {
          campaignId: { $in: campaignIds },
          profileId: Number(profileId),
          configId: new ObjectId(configId),
          reportDate: { $gte: fromDate, $lte: toDate },
        },
      },
      {
        $sort: {
          reportDate: -1,
        },
      },
      {
        $group: {
          _id: {
            campaignId: "$campaignId",
            placement: "$placement",
          },
          placement: {
            $first: "$$ROOT",
          },
          spend: {
            $sum: "$spend",
          },
          sales: {
            $sum: "$sales",
          },
          impressions: {
            $sum: "$impressions",
          },
          clicks: {
            $sum: "$clicks",
          },
          orders: {
            $sum: "$orders",
          },
          conversion: {
            $sum: "$conversion",
          },
          units: {
            $sum: "$units",
          },
        },
      },
      {
        $group: {
          _id: "$_id.campaignId",
          campaignName: {
            $last: "$placement.campaignName",
          },
          campaignStatus: {
            $last: "$placement.campaignStatus",
          },
          type: {
            $last: "$placement.type",
          },
          keywordBid: {
            $last: "$placement.keywordBid",
          },
          placementsData: {
            $push: {
              campaignId: "$_id.campaignId",
              placement: "$_id.placement",
              clicks: "$clicks",
              impressions: "$impressions",
              sales: {
                $round: ["$sales", 2],
              },
              spend: {
                $round: ["$spend", 2],
              },
              orders: "$orders",
              units: "$units",
              acos: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$sales", 0],
                      },
                      then: {
                        $multiply: [
                          {
                            $divide: ["$spend", "$sales"],
                          },
                          100,
                        ],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              roas: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$spend", 0],
                      },
                      then: {
                        $divide: ["$sales", "$spend"],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              cvr: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$clicks", 0],
                      },
                      then: {
                        $multiply: [
                          {
                            $divide: ["$orders", "$clicks"],
                          },
                          100,
                        ],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              ctr: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$impressions", 0],
                      },
                      then: {
                        $multiply: [
                          {
                            $divide: ["$clicks", "$impressions"],
                          },
                          100,
                        ],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              cpc: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$clicks", 0],
                      },
                      then: {
                        $divide: ["$spend", "$clicks"],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              conversion: {
                $round: ["$conversion", 2],
              },
              bidStrategy: "$placement.biddingStartegy",
              placementModifier: {
                $ifNull: ["$placement.placementModifier", 0],
              },
              targetAcos: {
                $ifNull: ["$placement.targetAcos", 0],
              },
              keywordBid: {
                $toDouble: {
                  $ifNull: ["$placement.keywordBid", 0],
                },
              },
              newKeywordBid: {
                $ifNull: ["$placement.newKeywordBid", 0],
              },
            },
          },
          totalImpressions: {
            $sum: "$impressions",
          },
          totalClicks: {
            $sum: "$clicks",
          },
          totalOrders: {
            $sum: "$orders",
          },
          totalUnits: {
            $sum: "$units",
          },
          totalSales: {
            $sum: "$sales",
          },
          totalSpend: {
            $sum: "$spend",
          },
        },
      },
      {
        $project: {
          _id: 0,
          campaignId: "$_id",
          placementsData: 1,
        },
      },
    ];
    placementSubResult = await adTypePlacementSchema.aggregate(getData);

    const allPlacements = ["Top of Search", "Product Pages", "Rest of Search"];
    placementSubResult = placementSubResult.map((campaign) => {
      const placementsData = allPlacements.map((placement) => {
        const placementData = campaign.placementsData.find((data) => {
          return (
            data.placement &&
            data.placement.toLowerCase() === placement.toLowerCase()
          );
        });
        return (
          placementData || {
            campaignId: campaign.campaignId,
            placement,
            clicks: 0,
            impressions: 0,
            sales: 0,
            spend: 0,
            orders: 0,
            units: 0,
            acos: 0,
            roas: 0,
            cvr: 0,
            ctr: 0,
            cpc: 0,
            conversion: 0,
          }
        );
      });
      return {
        campaignId: campaign.campaignId,
        placementsData,
      };
    });
    placementSubResult.sort((a, b) => {
      return (
        allPlacements.indexOf(a.placementsData[0].placement) -
        allPlacements.indexOf(b.placementsData[0].placement)
      );
    });

    // Fetch latest record status for each campaign (today's date or yesterday / latest updated record)
    const missingCampaignIds = campaignIds.filter((cid) => !latestStatusMap.has(cid) && !latestStatusMap.has(String(cid)) && !latestStatusMap.has(Number(cid)));
    if (missingCampaignIds.length > 0) {
      try {
        const missingList = missingCampaignIds.flatMap(id => [id, !isNaN(Number(id)) ? Number(id) : null, String(id)].filter(Boolean));
        // First try today or yesterday to get today's current status
        const targetMaxDate = todayDate;
        const targetYesterdayDate = yesterdayDate;
        const latestCampaignDocs = await adTypeCampaignSchema.aggregate([
          {
            $match: {
              configId: queryConfigId,
              profileId: queryProfileId,
              campaignId: { $in: missingList },
              reportDate: { $gte: targetYesterdayDate, $lte: targetMaxDate },
            },
          },
          {
            $sort: { reportDate: -1, updatedAt: -1 },
          },
          {
            $group: {
              _id: "$campaignId",
              status: { $first: "$status" },
              campaignStatus: { $first: "$campaignStatus" },
              isOutOfBudget: { $first: "$isOutOfBudget" },
              budget: { $first: "$budget" },
              dailySpend: { $first: { $ifNull: ["$dailySpend", "$spend"] } },
              timeInBudget: { $first: "$timeInBudget" },
              budgetTracking: { $first: "$budgetTracking" },
              latestReportDate: { $first: "$reportDate" },
            },
          },
        ]);

        for (const doc of latestCampaignDocs) {
          latestStatusMap.set(doc._id, doc);
          latestStatusMap.set(String(doc._id), doc);
          latestStatusMap.set(Number(doc._id), doc);
        }

        // For any campaign not found in today/yesterday, fetch latest available record
        const stillMissing = missingCampaignIds.filter((cid) => !latestStatusMap.has(cid) && !latestStatusMap.has(String(cid)) && !latestStatusMap.has(Number(cid)));
        if (stillMissing.length > 0) {
          const fallbackDocs = await adTypeCampaignSchema.aggregate([
            {
              $match: {
                configId: queryConfigId,
                profileId: queryProfileId,
                campaignId: { $in: stillMissing.flatMap(id => [id, !isNaN(Number(id)) ? Number(id) : null, String(id)].filter(Boolean)) },
              },
            },
            {
              $sort: { reportDate: -1, updatedAt: -1 },
            },
            {
              $group: {
                _id: "$campaignId",
                status: { $first: "$status" },
                campaignStatus: { $first: "$campaignStatus" },
                isOutOfBudget: { $first: "$isOutOfBudget" },
                budget: { $first: "$budget" },
                dailySpend: { $first: { $ifNull: ["$dailySpend", "$spend"] } },
                timeInBudget: { $first: "$timeInBudget" },
                budgetTracking: { $first: "$budgetTracking" },
                latestReportDate: { $first: "$reportDate" },
              },
            },
          ]);

          for (const doc of fallbackDocs) {
            latestStatusMap.set(doc._id, doc);
            latestStatusMap.set(String(doc._id), doc);
            latestStatusMap.set(Number(doc._id), doc);
          }
        }
      } catch (err) {
        write_logs({ message: `[getCampaigns latest status fetch error] ${err?.message || err}`, log_type: "error" });
      }
    }

    campaignResult = campaignResult.map((campaign) => {
      const latest =
        latestStatusMap.get(campaign.campaignId) ||
        latestStatusMap.get(Number(campaign.campaignId)) ||
        latestStatusMap.get(String(campaign.campaignId));

      const currentStatus = latest?.status || campaign.status;
      const currentCampaignStatus = latest?.campaignStatus || campaign.campaignStatus;
      const currentIsOutOfBudget = latest?.isOutOfBudget !== undefined ? latest.isOutOfBudget : campaign.isOutOfBudget;
      const currentBudget = Number(latest?.budget !== undefined ? latest.budget : campaign.budget) || 0;
      const currentDailySpend = latest?.dailySpend !== undefined && latest?.dailySpend !== null ? Number(latest.dailySpend) : null;
      const currentTimeInBudget = latest?.timeInBudget !== undefined && latest?.timeInBudget !== null ? Number(latest.timeInBudget) : (campaign.timeInBudget !== undefined && campaign.timeInBudget !== null ? Number(campaign.timeInBudget) : undefined);
      const latestReportDate = latest?.latestReportDate || null;

      const rawStatus = (currentStatus || "").toUpperCase();
      const dailySpendVal = currentDailySpend !== undefined && currentDailySpend !== null ? Number(currentDailySpend) : null;
      const budgetVal = currentBudget || 0;
      const timeInBudgetVal = currentTimeInBudget !== undefined && currentTimeInBudget !== null ? Number(currentTimeInBudget) : undefined;
      const estSpendVal = Number(latest?.budgetTracking?.estimatedSpend) || 0;
      const usagePctVal = Number(latest?.budgetTracking?.lastUsagePercentage) || 0;

      const isComputedOob = Boolean(
        rawStatus === "OUT_OF_BUDGET" ||
        (currentCampaignStatus || "").toUpperCase() === "OUT_OF_BUDGET" ||
        currentIsOutOfBudget === true ||
        (rawStatus === "ENABLED" && budgetVal > 0 && (
          usagePctVal >= 100 ||
          estSpendVal >= budgetVal ||
          (dailySpendVal !== null && dailySpendVal >= budgetVal) ||
          (timeInBudgetVal !== undefined && timeInBudgetVal > 0 && timeInBudgetVal < 100 && (
            (dailySpendVal !== null && dailySpendVal >= budgetVal * 0.8) ||
            (estSpendVal >= budgetVal * 0.8)
          ))
        ))
      );

      return {
        ...campaign,
        budgetType: campaign.budgetType ? String(campaign.budgetType).toUpperCase() : campaign.budgetType,
        status: currentStatus,
        latestStatus: currentStatus,
        campaignStatus: currentCampaignStatus,
        isOutOfBudget: isComputedOob,
        dailySpend: currentDailySpend,
        latestBudget: currentBudget,
        latestReportDate,
        timeInBudget: currentTimeInBudget,
        budgetTracking: latest?.budgetTracking,
        placements:
          placementSubResult.find((p) => p.campaignId === campaign.campaignId)
            ?.placementsData ?? [],
      };
    });

    const notifySetting = await adNotificationSettingSchema
      .findOne({
        profileId: Number(profileId),
        configId: new ObjectId(configId),
      })
      .lean();

    return res.status(200).send({
      isSuccess: true,
      getCampaign: campaignResult,
      totalRow: totalRow ?? {},
      currentPageNo: pageNo,
      totalRecords: totalRecords,
      totalPages: Math.ceil(totalRecords / perPage),
      notifySetting,
    });
  } catch (error) {
    write_logs({ message: `[getCampaigns Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

const getPlacementLevelData = async (
  configId,
  profileId,
  campaignId,
  fromDate,
  toDate,
) => {
  try {
    const pipeline = [
      {
        $match: {
          configId: new ObjectId(configId),
          profileId: Number(profileId),
          campaignId: Number(campaignId),
          reportDate: { $gte: fromDate, $lte: toDate },
        },
      },
      {
        $group: {
          _id: "$placement",
          clicks: { $sum: "$clicks" },
          impressions: { $sum: "$impressions" },
          spend: { $sum: "$spend" },
          sales: { $sum: "$sales" },
          orders: { $sum: "$orders" },
          keywordBid: { $last: "$keywordBid" },
        },
      },
      {
        $addFields: {
          cpc: {
            $cond: [
              { $gt: ["$clicks", 0] },
              { $round: [{ $divide: ["$spend", "$clicks"] }, 2] },
              0,
            ],
          },
          ctr: {
            $cond: [
              { $gt: ["$impressions", 0] },
              {
                $round: [
                  {
                    $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100],
                  },
                  2,
                ],
              },
              0,
            ],
          },
          acos: {
            $cond: [
              { $gt: ["$sales", 0] },
              {
                $round: [
                  { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] },
                  2,
                ],
              },
              0,
            ],
          },
          roas: {
            $cond: [
              { $gt: ["$spend", 0] },
              { $round: [{ $divide: ["$sales", "$spend"] }, 2] },
              0,
            ],
          },
        },
      },
      {
        $project: {
          _id: 0,
          placement: "$_id",
          clicks: 1,
          impressions: 1,
          cpc: 1,
          ctr: 1,
          keywordBid: 1,
          spend: 1,
          sales: 1,
          orders: 1,
          acos: 1,
          roas: 1,
        },
      },
    ];

    const result = await placementSchema.aggregate(pipeline);
    return result;
  } catch (error) {
    write_logs({ message: `[getPlacementLevelData Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return [];
  }
};

const getTargetingLevelData = async (
  configId,
  profileId,
  campaignId,
  fromDate,
  toDate,
) => {
  try {
    const pipeline = [
      {
        $match: {
          configId: new ObjectId(configId),
          profileId: Number(profileId),
          campaignId: Number(campaignId),
          reportDate: { $gte: fromDate, $lte: toDate },
        },
      },
      {
        $group: {
          _id: {
            campaignId: "$campaignId",
            adGroupId: "$adGroupId",
            targetId: "$targetId",
            profileId: "$profileId",
          },
          impressions: { $sum: "$impressions" },
          clicks: { $sum: "$clicks" },
          orders: { $sum: "$orders" },
          spend: { $sum: "$spend" },
          sales: { $sum: "$sales" },
          topOfSearchImpressionShare: {
            $avg: {
              $toDouble: { $ifNull: ["$topOfSearchImpressionShare", "0"] },
            },
          },
          targeting: { $first: "$targeting" },
          keywordBid: { $last: "$keywordBid" },
          reportDate: { $last: "$reportDate" },
          status: { $last: "$status" },
          keywordType: { $first: "$keywordType" },
          matchType: { $first: "$matchType" },
          adGroupId: { $first: "$adGroupId" },
        },
      },
      {
        $addFields: {
          cpc: {
            $cond: [
              { $gt: ["$clicks", 0] },
              { $round: [{ $divide: ["$spend", "$clicks"] }, 2] },
              0,
            ],
          },
          ctr: {
            $cond: [
              { $gt: ["$impressions", 0] },
              {
                $round: [
                  {
                    $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100],
                  },
                  2,
                ],
              },
              0,
            ],
          },
          acos: {
            $cond: [
              { $gt: ["$sales", 0] },
              {
                $round: [
                  { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] },
                  2,
                ],
              },
              0,
            ],
          },
          roas: {
            $cond: [
              { $gt: ["$spend", 0] },
              { $round: [{ $divide: ["$sales", "$spend"] }, 2] },
              0,
            ],
          },
        },
      },
    ];

    const result = await targetingSchema.aggregate(pipeline);
    return result;
  } catch (error) {
    write_logs({ message: `[getTargetingLevelData Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return [];
  }
};

const getSearchTermData = async (
  configId,
  profileId,
  campaignId,
  fromDate,
  toDate,
) => {
  const pipeline = [
    {
      $match: {
        configId: new ObjectId(configId),
        profileId: Number(profileId),
        campaignId: Number(campaignId),
        reportDate: { $gte: fromDate, $lte: toDate },
      },
    },
    {
      $group: {
        _id: {
          campaignId: "$campaignId",
          searchTerm: "$searchTerm",
        },
        clicks: {
          $sum: "$clicks",
        },
        spend: {
          $sum: "$spend",
        },
        sales: {
          $sum: "$sales",
        },
        orders: {
          $sum: "$orders",
        },
        impressions: {
          $sum: "$impressions",
        },
      },
    },
    {
      $project: {
        _id: 0,
        searchTerm: "$_id.searchTerm",
        clicks: 1,
        spend: 1,
        sales: 1,
        orders: 1,
        impressions: 1,
        cpc: {
          $cond: [
            {
              $gt: ["$clicks", 0],
            },
            {
              $round: [
                {
                  $divide: ["$spend", "$clicks"],
                },
                2,
              ],
            },
            0,
          ],
        },
        ctr: {
          $cond: [
            { $gt: ["$impressions", 0] },
            {
              $round: [
                { $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100] },
                2,
              ],
            },
            0,
          ],
        },
        cvr: {
          $cond: [
            { $gt: ["$clicks", 0] },
            {
              $round: [
                { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] },
                2,
              ],
            },
            0,
          ],
        },
        acos: {
          $cond: [
            {
              $gt: ["$sales", 0],
            },
            {
              $round: [
                {
                  $multiply: [
                    {
                      $divide: ["$spend", "$sales"],
                    },
                    100,
                  ],
                },
                2,
              ],
            },
            0,
          ],
        },
        roas: {
          $cond: [
            {
              $gt: ["$spend", 0],
            },
            {
              $round: [
                {
                  $divide: ["$sales", "$spend"],
                },
                2,
              ],
            },
            0,
          ],
        },
      },
    },
  ];

  const searchTermData = await searchTermReportSchema.aggregate(pipeline);
  return searchTermData;
};

// Helper function to build field filters
function buildFieldFilter(fieldName, operator, value) {
  const operatorMap = {
    GREATER_THAN: "$gt",
    GREATER_THAN_OR_EQUAL_TO: "$gte",
    LESS_THAN: "$lt",
    LESS_THAN_OR_EQUAL_TO: "$lte",
    EQUAL_TO: "$eq",
  };

  const mongoOperator = operatorMap[operator];
  if (!mongoOperator) return {};

  return {
    [fieldName]: { [mongoOperator]: value },
  };
}

exports.getCampaignDataTable = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignDataTable(req, res);
  }
  try {
    const configId = req?.config?.configId;
    const campaignId = Number(req.params.id);
    const { profileId, type, fromDate, toDate } = req.body;
    let dateFormatObj = {};
    if (type == "1" || type == 1) {
      dateFormatObj = splitIntoWeeks(fromDate, toDate);
    } else if (type == "2" || type == 2) {
      dateFormatObj = splitIntoMonths(fromDate, toDate);
    } else {
      dateFormatObj = splitIntoDays(fromDate, toDate);
    }
    const allRows = await campaignsSchema.find({
      configId: new ObjectId(configId),
      profileId: Number(profileId),
      campaignId: Number(campaignId),
      reportDate: { $gte: fromDate, $lte: toDate },
    }).lean();

    const data = [];
    for (const dateFormat of Object.keys(dateFormatObj)) {
      const bucket = dateFormatObj[dateFormat];
      const bucketRows = allRows.filter(
        (r) => r.reportDate >= bucket.fromDate && r.reportDate <= bucket.toDate
      );

      if (bucketRows.length > 0) {
        // Sort newest first to get placement info ($first: "$$ROOT")
        bucketRows.sort((a, b) => (b.reportDate || "").localeCompare(a.reportDate || ""));
        const firstDoc = bucketRows[0];

        let spend = 0;
        let sales = 0;
        let impressions = 0;
        let clicks = 0;
        let orders = 0;
        let units = 0;
        let conversion = 0;

        for (const row of bucketRows) {
          spend += Number(row.spend) || 0;
          sales += Number(row.sales) || 0;
          impressions += Number(row.impressions) || 0;
          clicks += Number(row.clicks) || 0;
          orders += Number(row.orders) || 0;
          units += Number(row.units) || 0;
          conversion += Number(row.conversion) || 0;
        }

        const roundedSpend = Number(spend.toFixed(2));
        const roundedSales = Number(sales.toFixed(2));
        const acos = sales > 0 ? Number(((spend / sales) * 100).toFixed(2)) : 0;
        const roas = spend > 0 ? Number((sales / spend).toFixed(2)) : 0;
        const cvr = clicks > 0 ? Number(((orders / clicks) * 100).toFixed(2)) : 0;
        const ctr = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0;
        const cpc = clicks > 0 ? Number((spend / clicks).toFixed(2)) : 0;
        const roundedConversion = Number(conversion.toFixed(2));

        data.push({
          campaignId: Number(campaignId),
          campaignName: firstDoc.campaignName || firstDoc.name,
          campaignStatus: firstDoc.campaignStatus || firstDoc.status,
          clicks,
          impressions,
          sales: roundedSales,
          spend: roundedSpend,
          orders,
          units,
          acos,
          roas,
          cvr,
          ctr,
          cpc,
          conversion: roundedConversion,
          fromDate: bucket.fromDate,
          toDate: bucket.toDate,
          avgSalesPrice: orders > 0 ? (sales / orders).toFixed(2) : 0,
          costPerOrder: orders > 0 ? (spend / orders).toFixed(2) : 0,
        });
      }
    }
    data.sort((a, b) => new Date(a.fromDate) - new Date(b.fromDate));
    return res.status(200).send({
      isSuccess: true,
      message: "Data table listing Successfully",
      dataTable: data,
    });
  } catch (error) {
    write_logs({ message: `[getCampaignDataTable Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.getCampaignDetailsData = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignDetailsData(req, res);
  }
  try {
    const id = Number(req.params.id);
    const configId = req?.config?.configId;

    let { adGroupPageNo, adGroupPerPage, fromDate, toDate, profileId, status } =
      req.body;
    adGroupPageNo = adGroupPageNo ? adGroupPageNo : 1;
    adGroupPerPage = adGroupPerPage ? adGroupPerPage : 10;
    let filter = {
      campaignId: id,
      profileId: Number(profileId),
      configId: new ObjectId(configId),
    };
    if (fromDate && toDate) {
      filter.reportDate = { $gte: fromDate, $lte: toDate };
    }
    if (status) {
      filter.status = status;
    }
    if (!profileId) {
      return res
        .status(203)
        .send({ message: "Profile id required!", isSuccess: false });
    }
    const getCampaignData = await campaignsSchema.aggregate([
      {
        $match: filter,
      },
      {
        $group: {
          _id: null,
          campaignId: { $first: "$campaignId" },
          name: { $first: "$name" },
          status: { $first: "$status" },
          type: { $first: "$type" },
          budget: { $first: "$budget" },
          budgetType: { $first: "$budgetType" },
          startDate: { $first: "$startDate" },
          endDate: { $first: "$endDate" },
          totalSpend: { $sum: "$spend" },
          totalSales: { $sum: "$sales" },
          totalImpressions: { $sum: "$impressions" },
          totalCpc: { $sum: "$cpc" },
          totalClicks: { $sum: "$clicks" },
          totalOrders: { $sum: "$orders" },
        },
      },
      {
        $project: {
          _id: 0,
          campaignId: 1,
          name: 1,
          status: 1,
          type: 1,
          budget: 1,
          budgetType: 1,
          startDate: 1,
          endDate: 1,
          totalOrders: 1,
          totalSpend: { $round: ["$totalSpend", 2] },
          totalSales: { $round: ["$totalSales", 2] },
          totalImpressions: { $round: ["$totalImpressions", 2] },
          totalCpc: { $round: ["$totalCpc", 2] },
          totalClicks: { $round: ["$totalClicks", 2] },
          totalAcos: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalSales", 0] },
                  then: {
                    $multiply: [
                      { $divide: ["$totalSpend", "$totalSales"] },
                      100,
                    ],
                  },
                  else: 0,
                },
              },
              2,
            ],
          },
          totalRoas: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalSpend", 0] },
                  then: { $divide: ["$totalSales", "$totalSpend"] },
                  else: 0,
                },
              },
              2,
            ],
          },
        },
      },
    ]);
    const getData = [
      {
        $match: filter,
      },
      {
        $sort: {
          reportDate: -1,
        },
      },
      {
        $group: {
          _id: {
            campaignId: "$campaignId",
            placement: "$placement",
          },
          placement: {
            $first: "$$ROOT",
          },
          spend: {
            $sum: "$spend",
          },
          sales: {
            $sum: "$sales",
          },
          impressions: {
            $sum: "$impressions",
          },
          clicks: {
            $sum: "$clicks",
          },
          orders: {
            $sum: "$orders",
          },
          conversion: {
            $sum: "$conversion",
          },
          units: {
            $sum: "$units",
          },
        },
      },
      {
        $group: {
          _id: "$_id.campaignId",
          campaignName: {
            $last: "$placement.campaignName",
          },
          campaignStatus: {
            $last: "$placement.campaignStatus",
          },
          type: {
            $last: "$placement.type",
          },
          keywordBid: {
            $last: "$placement.keywordBid",
          },
          placementsData: {
            $push: {
              campaignId: "$_id.campaignId",
              placement: "$_id.placement",
              clicks: "$clicks",
              impressions: "$impressions",
              sales: {
                $round: ["$sales", 2],
              },
              spend: {
                $round: ["$spend", 2],
              },
              orders: "$orders",
              units: "$units",
              acos: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$sales", 0],
                      },
                      then: {
                        $multiply: [
                          {
                            $divide: ["$spend", "$sales"],
                          },
                          100,
                        ],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              roas: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$spend", 0],
                      },
                      then: {
                        $divide: ["$sales", "$spend"],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              cvr: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$clicks", 0],
                      },
                      then: {
                        $multiply: [
                          {
                            $divide: ["$orders", "$clicks"],
                          },
                          100,
                        ],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              ctr: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$impressions", 0],
                      },
                      then: {
                        $multiply: [
                          {
                            $divide: ["$clicks", "$impressions"],
                          },
                          100,
                        ],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              cpc: {
                $round: [
                  {
                    $cond: {
                      if: {
                        $gt: ["$clicks", 0],
                      },
                      then: {
                        $divide: ["$spend", "$clicks"],
                      },
                      else: 0,
                    },
                  },
                  2,
                ],
              },
              conversion: {
                $round: ["$conversion", 2],
              },
              bidStrategy: "$placement.biddingStartegy",
              placementModifier: {
                $ifNull: ["$placement.placementModifier", 0],
              },
              targetAcos: {
                $ifNull: ["$placement.targetAcos", 0],
              },
              newKeywordBid: {
                $ifNull: ["$placement.newKeywordBid", 0],
              },
            },
          },
          totalImpressions: {
            $sum: "$impressions",
          },
          totalClicks: {
            $sum: "$clicks",
          },
          totalOrders: {
            $sum: "$orders",
          },
          totalUnits: {
            $sum: "$units",
          },
          totalSales: {
            $sum: "$sales",
          },
          totalSpend: {
            $sum: "$spend",
          },
        },
      },
      {
        $project: {
          _id: 0,
          campaignId: "$_id",
          placementsData: 1,
        },
      },
    ];
    placementSubResult = await placementSchema.aggregate(getData);
    const allPlacements = ["Top of Search", "Product Pages", "Rest of Search"];
    placementSubResult = placementSubResult.map((campaign) => {
      const placementsData = allPlacements.map((placement) => {
        const placementData = campaign.placementsData.find((data) => {
          return (
            data.placement &&
            data.placement.toLowerCase() === placement.toLowerCase()
          );
        });
        return (
          placementData || {
            campaignId: campaign.campaignId,
            placement,
            clicks: 0,
            impressions: 0,
            sales: 0,
            spend: 0,
            orders: 0,
            units: 0,
            acos: 0,
            roas: 0,
            cvr: 0,
            ctr: 0,
            cpc: 0,
            conversion: 0,
          }
        );
      });
      return {
        campaignId: campaign.campaignId,
        placementsData,
      };
    });
    placementSubResult.sort((a, b) => {
      return (
        allPlacements.indexOf(a.placementsData[0].placement) -
        allPlacements.indexOf(b.placementsData[0].placement)
      );
    });
    const adGroupPipeline = [
      {
        $match: filter,
      },
      {
        $sort: { reportDate: -1 },
      },
      {
        $group: {
          _id: "$adGroupId",
          adGroup: { $first: "$$ROOT" },
        },
      },
      {
        $project: {
          _id: 0,
          adGroup: "$adGroup",
          adGroupId: "$_id",
          bid: "$adGroup.defaultBid",
          name: "$adGroup.name",
        },
      },
      {
        $lookup: {
          from: "product_ads",
          let: { adGroupId: "$adGroupId" }, // pass current adGroupId
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$adGroupId", "$$adGroupId"] }, // match joined docs
                profileId: profileId,
                configId: configId,
                reportDate: { $gte: fromDate, $lte: toDate },
              },
            },
            {
              $match: {
                asins: { $exists: true, $ne: null, $not: { $size: 0 } },
              },
            },
            {
              $unwind: {
                path: "$asins",
                preserveNullAndEmptyArrays: false,
              },
            },
            {
              $group: {
                _id: "$asins",
                productAds: {
                  $first: "$$ROOT",
                },
                totalSpend: { $sum: "$spend" },
                totalSales: { $sum: "$sales" },
                totalImpressions: { $sum: "$impressions" },
                totalOrders: { $sum: "$orders" },
                totalCpc: { $sum: "$cpc" },
                totalClicks: { $sum: "$clicks" },
              },
            },
            {
              $project: {
                _id: 0,
                status: "$productAds.status",
                asins: "$productAds.asins",
                sku: "$productAds.sku",
                totalSpend: { $round: ["$totalSpend", 2] },
                totalSales: { $round: ["$totalSales", 2] },
                totalImpressions: { $round: ["$totalImpressions", 2] },
                totalOrders: { $round: ["$totalOrders", 2] },
                totalCpc: { $round: ["$totalCpc", 2] },
                totalClicks: { $round: ["$totalClicks", 2] },
                totalAcos: {
                  $round: [
                    {
                      $cond: {
                        if: { $gt: ["$totalSales", 0] },
                        then: {
                          $multiply: [
                            { $divide: ["$totalSpend", "$totalSales"] },
                            100,
                          ],
                        },
                        else: 0,
                      },
                    },
                    2,
                  ],
                },
                totalRoas: {
                  $round: [
                    {
                      $cond: {
                        if: { $gt: ["$totalSpend", 0] },
                        then: { $divide: ["$totalSales", "$totalSpend"] },
                        else: 0,
                      },
                    },
                    2,
                  ],
                },
              },
            },
            {
              $lookup: {
                from: "products", // collection with asin, sku
                localField: "asins",
                foreignField: "asin",
                as: "product_details",
                pipeline: [
                  {
                    $match: {
                      profileId: profileId,
                      configId: configId,
                      reportDate: { $gte: fromDate, $lte: toDate },
                    },
                  },
                  {
                    $group: {
                      _id: "$asin",
                      product: {
                        $first: "$$ROOT",
                      },
                    },
                  },
                  {
                    $project: {
                      imageUrl: "$product.imageUrl",
                      amount: "$product.amount",
                      productName: "$product.title",
                    },
                  },
                ],
              },
            },
            {
              $match: {
                product_details: {
                  $exists: true,
                  $ne: null,
                  $not: { $size: 0 },
                },
              },
            },
            {
              $unwind: {
                path: "$product_details",
                preserveNullAndEmptyArrays: false,
              },
            },
          ],
          as: "productAds",
        },
      },
      // Step 5: Unwind productAds to process each ad
      {
        $match: {
          productAds: { $exists: true, $ne: null, $not: { $size: 0 } },
        },
      },
      {
        $unwind: {
          path: "$productAds",
          preserveNullAndEmptyArrays: true, // Preserve if no productAds match
        },
      },
      {
        $project: {
          _id: "$adGroup._id",
          adGroupId: "$adGroup.adGroupId",
          campaignId: "$adGroup.campaignId",
          sku: "$productAds.sku",
          asin: "$productAds.asins",
          bid: 1,
          name: 1,
          totalSpend: "$productAds.totalSpend",
          totalSales: "$productAds.totalSales",
          totalImpressions: "$productAds.totalImpressions",
          totalCpc: "$productAds.totalCpc",
          totalOrders: "$productAds.totalOrders",
          totalClicks: "$productAds.totalClicks",
          totalAcos: "$productAds.totalAcos",
          totalRoas: "$productAds.totalRoas",
          status: "$adGroup.status",
          imageUrl: { $ifNull: ["$productAds.product_details.imageUrl", null] },
          amount: { $ifNull: ["$productAds.product_details.amount", 0] },
          productName: {
            $ifNull: ["$productAds.product_details.productName", null],
          },
        },
      },
      {
        $facet: {
          paginatedResults: [
            { $skip: adGroupPerPage * adGroupPageNo - adGroupPerPage },
            { $limit: adGroupPerPage },
          ],
          totalCount: [{ $count: "count" }],
        },
      },
    ];
    const adGroupResult = await adGroupsSchema.aggregate(adGroupPipeline);
    const getAdGroupsData = adGroupResult[0].paginatedResults;

    const totalAdGroupData =
      adGroupResult[0].totalCount.length > 0
        ? adGroupResult[0].totalCount[0].count
        : 0;
    return res.status(200).send({
      getCampaignData,
      getPlacementData: placementSubResult,
      getAdGroupsData,
      totalAdGroupData,
      adGroupCurrentPageNo: adGroupPageNo,
      adGroupTotalPages: Math.ceil(totalAdGroupData / adGroupPerPage),
      message: "Get campaign details data successfully.",
      isSuccess: true,
    });
  } catch (error) {
    write_logs({ message: `[getCampaignDetailsData Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

// Helper Function
function formatDateProper(date) {
  return moment(date).format("YYYY-MM-DD");
}

function splitIntoDays(fromDate, toDate) {
  const days = {};
  let currentDate = moment(fromDate);
  let dayNumber = 1;
  while (
    currentDate.isBefore(toDate, "day") ||
    currentDate.isSame(toDate, "day")
  ) {
    const startOfWeek = currentDate.clone().startOf("day");
    const endOfWeek = currentDate.clone().endOf("day");
    const formattedFromDate = formatDateProper(
      startOfWeek.isBefore(fromDate) ? fromDate : startOfWeek,
    );
    const formattedToDate = formatDateProper(
      endOfWeek.isAfter(toDate) ? toDate : endOfWeek,
    );
    days[`day${dayNumber}`] = {
      fromDate: formattedFromDate,
      toDate: formattedToDate,
    };
    currentDate = currentDate.clone().endOf("day").add(1, "day");
    dayNumber++;
  }
  return days;
}

function splitIntoWeeks(fromDate, toDate) {
  const weeks = {};
  let currentDate = moment(fromDate);
  let weekNumber = 1;
  while (
    currentDate.isBefore(toDate, "day") ||
    currentDate.isSame(toDate, "day")
  ) {
    const startOfWeek = currentDate.clone().startOf("week");
    const endOfWeek = currentDate.clone().endOf("week");
    const formattedFromDate = formatDateProper(
      startOfWeek.isBefore(fromDate) ? fromDate : startOfWeek,
    );
    const formattedToDate = formatDateProper(
      endOfWeek.isAfter(toDate) ? toDate : endOfWeek,
    );
    weeks[`week${weekNumber}`] = {
      fromDate: formattedFromDate,
      toDate: formattedToDate,
    };
    currentDate = currentDate.clone().endOf("week").add(1, "day");
    weekNumber++;
  }
  return weeks;
}

function splitIntoMonths(fromDate, toDate) {
  const months = {};
  let currentDate = moment(fromDate);
  let monthNumber = 1;
  while (
    currentDate.isBefore(toDate, "day") ||
    currentDate.isSame(toDate, "day")
  ) {
    const startOfWeek = currentDate.clone().startOf("month");
    const endOfWeek = currentDate.clone().endOf("month");
    const formattedFromDate = formatDateProper(
      startOfWeek.isBefore(fromDate) ? fromDate : startOfWeek,
    );
    const formattedToDate = formatDateProper(
      endOfWeek.isAfter(toDate) ? toDate : endOfWeek,
    );
    months[`month${monthNumber}`] = {
      fromDate: formattedFromDate,
      toDate: formattedToDate,
    };
    currentDate = currentDate.clone().endOf("month").add(1, "day");
    monthNumber++;
  }
  return months;
}

exports.cronGenerateCampaignReport = async (
  generateWeeklyReport = false,
  generateBiWeeklyReport = false,
  pastSyncObj = null,
) => {
  const historicalScope = pastSyncObj || (typeof generateBiWeeklyReport === "object" ? generateBiWeeklyReport : null);
  if (historicalScope?.reportPhase) {
    return runHistoricalAdsReportPhase(historicalScope, {
      group: "CAMPAIGNS", reportName: "CAMPAIGNS", getAllowedSyncProfiles, getAccessToken,
      types: [
        { reportTypeId: "spCampaigns", entity: "campaign", run: (profile, credentials, phase) => spGenerateReport(profile.profileId, historicalScope.startDate, historicalScope.endDate, credentials, profile.configId, profile.timezone, false, false, phase) },
        { reportTypeId: "sbCampaigns", entity: "sbCampaign", run: (profile, credentials, phase) => sbGenerateReport(profile.profileId, historicalScope.startDate, historicalScope.endDate, credentials, profile.configId, profile.timezone, false, phase) },
        { reportTypeId: "sdCampaigns", entity: "sdCampaign", run: (profile, credentials, phase) => sdGenerateReport(profile.profileId, historicalScope.startDate, historicalScope.endDate, credentials, profile.configId, profile.timezone, false, phase) }
      ],
    });
  }

  try {
    if (typeof generateBiWeeklyReport === "object" && generateBiWeeklyReport !== null) {
      pastSyncObj = generateBiWeeklyReport;
      generateBiWeeklyReport = false;
    }

    let { profileId, configId, cronjobid, recurring = true } = pastSyncObj ?? {};
    const cronName =
      generateBiWeeklyReport
        ? "BiWeekly Report"
        : generateWeeklyReport || pastSyncObj?.isWeekly
          ? "Weekly Report"
          : "Campaign Report";

    const allowedProfiles = await getAllowedSyncProfiles("CAMPAIGNS", "ads", recurring);
    const getProfileId = (await profileSchema
      .find({ isActive: true, ...(profileId && { profileId }), ...(configId && { configId }) })
      .lean()).filter((p) =>
        allowedProfiles.some(item => item.profileId === Number(p.profileId) && item.configId === String(p.configId))
      );


    if (!getProfileId || getProfileId.length === 0) {
      if (cronjobid) {
        await cronJobHistorySchema.findByIdAndUpdate(
          cronjobid,
          { status: "FAILED", error: syncNotCompletedReason("CAMPAIGNS", "ads") },
          { new: true }
        );
      }
      return cron_logs({
        message: `Cron Campaign Report stopped: No active profiles found with matching permissions for configId: ${configId || 'any'}, profileId: ${profileId || 'any'}.`,
        log_type: "warn"
      });
    }

    cron_logs({
      message: `[${cronName}] Cron started for ${getProfileId.length} profile(s). (Weekly: ${generateWeeklyReport}, BiWeekly: ${generateBiWeeklyReport}, Recurring: ${recurring})`,
      log_type: "info"
    });

    await Promise.all(
      getProfileId.map((profile) =>
        limit(async () => {
          if (global.updateTaskProgress) global.updateTaskProgress(generateBiWeeklyReport ? "BiWeekly Report" : generateWeeklyReport ? "Weekly Report" : "Campaign Report");
          try {
            const checkConfigAds = await getAccessToken(profile.configId);
            if (
              checkConfigAds &&
              checkConfigAds.adsAccessToken
            ) {
              const currentDate = moment
                .tz(profile.timezone)
                .format("YYYY-MM-DD");
              let startDate = moment(currentDate)
                .subtract(3, "days")
                .format("YYYY-MM-DD");
              let endDate = currentDate;

              if (generateBiWeeklyReport) {
                startDate = moment(currentDate)
                  .subtract(14, "days")
                  .format("YYYY-MM-DD");
                endDate = moment(currentDate)
                  .subtract(1, "days")
                  .format("YYYY-MM-DD");
              } else if (generateWeeklyReport) {
                startDate = moment(currentDate)
                  .subtract(9, "days")
                  .format("YYYY-MM-DD");
                endDate = moment(currentDate)
                  .subtract(1, "days")
                  .format("YYYY-MM-DD");
              }

              if (pastSyncObj) {
                if (pastSyncObj.startDate) startDate = pastSyncObj.startDate;
                if (pastSyncObj.endDate) endDate = pastSyncObj.endDate;
              }

              let getCronData = null;
              if (recurring) {
                try {
                  getCronData = new cronJobHistorySchema({
                    configId: profile.configId,
                    profileId: profile.profileId,
                    cronName: cronName,
                    historyDate: currentDate,
                    status: "PENDING",
                    details: {
                      startedAt: new Date().toISOString(),
                      startDate,
                      endDate,
                    },
                  });
                  await getCronData.save();
                } catch (saveErr) {
                  cron_logs({
                    message: `[${cronName}] Failed to create cron history for profile ${profile.profileId}: ${saveErr.message}`,
                    log_type: "warn",
                  });
                }
              }

              let reportSpResponse = await spGenerateReport(
                profile.profileId,
                startDate,
                endDate,
                checkConfigAds,
                profile.configId,
                profile.timezone,
                recurring,
              );

              cron_logs({
                message: `[${cronName}: Sponsored Products] Profile: ${profile.name} (${profile.profileId}), Range: ${startDate} to ${endDate} - Status: ${reportSpResponse}`,
                log_type: "info"
              });

              const reportSbResponse = await sbGenerateReport(
                profile.profileId,
                startDate,
                endDate,
                checkConfigAds,
                profile.configId,
                profile.timezone,
                recurring,
              );

              cron_logs({
                message: `[${cronName}: Sponsored Brands] Profile: ${profile.name} (${profile.profileId}), Range: ${startDate} to ${endDate} - Status: ${reportSbResponse}`,
                log_type: "info"
              });

              const reportSdResponse = await sdGenerateReport(
                profile.profileId,
                startDate,
                endDate,
                checkConfigAds,
                profile.configId,
                profile.timezone,
                recurring,
              );

              cron_logs({
                message: `[${cronName}: Sponsored Display] Profile: ${profile.name} (${profile.profileId}), Range: ${startDate} to ${endDate} - Status: ${reportSdResponse}`,
                log_type: "info"
              });

              const historyId = getCronData?._id || cronjobid;
              await linkReportHistory({
                historyId,
                configId: profile.configId, profileId: profile.profileId,
                reportName: "CAMPAIGNS", startDate, endDate,
              });

              if (historyId) {
                const reportStatuses = { SP: reportSpResponse, SB: reportSbResponse, SD: reportSdResponse };
                const statuses = Object.values(reportStatuses);
                if (statuses.includes("ERROR")) {
                  await cronJobHistorySchema.updateOne(
                    { _id: historyId },
                    { $set: { status: "FAILED", error: reportRequestFailureReason(reportStatuses) } },
                  );
                } else if (!recurring && statuses.every((status) => status === "COMPLETED")) {
                  await cronJobHistorySchema.updateOne(
                    { _id: historyId },
                    { $set: { status: "COMPLETED", error: null } },
                  );
                } else if (recurring && getCronData?._id) {
                  await finalizeReportHistory(getCronData._id);
                }
              }
              return reportSpResponse;
            } else {
              return cron_logs({
                message: `[${cronName}] Profile ${profile.name} (${profile.profileId}): Account credentials invalid or disconnected.`,
                log_type: "info"
              });
            }
          } catch (profileErr) {
            cron_logs({
              message: `[${cronName}] Error syncing campaigns for profile ${profile.name} (${profile.profileId}): ${profileErr.stack || profileErr.message}`,
              log_type: "error",
            });
            return "ERROR";
          }
        }),
      ),
    );

    return cron_logs({
      message: `[${cronName}] Cron finished successfully for ${getProfileId.length} profile(s).`,
      log_type: "info"
    });
  } catch (error) {
    return cron_logs({
      message: `[Campaign Report] Error during cron execution: ${error.stack || error.message || error}`,
      log_type: "error",
    });
  }
};

exports.cronListCampaignsFromAmazon = async (pastSyncObj) => {
  // cron_logs({ message: "cronListCampaignsFromAmazon" });

  try {
    const { profileId, configId, cronjobid, recurring } = pastSyncObj ?? {};
    const cronName = "Campaign Listing";

    const allowedProfiles = await getAllowedSyncProfiles("CAMPAIGNS", "ads", recurring);
    const getProfiles = (await profileSchema
      .find({ isActive: true, ...(profileId && { profileId }), ...(configId && { configId }) })
      .lean()).filter((p) =>
        allowedProfiles.some(item => item.profileId === Number(p.profileId) && item.configId === String(p.configId))
      );

    if (!getProfiles || getProfiles.length === 0) {
      if (cronjobid) {
        await cronJobHistorySchema.findByIdAndUpdate(
          cronjobid,
          { status: "FAILED", error: syncNotCompletedReason("CAMPAIGNS", "ads") },
          { new: true }
        );
      }
      return cron_logs({
        message: `Cron Campaign Listing stopped: No active profiles found with matching permissions for configId: ${configId || 'any'}, profileId: ${profileId || 'any'}.`,
        log_type: "warn"
      });
    }

    await Promise.all(
      getProfiles.map((profile) =>
        limit(async () => {
          if (global.updateTaskProgress) global.updateTaskProgress("CampaignListing");
          const checkConfigAds = await getAccessToken(profile.configId);

          if (!checkConfigAds?.adsAccessToken) {
            cron_logs({
              message: `Account disconnected for profile ${profile.name}`,
            });
            return;
          }

          const currentDate = moment.tz(profile.timezone).format("YYYY-MM-DD");

          const dates = pastSyncObj?.dates?.length
            ? [...pastSyncObj.dates]
            : [currentDate];

          await processSPCampaigs({
            profile,
            checkConfigAds,
            dates,
          });

          await processSBCampaigs({
            profile,
            checkConfigAds,
            dates,
          });

          await processSDCampaigs({
            profile,
            checkConfigAds,
            dates,
          });

          try {
            await syncProfileCampaignStatusHistory({ profile, checkConfigAds });
          } catch (historyErr) {
            cron_logs({
              message: `[Campaign Listing] Campaign status history sync warning for ${profile.name}: ${historyErr?.message || historyErr}`,
              log_type: "warn",
            });
          }
          if (process.env.AMS_V2_CHANGE_HISTORY_ENABLED === "true") {
            try {
              const history = await syncProfileEntityChangeHistory({ profile, checkConfigAds });
              if (history?.unmapped) cron_logs({
                message: `[Campaign Listing] Amazon entity history has ${history.unmapped} unmapped event(s) for profile ${profile.profileId}; checkpoint retained.`,
                log_type: "warn",
              });
            } catch (historyErr) {
              cron_logs({
                message: `[Campaign Listing] Amazon entity history sync failed for profile ${profile.profileId}: ${historyErr.message}`,
                log_type: "warn",
              });
            }
          }

          if (cronjobid) {
            await cronJobHistorySchema.findByIdAndUpdate(
              cronjobid,
              { status: "COMPLETED" },
              { new: true },
            );
          } else {
            await cronJobHistorySchema
              .findOneAndUpdate(
                {
                  configId: profile.configId,
                  profileId: profile.profileId,
                  cronName,
                  historyDate: currentDate,
                },
                { $set: { status: "COMPLETED" } },
                { new: true, upsert: true },
              )
              .lean();
          }

          cron_logs({
            message: `Profile: ${profile.name}, Campaign listed successfully.`,
          });
        }),
      ),
    );

    return cron_logs({ message: "Campaign listing successfully." });
  } catch (err) {
    if (pastSyncObj?.cronjobid) {
      await cronJobHistorySchema.findByIdAndUpdate(
        pastSyncObj.cronjobid,
        { status: "FAILED", error: err?.message || "Campaign listing failed" },
        { new: true },
      ).catch(() => {});
    }
    return cron_logs({
      message: `Campaign listing err: ${err.message}`,
      log_type: "error",
    });
  }
};

async function processSPCampaigs({ profile, checkConfigAds, dates }) {
  const getPage = await fetchSPCampaignPage({
    configId: profile.configId,
    profileId: profile.profileId,
    checkConfigAds,
    currencyCode: profile.currencyCode,
    timezone: profile.timezone,
  });

  let nextToken = null;
  let page = 1;

  do {
    const { campaigns, nextToken: token } = await getPage(nextToken);
    nextToken = token;

    if (!campaigns.length) continue;

    const campaignIds = campaigns.map((c) => c.campaignId);
    const budgetMap = new Map();

    for (let i = 0; i < campaignIds.length; i += 100) {
      const idsBatch = campaignIds.slice(i, i + 100);

      const response = await retryWithBackoff(() =>
        amazonAxios({
          method: "POST",
          url: `${profile.amazonUrl}/sp/campaigns/budgetRecommendations`,
          headers: {
            "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
            "Amazon-Advertising-API-Scope": profile.profileId,
            Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
            "Content-Type": "application/vnd.budgetrecommendation.v3+json",
            Accept: "application/vnd.budgetrecommendation.v3+json",
          },
          data: { campaignIds: idsBatch },
          meta: {
            configId: profile.configId,
            tokenKey: "adsAccessToken",
          },
        }),
      );

      if (response.status === 200) {
        for (const r of response.data?.budgetRecommendationsSuccessResults ||
          []) {
          budgetMap.set(r.campaignId, r);
        }
      }
    }

    // attach enrichment
    for (const c of campaigns) {
      const found = budgetMap.get(c.campaignId);
      c.timeInBudget = found?.sevenDaysMissedOpportunities?.percentTimeInBudget
        ? found.sevenDaysMissedOpportunities.percentTimeInBudget * 100
        : null;
    }

    const campaignOps = [];
    const placementOps = [];

    for (const item of campaigns) {
      for (const reportDate of dates) {
        if (
          item?.startDate &&
          moment(reportDate).isSame(moment(item?.startDate))
        ) {
          await autoAssignCampaignToAllRuleTypes({
            models: [
              budgetRulesSchema,
              targetingRuleSchema,
              placementRulesSchema,
            ],
            configId: item.configId,
            profileId: item.profileId,
            campaignId: Number(item.campaignId),
            adType: "SP",
          });
        }

        campaignOps.push({
          updateOne: {
            filter: {
              configId: item.configId,
              profileId: item.profileId,
              campaignId: item.campaignId,
              reportDate,
            },
            update: {
              $set: { ...item, reportDate },
            },
            upsert: true,
          },
        });

        const biddingStrategy = ["legacy", "LEGACY_FOR_SALES"].includes(
          item?.dynamicBidding?.strategy,
        )
          ? "Dynamic bids - down only"
          : ["optimizeForSales", "AUTO_FOR_SALES"].includes(
            item?.dynamicBidding?.strategy,
          )
            ? "Dynamic bids - up and down"
            : "Fixed bid";

        const placements = [
          { key: "PLACEMENT_TOP", value: "Top of Search" },
          { key: "PLACEMENT_PRODUCT_PAGE", value: "Product Pages" },
          { key: "PLACEMENT_REST_OF_SEARCH", value: "Rest of Search" },
          { key: "AUDIENCE_SEGMENT", value: "Audience Segment" },
          { key: "SITE_AMAZON_BUSINESS", value: "Business Placement" },
        ];

        const getPlacement = (dKey, pKey, key) =>
          item?.dynamicBidding?.[dKey]?.find((pb) => pb?.[pKey] === key)
            ?.percentage ?? 0;

        for (const { key, value } of placements) {
          placementOps.push({
            updateOne: {
              filter: {
                configId: item.configId,
                profileId: item.profileId,
                campaignId: item.campaignId,
                reportDate,
                placement: value,
              },
              update: {
                $set: {
                  configId: item.configId,
                  profileId: item.profileId,
                  type: item.type,
                  currencyCode: profile.currencyCode,
                  campaignId: item.campaignId,
                  campaignName: item.name,
                  campaignStatus: item.status,
                  reportDate,
                  campaignBudget: item.budget,
                  campaignBudgetType: item.budgetType.toUpperCase(),
                  timezone: item.timezone,
                  biddingStartegy: biddingStrategy,
                  placement: value,
                  placementModifier:
                    getPlacement("placementBidding", "placement", key) ||
                    getPlacement(
                      "shopperCohortBidding",
                      "shopperCohortType",
                      key,
                    ) ||
                    0,
                  isAudience: key === "AUDIENCE_SEGMENT",
                  isBusiness: key === "SITE_AMAZON_BUSINESS",
                },
              },
              upsert: true,
            },
          });
        }
      }
    }

    if (campaignOps.length > 0) {
      cron_logs({
        message: `Profile: ${profile.name}, Page: ${page++}, Campaign Count: ${campaignOps.length}`,
      });
      await parallelBulkWrite(campaignsSchema, campaignOps);
      await parallelBulkWrite(placementSchema, placementOps);
    }

    campaigns.length = 0;
    campaignOps.length = 0;
    placementOps.length = 0;
  } while (nextToken);
}

async function fetchSPCampaignPage({
  configId,
  profileId,
  checkConfigAds,
  currencyCode,
  timezone,
}) {
  const getAccount = await getProfile(configId, profileId);

  // Unified read only when UNIFIED_ADS_READS lists SP.campaigns (default: legacy). See helper/unifiedReadSwitch.js.
  const unifiedPage = unifiedReadSwitch.useUnifiedRead("SP.campaigns", "campaign.controller fetchSPCampaignPage")
    ? unifiedReadSwitch.pagerForSync({ slice: "SP.campaigns", amazonUrl: getAccount.amazonUrl, clientId: checkConfigAds.adsClientId,
      accessToken: checkConfigAds.adsAccessToken, profileId, configId, chunkSize: Number(process.env.BATCH), mode: "token" })
    : null;

  return async function getPage(nextToken) {
    const bodyData = {
      maxResults: Number(process.env.BATCH),
      ...(nextToken && { nextToken }),
    };

    const response = unifiedPage ? await unifiedReadSwitch.legacyResponse(unifiedPage, nextToken, "campaigns", "token") : await retryWithBackoff(() =>
      amazonAxios({
        method: "POST",
        url: `${getAccount.amazonUrl}/sp/campaigns/list`,
        headers: {
          "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
          "Amazon-Advertising-API-Scope": profileId,
          Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
          Accept: "application/vnd.spCampaign.v3+json",
          "Content-Type": "application/vnd.spCampaign.v3+json",
        },
        data: bodyData,
        meta: { configId, tokenKey: "adsAccessToken" },
      }),
    );

    if (response.status !== 200) return { campaigns: [], nextToken: null };

    const body = response.data;
    const campaigns = (body.campaigns || []).map((item) => ({
      configId,
      profileId,
      campaignId: item.campaignId,
      type: "Sponsored Products",
      name: item.name,
      currencyCode,
      status: item.state.toUpperCase(),
      startDate: item.startDate || "",
      endDate: item.endDate || "",
      budget: item.budget?.budget || "",
      budgetType: item.budget?.budgetType || "",
      targetingType: item.targetingType,
      timezone,
      dynamicBidding: item.dynamicBidding,
    }));

    return {
      campaigns,
      nextToken: body.nextToken || null,
    };
  };
}

async function processSBCampaigs({ profile, checkConfigAds, dates }) {
  const getPage = await fetchSBCampaignPage({
    configId: profile.configId,
    profileId: profile.profileId,
    checkConfigAds,
    currencyCode: profile.currencyCode,
    timezone: profile.timezone,
  });

  let nextToken = null;
  let page = 1;

  do {
    const { campaigns, nextToken: token } = await getPage(nextToken);
    nextToken = token;

    if (!campaigns.length) continue;
    const campaignOps = [];
    const placementOps = [];

    for (const item of campaigns) {
      for (const reportDate of dates) {
        if (
          item?.startDate &&
          moment(reportDate).isSame(moment(item?.startDate))
        ) {
          await autoAssignCampaignToAllRuleTypes({
            models: [
              budgetRulesSchema,
              targetingRuleSchema,
              placementRulesSchema,
            ],
            configId: item.configId,
            profileId: item.profileId,
            campaignId: Number(item.campaignId),
            adType: "SB",
          });
        }

        campaignOps.push({
          updateOne: {
            filter: {
              configId: item.configId,
              profileId: item.profileId,
              campaignId: item.campaignId,
              reportDate,
            },
            update: {
              $set: { ...item, reportDate },
            },
            upsert: true,
          },
        });

        const biddingStrategy = ["legacy", "LEGACY_FOR_SALES"].includes(
          item?.dynamicBidding?.strategy,
        )
          ? "Dynamic bids - down only"
          : ["optimizeForSales", "AUTO_FOR_SALES"].includes(
            item?.dynamicBidding?.strategy,
          )
            ? "Dynamic bids - up and down"
            : "Fixed bid";

        const placements = [
          { key: "PLACEMENT_TOP", value: "Top of Search" },
          { key: "PLACEMENT_PRODUCT_PAGE", value: "Product Pages" },
          { key: "PLACEMENT_REST_OF_SEARCH", value: "Rest of Search" },
          { key: "AUDIENCE_SEGMENT", value: "Audience Segment" },
          { key: "SITE_AMAZON_BUSINESS", value: "Business Placement" },
        ];

        const getPlacement = (dKey, pKey, key) =>
          item?.dynamicBidding?.[dKey]?.find((pb) => pb?.[pKey] === key)
            ?.percentage ?? 0;

        for (const { key, value } of placements) {
          placementOps.push({
            updateOne: {
              filter: {
                configId: item.configId,
                profileId: item.profileId,
                campaignId: item.campaignId,
                reportDate,
                placement: value,
              },
              update: {
                $set: {
                  configId: item.configId,
                  profileId: item.profileId,
                  type: item.type,
                  currencyCode: profile.currencyCode,
                  campaignId: item.campaignId,
                  campaignName: item.name,
                  campaignStatus: item.status,
                  reportDate,
                  campaignBudget: item.budget,
                  campaignBudgetType: item.budgetType.toUpperCase(),
                  timezone: item.timezone,
                  biddingStartegy: biddingStrategy,
                  placement: value,
                  placementModifier:
                    getPlacement("placementBidding", "placement", key) ||
                    getPlacement(
                      "shopperCohortBidding",
                      "shopperCohortType",
                      key,
                    ) ||
                    0,
                  isAudience: key === "AUDIENCE_SEGMENT",
                  isBusiness: key === "SITE_AMAZON_BUSINESS",
                },
              },
              upsert: true,
            },
          });
        }
      }
    }

    if (campaignOps.length > 0) {
      cron_logs({
        message: `Profile: ${profile.name}, Page: ${page++}, SB Campaign Count: ${campaignOps.length}, Placement Count: ${placementOps.length}`,
      });
      await parallelBulkWrite(sbCampaignsSchema, campaignOps);
      await parallelBulkWrite(sbPlacementSchema, placementOps);
    }

    campaigns.length = 0;
    campaignOps.length = 0;
    placementOps.length = 0;
  } while (nextToken);
}

async function fetchSBCampaignPage({ configId, profileId, checkConfigAds }) {
  const getAccount = await getProfile(configId, profileId);

  return async function getPage(nextToken) {
    const bodyData = {
      maxResults: Number(process.env.BATCH),
      ...(nextToken && { nextToken }),
    };

    const response = await retryWithBackoff(() =>
      amazonAxios({
        method: "POST",
        url: `${getAccount.amazonUrl}/sb/v4/campaigns/list`,
        headers: {
          "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
          "Amazon-Advertising-API-Scope": profileId,
          Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
          Accept: "application/vnd.sbcampaignresource.v4+json",
          "Content-Type": "application/vnd.sbcampaignresource.v4+json",
        },
        data: bodyData,
        meta: { configId, tokenKey: "adsAccessToken" },
      }),
    );

    if (response.status !== 200) return { campaigns: [], nextToken: null };

    const body = response.data;
    const campaigns = (body.campaigns || []).map((item) => ({
      configId,
      profileId,
      type: "Sponsored Brands",
      campaignId: item.campaignId,
      name: item.name,
      status: item.state.toUpperCase(),
      startDate: item.startDate || "",
      endDate: item.endDate || "",
      costType: item.costType,
      budget: item.budget || "",
      budgetType: item.budgetType ? String(item.budgetType).toUpperCase() : "",
      isMultiAdGroupsEnabled: item.isMultiAdGroupsEnabled,
      productLocation: item.productLocation,
      bidOptimization: item.bidding?.bidOptimization,
      bidOptimizationStrategy: item.bidding?.bidOptimizationStrategy,
    }));

    return {
      campaigns,
      nextToken: body.nextToken || null,
    };
  };
}

async function processSDCampaigs({ profile, checkConfigAds, dates }) {
  const getPage = await fetchSDCampaignPage({
    configId: profile.configId,
    profileId: profile.profileId,
    checkConfigAds,
    currencyCode: profile.currencyCode,
    timezone: profile.timezone,
  });

  let nextToken = null;
  let page = 0;

  do {
    const { campaigns } = await getPage(page);
    page++;

    if (!campaigns.length) break;
    const campaignOps = [];

    for (const item of campaigns) {
      for (const reportDate of dates) {
        if (
          item?.startDate &&
          moment(reportDate).isSame(moment(item?.startDate))
        ) {
          await autoAssignCampaignToAllRuleTypes({
            models: [
              budgetRulesSchema,
              targetingRuleSchema,
              placementRulesSchema,
            ],
            configId: item.configId,
            profileId: item.profileId,
            campaignId: Number(item.campaignId),
            adType: "SD",
          });
        }

        campaignOps.push({
          updateOne: {
            filter: {
              configId: item.configId,
              profileId: item.profileId,
              campaignId: item.campaignId,
              reportDate,
            },
            update: {
              $set: { ...item, reportDate },
            },
            upsert: true,
          },
        });
      }
    }

    if (campaignOps.length > 0) {
      cron_logs({
        message: `Profile: ${profile.name}, Page: ${page}, SD Campaign Count: ${campaignOps.length}`,
      });
      await parallelBulkWrite(sdCampaignsSchema, campaignOps);
    }

    // campaigns.length = 0;
    campaignOps.length = 0;
  } while (true);
}

async function fetchSDCampaignPage({ configId, profileId, checkConfigAds }) {
  const getAccount = await getProfile(configId, profileId);

  return async function getPage(page) {
    const startIndex = page * 10; // Number(process.env.BATCH);
    const response = await retryWithBackoff(() =>
      amazonAxios({
        method: "GET",
        url: `${getAccount.amazonUrl}/sd/campaigns?startIndex=${startIndex}&count=10`,
        headers: {
          "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
          "Amazon-Advertising-API-Scope": profileId,
          Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        meta: { configId, tokenKey: "adsAccessToken" },
      }),
    );

    if (response.status !== 200) return { campaigns: [], nextToken: null };

    const body = response.data;
    const campaigns = (body || []).map((item) => ({
      configId,
      profileId,
      type: "Sponsored Display",
      campaignId: item.campaignId,
      name: item.name,
      status: item.state.toUpperCase(),
      startDate: item.startDate || "",
      endDate: item.endDate || "",
      costType: item.costType,
      budget: item.budget || "",
      budgetType: item.budgetType ? String(item.budgetType).toUpperCase() : "",
      tactic: item.tactic,
      deliveryProfile: item.deliveryProfile,
    }));

    return { campaigns };
  };
}

async function spGenerateReport(
  profileId,
  startDate,
  endDate,
  checkConfigAds,
  configId,
  timezone,
  recurring = false,
  forceRefresh = false,
  historicalPhase = null
) {
  const phaseRetry = task => historicalPhase ? task() : retryWithBackoff(task);
  if (historicalPhase?.phase === "poll" && !historicalPhase.report) return "ERROR";

  const getAccount = await getProfile(configId, profileId);
  let existing;
  if (historicalPhase?.phase === "submit") {
    existing = null;
  } else if (historicalPhase?.report) {
    existing = historicalPhase.report;
  } else if (!recurring && !forceRefresh) {
    existing = await reportsSchema
      .findOne({
        startDate,
        endDate,
        profileId,
        configId,
        reportTypeId: "spCampaigns",
        reportName: "CAMPAIGNS",
      })
      .sort({ createdAt: -1 })
      .lean();

    if (existing && existing.status == "COMPLETED") return "COMPLETED";
    if (existing && existing.status == "STAGED") {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const lastActivity = new Date(existing.updatedAt || existing.createdAt);
      if (lastActivity < twoHoursAgo) {
        await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: historicalPhase ? "PENDING" : "FAILED" } });
        existing = null;
      } else {
        processStagedReportBatches(["campaign"]).catch(() => { });
        return "STAGED";
      }
    } else if (existing && !["PENDING", "IN_PROGRESS", "PROCESSING"].includes(existing?.status)) {
      existing = null;
    }
  }
  else if (!forceRefresh) {
    // 1️⃣ Check pending report
    existing = await reportsSchema
      .findOne({
        startDate,
        endDate,
        profileId,
        configId,
        reportTypeId: "spCampaigns",
        reportName: "CAMPAIGNS",
        status: "PENDING",
      })
      .lean();
  }

  if (historicalPhase?.phase === "poll" && !existing) return "ERROR";
  if (historicalPhase && existing?.status === "COMPLETED") return "COMPLETED";
  if (historicalPhase && existing && ["STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED"].includes(existing.status)) return existing.status;

  if (!existing) {
    let createResp;
    try {
      const isVendor = getAccount?.type?.toLowerCase() === "vendor";
      const purchasesCol = isVendor ? "purchases14d" : "purchases7d";
      const salesCol = isVendor ? "sales14d" : "sales7d";

      createResp = await phaseRetry(() =>
        amazonAxios({
          method: "POST",
          url: `${getAccount.amazonUrl}/reporting/reports`,
          headers: {
            "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
            "Amazon-Advertising-API-Scope": profileId,
            Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
            "Content-Type": "application/vnd.createasyncreportrequest.v3+json",
          },
          data: {
            startDate,
            endDate,
            configuration: {
              adProduct: "SPONSORED_PRODUCTS",
              groupBy: ["campaign"],
              columns: [
                "campaignId",
                "campaignName",
                "campaignStatus",
                "campaignBudgetAmount",
                "impressions",
                "clicks",
                "cost",
                "spend",
                purchasesCol,
                salesCol,
                "date",
              ],
              reportTypeId: "spCampaigns",
              timeUnit: "DAILY",
              format: "GZIP_JSON",
            },
          },
          meta: { configId, tokenKey: "adsAccessToken" },
        }),
      );
    } catch (createErr) {
      cron_logs({
        message: `[Campaign Report SP] Report creation failed for profile ${profileId}: ${getAxiosErrorMessage(createErr)}`,
        log_type: "warn",
      });
      return "ERROR";
    }

    if (historicalPhase && !createResp?.data?.reportId) return "ERROR";

    await reportsSchema.create({
      profileId,
      configId,
      reportId: createResp.data.reportId,
      startDate,
      endDate,
      status: createResp.data.status,
      reportTypeId: "spCampaigns",
      reportName: "CAMPAIGNS",
    });

    return createResp.data.status;
  }

  // 2️⃣ Poll status
  const statusResp = await phaseRetry(() =>
    amazonAxios({
      method: "GET",
      url: `${getAccount.amazonUrl}/reporting/reports/${existing.reportId}`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      },
    }),
  );

  if (historicalPhase) historicalPhase.onProviderStatus?.(statusResp.data.status);

  if (statusResp.data.status !== "COMPLETED") {
    if (["FATAL", "FAILED", "EXPIRED", "CANCELLED", "CANCELED"].includes(statusResp.data.status)) {
      await reportsSchema.updateOne(
        { _id: existing._id },
        { $set: { status: statusResp.data.status } }
      );
    }
    return statusResp.data.status;
  }

  try {
    const status = await stageDownloadedAdsReport({
      report: existing,
      url: statusResp.data.url,
      entity: "campaign",
      runPrefix: "run_campaign",
      downloadFile,
      retryOnFailure: Boolean(historicalPhase),
      meta: {
        profileId,
        configId,
        accountType: getAccount?.type,
        reportId: existing.reportId,
        reportTypeId: "spCampaigns",
        startDate,
        endDate,
        reportCreatedAt: existing.createdAt || statusResp.data?.createdAt || new Date().toISOString(),
      },
    });
    if (status !== "STAGED") return status;

    processStagedReportBatches(["campaign"]).catch((err) => {
      cron_logs({
        message: `[Campaign Report SP] Background batch writer invocation error: ${err.message}`,
        log_type: "error",
      });
    });
  } catch (error) {
    cron_logs({
      message: `[Campaign Report SP] Staging failed for report ${existing.reportId}: ${error.message}`,
      log_type: "error",
    });
    throw error;
  }

  // ♻️ RECURRING POLL — SAFE RECURSION
  if (recurring) {
    const currentHour = moment().tz(timezone).hour();
    if (currentHour !== 23) {
      // let event loop breathe before next poll
      await new Promise((r) => setTimeout(r, 30000));

      return await spGenerateReport(
        profileId,
        startDate,
        endDate,
        checkConfigAds,
        configId,
        timezone,
        recurring,
      );
    }
  }

  return "STAGED";
}

async function sbGenerateReport(
  profileId,
  startDate,
  endDate,
  checkConfigAds,
  configId,
  timezone,
  recurring = false,
  historicalPhase = null
) {
  const phaseRetry = task => historicalPhase ? task() : retryWithBackoff(task);
  if (historicalPhase?.phase === "poll" && !historicalPhase.report) return "ERROR";

  const getAccount = await getProfile(configId, profileId);

  let request;
  try {
    request = historicalPhase?.report ? { report: historicalPhase.report, created: false } : await (historicalPhase?.creationLocked ? async (_identity, create) => ({ report: await create(), created: true }) : getOrCreateReportRequest)({
      configId, profileId, startDate, endDate,
      reportName: "CAMPAIGNS", reportTypeId: "sbCampaigns",
    }, async () => {
      const submitPost = (reqStartDate) => phaseRetry(() =>
        amazonAxios({
          method: "POST",
          url: `${getAccount.amazonUrl}/reporting/reports`,
          headers: {
            "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
            "Amazon-Advertising-API-Scope": profileId,
            Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
            "Content-Type": "application/vnd.createasyncreportrequest.v3+json",
          },
          data: {
            startDate: reqStartDate,
            endDate,
            configuration: {
              adProduct: "SPONSORED_BRANDS",
              groupBy: ["campaign"],
              columns: [
                "campaignId",
                "campaignName",
                "campaignStatus",
                "campaignBudgetAmount",
                "impressions",
                "clicks",
                "cost",
                "purchases",
                "sales",
                "date",
              ],
              reportTypeId: "sbCampaigns",
              timeUnit: "DAILY",
              format: "GZIP_JSON",
            },
          },
          meta: { configId, tokenKey: "adsAccessToken" },
        }),
      );
      const createResp = historicalPhase?.postWithRetention
        ? await historicalPhase.postWithRetention(submitPost, startDate, endDate)
        : await submitPost(startDate);
      if (createResp?.skippedRetention) return { skippedRetention: true };

      return reportsSchema.create({
        profileId,
        configId,
        reportId: createResp.data.reportId,
        startDate,
        endDate,
        status: createResp.data.status,
        reportTypeId: "sbCampaigns",
        reportName: "CAMPAIGNS",
      });
    });
  } catch (err) {
    cron_logs({
      message: `[Campaign Report SB] Report request failed for profile ${profileId}: ${getAxiosErrorMessage(err)}`,
      log_type: "warn",
    });
    return "ERROR";
  }

  if (request.busy) return "PENDING";
  if (request.report?.skippedRetention) return "SKIPPED_RETENTION";
  const existing = request.report;
  if (request.created || historicalPhase?.phase === "submit") return existing.status;
  if (existing.status === "COMPLETED") return "COMPLETED";
  if (["STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED"].includes(existing.status)) {
    // Age alone does not prove a staged import failed. Let the writer finish.
    processStagedReportBatches(["sbCampaign"]).catch(() => { });
    return existing.status;
  }

  // 2️⃣ Poll status
  const statusResp = await phaseRetry(() =>
    amazonAxios({
      method: "GET",
      url: `${getAccount.amazonUrl}/reporting/reports/${existing.reportId}`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      },
    }),
  );

  if (historicalPhase) historicalPhase.onProviderStatus?.(statusResp.data.status);

  if (statusResp.data.status !== "COMPLETED") {
    if (["FATAL", "FAILED", "EXPIRED"].includes(statusResp.data.status)) {
      await reportsSchema.updateOne(
        { _id: existing._id },
        { $set: { status: statusResp.data.status } }
      );
    }
    return statusResp.data.status;
  }

  try {
    const status = await stageDownloadedAdsReport({
      report: existing,
      url: statusResp.data.url,
      entity: "sbCampaign",
      runPrefix: "run_sbCampaign",
      downloadFile,
      retryOnFailure: Boolean(historicalPhase),
      meta: {
        profileId,
        configId,
        accountType: getAccount?.type,
        reportId: existing.reportId,
        reportTypeId: "sbCampaigns",
        startDate,
        endDate,
        reportCreatedAt: existing.createdAt || statusResp.data?.createdAt || new Date().toISOString(),
      },
    });
    if (status !== "STAGED") return status;
    processStagedReportBatches(["sbCampaign"]).catch((err) => {
      cron_logs({ message: `[Campaign Report SB] Batch writer failed for report ${existing.reportId}: ${err.message}`, log_type: "error" });
    });
  } catch (stageErr) {
    cron_logs({ message: `[Campaign Report SB] Staging failed for report ${existing.reportId}: ${stageErr.message}`, log_type: "error" });
    throw stageErr;
  }

  // ♻️ RECURRING POLL — SAFE RECURSION
  if (recurring) {
    const currentHour = moment().tz(timezone).hour();
    if (currentHour !== 23) {
      // let event loop breathe before next poll
      await new Promise((r) => setTimeout(r, 30000));

      return await sbGenerateReport(
        profileId,
        startDate,
        endDate,
        checkConfigAds,
        configId,
        timezone,
        recurring,
      );
    }
  }

  return "STAGED";
}

async function sdGenerateReport(
  profileId,
  startDate,
  endDate,
  checkConfigAds,
  configId,
  timezone,
  recurring = false,
  historicalPhase = null
) {
  const phaseRetry = task => historicalPhase ? task() : retryWithBackoff(task);
  if (historicalPhase?.phase === "poll" && !historicalPhase.report) return "ERROR";

  const getAccount = await getProfile(configId, profileId);

  let existing;
  if (historicalPhase?.phase === "submit") {
    existing = null;
  } else if (historicalPhase?.report) {
    existing = historicalPhase.report;
  } else if (!recurring) {
    existing = await reportsSchema
      .findOne({
        startDate,
        endDate,
        profileId,
        configId,
        reportTypeId: "sdCampaigns",
        reportName: "CAMPAIGNS",
      })
      .lean();

    if (existing && existing.status == "COMPLETED") return "COMPLETED";
    if (existing && ["STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED"].includes(existing.status)) {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const lastActivity = new Date(existing.updatedAt || existing.createdAt);
      if (lastActivity < twoHoursAgo) {
        await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: historicalPhase ? "PENDING" : "FAILED" } });
        existing = null;
      } else {
        processStagedReportBatches(["sdCampaign"]).catch(() => { });
        return existing.status;
      }
    }
    if (existing && !["PENDING", "IN_PROGRESS", "PROCESSING"].includes(existing?.status)) {
      existing = null;
    }
  } else {
    // Include staged reports so recurring polls do not request the same report again.
    existing = await reportsSchema
      .findOne({
        startDate,
        endDate,
        profileId,
        configId,
        reportTypeId: "sdCampaigns",
        reportName: "CAMPAIGNS",
      })
      .lean();
    if (existing && existing.status == "COMPLETED") return "COMPLETED";
    if (existing && ["STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED"].includes(existing.status)) {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const lastActivity = new Date(existing.updatedAt || existing.createdAt);
      if (lastActivity < twoHoursAgo) {
        await reportsSchema.updateOne({ _id: existing._id }, { $set: { status: historicalPhase ? "PENDING" : "FAILED" } });
        existing = null;
      } else {
        processStagedReportBatches(["sdCampaign"]).catch(() => { });
        return existing.status;
      }
    }
  }

  if (historicalPhase?.phase === "poll" && !existing) return "ERROR";
  if (historicalPhase && existing?.status === "COMPLETED") return "COMPLETED";
  if (historicalPhase && existing && ["STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED"].includes(existing.status)) return existing.status;

  if (!existing) {
    let createResp;
    try {
      const submitPost = (reqStartDate) => phaseRetry(() =>
        amazonAxios({
          method: "POST",
          url: `${getAccount.amazonUrl}/reporting/reports`,
          headers: {
            "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
            "Amazon-Advertising-API-Scope": profileId,
            Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
            "Content-Type": "application/vnd.createasyncreportrequest.v3+json",
          },
          data: {
            startDate: reqStartDate,
            endDate,
            configuration: {
              adProduct: "SPONSORED_DISPLAY",
              groupBy: ["campaign"],
              columns: [
                "campaignId",
                "campaignName",
                "campaignStatus",
                "campaignBudgetAmount",
                "impressions",
                "clicks",
                "cost",
                "purchases",
                "sales",
                "date",
              ],
              reportTypeId: "sdCampaigns",
              timeUnit: "DAILY",
              format: "GZIP_JSON",
            },
          },
          meta: { configId, tokenKey: "adsAccessToken" },
        }),
      );
      createResp = historicalPhase?.postWithRetention
        ? await historicalPhase.postWithRetention(submitPost, startDate, endDate)
        : await submitPost(startDate);
      if (createResp?.skippedRetention) return "SKIPPED_RETENTION";
    } catch (createErr) {
      cron_logs({
        message: `[Campaign Report SD] Report creation failed for profile ${profileId}: ${getAxiosErrorMessage(createErr)}`,
        log_type: "warn",
      });
      return "ERROR";
    }

    if (historicalPhase && !createResp?.data?.reportId) return "ERROR";

    await reportsSchema.create({
      profileId,
      configId,
      reportId: createResp.data.reportId,
      startDate,
      endDate,
      status: createResp.data.status,
      reportTypeId: "sdCampaigns",
      reportName: "CAMPAIGNS",
    });

    return createResp.data.status;
  }

  // 2️⃣ Poll status
  const statusResp = await phaseRetry(() =>
    amazonAxios({
      method: "GET",
      url: `${getAccount.amazonUrl}/reporting/reports/${existing.reportId}`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      },
    }),
  );

  if (historicalPhase) historicalPhase.onProviderStatus?.(statusResp.data.status);

  if (statusResp.data.status !== "COMPLETED") {
    if (["FATAL", "FAILED", "EXPIRED"].includes(statusResp.data.status)) {
      await reportsSchema.updateOne(
        { _id: existing._id },
        { $set: { status: statusResp.data.status } }
      );
    }
    return statusResp.data.status;
  }

  try {
    const status = await stageDownloadedAdsReport({
      report: existing,
      url: statusResp.data.url,
      entity: "sdCampaign",
      runPrefix: "run_sdCampaign",
      downloadFile,
      retryOnFailure: Boolean(historicalPhase),
      meta: {
        profileId,
        configId,
        accountType: getAccount?.type,
        reportId: existing.reportId,
        reportTypeId: "sdCampaigns",
        startDate,
        endDate,
        reportCreatedAt: existing.createdAt || statusResp.data?.createdAt || new Date().toISOString(),
      },
    });
    if (status !== "STAGED") return status;
    processStagedReportBatches(["sdCampaign"]).catch((err) => {
      cron_logs({ message: `[Campaign Report SD] Batch writer failed for report ${existing.reportId}: ${err.message}`, log_type: "error" });
    });
  } catch (stageErr) {
    cron_logs({ message: `[Campaign Report SD] Staging failed for report ${existing.reportId}: ${stageErr.message}`, log_type: "error" });
    throw stageErr;
  }

  // ♻️ RECURRING POLL — SAFE RECURSION
  if (recurring) {
    const currentHour = moment().tz(timezone).hour();
    if (currentHour !== 23) {
      // let event loop breathe before next poll
      await new Promise((r) => setTimeout(r, 30000));

      return await sdGenerateReport(
        profileId,
        startDate,
        endDate,
        checkConfigAds,
        configId,
        timezone,
        recurring,
      );
    }
  }

  return "STAGED";
}

const processReportFileStream = async (
  schema,
  filePath,
  { profileId, configId, accountType },
) => {
  BULK_SIZE = Number(process.env.BATCH);
  return new Promise((resolve, reject) => {
    const pipeline = chain([
      fs.createReadStream(filePath),
      parser(),
      streamArray(),
    ]);

    let bulkOps = [];

    pipeline.on("data", async ({ value }) => {
      pipeline.pause();

      const isSP = schema === campaignsSchema;
      const isVendor = accountType?.toLowerCase() === "vendor";
      const purchaseField = isSP ? (isVendor ? "purchases14d" : "purchases7d") : "purchases";
      const salesField = isSP ? (isVendor ? "sales14d" : "sales7d") : "sales";
      const context = `campaign report profile=${profileId} config=${configId} type=${accountType || 'unknown'} schema=${isSP ? 'SP' : 'SB/SD'}`;

      let orders = 0;
      let sales = 0;
      let impressions = 0;
      let clicks = 0;
      let spend = 0;

      try {
        impressions = parseStrictMetric(value.impressions, "impressions", context);
        clicks = parseStrictMetric(value.clicks, "clicks", context);
        spend = parseStrictMetric(value.spend ?? value.cost, "spend", context);
        if (isSP) {
          orders = parseStrictMetric(value[purchaseField], purchaseField, context);
          sales = parseStrictMetric(value[salesField], salesField, context);
        } else {
          // Preserve existing SB/SD contracts
          orders = parseStrictMetric(value.purchases ?? value.purchases7d ?? 0, "purchases", context);
          sales = parseStrictMetric(value.sales ?? value.sales7d ?? 0, "sales", context);
        }
      } catch (err) {
        pipeline.destroy(err);
        return reject(err);
      }

      const baseData = {
        impressions,
        clicks,
        spend,
        sales,
        orders,
      };

      const metrics = calcMetrics(baseData);

      bulkOps.push({
        updateOne: {
          filter: {
            profileId,
            configId,
            campaignId: value.campaignId,
            reportDate: value.date,
          },
          update: {
            $set: {
              name: value.campaignName,
              budget: value.campaignBudgetAmount,

              impressions,
              clicks,
              spend,
              sales,
              orders,

              ...metrics,
            },
          },
          upsert: true,
        },
      });

      if (bulkOps.length >= BULK_SIZE) {
        pipeline.pause();
        try {
          await parallelBulkWrite(schema, bulkOps.splice(0));
          pipeline.resume();
        } catch (bulkErr) {
          pipeline.destroy(bulkErr);
          return reject(bulkErr);
        }
      } else {
        pipeline.resume();
      }
    });

    pipeline.on("end", async () => {
      try {
        if (bulkOps && bulkOps.length > 0) {
          await parallelBulkWrite(schema, bulkOps);
        }
        pipeline.removeAllListeners();
        pipeline.destroy();
        bulkOps = null;
        resolve();
      } catch (endErr) {
        pipeline.removeAllListeners();
        pipeline.destroy();
        bulkOps = null;
        reject(endErr);
      }
    });

    pipeline.on("error", (err) => {
      pipeline.removeAllListeners();
      pipeline.destroy();
      bulkOps = null;
      reject(err);
    });
  });
};

exports.listCampaignName = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.listCampaignName(req, res);
  }
  try {
    const configId = req?.config?.configId;
    const { profileId, type } = req.body;
    if (!profileId) {
      return res.status(203).send({
        message: "ProfileId is required!",
        isSuccess: false,
      });
    }
    if (!type) {
      return res.status(203).send({
        message: "Type is required!",
        isSuccess: false,
      });
    }
    const campaigns = await campaignsSchema.aggregate([
      {
        $match: {
          profileId,
          configId: new ObjectId(configId),
          type,
          status: {
            $in: ["ENABLED", "PAUSED"],
          },
        },
      },
      {
        $sort: {
          reportDate: -1,
        },
      },
      {
        $group: {
          _id: {
            campaignId: "$campaignId",
          },
          campaign: {
            $first: "$$ROOT",
          },
        },
      },
      {
        $replaceRoot: {
          newRoot: "$campaign",
        },
      },
      {
        $project: {
          name: 1,
          campaignId: 1,
          type: 1,
          _id: 0,
        },
      },
    ]);
    if (campaigns.length === 0) {
      return res.status(203).send({
        message: "Campaign not found!",
        isSuccess: false,
      });
    }
    return res.status(200).send({
      data: campaigns,
      totalRecords: campaigns.length,
      message: "Campaign list successfully.",
      isSuccess: true,
    });
  } catch (error) {
    write_logs({ message: `[listCampaignName Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.getKeywordByAdId = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    let {
      keywordPageNo,
      keywordPerPage,
      profileId,
      status,
      productAdsPageNo,
      productAdsPerPage,
      startDate,
      productStatus,
      endDate,
    } = req.body;
    let filter = {
      adGroupId: Number(req.params.id),
      configId: new ObjectId(configId),
      profileId: Number(profileId),
    };

    if (!profileId) {
      return res
        .status(203)
        .send({ message: "Profile id required!", isSuccess: false });
    }
    keywordPageNo = keywordPageNo ? keywordPageNo : 1;
    keywordPerPage = keywordPerPage ? keywordPerPage : 10;
    productAdsPageNo = productAdsPageNo ? productAdsPageNo : 1;
    productAdsPerPage = productAdsPerPage ? productAdsPerPage : 10;
    if (status) {
      filter.status = status;
    }
    if (startDate && endDate) {
      filter.reportDate = { $gte: startDate, $lte: endDate };
    }
    const keywordPipeline = [
      {
        $match: filter,
      },
      {
        $sort: {
          reportDate: -1,
        },
      },
      {
        $group: {
          _id: "$keywordId",
          keyword: {
            $first: "$$ROOT",
          },
          totalSpend: { $sum: "$spend" },
          totalSales: { $sum: "$sales" },
          totalImpressions: { $sum: "$impressions" },
          totalClicks: { $sum: "$clicks" },
          totalOrders: { $sum: "$orders" },
        },
      },
      {
        $project: {
          _id: 0,
          keywordName: "$keyword.name",
          status: "$keyword.status",
          keywordId: "$_id",
          bid: "$keyword.bid",
          totalSpend: { $round: ["$totalSpend", 2] },
          totalSales: { $round: ["$totalSales", 2] },
          totalImpressions: { $round: ["$totalImpressions", 2] },
          orders: { $round: ["$totalOrders", 2] },
          totalCpc: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalClicks", 0] },
                  then: { $divide: ["$totalSpend", "$totalClicks"] },
                  else: 0,
                },
              },
              2,
            ],
          },
          totalClicks: { $round: ["$totalClicks", 2] },
          totalAcos: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalSales", 0] },
                  then: {
                    $multiply: [
                      { $divide: ["$totalSpend", "$totalSales"] },
                      100,
                    ],
                  },
                  else: 0,
                },
              },
              2,
            ],
          },
          totalRoas: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalSpend", 0] },
                  then: { $divide: ["$totalSales", "$totalSpend"] },
                  else: 0,
                },
              },
              2,
            ],
          },
        },
      },
      {
        $sort: { totalAcos: -1 },
      },
      {
        $facet: {
          paginatedResults: [
            { $skip: keywordPerPage * keywordPageNo - keywordPerPage },
            { $limit: keywordPerPage },
          ],
          totalCount: [{ $count: "count" }],
        },
      },
    ];
    const keywordResult = await keywordSchema.aggregate(keywordPipeline);
    const getKeywordsData = keywordResult[0].paginatedResults;

    const totalKeywordData =
      keywordResult[0].totalCount.length > 0
        ? keywordResult[0].totalCount[0].count
        : 0;

    const { status: keywordStatus, ...restProductAdsFilter } = { ...filter };
    if (productStatus) {
      restProductAdsFilter.status = productStatus;
    }
    const productAdsPipeline = [
      {
        $match: restProductAdsFilter,
      },
      {
        $sort: {
          reportDate: -1,
        },
      },
      {
        $group: {
          _id: "$adId",
          ad: {
            $first: "$$ROOT",
          },
          totalSpend: { $sum: "$spend" },
          totalSales: { $sum: "$sales" },
          totalImpressions: { $sum: "$impressions" },
          totalCpc: { $sum: "$cpc" },
          totalClicks: { $sum: "$clicks" },
          totalOrders: { $sum: "$orders" },
        },
      },
      {
        $project: {
          _id: 0,
          adId: "$_id.adId",
          name: "$ad.name",
          adGroupId: "$ad.adGroupId",
          type: "$ad.type",
          status: "$ad.status",
          sku: "$ad.sku",
          asins: {
            $cond: {
              if: { $eq: ["$ad.type", "Sponsored Products"] },
              then: { $arrayElemAt: ["$ad.asins", 0] },
              else: "$ad.asins",
            },
          },
          pageType: "$ad.pageType",
          url: "$ad.url",
          headline: "$ad.headline",
          adType: {
            $cond: {
              if: { $eq: ["$ad.adType", "PRODUCT_COLLECTION"] },
              then: "Product Collection",
              else: "Video",
            },
          },
          brandName: "$ad.brandName",
          brandLogoAssetID: "$ad.brandLogoAssetID",
          videoAssetIds: { $arrayElemAt: ["$ad.videoAssetIds", 0] },
          customImageAssetId: "$ad.customImageAssetId",
          campaignId: "$ad.campaignId",
          totalSpend: { $round: ["$totalSpend", 2] },
          totalSales: { $round: ["$totalSales", 2] },
          totalImpressions: { $round: ["$totalImpressions", 2] },
          totalCpc: { $round: ["$totalCpc", 2] },
          totalClicks: { $round: ["$totalClicks", 2] },
          totalOrders: { $round: ["$totalOrders", 2] },
          totalAcos: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalSales", 0] },
                  then: {
                    $multiply: [
                      { $divide: ["$totalSpend", "$totalSales"] },
                      100,
                    ],
                  },
                  else: 0,
                },
              },
              2,
            ],
          },
          totalRoas: {
            $round: [
              {
                $cond: {
                  if: { $gt: ["$totalSpend", 0] },
                  then: { $divide: ["$totalSales", "$totalSpend"] },
                  else: 0,
                },
              },
              2,
            ],
          },
        },
      },
      {
        $sort: { totalAcos: -1 },
      },
      {
        $facet: {
          paginatedResults: [
            { $skip: productAdsPerPage * productAdsPageNo - productAdsPerPage },
            { $limit: productAdsPerPage },
          ],
          totalCount: [{ $count: "count" }],
        },
      },
    ];
    const productAdsResult =
      await productAdsSchema.aggregate(productAdsPipeline);
    const getProductAdsData = productAdsResult[0].paginatedResults;
    const totalProductAdsData =
      productAdsResult[0].totalCount.length > 0
        ? productAdsResult[0].totalCount[0].count
        : 0;
    return res.status(200).send({
      isSuccess: true,
      message: "Get keyword details and product ads data successfully.",
      getKeywordsData,
      totalKeywordData,
      keywordCurrentPageNo: keywordPageNo,
      keywordTotalPages: Math.ceil(totalKeywordData / keywordPerPage),
      getProductAdsData,
      totalProductAdsData,
      productAdsCurrentPageNo: productAdsPageNo,
      productAdsTotalPages: Math.ceil(totalProductAdsData / productAdsPerPage),
    });
  } catch (error) {
    write_logs({ message: `[getKeywordByAdId Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

const checkFirstError = (data) => {
  const errorValue = data?.error?.[0]?.errors?.[0]?.errorValue;
  const dynamicKey = errorValue ? Object.keys(errorValue)?.[0] : null;
  const errorMessage = dynamicKey ? errorValue[dynamicKey]?.message : null;
  return errorMessage;
};

const AddCampaginAndAdGroups = async (
  req,
  profileId,
  getAccount,
  checkConfigAds,
) => {
  const {
    campaignName,
    dailyBudget,
    startDate,
    endDate,
    adGroups,
    siteType,
    targetingType,
    bidStrategy,
    placements,
  } = req?.body;

  const campaignBodyData = {
    campaigns: [
      {
        // For Testing
        // campaignId: "553014119048569",

        budget: { budget: parseFloat(dailyBudget), budgetType: "DAILY" },
        dynamicBidding: {
          placementBidding: [
            {
              percentage: parseFloat(placements?.productPage),
              placement: "PLACEMENT_PRODUCT_PAGE",
            },
            {
              percentage: parseFloat(placements?.topOfSearch),
              placement: "PLACEMENT_TOP",
            },
            {
              percentage: parseFloat(placements?.restOfSearch),
              placement: "PLACEMENT_REST_OF_SEARCH",
            },
          ],
          strategy: bidStrategy,
        },
        ...(endDate && { endDate }),
        name: campaignName,
        offAmazonSettings: { offAmazonBudgetControlStrategy: "MAXIMIZE_REACH" },
        ...(!Boolean(siteType === "AMAZON_HAUL") && {
          siteRestrictions: [siteType],
        }),
        startDate,
        // state: "PAUSED",
        state: "ENABLED",
        targetingType,
      },
    ],
  };

  const createCampaign = {
    method: "POST",
    // method: "PUT",
    url: `${getAccount.amazonUrl}/sp/campaigns`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": "application/vnd.spCampaign.v3+json",
      Accept: "application/vnd.spCampaign.v3+json",
    },
    data: campaignBodyData,
  };

  const response = await axios(createCampaign);
  const campaignData = response.data;

  const errorMessage = checkFirstError(campaignData?.campaigns);
  if (errorMessage) {
    return { statusCode: 203, isSuccess: false, message: errorMessage };
  }

  const campaignId = campaignData?.campaigns?.success?.[0]?.campaignId;

  // For AdGroup
  const adGroupBodyData = {
    adGroups: adGroups?.map((name) => ({
      campaignId,
      defaultBid: 1,
      name: `${name}`?.trim(),
      state: "ENABLED",
    })),
  };

  const createAdGroup = {
    method: "POST",
    url: `${getAccount.amazonUrl}/sp/adGroups`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": "application/vnd.spAdGroup.v3+json",
      Accept: "application/vnd.spAdGroup.v3+json",
    },
    data: adGroupBodyData,
  };

  const adGroupResponse = await axios(createAdGroup);
  const adGroupData = adGroupResponse.data;

  const adGrouperrorMessage = checkFirstError(adGroupData?.adGroups);
  if (adGrouperrorMessage) {
    return { statusCode: 203, isSuccess: false, message: adGrouperrorMessage };
  }

  const adGroupId = adGroupData?.adGroups?.success?.[0]?.adGroupId;

  return {
    statusCode: 200,
    isSuccess: true,
    message: "Campaign added successfully.",
    campaignId,
    adGroupId,
  };
};

const AddProductAds = async (req, profileId, getAccount, checkConfigAds) => {
  const { campaignId, adGroupId, products } = req?.body;

  const productBodyData = {
    productAds: products?.map((p) => ({
      adGroupId,
      asin: p?.asin,
      campaignId,
      sku: p?.sku,
      state: "ENABLED",
    })),
  };

  const createProduct = {
    method: "POST",
    url: `${getAccount.amazonUrl}/sp/productAds`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": "application/vnd.spProductAd.v3+json",
      Accept: "application/vnd.spProductAd.v3+json",
    },
    data: productBodyData,
  };

  const response = await axios(createProduct);
  const productData = response.data;

  const errorMessage = checkFirstError(productData?.productAds);
  if (errorMessage) {
    return { statusCode: 203, isSuccess: false, message: errorMessage };
  }

  return {
    statusCode: 200,
    isSuccess: true,
    message: "Product added successfully.",
    campaignId,
    adGroupId,
  };
};

const AddTargeting = async (req, profileId, getAccount, checkConfigAds) => {
  const {
    campaignId,
    adGroupId,
    manualTargetType,
    manualKeywordTargeting,
    manualProductTargeting,
    targetingType,
    autoBidDefault,
    autoBidMode,
    autoBidGroups,
  } = req?.body;

  if (targetingType === "AUTO") {
    // 1️⃣ STEP 1: Fetch existing auto targets for this ad group
    const listConfig = {
      method: "POST",
      url: `${getAccount.amazonUrl}/sp/targets/list`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": "application/vnd.spTargetingClause.v3+json",
        Accept: "application/vnd.spTargetingClause.v3+json",
      },
      data: {
        campaignIdFilter: { include: [campaignId] },
      },
    };

    const listResponse = await axios(listConfig);
    const autoTargets = listResponse?.data?.targetingClauses || [];

    if (!autoTargets.length) {
      return {
        statusCode: 203,
        isSuccess: false,
        message: "No AUTO targets found for this Campagin.",
      };
    }

    // 2️⃣ STEP 2: Prepare updates
    let updateTargets = [];

    if (autoBidMode === "default") {
      updateTargets = autoTargets.map((t) => ({
        targetId: t?.targetId,
        bid: Number(autoBidDefault),
      }));
    }

    if (autoBidMode === "group") {
      const groupMapping = {
        QUERY_HIGH_REL_MATCHES: "closeMatch",
        QUERY_BROAD_REL_MATCHES: "looseMatch",
        ASIN_SUBSTITUTE_RELATED: "substitutes",
        ASIN_ACCESSORY_RELATED: "complements",
      };

      updateTargets = autoTargets
        .map((t) => {
          const groupKey = groupMapping[t?.expression?.[0]?.type];
          if (!groupKey) return null;

          const bidValue = autoBidGroups[groupKey];
          return { targetId: t?.targetId, bid: Number(bidValue) };
        })
        .filter(Boolean);
    }

    // 3️⃣ STEP 3: Send update request
    const updateConfig = {
      method: "PUT",
      url: `${getAccount.amazonUrl}/sp/targets`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": "application/vnd.spTargetingClause.v3+json",
        Accept: "application/vnd.spTargetingClause.v3+json",
      },
      data: { targetingClauses: updateTargets },
    };

    const updateResponse = await axios(updateConfig);

    const errorMessage = checkFirstError(updateResponse?.data?.targets);
    if (errorMessage) {
      return { statusCode: 203, isSuccess: false, message: errorMessage };
    }
  }

  if (manualTargetType === "keyword") {
    const bodyData = {
      keywords: manualKeywordTargeting?.map((keyword) => ({
        adGroupId,
        bid: keyword?.bid,
        campaignId,
        keywordText: `${keyword?.keyword}`,
        matchType: `${keyword?.matchType}`.toUpperCase(),
        state: "ENABLED",
      })),
    };

    const config = {
      method: "POST",
      url: `${getAccount.amazonUrl}/sp/keywords`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": "application/vnd.spKeyword.v3+json",
        Accept: "application/vnd.spKeyword.v3+json",
      },
      data: bodyData,
    };

    const response = await axios(config);
    const ResData = response.data;

    const errorMessage = checkFirstError(ResData?.keywords);
    if (errorMessage) {
      return { statusCode: 203, isSuccess: false, message: errorMessage };
    }
  }

  if (manualTargetType === "product") {
    const bodyData = {
      targetingClauses: manualProductTargeting?.map((keyword) => ({
        adGroupId,
        bid: keyword?.bid,
        campaignId,
        expression: [
          {
            type:
              keyword?.type === "Exact" ? "ASIN_SAME_AS" : "ASIN_EXPANDED_FROM",
            value: keyword?.asin,
          },
        ],
        expressionType: "MANUAL",
        state: "ENABLED",
      })),
    };

    const config = {
      method: "POST",
      url: `${getAccount.amazonUrl}/sp/targets`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": "application/vnd.spTargetingClause.v3+json",
        Accept: "application/vnd.spTargetingClause.v3+json",
      },
      data: bodyData,
    };

    const response = await axios(config);
    const ResData = response.data;

    const errorMessage = checkFirstError(ResData?.targetingClauses);
    if (errorMessage) {
      return { statusCode: 203, isSuccess: false, message: errorMessage };
    }
  }

  return {
    statusCode: 200,
    isSuccess: true,
    message: "Targeting added successfully.",
    campaignId,
    adGroupId,
  };
};

const AddNegativeTargeting = async (
  req,
  profileId,
  getAccount,
  checkConfigAds,
) => {
  const { campaignId, adGroupId, negativeKeywords, negativeProducts } =
    req?.body;

  if (negativeKeywords?.length) {
    const bodyData = {
      negativeKeywords: negativeKeywords?.map((keyword) => ({
        campaignId,
        adGroupId,
        keywordText: `${keyword?.keyword}`,
        matchType: `${keyword?.matchType}`.toUpperCase(),
        state: "ENABLED",
      })),
    };

    const config = {
      method: "POST",
      url: `${getAccount.amazonUrl}/sp/negativeKeywords`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": "application/vnd.spNegativeKeyword.v3+json",
        Accept: "application/vnd.spNegativeKeyword.v3+json",
      },
      data: bodyData,
    };

    const response = await axios(config);
    const ResData = response.data;

    const errorMessage = checkFirstError(ResData?.negativeKeywords);
    if (errorMessage) {
      return { statusCode: 203, isSuccess: false, message: errorMessage };
    }
  }

  if (negativeProducts?.length) {
    const bodyData = {
      negativeTargetingClauses: negativeProducts?.map((product) => ({
        campaignId,
        adGroupId,
        expression: [{ type: "ASIN_SAME_AS", value: product?.product?.asin }],
        state: "ENABLED",
      })),
    };

    const config = {
      method: "POST",
      url: `${getAccount.amazonUrl}/sp/negativeTargets`,
      headers: {
        "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
        "Amazon-Advertising-API-Scope": profileId,
        Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
        "Content-Type": "application/vnd.spNegativeTargetingClause.v3+json",
        Accept: "application/vnd.spNegativeTargetingClause.v3+json",
      },
      data: bodyData,
    };

    const response = await axios(config);
    const ResData = response.data;

    const errorMessage = checkFirstError(ResData?.negativeTargetingClauses);
    if (errorMessage) {
      return { statusCode: 203, isSuccess: false, message: errorMessage };
    }
  }

  return {
    statusCode: 200,
    isSuccess: true,
    message: "Negative Targeting added successfully.",
    campaignId,
    adGroupId,
  };
};

exports.createSPCampaigns = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.createMockCampaign(req, res, "SP");
  }
  try {
    const configId = req?.config?.configId;
    const { campaignName, profileId } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    const getAccount = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    const responseCampaign = await AddCampaginAndAdGroups(
      req,
      profileId,
      getAccount,
      checkConfigAds,
    );
    if (responseCampaign?.statusCode !== 200) {
      return res.status(responseCampaign?.statusCode).send(responseCampaign);
    }

    req.body.campaignId = responseCampaign?.campaignId;
    req.body.adGroupId = responseCampaign?.adGroupId;

    const responseProduct = await AddProductAds(
      req,
      profileId,
      getAccount,
      checkConfigAds,
    );
    if (responseProduct?.statusCode !== 200) {
      return res.status(responseProduct?.statusCode).send(responseProduct);
    }

    const responseTargeting = await AddTargeting(
      req,
      profileId,
      getAccount,
      checkConfigAds,
    );
    if (responseTargeting?.statusCode !== 200) {
      return res.status(responseTargeting?.statusCode).send(responseTargeting);
    }

    const responseNegativeTargeting = await AddNegativeTargeting(
      req,
      profileId,
      getAccount,
      checkConfigAds,
    );
    if (responseNegativeTargeting?.statusCode !== 200) {
      return res
        .status(responseNegativeTargeting?.statusCode)
        .send(responseNegativeTargeting);
    }

    await logAudit(
      "CAMPAIGN_CREATION",
      `Campaign ${campaignName} created successfully.`,
      {
        ...(!campaignName && { campaignId: responseCampaign?.campaignId }),
        campaignName,
      },
      req?.user?.id,
    );

    return res.status(200).send({
      isSuccess: true,
      message: "Campaign created successfully.",
    });
  } catch (error) {
    write_logs({ message: `[createSPCampaigns Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    console.log("Error Creating Campaign:", error?.response?.data || error);

    return res.status(error?.response?.status || 500).send({
      isSuccess: false,
      message: error?.response?.data?.message || error.message,
      code: error?.response?.data?.code || "ERROR",
      details: error?.response?.data || null,
    });
  }
};

exports.addCampaigns = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.createMockCampaign(req, res);
  }
  try {
    const configId = req?.config?.configId;
    const { profileId, step, campaignId, adGroupId } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    const getAccount = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    if (step === "Campaign") {
      const response = await AddCampaginAndAdGroups(
        req,
        profileId,
        getAccount,
        checkConfigAds,
      );
      return res.status(response?.statusCode).send(response);
    }

    if (!campaignId || !adGroupId) {
      return res.status(203).send({
        isSuccess: false,
        message: "Campaign Id and AdGroup Id required!",
      });
    }

    if (step === "Products") {
      const response = await AddProductAds(
        req,
        profileId,
        getAccount,
        checkConfigAds,
      );
      return res.status(response?.statusCode).send(response);
    }

    if (step === "Targeting") {
      const response = await AddTargeting(
        req,
        profileId,
        getAccount,
        checkConfigAds,
      );
      return res.status(response?.statusCode).send(response);
    }

    if (step === "Negative Targeting") {
      const response = await AddNegativeTargeting(
        req,
        profileId,
        getAccount,
        checkConfigAds,
      );
      return res.status(response?.statusCode).send(response);
    }

    return res.status(203).send({
      isSuccess: false,
      message: "Please Select a Proper Step to Fill Campagin Data.",
    });
  } catch (error) {
    write_logs({ message: `[addCampaigns Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    console.log("Error Creating Campaign:", error?.response?.data || error);

    return res.status(error?.response?.status || 500).send({
      isSuccess: false,
      message: error?.response?.data?.message || error.message,
      code: error?.response?.data?.code || "ERROR",
      details: error?.response?.data || null,
    });
  }
};

// ── SB step 1: campaign. Returns { ok, id } only when Amazon's 207 lists a campaignId. ──
const createSBCampaign = async (body, profileId, getAccount, checkConfigAds) => {
  const {
    campaignName,
    dailyBudget,
    startDate, // "YYYYMMDD"
    endDate, // "YYYYMMDD" (optional)
    brandEntityId,
    portfolioId,
    siteType,
    placements,
  } = body;

  const campaignBody = {
    name: campaignName,
    budget: parseFloat(dailyBudget),
    budgetType: "DAILY",
    startDate, // "YYYYMMDD"
    ...(endDate && { endDate }),
    state: "ENABLED",
    bidding: {
      bidOptimization: false,
      bidAdjustmentsByPlacement: [
        {
          percentage: parseFloat(placements?.topOfSearch),
          placement: "TOP_OF_SEARCH",
        },
        {
          percentage: parseFloat(placements?.restOfSearch),
          placement: "OTHER",
        },
      ],
    },
    ...(!Boolean(siteType === "AMAZON_HAUL") && {
      siteRestrictions: [siteType],
    }),
    brandEntityId,
    portfolioId,
  };

  const campaignResponse = await axios({
    method: "POST",
    url: `${getAccount.amazonUrl}/sb/v4/campaigns`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": "application/vnd.sbcampaign.v4+json",
      Accept: "application/vnd.sbcampaign.v4+json",
    },
    data: { campaigns: [campaignBody] },
  });
  return sbCreationRecovery.confirmedId(campaignResponse.data, "campaigns", "campaignId");
};

// ── SB step 2: ad group inside a confirmed campaign. ──
const createSBAdGroup = async (body, campaignId, profileId, getAccount, checkConfigAds) => {
  const adGroupResponse = await axios({
    method: "POST",
    url: `${getAccount.amazonUrl}/sb/v4/adGroups`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": "application/vnd.sbadgroup.v4+json",
      Accept: "application/vnd.sbadgroup.v4+json",
    },
    data: {
      adGroups: [
        {
          campaignId,
          name: sbAdGroupName(body),
          defaultBid: 1,
          state: "ENABLED",
        },
      ],
    },
  });
  return sbCreationRecovery.confirmedId(adGroupResponse.data, "adGroups", "adGroupId");
};

const sbAdGroupName = (body) => body?.adGroupName?.trim() || body?.campaignName;

// Read-only SB v4 lookup used to confirm resumed IDs and to find resources a previous attempt may have created.
const findSBEntities = async (kind, query, profileId, getAccount, checkConfigAds) => {
  const { path, media, key } = sbCreationRecovery.LIST[kind];
  const response = await axios({
    method: "POST",
    url: `${getAccount.amazonUrl}${path}`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": media,
      Accept: media,
    },
    data: sbCreationRecovery.listBody(kind, query),
  });
  const list = response?.data?.[key];
  if (!Array.isArray(list)) throw new Error(`${path} returned no ${key} array`);
  return list;
};

const AddSBProductAds = async (req, profileId, getAccount, checkConfigAds) => {
  const {
    campaignId,
    adGroupId,
    adFormat, // "manualCollection" ("productCollection" is accepted and now creates a Manual Collection) | "storeSpotlight" | "video"
    landingPageType,
    storePageUrl,
    creative,
    products, // [{ asin, sku }]
  } = req?.body;

  const baseHeaders = {
    "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
    "Amazon-Advertising-API-Scope": profileId,
    Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
    "Content-Type": "application/vnd.sbadresource.v4+json",
    Accept: "application/vnd.sbadresource.v4+json",
  };

  let url = "";
  let adsBody = {};

  // ── 1. Manual Collection (replaces Product Collection, retired January 2027) ──
  // Contract: POST /sb/v4/ads/manualCollection, see helpers/sbManualCollection.helper.js.
  if (sbManualCollection.isManualCollection(adFormat)) {
    const invalid = sbManualCollection.validateManualCollectionInput(req?.body);
    if (invalid.length) {
      return { statusCode: 400, isSuccess: false, message: invalid.map((e) => e.message).join(" "), errors: invalid };
    }
    url = `${getAccount.amazonUrl}${sbManualCollection.PATH}`;
    adsBody = sbManualCollection.buildManualCollectionBody({ adGroupId, creative, landingPageType, storePageUrl });
  }

  // ── 2. Store Spotlight ────────────────────────────────────────────────────
  else if (adFormat === "storeSpotlight") {
    url = `${getAccount.amazonUrl}/sb/v4/ads/storeSpotlight`;
    adsBody = {
      ads: [
        {
          campaignId,
          adGroupId,
          name: creative?.name,
          state: "ENABLED",
          creative: {
            brandName: creative?.brandName,
            brandLogoAssetID: creative?.brandLogoAssetID,
            headline: creative?.headline,
            subpages: creative?.asins?.map((asin) => ({
              pageTitle: creative?.name,
              asin: asin,
              url: storePageUrl,
            })),
          },
          landingPage:
            landingPageType === "store"
              ? { url: storePageUrl }
              : { asins: creative?.asins },
        },
      ],
    };
  }

  // ── 3. Video ──────────────────────────────────────────────────────────────
  else if (adFormat === "video") {
    url = `${getAccount.amazonUrl}/sb/v4/ads/video`;
    adsBody = {
      ads: [
        {
          campaignId,
          adGroupId,
          state: "ENABLED",
          creative: {
            brandName: creative?.brandName,
            brandLogoAssetID: creative?.brandLogoAssetID,
            headline: creative?.headline,
            videoAssetId: creative?.videoAssetId,
            asins: creative?.asins ?? [],
          },
          landingPage: {
            url: creative?.storePageUrl,
          },
        },
      ],
    };
  } else {
    return {
      statusCode: 400,
      isSuccess: false,
      message: `Unknown adFormat: ${adFormat}`,
    };
  }

  const response = await axios({
    method: "POST",
    url,
    headers: baseHeaders,
    data: adsBody,
  });
  const adsData = response.data;

  if (sbManualCollection.isManualCollection(adFormat)) {
    // 207 multi-status: only a listed success with an adId counts as created.
    const result = sbManualCollection.parseManualCollectionResponse(adsData, adsBody.ads.length);
    if (!result.ok) {
      const messages = result.errors.flatMap((e) => e.messages);
      return {
        statusCode: 203,
        isSuccess: false,
        // A listed success without an adId, or fewer results than ads sent, leaves the outcome unknown.
        outcome: result.errors.length ? "rejected" : "ambiguous",
        message: messages.length ? messages.join(" ") : "Amazon did not confirm the Manual Collection ad.",
        errors: result.errors,
        campaignId,
        adGroupId,
        adIds: result.created.map((c) => c.adId),
      };
    }
    return {
      statusCode: 200,
      isSuccess: true,
      message: "SB Manual Collection Ad created successfully.",
      campaignId,
      adGroupId,
      adId: result.created[0].adId,
    };
  }

  const errorMessage = checkFirstError(adsData?.ads);
  if (errorMessage) {
    return { statusCode: 203, isSuccess: false, message: errorMessage };
  }

  return {
    statusCode: 200,
    isSuccess: true,
    message: `SB ${adFormat} Ad created successfully.`,
    campaignId,
    adGroupId,
  };
};

// Sends one batch of targeting / negative targeting items (v3 SB; see helpers/sbCreationRecovery.helper.js for the
// contract) and returns one result per item. Headers are unchanged from the earlier AddSBTargeting /
// AddSBNegativeTargeting.
const sendSBTargetingItems = async (kind, payloads, profileId, getAccount, checkConfigAds) => {
  const request = sbCreationRecovery.itemRequest(kind, payloads);
  const response = await axios({
    method: "POST",
    url: `${getAccount.amazonUrl}${request.path}`,
    headers: {
      "Amazon-Advertising-API-ClientId": checkConfigAds.adsClientId,
      "Amazon-Advertising-API-Scope": profileId,
      Authorization: `Bearer ${checkConfigAds.adsAccessToken}`,
      "Content-Type": "application/json",
      ...(request.accept ? { Accept: request.accept } : {}),
    },
    data: request.data,
  });
  return sbCreationRecovery.parseItemResults(kind, response?.data, payloads.length);
};

exports.createSBCampaigns = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.createMockCampaign(req, res, "SB");
  }
  const configId = req?.config?.configId;
  const body = req.body || {};
  const { profileId } = body;

  if (!profileId) {
    return res
      .status(203)
      .send({ isSuccess: false, message: "Profile id required!" });
  }

  // Check the input before anything is created, so a bad request leaves nothing behind at Amazon.
  const manualCollection = sbManualCollection.isManualCollection(body.adFormat);
  if (manualCollection) {
    const invalid = sbManualCollection.validateManualCollectionInput(body);
    if (invalid.length) {
      return res.status(400).send({ isSuccess: false, message: invalid.map((e) => e.message).join(" "), errors: invalid });
    }
  }
  const plans = sbCreationRecovery.ITEM_STEPS.map((step) => sbCreationRecovery.targetingPlan(step, body));
  const planErrors = plans.flatMap((p) => p.errors);
  if (planErrors.length) {
    return res.status(400).send({ isSuccess: false, message: planErrors.map((e) => e.message).join(" "), errors: planErrors });
  }

  // Resume state comes only from a server-signed token bound to this account, profile and request.
  const binding = {
    configId,
    userId: req.user?.id || req.user?._id,
    profileId,
    fingerprint: sbCreationRecovery.requestFingerprint({
      campaignName: body.campaignName,
      adGroupName: sbAdGroupName(body),
      adFormat: manualCollection ? "manualCollection" : body.adFormat,
      adName: body?.creative?.name,
    }),
  };
  const { resume, errors: resumeErrors, unavailable } = sbCreationRecovery.normalizeResume(body.resume, binding);
  if (resumeErrors.length) {
    return res.status(unavailable ? 503 : 400).send({ isSuccess: false, message: resumeErrors.map((e) => e.message).join(" "), errors: resumeErrors });
  }

  // Every step below is confirmed by Amazon before the next starts. A failure returns the failed step, every
  // confirmed ID and resume.token; see helpers/sbCreationRecovery.helper.js.
  const progress = sbCreationRecovery.createProgress(resume);
  const fail = (failedStep, outcome, message, extra = {}) => {
    const result = sbCreationRecovery.failureResult({ failedStep, outcome, message, progress, binding, ...extra });
    write_logs({ message: `[createSBCampaigns] step ${failedStep} ${outcome}: ${message} confirmed=${JSON.stringify(result.confirmed)}`, log_type: outcome === "rejected" ? "warn" : "error" });
    return res.status(result.statusCode).send(result);
  };
  // Runs one Amazon call; a thrown HTTP error becomes rejected / ambiguous for that step.
  const attempt = async (step, fn, { lookup = false } = {}) => {
    try {
      return { ok: true, value: await fn() };
    } catch (error) {
      const c = sbCreationRecovery.classifyError(error);
      return { ok: false, step, outcome: lookup ? "lookup_failed" : c.outcome, message: lookup ? `Could not check Amazon before ${step}: ${c.message}` : c.message };
    }
  };
  // The previous attempt sent this step and got no confirmed answer.
  const unclear = (step) => resume.ambiguousStep === step;
  // The caller checked Amazon and confirmed the unclear step is missing, so it may be sent again.
  const confirmedMissing = (step) => unclear(step) && resume.retryAmbiguousStep === true;
  const stillPending = (step, what) => fail(step, "ambiguous",
    `The ${what} from the last attempt is still unconfirmed: Amazon did not confirm it and a lookup did not find it. Nothing was sent again.`,
    { nextAction: sbCreationRecovery.NEXT_ACTION.ambiguous_pending });

  let getAccount;
  let checkConfigAds;
  try {
    getAccount = await getProfile(configId, profileId);
    checkConfigAds = await getAccessToken(configId);
  } catch (error) {
    return fail("campaign", "lookup_failed", `Could not load the profile or Ads token: ${error?.message || error}`);
  }
  const find = (kind, query) => findSBEntities(kind, query, profileId, getAccount, checkConfigAds);
  const doneSoFar = () => [...progress.completedSteps];

  // ── STEP 1: Campaign ─────────────────────────────────────
  if (progress.campaignId) {
    const found = await attempt("campaign", () => find("campaigns", { id: progress.campaignId }), { lookup: true });
    if (!found.ok) return fail("campaign", found.outcome, found.message);
    if (!found.value.length) {
      const missing = progress.campaignId;
      progress.campaignId = undefined;
      progress.adGroupId = undefined;
      progress.adId = undefined;
      progress.completedSteps.clear();
      progress.items = {};
      return fail("campaign", "not_found", `Campaign ${missing} from the previous attempt was not found at Amazon (or is archived).`);
    }
  } else {
    const existing = await attempt("campaign", () => find("campaigns", { name: body.campaignName }), { lookup: true });
    if (!existing.ok) return fail("campaign", existing.outcome, existing.message);
    const ids = existing.value.map((c) => String(c.campaignId));
    if (ids.length === 1 && unclear("campaign")) {
      progress.campaignId = ids[0];
      progress.reconciled.push("campaign");
    } else if (ids.length) {
      return fail("campaign", "conflict", `A Sponsored Brands campaign named "${body.campaignName}" already exists (campaignId ${ids.join(", ")}). Nothing was created.`, {
        details: { existingCampaignIds: ids },
        resumeOptions: ids.map((id) => ({ label: { campaignId: id }, state: { campaignId: id, completedSteps: [], items: {} } })),
      });
    } else if (unclear("campaign") && !confirmedMissing("campaign")) {
      return stillPending("campaign", "campaign create");
    } else {
      const created = await attempt("campaign", () => createSBCampaign(body, profileId, getAccount, checkConfigAds));
      if (!created.ok) return fail("campaign", created.outcome, created.message);
      if (!created.value.ok) return fail("campaign", created.value.outcome, created.value.message);
      progress.campaignId = created.value.id;
    }
  }
  progress.completedSteps.add("campaign");

  // ── STEP 2: Ad Group ─────────────────────────────────────
  if (progress.adGroupId) {
    const found = await attempt("adGroup", () => find("adGroups", { id: progress.adGroupId, campaignId: progress.campaignId }), { lookup: true });
    if (!found.ok) return fail("adGroup", found.outcome, found.message);
    if (!found.value.length) {
      const missing = progress.adGroupId;
      progress.adGroupId = undefined;
      progress.adId = undefined;
      progress.completedSteps = new Set(["campaign"]);
      progress.items = {};
      return fail("adGroup", "not_found", `Ad group ${missing} from the previous attempt was not found in campaign ${progress.campaignId}.`);
    }
  } else {
    const existing = await attempt("adGroup", () => find("adGroups", { name: sbAdGroupName(body), campaignId: progress.campaignId }), { lookup: true });
    if (!existing.ok) return fail("adGroup", existing.outcome, existing.message);
    const ids = existing.value.map((g) => String(g.adGroupId));
    if (ids.length === 1) {
      progress.adGroupId = ids[0];
      progress.reconciled.push("adGroup");
    } else if (ids.length > 1) {
      return fail("adGroup", "conflict", `Campaign ${progress.campaignId} has ${ids.length} ad groups named "${sbAdGroupName(body)}". Pick one from resume.options.`, {
        details: { existingAdGroupIds: ids },
        resumeOptions: ids.map((id) => ({ label: { adGroupId: id }, state: { campaignId: progress.campaignId, adGroupId: id, completedSteps: ["campaign"], items: {} } })),
      });
    } else if (unclear("adGroup") && !confirmedMissing("adGroup")) {
      return stillPending("adGroup", "ad group create");
    } else {
      const created = await attempt("adGroup", () => createSBAdGroup(body, progress.campaignId, profileId, getAccount, checkConfigAds));
      if (!created.ok) return fail("adGroup", created.outcome, created.message);
      if (!created.value.ok) return fail("adGroup", created.value.outcome, created.value.message);
      progress.adGroupId = created.value.id;
    }
  }
  progress.completedSteps.add("adGroup");
  req.body.campaignId = progress.campaignId;
  req.body.adGroupId = progress.adGroupId;

  // ── STEP 3: Ad ───────────────────────────────────────────
  if (progress.adId) {
    const found = await attempt("ad", () => find("ads", { id: progress.adId, adGroupId: progress.adGroupId }), { lookup: true });
    if (!found.ok) return fail("ad", found.outcome, found.message);
    if (!found.value.length) {
      const missing = progress.adId;
      progress.adId = undefined;
      progress.completedSteps = new Set(["campaign", "adGroup"]);
      progress.items = {};
      return fail("ad", "not_found", `Ad ${missing} from the previous attempt was not found in ad group ${progress.adGroupId}.`);
    }
    progress.completedSteps.add("ad");
  } else if (!progress.completedSteps.has("ad")) {
    let adopted = false;
    if (manualCollection) {
      const existing = await attempt("ad", () => find("ads", { name: body?.creative?.name, adGroupId: progress.adGroupId }), { lookup: true });
      if (!existing.ok) return fail("ad", existing.outcome, existing.message);
      const ids = existing.value.map((a) => String(a.adId));
      if (ids.length === 1) {
        progress.adId = ids[0];
        progress.reconciled.push("ad");
        adopted = true;
      } else if (ids.length > 1) {
        return fail("ad", "conflict", `Ad group ${progress.adGroupId} has ${ids.length} ads named "${body?.creative?.name}". Pick one from resume.options.`, {
          details: { existingAdIds: ids },
          resumeOptions: ids.map((id) => ({ label: { adId: id }, state: { campaignId: progress.campaignId, adGroupId: progress.adGroupId, adId: id, completedSteps: ["campaign", "adGroup"], items: {} } })),
        });
      } else if (unclear("ad") && !confirmedMissing("ad")) {
        return stillPending("ad", "ad create");
      }
    } else if (unclear("ad") && !confirmedMissing("ad")) {
      return fail("ad", "ambiguous", `The ${body.adFormat} ad from the last attempt is unconfirmed and cannot be looked up by name. Nothing was sent again.`,
        { nextAction: sbCreationRecovery.NEXT_ACTION.ambiguous_pending });
    }
    if (!adopted) {
      const created = await attempt("ad", () => AddSBProductAds(req, profileId, getAccount, checkConfigAds));
      if (!created.ok) return fail("ad", created.outcome, created.message);
      const r = created.value;
      if (r?.statusCode === 400) return res.status(400).send(r); // validation: nothing was sent to Amazon
      if (r?.statusCode !== 200) return fail("ad", r?.outcome || "rejected", r?.message || "Amazon did not confirm the ad.", { errors: r?.errors });
      if (r.adId) progress.adId = String(r.adId);
    }
    progress.completedSteps.add("ad");
  }

  // ── STEP 4–6: Targeting and negative targeting, per item ──
  // Items Amazon confirmed are never sent again. Rejected items may be corrected and sent again. Items with no
  // confirmed result are held until the caller confirms they are missing (resume.retryAmbiguousStep).
  const ids = { campaignId: progress.campaignId, adGroupId: progress.adGroupId };
  for (const plan of plans) {
    const { step, kind, items } = plan;
    if (progress.completedSteps.has(step)) continue;
    const state = (progress.items[step] ||= { done: new Set(), pending: new Set() });
    const describe = (item, extra) => ({ index: item.index, ...item.label, ...extra });
    if (state.pending.size && !confirmedMissing(step)) {
      return fail(step, "ambiguous", `${state.pending.size} ${step} item(s) from the last attempt are unconfirmed. Nothing was sent again.`, {
        nextAction: sbCreationRecovery.NEXT_ACTION.ambiguous_unverifiable,
        details: { items: { unconfirmed: items.filter((i) => state.pending.has(i.identity)).map((i) => describe(i)) } },
      });
    }
    state.pending.clear();
    const report = { succeeded: [], failed: [], unconfirmed: [], notSent: [], alreadyCreated: items.filter((i) => state.done.has(i.identity)).map((i) => describe(i)) };
    const toSend = items.filter((i) => !state.done.has(i.identity));
    for (let start = 0; start < toSend.length; start += sbCreationRecovery.ITEM_BATCH) {
      const batch = toSend.slice(start, start + sbCreationRecovery.ITEM_BATCH);
      const sent = await attempt(step, () => sendSBTargetingItems(kind, batch.map((i) => i.build(ids)), profileId, getAccount, checkConfigAds));
      if (!sent.ok) {
        for (const item of batch) {
          if (sent.outcome === "ambiguous") { state.pending.add(item.identity); report.unconfirmed.push(describe(item, { message: sent.message })); }
          else report.failed.push(describe(item, { message: sent.message }));
        }
        for (const item of toSend.slice(start + batch.length)) report.notSent.push(describe(item));
        break;
      }
      sent.value.forEach((result, n) => {
        const item = batch[n];
        if (result.status === "succeeded") { state.done.add(item.identity); report.succeeded.push(describe(item, { id: result.id })); }
        else if (result.status === "failed") report.failed.push(describe(item, { code: result.code, message: result.message }));
        else { state.pending.add(item.identity); report.unconfirmed.push(describe(item, { message: result.message })); }
      });
    }
    if (items.every((i) => state.done.has(i.identity))) {
      progress.completedSteps.add(step);
      continue;
    }
    const outcome = report.unconfirmed.length ? "ambiguous" : "rejected";
    const summary = [
      `${report.succeeded.length + report.alreadyCreated.length} of ${items.length} ${step} item(s) created`,
      report.failed.length ? `${report.failed.length} rejected (${[...new Set(report.failed.map((f) => f.message))].join("; ")})` : "",
      report.unconfirmed.length ? `${report.unconfirmed.length} unconfirmed` : "",
      report.notSent.length ? `${report.notSent.length} not sent` : "",
    ].filter(Boolean).join(", ");
    return fail(step, outcome, `${summary}. Steps completed before this one: ${doneSoFar().join(", ")}.`, {
      details: { items: report },
      ...(outcome === "ambiguous" ? { nextAction: sbCreationRecovery.NEXT_ACTION.ambiguous_unverifiable } : {}),
    });
  }

  return res.status(200).send({
    isSuccess: true,
    message: "SB Campaign created successfully.",
    campaignId: progress.campaignId,
    adGroupId: progress.adGroupId,
    ...(progress.adId ? { adId: progress.adId } : {}),
    completedSteps: [...progress.completedSteps],
    ...(progress.reconciled.length ? { reconciled: progress.reconciled } : {}),
  });
};

const handleError = (res, error, label) => {
  console.log(`Error in ${label}:`, error?.response?.data || error);
  return res.status(error?.response?.status || 500).send({
    isSuccess: false,
    message: error?.response?.data?.message || error.message,
    code: error?.response?.data?.code || "ERROR",
    details: error?.response?.data || null,
  });
};

exports.getBrands = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignHelperEntities(req, res, "BRANDS");
  }
  try {
    const configId = req?.config?.configId;
    const { profileId } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    const data = await fetchBrands(profile, checkConfigAds);

    return res.status(200).send({
      isSuccess: true,
      message: "Brands fetched successfully.",
      data,
    });
  } catch (error) {
    write_logs({ message: `[getBrands Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return handleError(res, error, "getBrands");
  }
};

exports.getPortfolios = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignHelperEntities(req, res, "PORTFOLIOS");
  }
  try {
    const configId = req?.config?.configId;
    const { profileId, ...body } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    const data = await fetchPortfolios(profile, checkConfigAds, body);

    return res.status(200).send({
      isSuccess: true,
      message: "Portfolios fetched successfully.",
      data,
    });
  } catch (error) {
    write_logs({ message: `[getPortfolios Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return handleError(res, error, "getPortfolios");
  }
};

exports.getStores = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignHelperEntities(req, res, "STORES");
  }
  try {
    const configId = req?.config?.configId;
    const { profileId, ...body } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    const data = await fetchStores(profile, checkConfigAds, body);

    return res.status(200).send({
      isSuccess: true,
      message: "Stores fetched successfully.",
      data,
    });
  } catch (error) {
    write_logs({ message: `[getStores Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return handleError(res, error, "getStores");
  }
};

exports.getStorePages = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignHelperEntities(req, res, "STORE_PAGES");
  }
  try {
    const configId = req?.config?.configId;
    const {
      profileId,
      identifier,
      identifierType = "ENTITY_ID",
      maxResults = 30,
    } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    if (!identifier) {
      return res.status(203).send({
        isSuccess: false,
        message: "identifier (Entity ID) required!",
      });
    }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    const data = await fetchStorePages(profile, checkConfigAds, {
      identifier,
      identifierType,
      maxResults,
    });

    return res.status(200).send({
      isSuccess: true,
      message: "Store pages fetched successfully.",
      data,
    });
  } catch (error) {
    write_logs({ message: `[getStorePages Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return handleError(res, error, "getStorePages");
  }
};

exports.getBrandDetails = async (req, res) => {
  if (req.user?.isMockUser || req.isMockTestingUser) return mockTestingDataService.getBrandDetails(req, res);
  try {
    const configId = req?.config?.configId;
    const { profileId, ...body } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    const data = await fetchFirstSBAd(profile, checkConfigAds, body);

    return res.status(200).send({
      isSuccess: true,
      message: "Brand details fetched successfully.",
      data,
    });
  } catch (error) {
    write_logs({ message: `[getBrandDetails Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return handleError(res, error, "getBrandDetails");
  }
};

exports.fileUpload = async (req, res) => {
  try {
    const BASE_URL = `${process?.env?.BASE_URL}/public/campaignSupportedFiles/`;

    const images = req.files?.image
      ? req.files.image.map((file) => `${BASE_URL}${file.filename}`)
      : [];
    const audios = req.files?.audio
      ? req.files.audio.map((file) => `${BASE_URL}${file.filename}`)
      : [];
    const videos = req.files?.video
      ? req.files.video.map((file) => `${BASE_URL}${file.filename}`)
      : [];

    return res.status(200).json({
      isSuccess: true,
      message: "File Uploaded Successfully.",
      data: { images, audios, videos },
    });
  } catch (error) {
    write_logs({ message: `[fileUpload Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).json({
      isSuccess: false,
      message: "Failed to Upload File.",
      error: "An internal server error occurred",
    });
  }
};

exports.previewSDCreative = async (req, res) => {
  if (req.user?.isMockUser || req.isMockTestingUser) return mockTestingDataService.previewSDCreative(req, res);
  try {
    const configId = req?.config?.configId;
    const { profileId, campaignId } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required!" });
    }

    // if (!campaignId) {
    //   return res.status(203).send({ isSuccess: false, message: "Campaign id required!" });
    // }

    // const adGroup = await sdAdGroupSchema?.findOne({ campaignId })?.sort({ createdAt: -1 });
    // if (!adGroup || !adGroup?.adGroupId) {
    //   return res.status(203).send({ isSuccess: false, message: "Ad group not found!" });
    // }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    // const creative = await fetchSDCreatives(profile, checkConfigAds, adGroup?.adGroupId);
    // if (!creative) {
    //   return res.status(203).send({ isSuccess: false, message: "No creative found for this ad group!" });
    // }

    const creative = await fetchFirstSBAd(profile, checkConfigAds);
    const [assetId, assetVersion] =
      `${creative?.creative?.brandLogoAssetID}`?.split(":");

    const availableSize = [
      { width: 300, height: 250 },
      { width: 650, height: 130 },
      { width: 245, height: 250 },
      { width: 414, height: 125 },
      { width: 160, height: 600 },
      { width: 300, height: 600 },
      { width: 728, height: 90 },
      { width: 980, height: 55 },
      { width: 320, height: 50 },
      { width: 970, height: 250 },
      { width: 970, height: 66 },
      { width: 320, height: 480 },
      { width: 270, height: 480 },
      { width: 320, height: 130 },
      { width: 120, height: 600 },
    ];

    const previewPayload = {
      creative: {
        creativeType: "IMAGE",
        properties: {
          brandLogo: { assetId, assetVersion },
          hasTermsAndConditions: true,
        },
      },
      previewConfigurations: availableSize.map((size) => ({
        size,
        products: [{ asin: "B0F44B8KD3" }],
        isMobile: true,
        isOnAmazon: true,
      })),
    };

    let previews = await fetchSDCreativePreview(
      profile,
      checkConfigAds,
      previewPayload,
    );
    previews = previews?.previewHtmls?.map((preview, index) => ({
      size: availableSize[index],
      preview,
    }));

    return res.status(200).send({
      isSuccess: true,
      message: "Preview fetched successfully.",
      previews,
    });
  } catch (error) {
    write_logs({ message: `[previewSDCreative Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return handleError(res, error, "getBrands");
  }
};

exports.manualListCampaignsFromAmazon = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const { profileId, cronId } = req.body;
    const getCronStatus = await cronJobSchema
      .findOne({
        cronName: "Campaign Listing",
        isActive: false,
      })
      .lean();
    if (getCronStatus) {
      return res.status(203).send({
        message: `Your campaign listing status is deactive.`,
        isSuccess: false,
      });
    }
    if (!profileId || !cronId) {
      return res.status(203).send({
        isSuccess: false,
        message: "Profile id and cron id required!",
      });
    }
    const getCron = await cronJobSchema.findById(cronId).lean();
    if (!getCron) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Cron id not found!" });
    }
    if (!(getCron.cronName == "Campaign Listing")) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Enter correct cron id." });
    }
    const getProfileId = await profileSchema
      .find({
        profileId,
        configId,
        isActive: true,
      })
      .lean();
    let reportDate = "";
    await Promise.all(
      getProfileId.map(async (i) => {
        const checkConfigAds = await getAccessToken(i.configId);
        if (checkConfigAds && checkConfigAds.adsAccessToken) {
          reportDate = moment().tz(i.timezone).format("YYYY-MM-DD");
          const getCronData = await cronJobHistorySchema
            .findOne({
              configId: i.configId,
              profileId: i.profileId,
              cronName: "Campaign Listing",
              status: "PENDING",
              historyDate: reportDate,
            })
            .lean();
          if (!getCronData) {
            const createCronHistory = new cronJobHistorySchema({
              configId: i.configId,
              profileId: i.profileId,
              cronName: "Campaign Listing",
              status: "PENDING",
              historyDate: reportDate,
            });
            await createCronHistory.save();
          }

          let campaigns = [];

          const spCampaigns = await getSPCampaigns(
            i.configId,
            i.profileId,
            checkConfigAds,
            i.currencyCode,
            i.timezone,
            reportDate,
          );

          campaigns = campaigns.concat(spCampaigns);

          if (campaigns.length > 0) {
            await Promise.all(
              campaigns.map(async (item) => {
                const getCampaign = await campaignsSchema
                  .findOne({
                    configId: item.configId,
                    profileId: item.profileId,
                    campaignId: item.campaignId,
                    reportDate: item.reportDate,
                  })
                  .lean();
                if (!getCampaign) {
                  let createCampaign = new campaignsSchema(item);
                  await createCampaign.save();
                } else {
                  await campaignsSchema.findByIdAndUpdate(
                    { _id: getCampaign._id },
                    item,
                    { new: true },
                  );
                }
              }),
            );
          }
        } else {
          return res.status(203).send({
            message: `Account disconnected in campaign listing.`,
            isSuccess: false,
          });
        }
      }),
    );
    const getUpdateCronData = await cronJobHistorySchema
      .findOne({
        configId: configId,
        profileId: profileId,
        cronName: "Campaign Listing",
        status: "PENDING",
        historyDate: reportDate,
      })
      .lean();
    if (getUpdateCronData) {
      await cronJobHistorySchema.findByIdAndUpdate(
        { _id: getUpdateCronData._id },
        {
          status: "COMPLETED",
        },
        { new: true },
      );
    }
    return res.status(200).send({
      isSuccess: true,
      message: "Campaigns listing successfully.",
    });
  } catch (error) {
    write_logs({ message: `[manualListCampaignsFromAmazon Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.getPlacement = async (req, res) => {
  const configId = req?.config?.configId;
  let { profileId } = req.body;
  try {
    if (!profileId) {
      return res.status(203).send({
        isSuccess: false,
        message: "Profile id required.",
      });
    }

    const getSettingData = await camapignSetting
      .findOne({
        configId,
        profileId,
      })
      .lean();
    const getLimitedCPCData = await limitedCPCSchema
      .findOne({
        configId,
        profileId,
      })
      .lean();
    const getDefaultTargetAcos = await defaultTargetAcosSchema
      .find({
        configId,
        profileId,
      })
      .lean();
    const getAOVData = await averageAOVSchema
      .find(
        {
          configId,
          profileId,
        },
        { campaignName: 1, value: 1, COGS: 1 },
      )
      .lean();

    return res.status(200).send({
      isSuccess: true,
      campaginTargetAcos: getSettingData ? getSettingData.targetAcos : 0,
      minTargetCPC: getSettingData ? getSettingData.minTargetCPC : 0,
      maxTargetCPC: getSettingData ? getSettingData.maxTargetCPC : 0,
      limitedCPCValue: getLimitedCPCData ? getLimitedCPCData : [],
      defaultTargetAcos: getDefaultTargetAcos ? getDefaultTargetAcos : [],
      getAOVData: getAOVData ? getAOVData : null,
    });
  } catch (error) {
    write_logs({ message: `[getPlacement Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res
      .status(203)
      .send({ isSuccess: false, message: "An internal server error occurred", error });
  }
};

exports.manualGenerateReport = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const { profileId, cronId } = req.body;
    const getCronStatus = await cronJobSchema
      .findOne({
        cronName: "Campaign Report",
        isActive: false,
      })
      .lean();
    if (getCronStatus) {
      return res.status(203).send({
        message: `Your campaign report status is deactive.`,
        isSuccess: false,
      });
    }
    if (!profileId || !cronId) {
      return res.status(203).send({
        isSuccess: false,
        message: "Profile id and cron id required!",
      });
    }
    const getCron = await cronJobSchema.findById(cronId).lean();
    if (!getCron) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Cron id not found!" });
    }
    if (!(getCron.cronName == "Campaign Report")) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Enter correct cron id." });
    }
    const getProfile = await profileSchema
      .findOne({
        profileId,
        configId,
        isActive: true,
      })
      .lean();
    const startDate = moment().tz(getProfile.timezone).format("YYYY-MM-DD");
    const endDate = moment().tz(getProfile.timezone).format("YYYY-MM-DD");
    const checkConfigAds = await getAccessToken(configId);
    if (checkConfigAds && checkConfigAds.adsAccessToken) {
      const createCronHistory = new cronJobHistorySchema({
        configId: configId,
        profileId: profileId,
        cronName: "Campaign Report",
        status: "PENDING",
        historyDate: startDate,
        details: {
          startedAt: new Date().toISOString(),
          manual: true,
        },
      });
      await createCronHistory.save();
      let responseSPStatus = "PENDING";
      let responseSBStatus = "IN_PROGRESS";
      let responseSDStatus = "IN_PROGRESS";
      let responseSD1Status = "IN_PROGRESS";
      while (
        responseSPStatus != "COMPLETED" ||
        responseSBStatus != "SUCCESS" ||
        responseSD1Status != "SUCCESS" ||
        responseSDStatus != "SUCCESS"
      ) {
        if (responseSPStatus != "COMPLETED" && responseSPStatus != "ERROR") {
          const reportSpResponse = await spGenerateReport(
            getProfile.profileId,
            startDate,
            endDate,
            checkConfigAds,
            getProfile.configId,
            getProfile.timezone,
          );
          console.log("SP", reportSpResponse);
          responseSPStatus = reportSpResponse;
        }
        if (responseSBStatus != "SUCCESS" && responseSBStatus != "ERROR") {
          const reportSbResponse = await sbGenerateReport(
            getProfile.profileId,
            startDate,
            endDate,
            checkConfigAds,
            getProfile.configId,
            getProfile.timezone,
          );
          console.log("SB", reportSbResponse);
          responseSBStatus = reportSbResponse;
        }
        if (responseSDStatus != "SUCCESS" && responseSDStatus != "ERROR") {
          const reportSdResponse = await sdGenerateReport(
            getProfile.profileId,
            startDate,
            endDate,
            checkConfigAds,
            getProfile.configId,
            getProfile.timezone,
          );
          console.log("SD", reportSdResponse);
          responseSDStatus = reportSdResponse;
        }
        if (responseSD1Status != "SUCCESS" && responseSD1Status != "ERROR") {
          const reportSd1Response = await sd1GenerateReport(
            getProfile.profileId,
            startDate,
            endDate,
            checkConfigAds,
            getProfile.configId,
            getProfile.timezone,
          );
          console.log("SD 1", reportSd1Response);
          responseSD1Status = reportSd1Response;
        }
        if (
          responseSPStatus != "COMPLETED" ||
          responseSBStatus != "SUCCESS" ||
          responseSDStatus != "SUCCESS" ||
          responseSD1Status != "SUCCESS"
        ) {
          if (
            responseSPStatus != "ERROR" ||
            responseSBStatus != "ERROR" ||
            responseSDStatus != "ERROR" ||
            responseSD1Status != "ERROR"
          ) {
            await new Promise((resolve) => setTimeout(resolve, 60000));
          }
        }
      }
      if (createCronHistory?._id) {
        await cronJobHistorySchema.findByIdAndUpdate(
          createCronHistory._id,
          {
            status: "COMPLETED",
            "details.completedAt": new Date().toISOString(),
          },
          { new: true },
        );
      }
      return res.status(200).send({
        message: "Campaign Report updated successfully..",
        isSuccess: true,
      });
    } else {
      return res.status(203).send({
        message: `Account disconnected in campaign report.`,
        isSuccess: false,
      });
    }
  } catch (error) {
    write_logs({ message: `[manualGenerateReport Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.getHistory = async (req, res) => {
  const isMock = Boolean(req.user?.isMockUser || req.isMockTestingUser || String(req.body?.profileId) === "99999901");
  if (isMock) return mockTestingDataService.getHistory(req, res);
  try {
    const configId = new mongoose.Types.ObjectId(req?.config?.configId);
    const adType = req.adType;

    let { pageNo = 1, perPage = 10, fromDate, toDate, profileId, type, searchName, targeting, matchType, placement, source, campaignId, fieldName, sortType, changeType, historyScope, dateOption, acosLookbackMode = "7", acosLookbackDays = 7, currentAcosFromDate, currentAcosToDate, currentAcosLookbackDays = 7 } = req.body;
    const compareBids = req.body.oldAcosMode === "bid-to-bid";
    const isScopedQuery = Boolean(campaignId || targeting || req.body?.targetId);

    if (!profileId) {
      return res.status(400).send({
        isSuccess: false,
        message: "Profile id required!",
      });
    }

    const numericProfileId = Number(profileId);
    const getProfile = await profileSchema.findOne({
      configId,
      profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
    }).lean();
    const timezone = getProfile?.timezone || "UTC";

    const filter = {
      configId,
      profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
    };

    if (adType) {
      let typeConditions;
      if (adType === "SP") {
        // SP: show SP records + legacy records that have no type (old records default to SP)
        typeConditions = [
          { type: { $in: ["SP", "sp", "Sponsored Products"] } },
          { type: { $exists: false } },
          { type: null },
          { type: "" },
        ];
      } else if (adType === "SD") {
        // SD: show ONLY SD records — strict, no fallback
        typeConditions = [
          { type: { $in: ["SD", "sd", "Sponsored Display"] } },
        ];
      } else if (adType === "SB") {
        // SB: show ONLY SB records — strict, no fallback
        typeConditions = [
          { type: { $in: ["SB", "sb", "Sponsored Brands"] } },
        ];
      } else {
        // Other/unknown adType: fall back to matching by value + nulls
        typeConditions = [
          { type: { $in: [adType, adType.toLowerCase(), adType.toUpperCase()] } },
          { type: { $exists: false } },
          { type: null },
          { type: "" },
        ];
      }
      if (filter.$and) {
        filter.$and.push({ $or: typeConditions });
      } else {
        filter.$and = [{ $or: typeConditions }];
      }
    }


    // Source/display filters must not hide the authoritative event before its
    // Amazon echo is deduplicated. Keep an independent identity/ad-product query.
    const historyIdentityFilter = { ...filter, ...(filter.$and ? { $and: [...filter.$and] } : {}) };
    const bidHistoryScope = { ...filter, ...(filter.$and ? { $and: [...filter.$and] } : {}) };
    const isAllDates = String(dateOption).toLowerCase() === "all" || (!fromDate && !toDate);
    if (!isAllDates && fromDate && toDate) {
      filter.createdAt = {
        $gte: moment.tz(fromDate, timezone).startOf("day").toDate(),
        $lte: moment.tz(toDate, timezone).endOf("day").toDate(),
      };
    }

    if (type) {
      const selectedTypes = (Array.isArray(type) ? type : [type]).filter(
        (t) => t && !["SP", "SB", "SD", "All"].includes(t)
      );

      if (selectedTypes.length > 0) {
        const typeBranchConditions = [];

        selectedTypes.forEach((t) => {
          const lower = String(t).toLowerCase();
          if (lower === "budget") {
            typeBranchConditions.push({ changeType: { $regex: /budget/i } });
          } else if (lower === "campaign") {
            typeBranchConditions.push(
              { updatedFrom: "Campaign" },
              { changeType: { $regex: /budget|campaign.*status|camapign status|^update state/i } }
            );
          } else if (lower === "targeting" || lower === "bid") {
            typeBranchConditions.push(
              { changeType: { $regex: /targeting.*bid|bid.*adjust|targeting.*adjust/i } },
              { updatedFrom: "Targeting", changeType: { $not: /status|state/i } }
            );
          } else if (lower === "placement" || lower === "bid adjustment") {
            typeBranchConditions.push(
              { changeType: { $regex: /placement|top of search|rest of search|product page/i } },
              { updatedFrom: "Placement" }
            );
          } else if (lower === "status" || lower === "state") {
            typeBranchConditions.push({ changeType: { $regex: /status|state|delivery/i } });
          } else {
            typeBranchConditions.push({ updatedFrom: t });
          }
        });

        if (typeBranchConditions.length > 0) {
          if (filter.$and) {
            filter.$and.push({ $or: typeBranchConditions });
          } else {
            filter.$and = [{ $or: typeBranchConditions }];
          }
        }
      }
    }

    if (campaignId) {
      const numericCampaignId = Number(campaignId);
      const possibleCampaignIds = [campaignId, String(campaignId)];
      if (!isNaN(numericCampaignId)) possibleCampaignIds.push(numericCampaignId);

      filter.changeLevel = { $in: Array.from(new Set(possibleCampaignIds)) };

      try {
        const streamDocs = await bidDataSchema
          .find({
            configId,
            profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
            campaign_id: { $in: [String(campaignId), Number(campaignId)] },
            dataset_id: "ads-campaign-management-campaigns",
          })
          .lean();

        if (streamDocs && streamDocs.length > 1) {
          streamDocs.sort((a, b) => {
            const da = new Date(a.last_updated_date_time || a.creation_date_time || a.createdAt).getTime();
            const db = new Date(b.last_updated_date_time || b.creation_date_time || b.createdAt).getTime();
            return da - db;
          });
        }

        if (streamDocs.length > 1) {
          const placementNames = {
            TOP_OF_SEARCH: "Top of Search",
            REST_OF_SEARCH: "Rest of Search",
            PRODUCT_PAGE: "Product Pages",
          };

          const existingHistory = await campaignChangeHistorySchema.find({
            changeLevel: filter.changeLevel,
            updatedFrom: "Amazon Stream",
          }).select("changeType newValue").lean();

          const existingSet = new Set(existingHistory.map((h) => `${h.changeType}_${h.newValue}`));
          const historyToInsert = [];

          for (let i = 1; i < streamDocs.length; i++) {
            const prev = streamDocs[i - 1];
            const curr = streamDocs[i];

            let prevParsed = prev;
            if (typeof prev.data === "string") {
              try { prevParsed = { ...JSON.parse(prev.data), ...prev }; } catch (e) { }
            } else if (prev.data && typeof prev.data === "object") {
              prevParsed = { ...prev.data, ...prev };
            }

            let currParsed = curr;
            if (typeof curr.data === "string") {
              try { currParsed = { ...JSON.parse(curr.data), ...curr }; } catch (e) { }
            } else if (curr.data && typeof curr.data === "object") {
              currParsed = { ...curr.data, ...curr };
            }

            const changeDate = currParsed.last_updated_date_time || currParsed.creation_date_time || curr.createdAt;

            // Budget change
            const oldB = prevParsed?.budgets?.[0]?.budget_value?.monetary_budget_value?.monetary_budget?.value;
            const newB = currParsed?.budgets?.[0]?.budget_value?.monetary_budget_value?.monetary_budget?.value;
            if (oldB !== undefined && newB !== undefined && Number(oldB) !== Number(newB)) {
              const key = `Update Budget_${String(newB)}`;
              if (!existingSet.has(key)) {
                existingSet.add(key);
                historyToInsert.push({
                  configId,
                  profileId: numericProfileId || profileId,
                  changeLevel: filter.changeLevel,
                  changeType: "Update Budget",
                  oldValue: String(oldB),
                  newValue: String(newB),
                  updatedFrom: "Amazon Stream",
                  type: adType || "SP",
                  createdAt: new Date(changeDate),
                });
              }
            }

            // State change
            if (prevParsed.state && currParsed.state && prevParsed.state !== currParsed.state) {
              const key = `Update State_${currParsed.state}`;
              if (!existingSet.has(key)) {
                existingSet.add(key);
                historyToInsert.push({
                  configId,
                  profileId: numericProfileId || profileId,
                  changeLevel: filter.changeLevel,
                  changeType: "Update State",
                  oldValue: prevParsed.state,
                  newValue: currParsed.state,
                  updatedFrom: "Amazon Stream",
                  type: adType || "SP",
                  createdAt: new Date(changeDate),
                });
              }
            }

            // Placement adjustment changes
            const oldPlacements = prevParsed?.optimizations?.bid_settings?.bid_adjustments?.placement_bid_adjustments || [];
            const newPlacements = currParsed?.optimizations?.bid_settings?.bid_adjustments?.placement_bid_adjustments || [];
            for (const newAdj of newPlacements) {
              const oldAdj = oldPlacements.find((o) => o.placement === newAdj.placement);
              if (oldAdj && oldAdj.percentage !== newAdj.percentage) {
                const pName = placementNames[newAdj.placement] || newAdj.placement;
                const changeType = `Update ${pName} Placement Bid`;
                const key = `${changeType}_${newAdj.percentage}%`;
                if (!existingSet.has(key)) {
                  existingSet.add(key);
                  historyToInsert.push({
                    configId,
                    profileId: numericProfileId || profileId,
                    changeLevel: filter.changeLevel,
                    changeType,
                    oldValue: `${oldAdj.percentage}%`,
                    newValue: `${newAdj.percentage}%`,
                    updatedFrom: "Amazon Stream",
                    type: adType || "SP",
                    createdAt: new Date(changeDate),
                  });
                }
              }
            }
          }

          if (historyToInsert.length > 0) {
            const bulkOps = historyToInsert.map((item) => ({
              updateOne: {
                filter: {
                  configId: item.configId,
                  profileId: item.profileId,
                  changeLevel: item.changeLevel,
                  changeType: item.changeType,
                  newValue: item.newValue,
                  createdAt: item.createdAt,
                },
                update: { $setOnInsert: item },
                upsert: true,
              },
            }));
            await campaignChangeHistorySchema.bulkWrite(bulkOps, { ordered: false });
          }
        }
      } catch (streamSyncErr) {
        console.error("Error syncing stream history:", streamSyncErr);
      }
    }

    if (targeting && `${targeting}`.trim()) {
      const escapeRegex = (s) => (RegExp.escape ? RegExp.escape(s) : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      filter.targeting = { $regex: new RegExp(`^${escapeRegex(`${targeting}`.trim())}$`, "i") };
    }

    if (req.body?.targetId) {
      const requestedTargetId = String(req.body.targetId);
      const targetIdentity = {
        $or: [
          { targetId: { $in: [requestedTargetId, requestedTargetId.replace(/^[TK]-/, "")] } },
          ...(filter.targeting ? [{
            $and: [
              { $or: [{ targetId: { $exists: false } }, { targetId: null }, { targetId: "" }] },
              { targeting: filter.targeting },
            ],
          }] : []),
        ]
      };
      (filter.$and ||= []).push(targetIdentity);
      (historyIdentityFilter.$and ||= []).push(targetIdentity);
    }

    const isAutoTargeting =
      ["close-match", "loose-match", "substitutes", "complements", "similar-product", "(_targeting_auto_)"].includes(String(targeting || "").toLowerCase().trim()) ||
      String(matchType || "").toUpperCase().includes("PREDEFINED") ||
      String(matchType || "").toUpperCase().startsWith("AUTOMATIC");

    const isExpressionTargeting =
      !isAutoTargeting && (
        String(matchType || "").toUpperCase().includes("EXPRESSION") ||
        String(matchType || "").toLowerCase().includes("group") ||
        String(matchType || "").toLowerCase().includes("product target") ||
        /^(keyword-group|asin|asin-expanded|category)=/i.test(String(targeting || "").trim())
      );

    if (!isAutoTargeting && matchType && `${matchType}`.trim()) {
      if (isExpressionTargeting) {
        // If specific targetId or targeting is provided, identity is already pinned; do not restrict by matchType
        // because history records for expressions can have matchType: "Keyword - group", "Product target - Exact", null, etc.
        if (!req.body?.targetId && !(targeting && `${targeting}`.trim())) {
          const matchTypeCondition = {
            $or: [
              { matchType: { $regex: /expression|group|product target/i } },
              { targeting: { $regex: /^(keyword-group|asin|asin-expanded|category)=/i } },
            ],
          };
          (filter.$and ||= []).push(matchTypeCondition);
        }
      } else {
        const escapeRegex = (s) => s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
        const cleanMatch = String(matchType).toLowerCase().replace(/^(keyword|automatic|targeting)\s*[-_:]\s*/i, "").trim();
        const matchRegex = new RegExp(`(^|\\b|_|-)${escapeRegex(cleanMatch)}(\\b|_|-|$)`, "i");
        const matchTypeCondition = {
          matchType: { $regex: matchRegex },
        };
        (filter.$and ||= []).push(matchTypeCondition);
      }
    }

    if (placement && `${placement}`.trim()) {
      const escapeRegex = (s) => (RegExp.escape ? RegExp.escape(s) : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const pRegex = new RegExp(escapeRegex(`${placement}`.trim()), "i");
      const placementCondition = {
        $or: [
          { changeType: pRegex },
          { placement: pRegex },
        ],
      };
      if (filter.$and) {
        filter.$and.push(placementCondition);
      } else {
        filter.$and = [placementCondition];
      }
    }

    if (changeType && `${changeType}`.trim()) {
      filter.changeType = { $regex: new RegExp(`${changeType}`.trim(), "i") };
    }

    if (searchName && `${searchName}`.trim()) {
      const escapeRegex = (s) => (RegExp.escape ? RegExp.escape(s) : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const searchRegex = new RegExp(escapeRegex(`${searchName}`.trim()), "i");

      if (filter.changeLevel !== undefined) {
        // When campaignId is already specified, search targeting, changeType, updatedFrom, and values
        const searchConditions = [
          { targeting: searchRegex },
          { changeType: searchRegex },
          { updatedFrom: searchRegex },
          { oldValue: searchRegex },
          { newValue: searchRegex },
        ];
        if (filter.$and) {
          filter.$and.push({ $or: searchConditions });
        } else {
          filter.$and = [{ $or: searchConditions }];
        }
      } else {
        const campaignModel = req?.models?.adTypeCampaignSchema || campaignsSchema;
        const matchingCampaigns = await campaignModel.find({
          configId,
          profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
          name: searchRegex,
        }).select("campaignId").lean();

        const matchingIds = matchingCampaigns.map((c) => c.campaignId).filter(Boolean);
        const searchChangeLevels = matchingIds.flatMap((id) => [id, Number(id), String(id)].filter((x) => x !== undefined && !isNaN(x)));

        const searchConditions = [
          { changeLevel: { $in: searchChangeLevels } },
          { targeting: searchRegex },
          { changeType: searchRegex },
        ];

        if (filter.$and) {
          filter.$and.push({ $or: searchConditions });
        } else {
          filter.$and = [{ $or: searchConditions }];
        }
      }
    }
    // Retroactively ensure changes from rules with hourly scheduling / dayparting are tagged as DAYPARTING
    let hourlyRuleNames = [];
    try {
      const escapeRegex = (s) => (RegExp.escape ? RegExp.escape(s) : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const [hourlyTargeting, hourlyPlacement, hourlyBudget] = await Promise.all([
        targetingRuleSchema.find({
          configId,
          profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
          isHourlyBid: true,
        }).select("ruleName").lean(),
        placementRulesSchema.find({
          configId,
          profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
          isHourlyBid: true,
        }).select("ruleName").lean(),
        budgetRulesSchema.find({
          configId,
          profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
          $or: [{ isHourlyBid: true }, { isHourlyBudget: true }],
        }).select("ruleName").lean(),
      ]);

      hourlyRuleNames = [
        ...hourlyTargeting.map((r) => r.ruleName),
        ...hourlyPlacement.map((r) => r.ruleName),
        ...hourlyBudget.map((r) => r.ruleName),
      ].filter(Boolean);

      if (hourlyRuleNames.length > 0) {
        const regexPatterns = hourlyRuleNames.map((name) => new RegExp(`\\(${escapeRegex(name)}\\)`, "i"));
        setImmediate(async () => {
          try {
            await campaignChangeHistorySchema.updateMany(
              {
                configId,
                profileId: !isNaN(numericProfileId) ? numericProfileId : profileId,
                source: { $ne: "DAYPARTING" },
                $or: regexPatterns.map((rx) => ({ changeType: { $regex: rx } })),
              },
              { $set: { source: "DAYPARTING" } }
            );
          } catch (e) {
            console.error("Error aligning hourly rule history sources in background:", e?.message || e);
          }
        });
      }
    } catch (hourlySyncErr) {
      console.error("Error aligning hourly rule history sources:", hourlySyncErr?.message || hourlySyncErr);
    }

    // History Scope Classification Filter (Dayparting / Recommendation / Other / All)
    if (historyScope && !isScopedQuery) {
      const rawScopes = Array.isArray(historyScope) ? historyScope : [historyScope];
      const scopes = rawScopes.map((s) => String(s).toLowerCase().trim()).filter(Boolean);
      const isAll = scopes.includes("all") || (scopes.includes("dayparting") && scopes.includes("recommendation") && (scopes.includes("other") || scopes.includes("rule")));

      if (!isAll && scopes.length > 0) {
        const combinedScopeOr = [];

        if (scopes.includes("dayparting")) {
          combinedScopeOr.push(
            { source: "DAYPARTING" },
            { changeType: { $regex: /dayparting/i } }
          );
        }

        if (scopes.includes("recommendation")) {
          combinedScopeOr.push(
            { source: "RECOMMENDATION" },
            {
              $and: [
                { source: { $nin: ["AMAZON_SQS", "AMAZON_API", "DAYPARTING"] } },
                { updatedFrom: { $ne: "Amazon Stream" } },
                {
                  changeType: {
                    $regex: /^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$|^Revert/i,
                  },
                },
              ],
            }
          );
        }

        if (scopes.includes("other") || scopes.includes("rule")) {
          combinedScopeOr.push({
            $and: [
              { source: { $nin: ["DAYPARTING", "RECOMMENDATION"] } },
              { changeType: { $not: /dayparting/i } },
              {
                $or: [
                  { source: { $in: ["AMAZON_SQS", "AMAZON_API"] } },
                  { updatedFrom: "Amazon Stream" },
                  {
                    changeType: {
                      $not: /^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
                    },
                  },
                ],
              },
            ],
          });
        }

        if (combinedScopeOr.length > 0) {
          if (filter.$and) {
            filter.$and.push({ $or: combinedScopeOr });
          } else {
            filter.$and = [{ $or: combinedScopeOr }];
          }
        }
      }
    }

    if (!isScopedQuery && source && (Array.isArray(source) ? source.length > 0 : Boolean(source)) && source !== "All") {
      const sources = Array.isArray(source) ? source : [source];
      const sourceConditions = [];

      if (sources.includes("Dayparting")) {
        sourceConditions.push(
          { source: "DAYPARTING" },
          { changeType: { $regex: /dayparting/i } }
        );
      }
      if (sources.includes("Amazon SQS") || sources.includes("Amazon API")) {
        sourceConditions.push(
          { source: "AMAZON_SQS" },
          { source: "AMAZON_API" },
          { updatedFrom: "Amazon Stream" }
        );
      }
      if (sources.includes("Recommendation")) {
        sourceConditions.push(
          { source: "RECOMMENDATION" },
          {
            source: { $nin: ["AMAZON_SQS", "AMAZON_API", "DAYPARTING"] },
            updatedFrom: { $ne: "Amazon Stream" },
            changeType: {
              $regex: /^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
            },
          }
        );
      }
      if (sources.includes("Rule")) {
        sourceConditions.push(
          { source: "RULE" },
          {
            source: { $nin: ["DAYPARTING", "RECOMMENDATION", "AMAZON_SQS", "AMAZON_API"] },
            updatedFrom: { $ne: "Amazon Stream" },
            changeType: { $regex: /rule|cron/i },
          }
        );
      }
      if (sources.includes("Manual")) {
        sourceConditions.push(
          { source: "MANUAL" },
          {
            source: { $nin: ["DAYPARTING", "RECOMMENDATION", "AMAZON_SQS", "AMAZON_API"] },
            updatedFrom: { $ne: "Amazon Stream" },
            changeType: {
              $not: /dayparting|rule|cron|^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
            },
          }
        );
      }

      if (sourceConditions.length > 0) {
        if (filter.$and) {
          filter.$and.push({ $or: sourceConditions });
        } else {
          filter.$and = [{ $or: sourceConditions }];
        }
      }
    }

    const triggerSourceSwitch = {
      $switch: {
        branches: [
          {
            case: {
              $or: [
                { $eq: ["$source", "DAYPARTING"] },
                { $regexMatch: { input: { $ifNull: ["$changeType", ""] }, regex: "dayparting", options: "i" } },
              ],
            },
            then: "Dayparting",
          },
          {
            case: {
              $or: [
                { $eq: ["$source", "AMAZON_SQS"] },
                { $eq: ["$source", "AMAZON_API"] },
                { $eq: ["$updatedFrom", "Amazon Stream"] },
              ],
            },
            then: "Amazon API",
          },
          {
            case: {
              $or: [
                { $eq: ["$source", "RECOMMENDATION"] },
                {
                  $regexMatch: {
                    input: { $ifNull: ["$changeType", ""] },
                    regex: "^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$",
                    options: "i",
                  },
                },
              ],
            },
            then: "Recommendation",
          },
          {
            case: {
              $or: [
                { $eq: ["$source", "RULE"] },
                { $regexMatch: { input: { $ifNull: ["$changeType", ""] }, regex: "rule|cron", options: "i" } },
              ],
            },
            then: "Rule",
          },
        ],
        default: "Manual",
      },
    };

    const page = Math.max(1, Number(pageNo) || 1);
    const limitCount = Math.max(1, Number(perPage) || 10);
    const skipCount = (page - 1) * limitCount;

    const sortField = fieldName || "createdAt";
    const sortOrder = sortType === "ASC" || sortType === 1 ? 1 : -1;
    const isSortOnJoinedField = sortField.startsWith("campaignDetails.") || sortField === "updatedBy";

    let totalRecords = 0;
    let data = [];

    const hourlyRuleSetLower = new Set(hourlyRuleNames.map((n) => n.toLowerCase()));

    const computeTriggerSource = (row) => {
      const source = String(row.source || "").toUpperCase();
      const changeType = row.changeType || "";
      const updatedFrom = row.updatedFrom;

      if (source === "DAYPARTING" || /dayparting/i.test(changeType)) return "Dayparting";
      if (hourlyRuleSetLower.size > 0) {
        const lowerChange = changeType.toLowerCase();
        for (const rName of hourlyRuleSetLower) {
          if (lowerChange.includes(`(${rName})`)) return "Dayparting";
        }
      }
      if (source === "AMAZON_SQS" || source === "AMAZON_API" || updatedFrom === "Amazon Stream") return "Amazon API";
      if (source === "RULE") return "Rule";
      if (source === "MANUAL") return "Manual";
      if (
        source === "RECOMMENDATION" ||
        /^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$|^Revert/i.test(
          changeType
        )
      ) {
        return "Recommendation";
      }
      if (source === "RULE" || /rule|cron/i.test(changeType)) return "Rule";
      return "Manual";
    };

    const normalizeVal = (v) => {
      if (v === null || v === undefined) return "";
      const s = String(v).trim().replace(/[$%,]/g, "");
      const num = Number(s);
      return !isNaN(num) && s !== "" ? num.toFixed(2) : String(v).trim().toLowerCase();
    };

    const normalizeChangeType = (ct) => {
      if (!ct) return "";
      const s = String(ct).toLowerCase().trim();
      if ((s.includes("targeting") || s.includes("target")) && (s.includes("bid") || s.includes("adjust"))) return "targeting_bid";
      if ((s.includes("targeting") || s.includes("target")) && s.includes("status")) return "targeting_status";
      if (s.includes("campaign") && s.includes("budget") && s.includes("status")) return "campaign_budget_status";
      if (s.includes("campaign") && s.includes("delivery") && s.includes("status")) return "campaign_delivery_status";
      if (s.includes("budget")) return "budget";
      if (s.includes("placement")) return "placement";
      if (s.includes("status") || s.includes("state")) return "status";
      return s;
    };

    const getSourcePriority = (doc) => {
      const classifiedSource = computeTriggerSource(doc);
      if (classifiedSource === "Recommendation") return 5;
      if (classifiedSource === "Dayparting") return 4;
      if (classifiedSource === "Rule") return 3;
      const src = String(doc.source || doc.triggerSource || doc.updatedFrom || "").toUpperCase();
      if (src.includes("RECOMMENDATION")) return 5;
      if (src.includes("DAYPARTING")) return 4;
      if (src.includes("RULE")) return 3;
      if (src.includes("MANUAL") || doc.userId || doc.updatedBy) return 2;
      return 1;
    };

    const deduplicateHistoryDocs = (docs) => {
      if (!Array.isArray(docs) || docs.length <= 1) return docs || [];
      // History API and SQS describe the same transition with slightly different
      // source timestamps. Pair only these two sources, once per observation.
      // Keep the API's timestamp, same-source repeats, and any intervening reversal.
      const suppressed = new Set();
      const statusBuckets = new Map();
      for (const row of docs) {
        if (!row.statusHistoryEvent) continue;
        const src = String(row.source || "").toUpperCase();
        if (!["AMAZON_API", "AMAZON_SQS"].includes(src)) continue;
        const key = JSON.stringify([String(row.configId), String(row.profileId), String(row.changeLevel), row.type || "SP", normalizeChangeType(row.changeType)]);
        const bucket = statusBuckets.get(key) || [];
        bucket.push(row); statusBuckets.set(key, bucket);
      }
      for (const bucket of statusBuckets.values()) {
        const streams = bucket.filter(row => row.source === "AMAZON_SQS");
        const sameTransition = (a, b) => normalizeVal(a.oldValue) === normalizeVal(b.oldValue) && normalizeVal(a.newValue) === normalizeVal(b.newValue);
        const time = row => +new Date(row.createdAt);
        for (const api of bucket.filter(row => row.source === "AMAZON_API").sort((a, b) => time(a) - time(b))) {
          const stream = streams.filter(row => !suppressed.has(row) && sameTransition(api, row)
            && Number.isFinite(time(api)) && Number.isFinite(time(row)) && Math.abs(time(api) - time(row)) <= 5000
            && !bucket.some(other => other !== api && other !== row && !sameTransition(api, other)
              && time(other) >= Math.min(time(api), time(row)) && time(other) <= Math.max(time(api), time(row))))
            .sort((a, b) => Math.abs(time(api) - time(a)) - Math.abs(time(api) - time(b)))[0];
          if (stream) suppressed.add(stream);
        }
      }
      const deduped = [];
      const candidateIndices = new Map();
      const candidateSources = new Map();
      const transitionBuckets = new Map();
      for (const row of docs) {
        const key = JSON.stringify([String(row.changeLevel || row.campaignId || ""), normalizeChangeType(row.changeType)]);
        const bucket = transitionBuckets.get(key) || [];
        bucket.push(row);
        transitionBuckets.set(key, bucket);
      }
      for (const bucket of transitionBuckets.values()) bucket.sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
      for (const doc of docs) {
        if (suppressed.has(doc)) continue;
        const cId = String(doc.changeLevel || doc.campaignId || "");
        const tId = doc.targetId ? String(doc.targetId).replace(/^[TK]-/, "").trim() : "";
        const target = doc.targeting ? String(doc.targeting).toLowerCase().trim() : "";
        const cType = normalizeChangeType(doc.changeType);
        const oldV = normalizeVal(doc.oldValue);
        const newV = normalizeVal(doc.newValue);

        const changeKey = JSON.stringify([cId, cType, oldV, newV]);
        const candidates = candidateIndices.get(changeKey) || [];
        const existingIdx = candidates.find((index) => {
          const ex = deduped[index];
          const exCId = String(ex.changeLevel || ex.campaignId || "");
          const exTId = ex.targetId ? String(ex.targetId).replace(/^[TK]-/, "").trim() : "";
          const exTarget = ex.targeting ? String(ex.targeting).toLowerCase().trim() : "";
          const exCType = normalizeChangeType(ex.changeType);
          const exOldV = normalizeVal(ex.oldValue);
          const exNewV = normalizeVal(ex.newValue);

          const sameCamp = exCId === cId;
          const sameTarget =
            tId && exTId ? tId === exTId :
              (target && exTarget && target === exTarget) ||
              (!target && !exTarget && !tId && !exTId);
          const sameAdGroup = !doc.adGroupId || !ex.adGroupId || String(doc.adGroupId) === String(ex.adGroupId);
          const sameAdType = !doc.type || !ex.type || String(doc.type).toUpperCase() === String(ex.type).toUpperCase();
          const sameType = exCType === cType && (cType !== "placement" ||
            placementKey(doc.placement || doc.changeType) === placementKey(ex.placement || ex.changeType));
          if ((doc.statusHistoryEvent || ex.statusHistoryEvent) && +new Date(doc.createdAt) !== +new Date(ex.createdAt)) return false;
          const sameChange = exOldV === oldV && exNewV === newV;

          if (!sameCamp || !sameTarget || !sameAdGroup || !sameAdType || !sameType || !sameChange) return false;

          const t1 = new Date(ex.createdAt || 0).getTime();
          const t2 = new Date(doc.createdAt || 0).getTime();
          if (!isNaN(t1) && !isNaN(t2)) {
            // Stream echoes can arrive seconds after their authoritative audit.
            // Separate observations are never inferred to be duplicates by value alone.
            if (Math.abs(t1 - t2) > 60 * 1000) return false;
            if (candidateSources.get(index).has(computeTriggerSource(doc))
              && (!ex._id || !doc._id || String(ex._id) !== String(doc._id))) return false;
            const bucket = transitionBuckets.get(JSON.stringify([cId, cType]));
            const from = Math.min(t1, t2);
            const to = Math.max(t1, t2);
            let left = 0;
            let right = bucket.length;
            while (left < right) {
              const mid = Math.floor((left + right) / 2);
              if (+new Date(bucket[mid].createdAt) <= from) left = mid + 1;
              else right = mid;
            }
            for (let i = left; i < bucket.length && +new Date(bucket[i].createdAt) < to; i++) {
              const other = bucket[i];
              const otherTId = other.targetId ? String(other.targetId).replace(/^[TK]-/, "").trim() : "";
              const otherTarget = other.targeting ? String(other.targeting).toLowerCase().trim() : "";
              const sameEntity = tId && otherTId ? tId === otherTId :
                (target && otherTarget && target === otherTarget) || (!target && !otherTarget && !tId && !otherTId);
              if (sameEntity && (!doc.adGroupId || !other.adGroupId || String(doc.adGroupId) === String(other.adGroupId))
                && (!doc.type || !other.type || String(doc.type).toUpperCase() === String(other.type).toUpperCase())
                && (cType !== "placement" || placementKey(doc.placement || doc.changeType) === placementKey(other.placement || other.changeType))
                && (normalizeVal(other.oldValue) !== oldV || normalizeVal(other.newValue) !== newV)) return false;
            }
            return true;
          }
          return false;
        }) ?? -1;

        if (existingIdx >= 0) {
          candidateSources.get(existingIdx).add(computeTriggerSource(doc));
          if (getSourcePriority(doc) > getSourcePriority(deduped[existingIdx])) {
            deduped[existingIdx] = doc;
          }
        } else {
          candidates.push(deduped.length);
          candidateIndices.set(changeKey, candidates);
          candidateSources.set(deduped.length, new Set([computeTriggerSource(doc)]));
          deduped.push(doc);
        }
      }
      return deduped;
    };

    // Scope and source use the same classifier as the response labels, making
    // the three scope sets disjoint even for legacy rows without a source tag.
    const requestedScopes = (Array.isArray(historyScope) ? historyScope : [historyScope])
      .filter(Boolean).map(value => String(value).trim().toLowerCase()).map(value => value === "rule" ? "other" : value);
    const selectedScopes = requestedScopes.filter(value => ["recommendation", "dayparting", "other"].includes(value));
    const requestedSources = (Array.isArray(source) ? source : [source]).filter(Boolean)
      .map(value => String(value).trim().toLowerCase()).map(value => value === "amazon sqs" ? "amazon api" : value);
    const selectedSources = requestedSources.filter(value => ["recommendation", "dayparting", "amazon api", "rule", "manual"].includes(value));
    const matchesHistoryDisplayFilters = row => {
      const label = computeTriggerSource(row).toLowerCase();
      const scope = label === "recommendation" || label === "dayparting" ? label : "other";
      return (requestedScopes.includes("all") || !selectedScopes.length || selectedScopes.includes(scope))
        && (requestedSources.includes("all") || !selectedSources.length || selectedSources.includes(label));
    };
    if (filter.changeLevel) historyIdentityFilter.changeLevel = filter.changeLevel;
    if (filter.targeting) historyIdentityFilter.targeting = filter.targeting;

    const sortHistoryRows = (rows) => rows.sort((a, b) => {
      const value = (row) => sortField.split(".").reduce((obj, key) => obj?.[key], row);
      const av = value(a), bv = value(b);
      const result = av == null ? (bv == null ? 0 : -1) : bv == null ? 1 : av < bv ? -1 : av > bv ? 1 : 0;
      return sortOrder * (result || String(a._id).localeCompare(String(b._id)));
    });

    {
      // Canonicalize the complete result before count/sort/pagination on both
      // the profile History page and campaign-specific history.
      const identityQuery = { ...historyIdentityFilter };
      if (!isScopedQuery && filter.createdAt) identityQuery.createdAt = {
        $gte: new Date(+filter.createdAt.$gte - 86400000),
        $lte: new Date(+filter.createdAt.$lte + 86400000),
      };
      const rawDocs = await campaignChangeHistorySchema.find(identityQuery).sort({ createdAt: -1 }).lean();

      let streamTargetingDocs = [];
      if (targeting || req.body?.targetId) {
        try {
          const reqTargetId = req.body?.targetId;
          const escapeRegex = (s) => s.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
          const streamFilter = {
            configId,
            ...(numericProfileId ? { profileId: numericProfileId } : {}),
            ...(campaignId ? { campaignId: { $in: [String(campaignId), Number(campaignId)].filter((x) => !isNaN(x) || x) } } : {}),
            ...(reqTargetId ? { targetId: { $in: [String(reqTargetId), String(reqTargetId).replace(/^[TK]-/, "")] } } : {}),
            ...(targeting ? { targeting: { $regex: new RegExp(`^${escapeRegex(`${targeting}`.trim())}$`, "i") } } : {}),
          };
          const rawStream = await targetingHistorySchema
            .find(streamFilter)
            .sort({ last_updated_date_time: -1, createdAt: -1 })
            .lean();
          // Merge identity-matched events first; filter only their canonical rows.
          streamTargetingDocs = (rawStream || []).map((sd) => ({
            _id: sd._id,
            configId: sd.configId,
            profileId: sd.profileId,
            // Match the numeric campaign-change schema before applying its filters.
            changeLevel: Number(sd.campaignId),
            adGroupId: sd.adGroupId,
            targetId: sd.targetId,
            targeting: sd.targeting,
            matchType: sd.match_type || sd.matchType || (isAutoTargeting ? "Auto" : ""),
            changeType: "Update Targeting Bid",
            oldValue: sd.oldBid !== null && sd.oldBid !== undefined ? String(sd.oldBid) : "—",
            newValue: String(sd.bid ?? 0),
            updatedFrom: "Amazon Stream",
            source: sd.source || "AMAZON_SQS",
            createdAt: new Date(sd.last_updated_date_time || sd.creation_date_time || sd.createdAt),
            type: adType || "SP",
          })).filter(sift(historyIdentityFilter));
        } catch (stErr) {
          // ignore
        }
      }

      let allRawDocs = [...(rawDocs || []), ...streamTargetingDocs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      // Align legacy hourly-rule sources before choosing the authoritative row.
      allRawDocs = allRawDocs.map(row => computeTriggerSource(row) === "Dayparting" ? { ...row, source: "DAYPARTING" } : row);
      const canonicalDocs = deduplicateHistoryDocs(allRawDocs);
      const dedupedDocs = sortHistoryRows(canonicalDocs.filter(sift(filter)).filter(matchesHistoryDisplayFilters));

      totalRecords = dedupedDocs.length;
      const effectiveDocs = isSortOnJoinedField ? dedupedDocs : dedupedDocs.slice(skipCount, skipCount + limitCount);

      const uniqueCampaignKeys = [];
      const uniqueAdGroupKeys = [];
      const uniqueUserIds = [];

      for (const d of effectiveDocs) {
        if (d.changeLevel != null && d.changeLevel !== "") {
          const num = Number(d.changeLevel);
          if (!isNaN(num)) {
            uniqueCampaignKeys.push(num);
            uniqueCampaignKeys.push(String(num));
          } else {
            uniqueCampaignKeys.push(d.changeLevel);
          }
        }
        if (d.adGroupId != null && d.adGroupId !== "") {
          const num = Number(d.adGroupId);
          if (!isNaN(num)) {
            uniqueAdGroupKeys.push(num);
            uniqueAdGroupKeys.push(String(num));
          } else {
            uniqueAdGroupKeys.push(d.adGroupId);
          }
        }
        if (d.userId) {
          uniqueUserIds.push(d.userId);
        }
      }

      // Collect targetings and targetIds where matchType is missing
      const uniqueTargetTexts = [];
      const uniqueTargetIds = [];
      for (const d of effectiveDocs) {
        if (d.targeting && !d.matchType) {
          uniqueTargetTexts.push(d.targeting);
          if (d.targetId) uniqueTargetIds.push(d.targetId);
        }
      }

      const cleanCampaignKeys = [...new Set(uniqueCampaignKeys)];
      const cleanAdGroupKeys = [...new Set(uniqueAdGroupKeys)];
      const cleanUserIds = [...new Set(uniqueUserIds)];
      const cleanTargetTexts = [...new Set(uniqueTargetTexts)];
      const cleanTargetIds = [...new Set(uniqueTargetIds)];

      const campaignCollection = AD_TYPE_COLLECTIONS?.[adType]?.["campaign"] || "campaigns";
      const adGroupCollection = AD_TYPE_COLLECTIONS?.[adType]?.["adGroup"] || "ad_groups";
      const targetingCollection = AD_TYPE_COLLECTIONS?.[adType]?.["targeting"] || "targetings";
      const queryProfileId = !isNaN(numericProfileId) ? numericProfileId : profileId;

      const targetOrClauses = [];
      if (cleanTargetIds.length) targetOrClauses.push({ targetId: { $in: cleanTargetIds } });
      if (cleanTargetTexts.length) targetOrClauses.push({ targeting: { $in: cleanTargetTexts } });

      const targetFilter = {
        configId,
        profileId: queryProfileId,
        ...(cleanCampaignKeys.length ? { campaignId: { $in: cleanCampaignKeys } } : {}),
        $or: targetOrClauses,
      };

      const [campaignDocs, adGroupDocs, userDocs, targetDocs] = await Promise.all([
        cleanCampaignKeys.length
          ? mongoose.connection
            .collection(campaignCollection)
            .find({
              configId,
              profileId: queryProfileId,
              campaignId: { $in: cleanCampaignKeys },
            })
            .project({ campaignId: 1, name: 1, status: 1, type: 1, reportDate: 1, createdAt: 1 })
            .sort({ reportDate: -1, createdAt: -1 })
            .limit(cleanCampaignKeys.length * 5)
            .toArray()
          : [],
        cleanAdGroupKeys.length
          ? mongoose.connection
            .collection(adGroupCollection)
            .find({
              configId,
              profileId: queryProfileId,
              adGroupId: { $in: cleanAdGroupKeys },
            })
            .project({ adGroupId: 1, name: 1, reportDate: 1, createdAt: 1 })
            .sort({ reportDate: -1, createdAt: -1 })
            .limit(cleanAdGroupKeys.length * 5)
            .toArray()
          : [],
        cleanUserIds.length
          ? mongoose.connection
            .collection("users")
            .find({ _id: { $in: cleanUserIds } })
            .project({ email: 1 })
            .toArray()
          : [],
        targetOrClauses.length
          ? mongoose.connection
            .collection(targetingCollection)
            .find(targetFilter)
            .project({ targetId: 1, targeting: 1, matchType: 1, keywordType: 1, adGroupId: 1, campaignId: 1 })
            .limit((cleanTargetIds.length + cleanTargetTexts.length) * 5)
            .toArray()
          : [],
      ]);

      const campMap = new Map();
      for (const c of campaignDocs) {
        if (!campMap.has(c.campaignId)) campMap.set(c.campaignId, c);
        if (!campMap.has(String(c.campaignId))) campMap.set(String(c.campaignId), c);
        const n = Number(c.campaignId);
        if (!isNaN(n) && !campMap.has(n)) campMap.set(n, c);
      }

      const agMap = new Map();
      const campAdGroupsMap = new Map();
      for (const a of adGroupDocs) {
        if (!agMap.has(a.adGroupId)) agMap.set(a.adGroupId, a);
        if (!agMap.has(String(a.adGroupId))) agMap.set(String(a.adGroupId), a);
        const n = Number(a.adGroupId);
        if (!isNaN(n) && !agMap.has(n)) agMap.set(n, a);

        if (a.campaignId != null) {
          const cidStr = String(a.campaignId);
          if (!campAdGroupsMap.has(cidStr)) {
            campAdGroupsMap.set(cidStr, []);
          }
          const list = campAdGroupsMap.get(cidStr);
          if (!list.some((existing) => String(existing.adGroupId) === String(a.adGroupId))) {
            list.push(a);
          }
        }
      }

      const userMap = new Map();
      for (const u of userDocs) {
        userMap.set(String(u._id), u.email);
      }

      const targetMap = new Map();
      const targetAdGroupMap = new Map();
      for (const t of targetDocs) {
        const m = t.matchType || t.keywordType;
        if (m) {
          if (t.targetId && !targetMap.has(t.targetId)) targetMap.set(t.targetId, m);
          if (t.targeting && !targetMap.has(t.targeting)) targetMap.set(t.targeting, m);
        }
        if (t.adGroupId) {
          if (t.targetId && !targetAdGroupMap.has(String(t.targetId))) targetAdGroupMap.set(String(t.targetId), t.adGroupId);
          if (t.targeting) {
            const key = `${t.campaignId}_${t.targeting}`;
            if (!targetAdGroupMap.has(key)) targetAdGroupMap.set(key, t.adGroupId);
            if (!targetAdGroupMap.has(t.targeting)) targetAdGroupMap.set(t.targeting, t.adGroupId);
          }
        }
      }

      // Check fallback targeting collections if some targets were not found
      const stillMissingTexts = cleanTargetTexts.filter((txt) => !targetMap.has(txt) || !targetAdGroupMap.has(txt));
      if (stillMissingTexts.length > 0) {
        try {
          const fallbackCols = ["sbtargetings", "sdtargetings", "targetings"].filter(
            (c) => c !== targetingCollection
          );
          for (const col of fallbackCols) {
            const fbDocs = await mongoose.connection
              .collection(col)
              .find({
                configId,
                profileId: queryProfileId,
                ...(cleanCampaignKeys.length ? { campaignId: { $in: cleanCampaignKeys } } : {}),
                targeting: { $in: stillMissingTexts },
              })
              .project({ targetId: 1, targeting: 1, matchType: 1, keywordType: 1, adGroupId: 1, campaignId: 1 })
              .limit(stillMissingTexts.length * 5)
              .toArray();
            for (const fb of fbDocs) {
              const m = fb.matchType || fb.keywordType;
              if (m && fb.targeting && !targetMap.has(fb.targeting)) {
                targetMap.set(fb.targeting, m);
              }
              if (fb.adGroupId) {
                if (fb.targetId && !targetAdGroupMap.has(String(fb.targetId))) targetAdGroupMap.set(String(fb.targetId), fb.adGroupId);
                if (fb.targeting) {
                  const key = `${fb.campaignId}_${fb.targeting}`;
                  if (!targetAdGroupMap.has(key)) targetAdGroupMap.set(key, fb.adGroupId);
                  if (!targetAdGroupMap.has(fb.targeting)) targetAdGroupMap.set(fb.targeting, fb.adGroupId);
                }
              }
            }
          }
        } catch (e) {
          // silently continue
        }
      }

      data = effectiveDocs.map((row) => {
        const camp = campMap.get(row.changeLevel) || (!isNaN(Number(row.changeLevel)) ? campMap.get(Number(row.changeLevel)) : null) || null;
        const ag = row.adGroupId ? (agMap.get(row.adGroupId) || (!isNaN(Number(row.adGroupId)) ? agMap.get(Number(row.adGroupId)) : null) || null) : null;
        const updatedEmail = row.userId ? userMap.get(String(row.userId)) || null : null;
        const resolvedMatchType = row.matchType || (row.targetId && targetMap.get(row.targetId)) || (row.targeting && targetMap.get(row.targeting)) || null;

        return {
          ...row,
          matchType: resolvedMatchType,
          campaignDetails: camp,
          adGroupDetails: ag ? { name: ag.name, adGroupId: ag.adGroupId } : null,
          triggerSource: computeTriggerSource(row),
          updatedBy: updatedEmail,
        };
      });
      if (isSortOnJoinedField) data = sortHistoryRows(data).slice(skipCount, skipCount + limitCount);
    }

    // Calculate Old ACOS and Current ACOS for data items
    let normalizedDailyStats = [];
    try {
      const queryProfileId = !isNaN(numericProfileId) ? numericProfileId : profileId;
      const lookbackNum = Number(acosLookbackDays) > 0 ? Number(acosLookbackDays) : 7;
      const currLookbackNum = Number(currentAcosLookbackDays) > 0 ? Number(currentAcosLookbackDays) : 7;
      const todayStr = moment().tz(timezone).format("YYYY-MM-DD");

      let currStartDate = currentAcosFromDate
        ? moment(currentAcosFromDate).format("YYYY-MM-DD")
        : fromDate
          ? moment(fromDate).format("YYYY-MM-DD")
          : moment(todayStr).subtract(currLookbackNum, "days").format("YYYY-MM-DD");
      let currEndDate = currentAcosToDate
        ? moment(currentAcosToDate).format("YYYY-MM-DD")
        : toDate
          ? moment(toDate).format("YYYY-MM-DD")
          : todayStr;

      if (moment(currStartDate).isAfter(moment(currEndDate))) {
        const tmp = currStartDate;
        currStartDate = currEndDate;
        currEndDate = tmp;
      }

      let targetModel = targetingSchema;
      let campModel = campaignsSchema;
      if (adType === "SB") {
        targetModel = sbTargetingSchema;
        campModel = sbCampaignsSchema;
      } else if (adType === "SD") {
        targetModel = sdTargetingSchema;
        campModel = sdCampaignsSchema;
      }

      const targetQueryIds = [];
      const targetQueryTexts = [];
      const campaignQueryIds = [];

      if (targeting) targetQueryTexts.push(String(targeting).trim());
      if (campaignId) campaignQueryIds.push(campaignId, Number(campaignId), String(campaignId));

      for (const row of (data || [])) {
        if (row.targetId) targetQueryIds.push(String(row.targetId).replace(/^[TK]-/, ""));
        if (row.targeting) targetQueryTexts.push(String(row.targeting).trim());
        const rowCampId = row.changeLevel || row.campaignId || row.campaignDetails?.campaignId;
        if (rowCampId) campaignQueryIds.push(rowCampId, Number(rowCampId), String(rowCampId));
      }

      const uniqueTargetIds = [...new Set(targetQueryIds.filter(Boolean))];
      const uniqueTargetTexts = [...new Set(targetQueryTexts.filter(Boolean))];
      const uniqueCampaignIds = [...new Set(campaignQueryIds.filter((x) => x !== undefined && x !== null && x !== "" && !isNaN(Number(x))))];

      let targetDailyStats = [];
      if (uniqueTargetIds.length > 0 || uniqueTargetTexts.length > 0) {
        const orClauses = [];
        if (uniqueTargetIds.length) {
          orClauses.push({ targetId: { $in: uniqueTargetIds } });
          orClauses.push({ targetId: { $in: uniqueTargetIds.map((id) => `T-${id}`) } });
          orClauses.push({ targetId: { $in: uniqueTargetIds.map((id) => `K-${id}`) } });
        }
        if (uniqueTargetTexts.length) {
          orClauses.push({ targeting: { $in: uniqueTargetTexts } });
        }

        targetDailyStats = await targetModel.find({
          configId,
          profileId: queryProfileId,
          ...(uniqueCampaignIds.length ? { campaignId: { $in: uniqueCampaignIds } } : {}),
          $or: orClauses,
        }, { reportDate: 1, spend: 1, sales: 1, targetId: 1, targeting: 1, matchType: 1, campaignId: 1, ...(compareBids ? { adGroupId: 1 } : {}) }).lean();
      }

      let campaignDailyStats = [];
      if (uniqueCampaignIds.length > 0) {
        campaignDailyStats = await campModel.find({
          configId,
          profileId: queryProfileId,
          campaignId: { $in: uniqueCampaignIds },
        }, { reportDate: 1, spend: 1, sales: 1, campaignId: 1 }).lean();
      }

      const dailyStatsMap = new Map();
      for (const stat of (targetDailyStats || [])) {
        if (!stat?.reportDate) continue;
        const key = `target_${stat.campaignId || ""}_${stat.targetId || stat.targeting || ""}_${stat.matchType || ""}_${stat.reportDate}`;
        const prev = dailyStatsMap.get(key);
        const spendVal = Number(stat.spend) || 0;
        const salesVal = Number(stat.sales) || 0;
        if (!prev) {
          dailyStatsMap.set(key, {
            reportDate: stat.reportDate,
            spend: spendVal,
            sales: salesVal,
            targetId: stat.targetId,
            targeting: stat.targeting,
            matchType: stat.matchType,
            campaignId: stat.campaignId,
            statType: "target",
          });
        } else {
          prev.spend = Math.max(prev.spend, spendVal);
          prev.sales = Math.max(prev.sales, salesVal);
        }
      }

      for (const stat of (campaignDailyStats || [])) {
        if (!stat?.reportDate) continue;
        const key = `camp_${stat.campaignId || ""}_${stat.reportDate}`;
        const prev = dailyStatsMap.get(key);
        const spendVal = Number(stat.spend) || 0;
        const salesVal = Number(stat.sales) || 0;
        if (!prev) {
          dailyStatsMap.set(key, {
            reportDate: stat.reportDate,
            spend: spendVal,
            sales: salesVal,
            campaignId: stat.campaignId,
            statType: "campaign",
          });
        } else {
          prev.spend = Math.max(prev.spend, spendVal);
          prev.sales = Math.max(prev.sales, salesVal);
        }
      }

      normalizedDailyStats = Array.from(dailyStatsMap.values());

      for (const item of (data || [])) {
        const changeDateStr = item.createdAt
          ? moment(item.createdAt).tz(timezone).format("YYYY-MM-DD")
          : todayStr;
        let oldEndDate = changeDateStr;
        let oldStartDate = moment(changeDateStr).subtract(lookbackNum, "days").format("YYYY-MM-DD");

        if (moment(oldStartDate).isAfter(moment(oldEndDate))) {
          const temp = oldStartDate;
          oldStartDate = oldEndDate;
          oldEndDate = temp;
        }

        const itemTargetText = item.targeting ? String(item.targeting).trim().toLowerCase() : "";
        const itemTargetId = item.targetId ? String(item.targetId).replace(/^[TK]-/, "") : "";
        const itemCampaignId = String(item.changeLevel || item.campaignId || item.campaignDetails?.campaignId || "");
        const itemMatchNorm = item.matchType
          ? String(item.matchType).trim().toUpperCase().replace(/^TARGETING_EXPRESSION_/, "")
          : "";

        let oldSpend = 0;
        let oldSales = 0;
        let currSpend = 0;
        let currSales = 0;

        for (const stat of normalizedDailyStats) {
          if (!stat.reportDate) continue;

          let isMatch = false;
          if (itemTargetText || itemTargetId) {
            if (stat.statType === "target" || stat.targetId || stat.targeting) {
              const campMatches = !itemCampaignId || !stat.campaignId || String(stat.campaignId) === itemCampaignId;
              if (campMatches) {
                const statText = stat.targeting ? String(stat.targeting).trim().toLowerCase() : "";
                const statId = stat.targetId ? String(stat.targetId).replace(/^[TK]-/, "") : "";
                if (itemTargetId && statId && statId === itemTargetId) {
                  isMatch = true;
                } else if (itemTargetText && statText === itemTargetText) {
                  const statMatchNorm = stat.matchType
                    ? String(stat.matchType).trim().toUpperCase().replace(/^TARGETING_EXPRESSION_/, "")
                    : "";
                  if (!itemMatchNorm || !statMatchNorm || itemMatchNorm === statMatchNorm) {
                    isMatch = true;
                  }
                }
              }
            }
          } else if (stat.statType === "campaign" || (!stat.targetId && !stat.targeting)) {
            if (itemCampaignId && stat.campaignId && String(stat.campaignId) === itemCampaignId) {
              isMatch = true;
            }
          }

          if (!isMatch) continue;

          if (stat.reportDate >= oldStartDate && stat.reportDate <= oldEndDate) {
            oldSpend += Number(stat.spend) || 0;
            oldSales += Number(stat.sales) || 0;
          }
          if (stat.reportDate >= currStartDate && stat.reportDate <= currEndDate) {
            currSpend += Number(stat.spend) || 0;
            currSales += Number(stat.sales) || 0;
          }
        }

        const calculatedOldAcos = oldSales > 0 ? Number(((oldSpend / oldSales) * 100).toFixed(2)) : 0;
        const calculatedCurrAcos = currSales > 0 ? Number(((currSpend / currSales) * 100).toFixed(2)) : 0;

        item.oldAcos = calculatedOldAcos;
        item.spend = Number(oldSpend.toFixed(2));
        item.sales = Number(oldSales.toFixed(2));
        item.dateRange = { startDate: oldStartDate, endDate: oldEndDate };

        item.currentAcos = calculatedCurrAcos;
        item.currentSpend = Number(currSpend.toFixed(2));
        item.currentSales = Number(currSales.toFixed(2));
        item.currentDateRange = { startDate: currStartDate, endDate: currEndDate };
      }

      if (compareBids) {
        const bidRows = data.filter(describeBid);
        const bidCampaignIds = [...new Set(bidRows.map(row => Number(row.changeLevel)).filter(Number.isFinite))];
        const latestBidDate = new Date(bidRows.reduce((latest, row) => Math.max(latest, +new Date(row.createdAt)), 0));
        const targetIds = [...new Set(bidRows.filter(row => bidKind(row) === "target" && row.targetId).flatMap(row => {
          const id = String(row.targetId).replace(/^[TK]-/i, "");
          return [id, `K-${id}`, `T-${id}`, String(row.targetId)];
        }))];
        const placementRows = bidRows.filter(row => bidKind(row) === "placement");
        const adGroupIds = [...new Set(bidRows.filter(row => bidKind(row) === "adGroup").map(row => row.adGroupId))];
        const reportScope = { configId, profileId: queryProfileId, reportDate: { $lt: moment(latestBidDate).tz(timezone).format("YYYY-MM-DD") } };
        const adModels = AD_TYPE_COLLECTIONS[`${adType}Model`] || AD_TYPE_COLLECTIONS.SPModel;
        const [storedBids, streamedBids, placementReports, adGroupReports] = await Promise.all([
          bidCampaignIds.length ? campaignChangeHistorySchema.find({
            ...bidHistoryScope,
            changeLevel: { $in: bidCampaignIds },
            changeType: /bid|adjust|placement|top of search|rest of search|product pages?/i,
            createdAt: { $lte: latestBidDate },
          }).sort({ createdAt: -1 }).lean() : [],
          targetIds.length ? targetingHistorySchema.find({
            configId, profileId: queryProfileId,
            campaignId: { $in: bidCampaignIds.map(String) },
            targetId: { $in: targetIds },
          }).sort({ last_updated_date_time: -1 }).lean() : [],
          placementRows.length ? adModels.placementSchema.find({
            ...reportScope, campaignId: { $in: placementRows.map(row => row.changeLevel) },
          }, { campaignId: 1, placement: 1, reportDate: 1, spend: 1, sales: 1 }).lean() : [],
          adGroupIds.length ? adModels.adGroupSchema.find({
            ...reportScope, adGroupId: { $in: adGroupIds },
          }, { campaignId: 1, adGroupId: 1, reportDate: 1, spend: 1, sales: 1 }).lean() : [],
        ]);
        const streamEvents = streamedBids.map(row => ({
          ...row,
          changeLevel: row.campaignId,
          changeType: "Update Targeting Bid",
          oldValue: row.oldBid,
          newValue: row.bid,
          matchType: row.match_type || row.matchType,
          createdAt: new Date(row.last_updated_date_time || row.creation_date_time || row.createdAt),
          source: row.source || "AMAZON_SQS",
        }));
        const timeline = deduplicateHistoryDocs([...storedBids, ...streamEvents, ...bidRows]
          .filter(describeBid)
          .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)));
        applyBidHistoryAcos(data, timeline, { target: targetDailyStats, placement: placementReports, adGroup: adGroupReports }, timezone);
      }
    } catch (acosErr) {
      if (compareBids) throw acosErr;
      console.error("Error calculating ACOS in getHistory:", acosErr?.message || acosErr);
    }

    return res.status(200).send({
      isSuccess: true,
      currentPageNo: page,
      totalRecords: totalRecords || 0,
      totalPages: Math.ceil((totalRecords || 0) / limitCount),
      data: data || [],
      dailyStats: normalizedDailyStats,
      timezone,
    });
  } catch (error) {
    write_logs({ message: `[getHistory Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    console.error("getHistory error:", error);
    return res.status(500).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.getLatestCampaignHistory = async (req, res) => {
  const isMock = Boolean(req.user?.isMockUser || req.isMockTestingUser || String(req.body?.profileId) === "99999901");
  if (isMock) return mockTestingDataService.getLatestCampaignHistory(req, res);
  const configId = req?.config?.configId;
  const { profileId, campaignIds, historyScope } = req.body;

  try {
    if (!profileId || !Array.isArray(campaignIds) || !campaignIds.length) {
      return res.status(200).send({ isSuccess: true, data: {} });
    }

    const numericProfileId = Number(profileId) || profileId;
    const allCampaignIds = campaignIds.flatMap((id) => [
      id,
      String(id),
      ...(isNaN(Number(id)) ? [] : [Number(id)]),
    ]);

    // Check Redis cache for instant sub-10ms response
    const sortedCids = [...new Set(campaignIds.map(String))].sort().join("_");
    const scopeStr = historyScope ? (Array.isArray(historyScope) ? historyScope.slice().sort().join(",") : String(historyScope)) : "all";
    const cacheKey = `latest_camp_history:${configId || "all"}_${numericProfileId}_${sortedCids}_${scopeStr}`;
    try {
      const cachedData = await getCacheWithLog(cacheKey);
      if (cachedData) {
        return res.status(200).send({ isSuccess: true, data: JSON.parse(cachedData) });
      }
    } catch (cacheErr) {
      // ignore
    }

    const configIdObj = configId && mongoose.Types.ObjectId.isValid(configId) ? new mongoose.Types.ObjectId(configId) : null;
    const baseMatch = {
      ...(configIdObj ? { configId: { $in: [configId, configIdObj] } } : (configId ? { configId } : {})),
      profileId: numericProfileId,
      changeLevel: { $in: allCampaignIds },
    };

    if (historyScope) {
      const rawScopes = Array.isArray(historyScope) ? historyScope : [historyScope];
      const scopes = rawScopes.map((s) => String(s).toLowerCase().trim()).filter(Boolean);
      const isAll = scopes.includes("all") || (scopes.includes("dayparting") && scopes.includes("recommendation") && (scopes.includes("other") || scopes.includes("rule")));

      if (!isAll && scopes.length > 0) {
        const combinedScopeOr = [];

        if (scopes.includes("dayparting")) {
          combinedScopeOr.push(
            { source: { $regex: /^dayparting$/i } },
            { changeType: { $regex: /dayparting/i } }
          );
        }

        if (scopes.includes("recommendation")) {
          combinedScopeOr.push(
            { source: { $regex: /^recommendation$/i } },
            {
              changeType: {
                $regex: /^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
              },
            }
          );
        }

        if (scopes.includes("other") || scopes.includes("rule")) {
          combinedScopeOr.push({
            source: { $not: /^(dayparting|recommendation)$/i },
            changeType: {
              $not: /dayparting|^Update (Targeting Bid|Target Bid|Camapign Budget|Campaign Budget|Placement Bid|Product Pages Placement Bid|Rest of Search Placement Bid|Top of Search Placement Bid|Targeting Status|Target Status|Camapign Status|Campaign Status)$|^Add (Target|Negative Target)$/i,
            },
          });
        }

        if (combinedScopeOr.length > 0) {
          baseMatch.$or = combinedScopeOr;
        }
      }
    }

    // 1. Campaign-level records ONLY (Budget, Status, State changes - strictly excluding Targeting and Placement changes)
    const campaignMatch = {
      $and: [
        baseMatch,
        { updatedFrom: { $in: ["Campaign", "Amazon Ads History API"] } },
        {
          $or: [
            { updatedFrom: "Campaign" },
            { changeType: { $regex: /budget|campaign.*status|camapign status|^update state/i } },
          ],
        },
        { targeting: { $in: [null, ""] } },
        { changeType: { $not: /placement|top of search|product page|rest of search/i } },
      ],
    };

    // 2. Placement-level records (Top of Search, Product Pages, Rest of Search)
    const placementMatch = {
      $and: [
        baseMatch,
        { updatedFrom: "Placement" },
      ],
    };

    // 3. Targeting & Search Term records (grouped by Campaign + Targeting + MatchType)
    const targetingMatch = {
      $and: [
        baseMatch,
        { targeting: { $exists: true, $ne: null, $ne: "" } },
      ],
    };

    // Execute all 4 queries concurrently in parallel
    const [results, placementResults, targetingResults, streamTargetingResults] = await Promise.all([
      campaignChangeHistorySchema.aggregate([
        { $match: campaignMatch },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: { $toString: "$changeLevel" },
            latestCreatedAt: { $first: "$createdAt" },
            changeType: { $first: "$changeType" },
            updatedFrom: { $first: "$updatedFrom" },
            targeting: { $first: "$targeting" },
            oldValue: { $first: "$oldValue" },
            newValue: { $first: "$newValue" },
          },
        },
      ]).catch(() => []),
      campaignChangeHistorySchema.aggregate([
        { $match: placementMatch },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: {
              cid: { $toString: "$changeLevel" },
              changeType: "$changeType",
            },
            latestCreatedAt: { $first: "$createdAt" },
            changeType: { $first: "$changeType" },
            updatedFrom: { $first: "$updatedFrom" },
            oldValue: { $first: "$oldValue" },
            newValue: { $first: "$newValue" },
          },
        },
      ]).catch(() => []),
      campaignChangeHistorySchema.aggregate([
        { $match: targetingMatch },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: {
              cid: { $toString: "$changeLevel" },
              targeting: { $toLower: { $trim: { input: "$targeting" } } },
              targetId: { $ifNull: ["$targetId", ""] },
              matchType: {
                $cond: [
                  { $and: [{ $ne: ["$matchType", null] }, { $ne: ["$matchType", ""] }] },
                  { $toLower: { $trim: { input: "$matchType" } } },
                  null,
                ],
              },
            },
            latestCreatedAt: { $first: "$createdAt" },
            changeType: { $first: "$changeType" },
            updatedFrom: { $first: "$updatedFrom" },
            targeting: { $first: "$targeting" },
            matchType: { $first: "$matchType" },
            oldValue: { $first: "$oldValue" },
            newValue: { $first: "$newValue" },
          },
        },
      ]).catch(() => []),
      targetingHistorySchema.aggregate([
        {
          $match: {
            ...(numericProfileId ? { profileId: numericProfileId } : {}),
            campaignId: { $in: allCampaignIds.map(String) },
            targeting: { $exists: true, $ne: null, $ne: "" },
          },
        },
        { $sort: { last_updated_date_time: -1, createdAt: -1 } },
        {
          $group: {
            _id: {
              cid: { $toString: "$campaignId" },
              targeting: { $toLower: { $trim: { input: "$targeting" } } },
              targetId: { $ifNull: ["$targetId", ""] },
            },
            targetId: { $first: "$targetId" },
            latestCreatedAt: { $first: { $ifNull: ["$last_updated_date_time", "$createdAt"] } },
            bid: { $first: "$bid" },
            oldBid: { $first: "$oldBid" },
            source: { $first: "$source" },
          },
        },
      ]).catch(() => []),
    ]);

    const map = {};
    for (const r of (results || [])) {
      map[r._id] = {
        latestCreatedAt: r.latestCreatedAt,
        changeType: r.changeType,
        updatedFrom: r.updatedFrom,
        targeting: r.targeting,
        oldValue: r.oldValue,
        newValue: r.newValue,
      };
    }

    for (const r of (placementResults || [])) {
      const cid = r._id?.cid;
      const cType = String(r.changeType || "").toLowerCase();
      let normPlacement = null;
      if (cType.includes("top of search")) normPlacement = "top_of_search";
      else if (cType.includes("product page")) normPlacement = "product_pages";
      else if (cType.includes("rest of search")) normPlacement = "rest_of_search";

      const info = {
        latestCreatedAt: r.latestCreatedAt,
        changeType: r.changeType,
        updatedFrom: r.updatedFrom,
        oldValue: r.oldValue,
        newValue: r.newValue,
      };

      if (normPlacement) {
        const pKey = `${cid}_placement_${normPlacement}`;
        if (!map[pKey] || new Date(r.latestCreatedAt) > new Date(map[pKey].latestCreatedAt)) {
          map[pKey] = info;
        }
      }
      const genKey = `${cid}_placement`;
      if (!map[genKey] || new Date(r.latestCreatedAt) > new Date(map[genKey].latestCreatedAt)) {
        map[genKey] = info;
      }
    }

    for (const r of (targetingResults || [])) {
      if (r._id?.targeting) {
        const cid = r._id.cid;
        const normTarget = String(r._id.targeting).toLowerCase().trim();
        const rawMatch = r._id?.matchType;

        const info = {
          latestCreatedAt: r.latestCreatedAt,
          changeType: r.changeType,
          updatedFrom: r.updatedFrom,
          targeting: r.targeting,
          matchType: r.matchType,
          targetId: r._id.targetId,
          oldValue: r.oldValue,
          newValue: r.newValue,
        };

        if (rawMatch) {
          const normMatch = String(rawMatch)
            .toLowerCase()
            .replace(/^(keyword|automatic|targeting)\s*[-:]\s*/i, "")
            .trim();
          const matchKey = `${cid}_${normTarget}_${normMatch}`;
          if (!map[matchKey] || new Date(info.latestCreatedAt) > new Date(map[matchKey].latestCreatedAt)) {
            map[matchKey] = info;
          }
        }

        const generalKey = `${cid}_${normTarget}`;
        if (!map[generalKey] || new Date(info.latestCreatedAt) > new Date(map[generalKey].latestCreatedAt)) {
          map[generalKey] = info;
        }

        if (r._id.targetId) {
          const cleanTId = String(r._id.targetId).replace(/^[TK]-/, "").trim();
          if (cleanTId) {
            const idKey = `${cid}_id_${cleanTId}`;
            if (!map[idKey] || new Date(info.latestCreatedAt) > new Date(map[idKey].latestCreatedAt)) {
              map[idKey] = info;
            }
          }
        }
      }
    }

    for (const str of (streamTargetingResults || [])) {
      if (str._id?.targeting) {
        const cid = str._id.cid;
        const normTarget = String(str._id.targeting).toLowerCase().trim();
        const info = {
          latestCreatedAt: str.latestCreatedAt,
          changeType: "Update Targeting Bid",
          updatedFrom: "Amazon Stream",
          source: str.source || "Amazon Marketing Stream",
          targeting: str._id.targeting,
          targetId: str.targetId,
          oldValue: str.oldBid !== null && str.oldBid !== undefined ? str.oldBid : "—",
          newValue: str.bid,
        };
        const generalKey = `${cid}_${normTarget}`;
        if (!map[generalKey] || new Date(info.latestCreatedAt) > new Date(map[generalKey].latestCreatedAt)) {
          map[generalKey] = info;
        }
        if (str.targetId) {
          const cleanTId = String(str.targetId).replace(/^[TK]-/, "").trim();
          if (cleanTId) {
            const idKey = `${cid}_id_${cleanTId}`;
            if (!map[idKey] || new Date(info.latestCreatedAt) > new Date(map[idKey].latestCreatedAt)) {
              map[idKey] = info;
            }
          }
        }
      }
    }

    try {
      await setCacheWithLog(cacheKey, JSON.stringify(map), 600);
    } catch (setErr) {
      // ignore
    }

    return res.status(200).send({
      isSuccess: true,
      data: map,
    });
  } catch (error) {
    write_logs({
      message: `[getLatestCampaignHistory Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`,
      log_type: "error",
    });
    return res.status(500).send({
      isSuccess: false,
      message: "An internal server error occurred",
    });
  }
};


async function getFilteredCampaignIds(req) {
  const configId = req?.config?.configId;
  const { adTypeCampaignSchema } = req.models;
  const adType = req?.adType;

  try {
    let {
      fromDate,
      toDate,
      profileId,
      type,
      status,
      searchName,
      fieldName,
      fieldOperator,
      fieldValue,
      conditions,
      extraFieldOperator,
      customFilter,
      extraFieldValue,
      profitFilter,
      filteredCampaignIds,
      campaignId
    } = req.body;
    customFilter = sanitizeQueryObject(safeJSON(customFilter));

    if (!profileId) {
      return { success: false, message: "Profile id required." };
    }

    const effectiveFilteredCampaignIds = (filteredCampaignIds && filteredCampaignIds.length > 0)
      ? filteredCampaignIds
      : (campaignId ? (Array.isArray(campaignId) ? campaignId : [campaignId]) : []);

    const profile = await getProfile(configId, profileId);
    const timezone = profile.timezone;
    const reportDate = {
      $gte: fromDate || moment().tz(timezone).format("YYYY-MM-DD"),
    };

    // Get settings (same as getCampaigns)
    const cpSetting = await camapignSetting.findOne({ profileId, ...(configId && { configId }) }).lean();
    const healthScore = await healthScoreSettingSchema.find({ configId: configId, profileId: profileId }).lean();

    const performanceScore = await performanceScoreSettingSchema.find({ configId: configId, profileId: profileId }).lean();
    const healthScoreBranches = healthScore.map(hs => ({ case: addCampaignSettingPipelineQuery(hs.conditions, cpSetting), then: hs.scoreName }));
    const performanceScoreBranches = performanceScore.map(hs => ({ case: addCampaignSettingPipelineQuery(hs.conditions, cpSetting), then: hs.scoreName }));

    let effectiveStatusFilter = status;
    if (!effectiveStatusFilter && customFilter?.$or && Array.isArray(customFilter.$or)) {
      if (customFilter.$or.some(c => c.status === "OUT_OF_BUDGET" || c.status === "out_of_budget")) {
        effectiveStatusFilter = "OUT_OF_BUDGET";
      }
    }
    if (customFilter && customFilter.$or && Array.isArray(customFilter.$or)) {
      if (customFilter.$or.some(c => c.status === "OUT_OF_BUDGET" || c.status === "out_of_budget")) {
        delete customFilter.$or;
      }
    }
    if (customFilter?.status) {
      if (!effectiveStatusFilter) effectiveStatusFilter = customFilter.status?.$eq || customFilter.status;
      delete customFilter.status;
    }

    // Build match stage (EXACTLY same as getCampaigns)
    const matchStage = {
      $match: {
        configId,
        profileId,
        reportDate,
        ...(effectiveFilteredCampaignIds?.length > 0 && {
          campaignId: {
            $in: effectiveFilteredCampaignIds.flatMap(id => {
              const num = Number(id);
              return !isNaN(num) ? [num, String(id)] : [String(id)];
            })
          }
        }),
        ...(type && typeof type === "string" && { type }),
        ...(searchName && { name: { $regex: new RegExp(RegExp.escape(`${searchName}`?.trim()), "i") } })
      }
    };

    if (effectiveStatusFilter) {
      const statusRes = await resolveMatchingCampaignIdsByStatus({
        adTypeCampaignSchema,
        configId,
        profileId,
        timezone,
        effectiveStatusFilter,
      });

      if (statusRes) {
        const numericAndStringMatchingIds = statusRes.matchingCampaignIds;
        if (matchStage.$match.campaignId?.$in) {
          matchStage.$match.campaignId.$in = matchStage.$match.campaignId.$in.filter(id => numericAndStringMatchingIds.includes(id));
        } else {
          matchStage.$match.campaignId = { $in: numericAndStringMatchingIds };
        }
      }
    }

    // Build pipeline to get ONLY campaign IDs
    const pipeline = [
      matchStage,
      {
        $setWindowFields: {
          partitionBy: "$campaignId",
          sortBy: { reportDate: -1 },
          output: { status: { $first: "$status" } }
        }
      },
      {
        $match: {
          reportDate: { $lte: moment().tz(timezone || "UTC").format("YYYY-MM-DD") },
          ...((status && status !== "OUT_OF_BUDGET" && !effectiveStatusFilter) && { status })
        }
      },
      {
        $group: {
          _id: { campaignId: "$campaignId" },
          campaign: { $first: "$$ROOT" },
          spend: { $sum: "$spend" },
          sales: { $sum: "$sales" },
          impressions: { $sum: "$impressions" },
          clicks: { $sum: "$clicks" },
          orders: { $sum: "$orders" },
          timeInBudget: { $last: "$timeInBudget" },
          keywordBid: { $first: "$keywordBid" }
        },
      },
      {
        $project: {
          _id: 0,
          campaignId: "$_id.campaignId",
          budgetType: "$campaign.budgetType",
          startDate: "$campaign.startDate",
          endDate: "$campaign.endDate",
          type: "$campaign.type",
          targetingType: "$campaign.targetingType",
          costType: "$campaign.costType",
          name: "$campaign.name",
          status: "$campaign.status",
          budget: "$campaign.budget",
          keywordBid: 1,
          impressions: 1,
          clicks: 1,
          orders: 1,
          sales: { $round: ["$sales", 2] },
          spend: { $round: ["$spend", 2] },
          timeInBudget: 1,
          conversion: { $cond: [{ $gt: ["$clicks", 0] }, { $round: [{ $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] }, 2] }, 0] },
          cpc: { $round: [{ $cond: { if: { $gt: ["$clicks", 0] }, then: { $divide: ["$spend", "$clicks"] }, else: 0 } }, 2] },
          ctr: { $round: [{ $cond: { if: { $gt: ["$impressions", 0] }, then: { $divide: ["$clicks", "$impressions"] }, else: 0 } }, 2] },
          acos: { $round: [{ $cond: { if: { $gt: ["$sales", 0] }, then: { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, else: 0 } }, 2] },
          roas: { $round: [{ $cond: { if: { $gt: ["$spend", 0] }, then: { $divide: ["$sales", "$spend"] }, else: 9999 } }, 2] },
        },
      },
      {
        $addFields: { healthScore: healthScoreBranches?.length ? ({ $switch: { branches: healthScoreBranches, default: "" } }) : ("") }
      },
      {
        $addFields: { performanceCategory: performanceScoreBranches?.length ? ({ $switch: { branches: performanceScoreBranches, default: "" } }) : ("") }
      },
      ...(customFilter && Object.keys(customFilter).length > 0
        ? [{ $match: customFilter }]
        : []),
    ];

    if (profitFilter) {
      pipeline.push({ $match: { performanceCategory: profitFilter } });
    }

    // Add field filtering
    if (fieldName && fieldOperator && fieldValue !== undefined) {
      const fieldFilter = { [fieldName]: { [fieldOperator]: fieldValue } };
      if (conditions && extraFieldOperator && extraFieldValue !== undefined) {
        const extraFieldFilter = { [fieldName]: { [extraFieldOperator]: extraFieldValue } };
        const logicalOperator = { [`$${conditions.toLowerCase()}`]: [fieldFilter, extraFieldFilter] };
        pipeline.push({ $match: logicalOperator });
      } else {
        pipeline.push({ $match: fieldFilter });
      }
    }

    // Final projection - ONLY return campaign IDs
    pipeline.push({ $project: { campaignId: 1, _id: 0 } });

    const result = await adTypeCampaignSchema.aggregate(pipeline);
    const campaignIds = result.map(item => item.campaignId);

    return { success: true, campaignIds: campaignIds, totalCampaigns: campaignIds.length };
  } catch (error) {
    write_logs({ message: `[getFilteredCampaignIds Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return { success: false, error: "An internal server error occurred" };
  }
}


exports.getCampaignChartData = async (req, res) => {
  if (req.user?.isMockUser) {
    return mockTestingDataService.getCampaignChartData(req, res);
  }
  const configId = req?.config?.configId;
  const { adTypeCampaignSchema } = req.models;

  try {
    let {
      fromDate,
      toDate,
      profileId,
      type,
      customFilter,
      campaignId,
      filteredCampaignIds,
    } = req.body;
    customFilter = sanitizeQueryObject(safeJSON(customFilter));

    if (!profileId) {
      return res.status(203).send({ isSuccess: false, message: "Profile id required." });
    }

    let targetCampaignIds = [];
    const directCampaignId = campaignId || (Array.isArray(filteredCampaignIds) && filteredCampaignIds.length === 1 ? filteredCampaignIds[0] : null);

    if (directCampaignId) {
      const rawIds = Array.isArray(directCampaignId) ? directCampaignId : [directCampaignId];
      const parsedIds = new Set();
      rawIds.forEach(id => {
        if (id != null && id !== "") {
          const num = Number(id);
          if (!isNaN(num)) parsedIds.add(num);
          parsedIds.add(String(id));
        }
      });
      targetCampaignIds = Array.from(parsedIds);
    } else {
      const filterResult = await getFilteredCampaignIds(req);

      if (!filterResult.success) {
        return res.status(203).send({ isSuccess: false, message: filterResult.message || "Failed to filter campaigns", error: filterResult.error });
      }

      targetCampaignIds = filterResult.campaignIds;
    }

    if (!targetCampaignIds || targetCampaignIds.length === 0) {
      return res.status(200).send({ isSuccess: true, data: [], message: "No campaigns found matching the filters" });
    }

    const profile = await getProfile(configId, profileId);
    const timezone = profile.timezone;
    const fromDateValue = fromDate || moment().tz(timezone).format("YYYY-MM-DD");
    const toDateValue = toDate || moment().tz(timezone).format("YYYY-MM-DD");

    const chartPipeline = [
      {
        $match: {
          configId,
          profileId: Number(profileId),
          campaignId: { $in: targetCampaignIds },
          reportDate: { $gte: fromDateValue, $lte: toDateValue },
          ...(!directCampaignId && type && typeof type === "string" && { type }),
        }
      },
      {
        $group: {
          _id: { reportDate: "$reportDate" },
          spend: { $sum: "$spend" },
          sales: { $sum: "$sales" },
          impressions: { $sum: "$impressions" },
          clicks: { $sum: "$clicks" },
          orders: { $sum: "$orders" }
        }
      },
      {
        $project: {
          _id: 0,
          reportDate: "$_id.reportDate",
          clicks: 1,
          impressions: 1,
          orders: 1,
          cpc: { $round: [{ $cond: { if: { $gt: ["$clicks", 0] }, then: { $divide: ["$spend", "$clicks"] }, else: 0 } }, 2] },
          sales: { $round: ["$sales", 2] },
          spend: { $round: ["$spend", 2] },
          acos: { $round: [{ $cond: { if: { $gt: ["$sales", 0] }, then: { $multiply: [{ $divide: ["$spend", "$sales"] }, 100] }, else: 0 } }, 2] },
          roas: { $round: [{ $cond: { if: { $gt: ["$spend", 0] }, then: { $divide: ["$sales", "$spend"] }, else: 0 } }, 2] }
        }
      },
      { $sort: { reportDate: 1 } }
    ];

    const result = await adTypeCampaignSchema.aggregate(chartPipeline);

    return res.status(200).send({
      isSuccess: true,
      data: result,
      filteredCampaignIds: targetCampaignIds,
      totalFilteredCampaigns: directCampaignId ? 1 : targetCampaignIds.length
    });
  } catch (error) {
    write_logs({ message: `[getCampaignChartData Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.saveCampaignNotifySetting = async (req, res) => {
  const configId = req?.config?.configId;
  try {
    let { profileId, lowACOS, highACOS } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required." });
    }

    const newItem = await adNotificationSettingSchema
      .findOneAndUpdate(
        {
          profileId,
          configId,
        },
        {
          $set: {
            lowACOS,
            highACOS,
          },
        },
        { upsert: true, new: true },
      )
      .lean();

    await logAudit(
      "CAMPAIGN_NOTIFICATION_THRESHOLD",
      `Campaign notification setting saved successfully.`,
      { lowACOS, highACOS },
      req?.user?.id,
    );

    return res.status(200).send({
      isSuccess: true,
      message: "Notification Setting Saved Successfully!",
    });
  } catch (error) {
    write_logs({ message: `[saveCampaignNotifySetting Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.AIAnalysis = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const {
      campaignId,
      profileId,
      startDate,
      endDate,
      aiModel,
      findNegative,
      messages,
    } = req.body;

    if (!campaignId) {
      return res.status(203).json({
        isSuccess: false,
        message: "Campaign ID is required",
      });
    }

    if (!profileId) {
      return res.status(203).json({
        isSuccess: false,
        message: "Profile ID is required",
      });
    }

    // Validate dates
    if (!startDate || !endDate) {
      return res.status(203).json({
        isSuccess: false,
        message: "Start Date and End Date are required",
      });
    }

    const profile = await profileSchema.findOne({ configId, profileId }).lean();

    // AI credits: hold credits before the AI call (sends "out of credits" when the wallet is empty)
    if (!(await reserveAiCredits(req, res))) return;

    if (findNegative) {
      const searchTermData = await getSearchTermData(
        configId,
        profileId,
        campaignId,
        startDate,
        endDate,
      );

      const Messages = safeJsonParse(messages);
      const payload = {
        aiModel,
        messages: Messages,
        campaign: { searchTerm: searchTermData },
        range: { startDate, endDate },
        currencyCode: profile.currencyCode,
      };
      const campaignAnalysis = await generateSearchTermsAnalysis(payload);

      return res.status(200).json({
        isSuccess: true,
        message: "Data fetched successfully",
        result: { payload, campaignAnalysis },
      });
    } else {
      const placementData = await getPlacementLevelData(
        configId,
        profileId,
        campaignId,
        startDate,
        endDate,
      );
      const targetingData = await getTargetingLevelData(
        configId,
        profileId,
        campaignId,
        startDate,
        endDate,
      );

      const Messages = safeJsonParse(messages);
      const payload = {
        aiModel,
        messages: Messages,
        campaign: { placements: placementData, targeting: targetingData },
        range: { startDate, endDate },
        currencyCode: profile.currencyCode,
      };
      const campaignAnalysis =
        await generatePlacementAndTargetingAnalysis(payload);

      return res.status(200).json({
        isSuccess: true,
        message: "Data fetched successfully",
        result: { payload, campaignAnalysis },
      });
    }
  } catch (error) {
    if (sendAiAccessError(res, error)) return; // own API key refused / missing, or no credits
    write_logs({ message: `[AIAnalysis Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(500).json({
      isSuccess: false,
      message: "Something went wrong",
      error: "An internal server error occurred",
    });
  }
};

exports.hourlyCampaignTracking = async (req, res) => {
  if (req.user?.isMockUser || req.isMockTestingUser) return mockTestingDataService.getHourlyCampaignTracking(req, res);
  try {
    const configId = req?.config?.configId;
    const { campaignId, profileId, startDate, endDate } = req.body;

    const profile = await getProfile(configId, profileId);
    if (!profileId || !profile) {
      return res.status(203).json({
        isSuccess: false,
        message: "Profile ID is required",
      });
    }

    // Validate dates
    if (!startDate || !endDate) {
      return res.status(203).json({
        isSuccess: false,
        message: "Start Date and End Date are required",
      });
    }

    // Use the purchase-date index first, then apply the exact local-day filter.
    const ordersTz = profile?.timezone || "UTC";
    const ordersRangeStart = moment.tz(startDate, "YYYY-MM-DD", ordersTz).subtract(1, "day").startOf("day").toDate();
    const ordersRangeEnd = moment.tz(endDate, "YYYY-MM-DD", ordersTz).add(1, "day").endOf("day").toDate();

    const adsFilter = { configId: new mongoose.Types.ObjectId(configId), profileId: Number(profileId) };
    if (campaignId?.length) adsFilter.campaignId = { $in: campaignId.map(Number) };

    let adsDateRanges = [{ $gte: startDate, $lte: endDate }];
    if (!campaignId?.length && typeof startDate === "string" && typeof endDate === "string") {
      const firstDay = moment.utc(startDate, "YYYY-MM-DD", true);
      const lastDay = moment.utc(endDate, "YYYY-MM-DD", true);
      const dayCount = lastDay.diff(firstDay, "days") + 1;
      // Every hourly bucket belongs to a single day. Two disjoint index ranges
      // can run in parallel without combining or recalculating bucket totals.
      if (dayCount >= 21) {
        const splitDay = firstDay.add(Math.ceil(dayCount / 2), "days").format("YYYY-MM-DD");
        adsDateRanges = [{ $gte: startDate, $lt: splitDay }, { $gte: splitDay, $lte: endDate }];
      }
    }

    const pipeline = [
      {
        $group: {
          _id: {
            date: "$reportDate",
            startTime: "$startTime",
            endTime: "$endTime",
            campaignId: "$campaignId",
          },
          impressions: { $sum: "$impressions" },
          clicks: { $sum: "$clicks" },
          spends: { $sum: "$spends" },
          sales: { $sum: "$sales" },
          orders: { $sum: "$orders" },
        },
      },
      // A campaign name is shared by all its hourly rows. Look it up once.
      {
        $group: { _id: "$_id.campaignId", hours: { $push: "$$ROOT" } },
      },
      {
        $lookup: {
          from: "campaigns",
          let: { cId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$campaignId", "$$cId"] } } },
            { $limit: 1 },
            { $project: { name: 1 } },
          ],
          as: "campaign",
        },
      },
      {
        $unwind: { path: "$campaign", preserveNullAndEmptyArrays: true },
      },
      { $unwind: "$hours" },
      { $replaceWith: { $mergeObjects: ["$hours", { campaign: "$campaign" }] } },
      {
        $group: {
          _id: {
            date: "$_id.date",
            startTime: "$_id.startTime",
            endTime: "$_id.endTime",
          },
          impressions: { $sum: "$impressions" },
          clicks: { $sum: "$clicks" },
          spends: { $sum: "$spends" },

          // Ads Data
          adsSales: { $sum: "$sales" },
          adsOrders: { $sum: "$orders" },
          campaignData: {
            $push: {
              campaignId: "$_id.campaignId",
              campaignName: { $ifNull: ["$campaign.name", "Unknown Campaign"] },
              type: "ads",

              impressions: "$impressions",
              clicks: "$clicks",
              spends: "$spends",

              sales: "$sales",
              orders: "$orders",

              adsSales: "$sales",
              adsOrders: "$orders",

              organicSales: 0,
              organicOrders: 0,

              ctr: {
                $round: [
                  {
                    $cond: [
                      { $gt: ["$impressions", 0] },
                      {
                        $multiply: [
                          { $divide: ["$clicks", "$impressions"] },
                          100,
                        ],
                      },
                      0,
                    ],
                  },
                  2,
                ],
              },
              cpc: {
                $round: [
                  {
                    $cond: [
                      { $gt: ["$clicks", 0] },
                      { $divide: ["$spends", "$clicks"] },
                      0,
                    ],
                  },
                  2,
                ],
              },
              acos: {
                $cond: [
                  { $gt: ["$sales", 0] },
                  {
                    $round: [
                      { $multiply: [{ $divide: ["$spends", "$sales"] }, 100] },
                      2,
                    ],
                  },
                  0,
                ],
              },
              roas: {
                $cond: [
                  { $gt: ["$spends", 0] },
                  { $round: [{ $divide: ["$sales", "$spends"] }, 2] },
                  0,
                ],
              },
            },
          },
        },
      },
      {
        // Ads-side derived metrics only. Orders / organic totals are merged in
        // below from a single decorrelated orders pass (not a per-bucket lookup).
        $addFields: {
          ctr: {
            $round: [
              {
                $cond: [
                  { $gt: ["$impressions", 0] },
                  { $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100] },
                  0,
                ],
              },
              2,
            ],
          },
          cpc: {
            $round: [
              {
                $cond: [
                  { $gt: ["$clicks", 0] },
                  { $divide: ["$spends", "$clicks"] },
                  0,
                ],
              },
              2,
            ],
          },
          acos: {
            $cond: [
              { $gt: ["$adsSales", 0] },
              {
                $round: [
                  { $multiply: [{ $divide: ["$spends", "$adsSales"] }, 100] },
                  2,
                ],
              },
              0,
            ],
          },
          roas: {
            $cond: [
              { $gt: ["$spends", 0] },
              { $round: [{ $divide: ["$adsSales", "$spends"] }, 2] },
              0,
            ],
          },
        },
      },
      {
        $sort: {
          "_id.date": 1,
          "_id.startTime": 1,
        },
      },
    ];

    const adsQueries = adsDateRanges.map(reportDate => keywordsHourlyPerformanceSchema
      .aggregate([{ $match: { ...adsFilter, reportDate } }, ...pipeline])
      .allowDiskUse(true));

    // Calculate seller totals independently, then merge by local date and hour.
    const ordersQuery = orderSchema
      .aggregate([
        {
          $match: {
            profileId: Number(profileId),
            purchaseDate: { $gte: ordersRangeStart, $lte: ordersRangeEnd },
            orderStatus: { $ne: "Cancelled" },
          },
        },
        {
          $addFields: {
            _locDate: { $dateToString: { format: "%Y-%m-%d", date: "$purchaseDate", timezone: ordersTz } },
            _locHour: { $dateToString: { format: "%H", date: "$purchaseDate", timezone: ordersTz } },
          },
        },
        // Trim the ±1-day buffer back to the exact requested window (tz-local).
        { $match: { $expr: { $and: [{ $gte: ["$_locDate", startDate] }, { $lte: ["$_locDate", endDate] }] } } },
        {
          $lookup: {
            from: "transactions",
            let: { orderId: "$amazonOrderId" },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ["$amazonOrderId", "$$orderId"] },
                  transactionType: "Order Payment",
                },
              },
              { $group: { _id: "$amazonOrderId", principal: { $sum: "$principal" } } },
            ],
            as: "transactionData",
          },
        },
        {
          $addFields: {
            principalAmount: {
              $cond: [
                { $gt: [{ $size: "$transactionData" }, 0] },
                { $ifNull: [{ $arrayElemAt: ["$transactionData.principal", 0] }, 0] },
                { $round: [{ $divide: ["$itemPrice", 1.05] }, 2] },
              ],
            },
          },
        },
        {
          $group: {
            _id: { date: "$_locDate", hour: "$_locHour" },
            totalOrders: { $sum: 1 },
            totalSales: { $sum: "$principalAmount" },
          },
        },
      ])
      .allowDiskUse(true);
    const [adsBatches, ordersByHour] = await Promise.all([Promise.all(adsQueries), ordersQuery]);
    const adsRows = adsBatches.flat();

    // Key order totals by `${date}|${HH}` for O(1) lookup per hourly slot.
    const ordersByKey = new Map();
    for (const o of ordersByHour || []) {
      ordersByKey.set(`${o?._id?.date}|${o?._id?.hour}`, {
        totalOrders: o?.totalOrders || 0,
        totalSales: o?.totalSales || 0,
      });
    }

    // Left-join the per-hour order totals onto each ads bucket and derive the
    // organic split + the trailing "Organic Sales" campaignData entry — exactly
    // as the old in-pipeline stages did.
    const hourlyData = (adsRows || []).map((row) => {
      const hh = parseInt(String(row?._id?.startTime || "").split(":")[0], 10);
      const hourKey = Number.isNaN(hh) ? "" : String(hh).padStart(2, "0");
      const tot = ordersByKey.get(`${row?._id?.date}|${hourKey}`) || { totalOrders: 0, totalSales: 0 };

      const adsSales = row.adsSales || 0;
      const adsOrders = row.adsOrders || 0;
      const totalOrders = tot.totalOrders;
      const totalSales = tot.totalSales;
      const organicOrders = totalOrders - adsOrders;
      const organicSales = totalSales - adsSales;

      const campaignData = [
        ...(row.campaignData || []),
        {
          campaignId: null,
          campaignName: "Organic Sales",
          type: "organic",
          impressions: 0,
          clicks: 0,
          spends: 0,
          sales: organicSales,
          orders: organicOrders,
          adsSales: 0,
          adsOrders: 0,
          organicSales,
          organicOrders,
          totalSales,
          totalOrders,
          ctr: 0,
          cpc: 0,
          acos: 0,
          roas: 0,
        },
      ];

      return {
        ...row,
        campaignData,
        totalOrders,
        totalSales,
        organicOrders,
        organicSales,
        sales: totalSales,
        orders: totalOrders,
      };
    });

    return res.status(200).json({
      isSuccess: true,
      message: "Data fetched successfully",
      result: { hourlyData },
    });
  } catch (error) {
    write_logs({ message: `[hourlyCampaignTracking Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(500).json({
      isSuccess: false,
      message: "Something went wrong",
      error: "An internal server error occurred",
    });
  }
};

exports.hourlyPlacementTracking = async (req, res) => {
  if (req.user?.isMockUser || req.isMockTestingUser) return mockTestingDataService.getHourlyPlacementTracking(req, res);
  try {
    const configId = req?.config?.configId;
    const { campaignId = [], profileId, startDate, endDate } = req.body;

    // Validation
    if (!profileId) {
      return res.status(203).json({
        isSuccess: false,
        message: "Profile ID is required",
      });
    }

    if (!startDate || !endDate) {
      return res.status(203).json({
        isSuccess: false,
        message: "Start Date and End Date are required",
      });
    }

    // Common stages (reuse to avoid duplication)
    const groupStage = {
      $group: {
        _id: {
          date: "$reportDate",
          startTime: "$startTime",
          endTime: "$endTime",
        },
        impressions: { $sum: "$impressions" },
        clicks: { $sum: "$clicks" },
        spends: { $sum: "$spends" },
        sales: { $sum: "$sales" },
        orders: { $sum: "$orders" },
      },
    };

    const addFieldsStage = {
      $addFields: {
        ctr: {
          $round: [
            {
              $cond: [
                { $gt: ["$impressions", 0] },
                { $multiply: [{ $divide: ["$clicks", "$impressions"] }, 100] },
                0,
              ],
            },
            2,
          ],
        },
        cpc: {
          $round: [
            {
              $cond: [
                { $gt: ["$clicks", 0] },
                { $divide: ["$spends", "$clicks"] },
                0,
              ],
            },
            2,
          ],
        },
        acos: {
          $cond: [
            { $gt: ["$sales", 0] },
            { $round: [{ $divide: ["$spends", "$sales"] }, 2] },
            0,
          ],
        },
        roas: {
          $cond: [
            { $gt: ["$spends", 0] },
            { $round: [{ $divide: ["$sales", "$spends"] }, 2] },
            0,
          ],
        },
      },
    };

    const sortStage = {
      $sort: {
        "_id.date": 1,
        "_id.startTime": 1,
      },
    };

    const pipeline = [
      {
        $match: {
          configId: new mongoose.Types.ObjectId(configId),
          profileId: Number(profileId),
          ...(campaignId.length > 0 && {
            campaignId: { $in: campaignId.map((cp) => Number(cp)) },
          }),
          reportDate: { $gte: startDate, $lte: endDate },
        },
      },
      {
        $facet: {
          topOfSearch: [
            { $match: { placement: "Top of Search" } },
            groupStage,
            addFieldsStage,
            sortStage,
          ],
          restOfSearch: [
            { $match: { placement: "Rest of Search" } },
            groupStage,
            addFieldsStage,
            sortStage,
          ],
          productPages: [
            { $match: { placement: "Product Pages" } },
            groupStage,
            addFieldsStage,
            sortStage,
          ],
        },
      },
    ];

    const [result] = await keywordsHourlyPerformanceSchema.aggregate(pipeline);

    return res.status(200).json({
      isSuccess: true,
      message: "Placement-wise hourly data fetched successfully",
      result: {
        topOfSearch: result?.topOfSearch || [],
        restOfSearch: result?.restOfSearch || [],
        productPages: result?.productPages || [],
      },
    });
  } catch (error) {
    write_logs({ message: `[hourlyPlacementTracking Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(500).json({
      isSuccess: false,
      message: "Something went wrong",
      error: "An internal server error occurred",
    });
  }
};

exports.acosMonitor = async (req, res) => {
  cron_logs({
    message: `India Time = ${moment()
      .tz("Asia/Kolkata")
      .format("HH:mm")} acosMonitor`,
    log_type: "info",
  });

  try {
    const getProfileId = await getActivePlanProfiles();
    const listPromises = getProfileId.map((profile) =>
      limit(async () => {
        let { fromDate, toDate } = getRuleDate(profile.timezone, "LAST_7_DAYS");
        const notifySetting = await adNotificationSettingSchema
          .findOne({
            profileId: profile.profileId,
            configId: profile.configId,
          })
          .lean();

        if (notifySetting) {
          const query = {
            reportDate: { $gte: fromDate, $lte: toDate },
            profileId: profile.profileId,
            configId: profile.configId,
          };

          const pipeline = await this.campaignPipeline(query, toDate, "SP");
          pipeline.push({
            $match: {
              spend: { $gt: 0 },
              sales: { $gt: 0 },
              $or: [
                { acos: { $lt: notifySetting.lowACOS } },
                { acos: { $gt: notifySetting.highACOS } },
              ],
            },
          });
          const campaigns = await campaignsSchema
            .aggregate(pipeline)
            .allowDiskUse(true);
          if (campaigns.length > 0) {
            const campaignObj = campaigns.map((cp) => ({
              profileId: profile.profileId,
              configId: profile.configId,
              notificationTitle:
                cp.acos < notifySetting.lowACOS
                  ? "Low ACOS — Great Performance!"
                  : "High ACOS Alert!",
              notificationText:
                cp.acos < notifySetting.lowACOS
                  ? `Your <span data-link="/?search=${Buffer.from(String(cp?.name)).toString("base64")}" class="text-blue text-decoration-underline"><b>${cp?.name},</b></span> are performing efficiently. Maintain current bids or scale budget to boost sales further.`
                  : `<span data-link="/?search=${Buffer.from(String(cp?.name)).toString("base64")}" class="text-blue text-decoration-underline"><b>${cp?.name},</b></span> Your ad spend is high compared to sales. Review your keywords, bids, and targeting to reduce cost.`,
              searchable: cp.name,
            }));
            await adNotificationSchema.insertMany(campaignObj);

            await Promise.all(
              campaigns?.map(async (cp) => {
                const notificationTitle =
                  cp.acos < notifySetting.lowACOS
                    ? "Low ACOS — Great Performance!"
                    : "High ACOS Alert!";
                const notificationMessage =
                  cp.acos < notifySetting.lowACOS
                    ? `Your ${cp?.name}, are performing efficiently. Maintain current bids or scale budget to boost sales further.`
                    : `${cp?.name}, Your ad spend is high compared to sales. Review your keywords, bids, and targeting to reduce cost.`;
                await sendNotificationToUser(
                  profile?.profileId,
                  notificationTitle,
                  notificationMessage,
                );
              }),
            );
          }
          cron_logs({
            message: `Config ID: ${profile.configId}, Profile ID: ${profile.profileId}, Total ${campaigns.length} ACOS Monitored successfully.`,
            log_type: "info",
          });
        }
      }),
    );

    await Promise.all(listPromises);
    cron_logs({
      message: "ACOS Monitored successfully.",
      log_type: "info",
    });
  } catch (error) {
    cron_logs({
      message: `ACOS Monitored err: ${error}`,
      log_type: "error",
    });
  }
};

exports.budgetMonitor = async (req, res) => {
  cron_logs({
    message: `India Time = ${moment()
      .tz("Asia/Kolkata")
      .format("HH:mm")} budgetMonitor`,
    log_type: "info",
  });

  try {
    const getProfileId = await getActivePlanProfiles();
    const listPromises = getProfileId.map((profile) =>
      limit(async () => {
        // AMS V2: profiles switched to V2 get these notifications only when AMS_V2_CUSTOMER_ALERTS_ENABLED=true.
        if (await require("../services/amsV2Guard.service").alertsBlockedByV2(profile)) return;
        let { fromDate, toDate } = getRuleDate(profile.timezone, "LAST_7_DAYS");
        const query = {
          reportDate: { $gte: fromDate, $lte: toDate },
          profileId: profile.profileId,
          configId: profile.configId,
        };

        const pipeline = await this.campaignPipeline(query, toDate, "SP");
        const currentBudgetStatus = await resolveMatchingCampaignIdsByStatus({
          adTypeCampaignSchema: campaignsSchema, configId: profile.configId,
          profileId: profile.profileId, timezone: profile.timezone, effectiveStatusFilter: "OUT_OF_BUDGET",
        });
        pipeline.push({ $match: { campaignId: { $in: currentBudgetStatus.matchingCampaignIds } } });
        const campaigns = await campaignsSchema
          .aggregate(pipeline)
          .allowDiskUse(true);
        if (campaigns.length > 0) {
          const campaignObj = campaigns.map((cp) => ({
            profileId: profile.profileId,
            configId: profile.configId,
            notificationTitle: `Campaign Out Of Budget!`,
            notificationText: `Your <span data-link="/?search=${Buffer.from(String(cp?.name)).toString("base64")}" class="text-blue text-decoration-underline"><b>${cp?.name},</b></span> daily budget has been exceeded. Ads in this campaign are not eligible for display until midnight.`,
            searchable: cp.name,
          }));

          await adNotificationSchema.insertMany(campaignObj);

          await Promise.all(
            campaigns?.map(async (cp) => {
              const notificationTitle = `Campaign Out Of Budget!`;
              const notificationMessage = `Your ${cp?.name}, daily budget has been exceeded. Ads in this campaign are not eligible for display until midnight.`;
              await sendNotificationToUser(
                profile?.profileId,
                notificationTitle,
                notificationMessage,
              );
            }),
          );
        }

        cron_logs({
          message: `Config ID: ${profile.configId}, Profile ID: ${profile.profileId}, Total ${campaigns.length} Camapign Out Of Budget Monitored successfully.`,
          log_type: "info",
        });

        const createCronHistory = new cronJobHistorySchema({
          configId: profile.configId,
          profileId: profile.profileId,
          cronName: "Campaign Monitor",
          status: "COMPLETED",
          historyDate: moment().tz(profile.timezone).format("YYYY-MM-DD"),
        });
        await createCronHistory.save();
      }),
    );

    await Promise.all(listPromises);
    cron_logs({
      message: "Campaign Out Of Budget Monitored successfully.",
      log_type: "info",
    });
  } catch (error) {
    cron_logs({
      message: `Campaign Out Of Budget Monitored err: ${error}`,
      log_type: "error",
    });
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
exports.processQueue = async () => {
  ams_write_logs({
    message: `processQueue`,
    log_type: "info",
  });

  while (true) {
    try {
      const processedCount = await processAMSQueue();
      if (processedCount === 0) {
        await sleep(2000);
      }

      ams_write_logs({
        message: `processQueue: queue processed...`,
        log_type: "info",
      });
    } catch (err) {
      ams_write_logs({
        message: `Process queue Error: ${err?.stack || err?.message || err}`,
        log_type: "error",
      });

      await sleep(5000);
    }
  }
};

async function processAMSQueue() {
  const MAX_RETRIES = 3;
  const LEASE_MS = 180_000;
  const now = new Date();
  let messages = [];
  let claimOwner = null;

  if (typeof SQSMessageSchema.findOneAndUpdate === "function") {
    const leaseOwner = `ams-queue-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    claimOwner = leaseOwner;
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const eligibleMatch = {
      status: { $nin: ["QUARANTINED", "COMPLETED"] },
      $and: [
        {
          $or: [
            { retryCount: { $exists: false } },
            { retryCount: { $lt: MAX_RETRIES } },
          ],
        },
        {
          $or: [
            { nextRetryAt: { $exists: false } },
            { nextRetryAt: null },
            { nextRetryAt: { $lte: now } },
          ],
        },
        {
          $or: [
            { leaseUntil: { $exists: false } },
            { leaseUntil: null },
            { leaseUntil: { $lte: now } },
          ],
        },
      ],
    };

    for (let i = 0; i < 500; i++) {
      const claimed = await retryWithBackoff(
        () =>
          SQSMessageSchema.findOneAndUpdate(
            eligibleMatch,
            { $set: { status: "PROCESSING", leaseOwner, leaseUntil } },
            { sort: { createdAt: 1 }, returnDocument: "after", new: true },
          ).lean(),
        3,
        3000,
      );
      if (!claimed) break;
      messages.push(claimed);
    }
  } else {
    messages = await retryWithBackoff(
      () =>
        SQSMessageSchema.aggregate([
          {
            $match: {
              $or: [
                { retryCount: { $exists: false } },
                { retryCount: { $lt: MAX_RETRIES } },
              ],
            },
          },
          { $sort: { createdAt: 1 } },
          { $limit: 500 },
        ]),
      3,
      3000,
    );
  }

  if (messages.length === 0) return 0;

  const profiles = await retryWithBackoff(
    () => profileSchema.find({ isActive: true }).lean(),
    3,
    3000,
  );

  const deleteIds = [];
  const failedIds = [];

  // Keep the claim alive while the batch runs, so a slow batch is not picked up by a
  // second worker. Rows already finished are deleted or released and no longer match.
  const claimedIds = messages.map((message) => message._id);
  const claimHeartbeat = claimOwner && typeof SQSMessageSchema.updateMany === "function"
    ? setInterval(() => {
      SQSMessageSchema.updateMany(
        { _id: { $in: claimedIds }, status: "PROCESSING", leaseOwner: claimOwner },
        { $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } },
      ).catch((error) => ams_write_logs({
        message: `AMS queue claim heartbeat failed: ${error?.message || error}`,
        log_type: "error",
      }));
    }, Math.floor(LEASE_MS / 3))
    : null;
  const quarantinedIds = [];

  let count = 1;

  const markQuarantined = async (messageId, reason, retryIncrement = 0) => {
    quarantinedIds.push(messageId);
    ams_write_logs({
      message: `[AMS Quarantine] Message [${messageId}] moved to QUARANTINED: ${reason}`,
      log_type: "error",
    });
    if (typeof SQSMessageSchema.updateOne !== "function") return;
    await retryWithBackoff(
      () =>
        SQSMessageSchema.updateOne(
          { _id: messageId },
          {
            ...(retryIncrement > 0 ? { $inc: { retryCount: retryIncrement } } : {}),
            $set: {
              status: "QUARANTINED",
              leaseOwner: null,
              leaseUntil: null,
              lastError: reason,
              quarantineReason: reason,
              quarantinedAt: new Date(),
            },
          },
        ),
      3,
      2000,
    ).catch((dbErr) => {
      ams_write_logs({
        message: `Failed to quarantine message [${messageId}]: ${dbErr.message}`,
        log_type: "error",
      });
    });
  };

  try {
    await Promise.all(
      messages.map((message) =>
        amsLimit(async () => {
          ams_write_logs({
            message: `Process Message : ${count++}`,
            log_type: "info",
          });

          let body = message.body || {};
          try {
            if (body.Type === "SubscriptionConfirmation") {
              ams_write_logs({
                message: `SubscriptionConfirmation Message: [${message._id}]: ${JSON.stringify(body)}`,
                log_type: "info",
              });

              await sendEmailHelper(
                process.env.RECEIVER_EMAIL,
                "Action Required: Confirm SNS to SQS Subscription",
                buildSqsConfirmationEmail({
                  topicArn: body.TopicArn,
                  subscribeUrl: body.SubscribeURL,
                  requestBody: body,
                }),
              );
              deleteIds.push(message._id);
              return;
            }

            const profile = profiles.find(
              (p) =>
                p.marketplaceStringId === body.marketplace_id &&
                p.advertiserId === body.advertiser_id,
            );

            if (!profile) {
              throw new Error(
                `No active matching profile for marketplace=${body.marketplace_id || "missing"} advertiser=${body.advertiser_id || "missing"}`,
              );
            }

            switch (body.dataset_id) {
              case "budget-usage":
                await updateCampaignBudgetUsage(body, profile);
                break;
              case "sp-traffic":
              case "sb-traffic":
              case "sd-traffic":
                await updateKeywordsHourlyData(body, profile, { stagedId: message._id });
                break;
              case "sp-conversion":
              case "sb-conversion":
              case "sd-conversion":
                await updateConversionData(body, profile, {
                  sentAt: message.sentAt,
                  stagedAt: message.createdAt,
                });
                break;
              case "campaigns":
              case "ads-campaign-management-campaigns":
                await updateCampaignManagementData(body, profile);
                break;
              case "adgroups":
              case "ads-campaign-management-adgroups":
                await updateAdgroupManagementData(body, profile);
                break;
              case "targets":
              case "ads-campaign-management-targets":
                await updateTargetManagementData(body, profile);
                break;
              default:
                await markQuarantined(
                  message._id,
                  `Unsupported dataset_id: ${body.dataset_id || "missing"}`,
                );
                return;
            }

            deleteIds.push(message._id);
          } catch (error) {
            const nextRetryCount = (Number(message.retryCount) || 0) + 1;
            ams_write_logs({
              message: `Message processing failed [${message._id}] (attempt ${nextRetryCount}/${MAX_RETRIES}): ${error.message}`,
              log_type: "error",
            });

            if (nextRetryCount >= MAX_RETRIES) {
              await markQuarantined(message._id, error.message, 1);
            } else {
              failedIds.push(message._id);
              const nextRetryAt = new Date(Date.now() + nextRetryCount * 30_000);
              if (typeof SQSMessageSchema.updateOne === "function") {
                await retryWithBackoff(
                  () =>
                    SQSMessageSchema.updateOne(
                      { _id: message._id },
                      {
                        $inc: { retryCount: 1 },
                        $set: {
                          status: "PENDING",
                          leaseOwner: null,
                          leaseUntil: null,
                          nextRetryAt,
                          lastError: error.message,
                        },
                      },
                    ),
                  3,
                  2000,
                ).catch((dbErr) => {
                  ams_write_logs({
                    message: `Failed to update retryCount for message [${message._id}]: ${dbErr.message}`,
                    log_type: "error",
                  });
                });
              }
            }
          }
        }),
      ),
    );
  } finally {
    if (claimHeartbeat) clearInterval(claimHeartbeat);
  }

  if (deleteIds.length > 0) {
    await retryWithBackoff(
      () => SQSMessageSchema.deleteMany({ _id: { $in: deleteIds } }),
      3,
      2000,
    );
  }

  ams_write_logs({
    message: `Queue batch done — Success: ${deleteIds.length}, Failed (will retry): ${failedIds.length}, Quarantined: ${quarantinedIds.length}`,
    log_type: quarantinedIds.length ? "error" : "info",
  });

  return messages.length;
}

// AMS V2 switch: which hourly collection the V1 staged handlers write an hour to. Hours a profile
// has moved to V2 go to V1's side collection (reports read V2's rows for them). Loaded lazily;
// with no switch configured every hour is V1, exactly as before.
function amsV2SwitchState() {
  if (!amsV2SwitchState.cache) {
    const v2Models = require("../../ams-v2/models.cjs");
    const { createOwnershipCache } = require("../../ams-v2/ownershipCache.cjs");
    amsV2SwitchState.cache = {
      ownership: createOwnershipCache(v2Models.amsV2SourceOwnership),
      shadow: v2Models.amsV2V1ShadowHourly,
    };
  }
  return amsV2SwitchState.cache;
}

async function hourlyModelFor(scope) {
  const { ownership, shadow } = amsV2SwitchState();
  return (await ownership.ownerOf(scope)) === "V2" ? shadow : keywordsHourlyPerformanceSchema;
}

// Recalculate one campaign-day's streaming totals from its hourly rows. Safe to repeat;
// it never goes through the campaign models' findOneAndUpdate metrics hook.
async function refreshCampaignStreamingTotals(target) {
  const { failed } = await recomputeCampaignTotals(
    keywordsHourlyPerformanceSchema,
    { SP: campaignsSchema, SB: sbCampaignsSchema, SD: sdCampaignsSchema },
    [target],
  );
  const error = [...failed.values()][0];
  if (error) throw error;
}

function stagedMessageKey(data, meta = {}) {
  if (data?.idempotency_id) return String(data.idempotency_id);
  if (meta.stagedId) return `staged-row:${meta.stagedId}`;
  return `body:${createHash("sha256").update(JSON.stringify(data)).digest("hex")}`;
}

async function markStagedStep(idempotencyKey, leaseOwner, field) {
  await processedSQSMessageSchema.updateOne(
    { idempotencyId: idempotencyKey, leaseOwner },
    { $set: { [field]: true } },
  );
}

function validDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

async function updateCampaignBudgetUsage(data, profile) {
  if (String(data.budget_scope_type || "").toUpperCase() === "PORTFOLIO") return true;
  const timestamp = eventDate(data.usage_updated_timestamp);
  const usage = Number(data.budget_usage_percentage), budget = Number(data.budget);
  if (!Number.isFinite(usage) || usage < 0 || !Number.isFinite(budget) || budget <= 0) throw new Error("Invalid campaign budget-usage event");
  const adType = normalizeCampaignAdType(data.advertising_product_type);
  const schema = adType === "SB" ? sbCampaignsSchema : adType === "SD" ? sdCampaignsSchema : campaignsSchema;
  const budgetTrackingScope = {
    configId: profile.configId, profileId: Number(profile.profileId),
    campaignId: Number(data.budget_scope_id), reportDate: moment(timestamp).tz(profile.timezone || "UTC").format("YYYY-MM-DD"),
    $and: [
      { $or: [{ "budgetTracking.lastUpdated": { $lte: timestamp } }, { "budgetTracking.lastUpdated": null }] },
      { $or: [{ "budgetTracking.usageUpdatedAt": { $lte: timestamp } }, { "budgetTracking.usageUpdatedAt": null }] },
    ],
  };
  // AMS V2: once budget tracking for this profile is switched to V2 polling, V2 owns the
  // in/out-of-budget state and its history. While both sources are active, V1 still records
  // usage figures without overwriting a newer status or usage sample.
  const { managementOwnedByV2 } = require("../services/amsV2Guard.service");
  if (await managementOwnedByV2({ configId: profile.configId, profileId: profile.profileId, adProduct: adType, at: timestamp })) {
    await schema.updateMany(budgetTrackingScope, {
      $set: {
        "budgetTracking.estimatedSpend": Number((usage * budget / 100).toFixed(2)),
        "budgetTracking.lastUsagePercentage": usage, "budgetTracking.usageUpdatedAt": timestamp,
      },
    });
    return true;
  }
  const isOutOfBudget = usage >= 100;
  await observeCampaignStatus({
    configId: profile.configId, profileId: profile.profileId,
    campaignId: data.budget_scope_id, adType, dimension: "IN_BUDGET",
    value: isOutOfBudget ? "OUT_OF_BUDGET" : "IN_BUDGET", timestamp
  });
  // Budget availability is not Enabled/Paused or proof that ads are delivering.
  // Update tracking only; campaign configuration stays owned by campaign sync.
  await schema.updateMany(budgetTrackingScope, {
    $set: {
      "budgetTracking.estimatedSpend": Number((usage * budget / 100).toFixed(2)),
      "budgetTracking.lastUsagePercentage": usage, "budgetTracking.lastUpdated": timestamp,
      "budgetTracking.usageUpdatedAt": timestamp,
      "budgetTracking.isOutOfBudget": isOutOfBudget
    }
  });
  return true;
}

async function updateKeywordsHourlyData(data, profile, meta = {}) {
  // Same validation and row identity as the real-time worker.
  const instructions = trafficInstructions(data, profile);
  const idempotencyKey = stagedMessageKey(data, meta);
  const leaseOwner = `staged-traffic-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

  const lease = await acquireMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner);
  if (lease.status === "COMPLETED") return true;
  if (lease.status === "BUSY") throw new Error(`Traffic message ${idempotencyKey} is currently leased`);
  const leaseDoc = lease.doc;

  try {
    if (!leaseDoc?.hourlyApplied) {
      const hourlyModel = await hourlyModelFor({
        configId: profile.configId,
        profileId: profile.profileId,
        adProduct: instructions.campaign.type,
        at: instructions.windowStart,
      });
      const { failedErrors } = await applyHourlyTraffic(hourlyModel, [
        { key: idempotencyKey, ...instructions.hourly },
      ]);
      if (failedErrors.size) throw [...failedErrors.values()][0];
      await markStagedStep(idempotencyKey, leaseOwner, "hourlyApplied");
    }

    if (!leaseDoc?.campaignApplied) {
      await refreshCampaignStreamingTotals(instructions.campaign);
      await markStagedStep(idempotencyKey, leaseOwner, "campaignApplied");
    }

    await markMessageCompleted(processedSQSMessageSchema, idempotencyKey, leaseOwner);
  } catch (error) {
    await releaseMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner).catch(() => {});
    throw error;
  }

  return true;
}

async function updateConversionData(data, profile, meta = {}) {
  const reportDate = moment(data.time_window_start)
    .tz(profile.timezone)
    .format("YYYY-MM-DD");
  const startTime = moment(data.time_window_start)
    .tz(profile.timezone)
    .format("HH:mm");
  const endTime = moment(data.time_window_start)
    .tz(profile.timezone)
    .add(1, "hours")
    .format("HH:mm");

  let placementName = "";
  if (
    data.placement == "Other on-Amazon" ||
    data.placement == "Other Placements"
  ) {
    placementName = "Rest of Search";
  } else if (data.placement == "Detail Page on-Amazon") {
    placementName = "Product Pages";
  } else if (
    data.placement == "Top of Search on-Amazon" ||
    data.placement == "Top of Search"
  ) {
    placementName = "Top of Search";
  }

  let type = "SP";
  if (data.dataset_id == "sb-conversion") type = "SB";
  if (data.dataset_id == "sd-conversion") type = "SD";

  const currentSales = Number(data.attributed_sales_7d ?? data.attributed_sales_14d ?? 0) || 0;
  const currentUnits = Number(
    data.attributed_units_ordered_7d ?? data.attributed_units_ordered_14d ?? data.units_sold_14d ?? 0,
  ) || 0;
  const currentOrders = Number(
    data.attributed_conversions_7d ?? data.attributed_conversions_14d ?? data.attributed_units_ordered_7d ?? 0,
  ) || 0;

  // Snapshot version: a timestamp in the message if Amazon sends one, otherwise when SQS
  // received it, otherwise when it was staged. Older snapshots never replace newer ones.
  const version = validDate(data.last_updated_date_time || data.event_time || data.usage_updated_timestamp || data.timestamp)
    || validDate(meta.sentAt)
    || validDate(meta.stagedAt);

  const idempotencyKey = stagedMessageKey(data, meta);
  const leaseOwner = `staged-conv-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const lease = await acquireMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner);
  if (lease.status === "COMPLETED") return true;
  if (lease.status === "BUSY") throw new Error(`Conversion message ${idempotencyKey} is currently leased`);
  const leaseDoc = lease.doc;

  const campaignId = Number(data.campaign_id);
  const hourlyFilter = {
    configId: profile.configId,
    profileId: profile.profileId,
    reportDate,
    campaignId,
    adGroupId: Number(data.ad_group_id),
    keywordId: Number(data.keyword_id || data.target_id),
    placement: placementName,
    startTime,
    type,
  };

  try {
    if (!leaseDoc?.conversionApplied) {
      const hourlyModel = await hourlyModelFor({
        configId: profile.configId,
        profileId: profile.profileId,
        adProduct: type,
        at: moment(data.time_window_start).toDate(),
      });
      await applyHourlyConversion(hourlyModel, {
        filter: hourlyFilter,
        set: {
          marketplaceId: data.marketplace_id,
          sales: currentSales,
          units: currentUnits,
          orders: currentOrders,
          endTime,
        },
        version,
      });
      await markStagedStep(idempotencyKey, leaseOwner, "conversionApplied");
    }

    if (!leaseDoc?.campaignApplied) {
      await refreshCampaignStreamingTotals({
        configId: profile.configId,
        profileId: profile.profileId,
        campaignId,
        reportDate,
        type,
      });
      await markStagedStep(idempotencyKey, leaseOwner, "campaignApplied");
    }

    await markMessageCompleted(processedSQSMessageSchema, idempotencyKey, leaseOwner);
  } catch (error) {
    await releaseMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner).catch(() => {});
    throw error;
  }

  return true;
}

// Store the raw management event once. With an idempotency key the row gets a
// deterministic _id, so a retry after a later step failed cannot add a duplicate row.
async function saveBidDataOnce(profile, parsedData, idempotencyKey) {
  const doc = {
    configId: profile?.configId,
    profileId: Number(profile?.profileId) || profile?.profileId,
    ...(typeof parsedData === "object" && parsedData !== null ? parsedData : {}),
  };
  if (idempotencyKey) {
    const digest = createHash("sha256")
      .update(`bidData:${profile?.configId}:${profile?.profileId}:${idempotencyKey}`)
      .digest();
    doc._id = new mongoose.Types.ObjectId(digest.subarray(0, 12));
  }
  try {
    await new bidDataSchema(doc).save();
  } catch (error) {
    if (!(idempotencyKey && isDuplicateKeyError(error))) throw error;
  }
}

async function updateCampaignManagementData(data, profile) {
  let parsedData = data;
  if (typeof data === "string") {
    try {
      parsedData = JSON.parse(data);
    } catch (err) {
      parsedData = data;
    }
  }

  const idempotencyKey = parsedData?.idempotency_id ? String(parsedData.idempotency_id) : null;
  const useLease = Boolean(
    idempotencyKey &&
    typeof processedSQSMessageSchema?.findOneAndUpdate === "function" &&
    typeof acquireMessageLease === "function",
  );
  const leaseOwner = useLease ? `staged-camp-mgmt-${process.pid}-${Math.random().toString(36).slice(2, 10)}` : null;

  if (useLease) {
    const lease = await acquireMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner);
    if (lease.status === "COMPLETED") return true;
    if (lease.status === "BUSY") throw new Error(`Campaign management message ${idempotencyKey} is currently leased`);
  }

  try {
    const campaignIdentity = parsedData?.campaign_id || parsedData?.campaignId || parsedData?.data?.campaign_id;
    const streamTimestamp = parsedData?.last_updated_date_time || parsedData?.event_timestamp;
    const streamType = normalizeCampaignAdType(parsedData?.advertising_product_type || parsedData?.ad_product);
    if (campaignIdentity && (parsedData?.state || parsedData?.delivery_status || parsedData?.serving_status)) {
      const timestamp = eventDate(streamTimestamp);
      const previous = await bidDataSchema.findOne({
        configId: profile.configId, profileId: Number(profile.profileId),
        campaign_id: { $in: [String(campaignIdentity), Number(campaignIdentity)] }, dataset_id: "ads-campaign-management-campaigns",
      }).sort({ last_updated_date_time: -1, createdAt: -1 }).lean();
      const common = { configId: profile.configId, profileId: profile.profileId, campaignId: campaignIdentity, adType: streamType };
      if (previous?.state && previous?.last_updated_date_time && Number.isFinite(+new Date(previous.last_updated_date_time))) {
        await observeCampaignStatus({ ...common, dimension: "STATE", value: String(previous.state).toUpperCase(), timestamp: previous.last_updated_date_time });
      }
      if (parsedData.state) await observeCampaignStatus({ ...common, dimension: "STATE", value: String(parsedData.state).toUpperCase(), timestamp });
      const delivery = parsedData.delivery_status || parsedData.serving_status;
      if (delivery) await observeCampaignStatus({ ...common, dimension: "DELIVERY", value: String(delivery).toUpperCase(), timestamp });
    }

  try {
    const campaignId = parsedData?.campaign_id || parsedData?.campaignId || parsedData?.data?.campaign_id;
    if (campaignId && profile?.configId) {
      const possibleProfileIds = [];
      if (profile?.profileId !== undefined && profile?.profileId !== null) {
        possibleProfileIds.push(profile.profileId);
        const numPId = Number(profile.profileId);
        if (!isNaN(numPId)) possibleProfileIds.push(numPId);
        possibleProfileIds.push(String(profile.profileId));
      }
      const profileIdList = Array.from(new Set(possibleProfileIds));

      const possibleCampaignIds = [campaignId];
      const numCId = Number(campaignId);
      if (!isNaN(numCId)) possibleCampaignIds.push(numCId);
      possibleCampaignIds.push(String(campaignId));
      const campaignIdList = Array.from(new Set(possibleCampaignIds));

      const andConditions = [
        {
          $or: [
            { campaign_id: { $in: campaignIdList } },
            { "data.campaign_id": { $in: campaignIdList } },
          ],
        },
        {
          $or: [
            { dataset_id: "ads-campaign-management-campaigns" },
            { "data.dataset_id": "ads-campaign-management-campaigns" },
          ],
        },
      ];

      if (profileIdList.length > 0) {
        andConditions.push({
          $or: [
            { profileId: { $in: profileIdList } },
            { profile_id: { $in: profileIdList } },
            { "data.profile_id": { $in: profileIdList } },
          ],
        });
      }

      const prevRecord = await bidDataSchema
        .findOne({
          configId: profile.configId,
          $and: andConditions,
        })
        .sort({ last_updated_date_time: -1, createdAt: -1 })
        .lean();

      if (prevRecord) {
        let prevParsed = prevRecord;
        if (typeof prevRecord.data === "string") {
          try {
            prevParsed = { ...JSON.parse(prevRecord.data), ...prevRecord };
          } catch (err) { }
        } else if (prevRecord.data && typeof prevRecord.data === "object") {
          prevParsed = { ...prevRecord.data, ...prevRecord };
        }

        const numericProfileId = Number(profile.profileId) || profile.profileId;
        const numericCampaignId = Number(campaignId) || campaignId;

        // Compare budget safely
        const oldBudget = prevParsed?.budgets?.[0]?.budget_value?.monetary_budget_value?.monetary_budget?.value;
        const newBudget = parsedData?.budgets?.[0]?.budget_value?.monetary_budget_value?.monetary_budget?.value;
        if (
          oldBudget !== undefined &&
          oldBudget !== null &&
          oldBudget !== "" &&
          newBudget !== undefined &&
          newBudget !== null &&
          newBudget !== "" &&
          !isNaN(Number(oldBudget)) &&
          !isNaN(Number(newBudget)) &&
          Number(oldBudget) !== Number(newBudget)
        ) {
          const existingChange = await campaignChangeHistorySchema.findOne({
            configId: profile.configId,
            profileId: numericProfileId,
            changeLevel: numericCampaignId,
            changeType: "Update Budget",
            newValue: String(newBudget),
            createdAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
          }).lean();

          if (!existingChange) {
            await campaignChangeHistorySchema.create({
              configId: profile.configId,
              profileId: numericProfileId,
              changeLevel: numericCampaignId,
              changeType: "Update Budget",
              oldValue: String(oldBudget),
              newValue: String(newBudget),
              updatedFrom: "Amazon Stream",
              type: "SP",
            });
          }
        }

        // Status observations were persisted before the message dedup marker above.

        // Compare placement adjustments safely
        const oldPlacements = prevParsed?.optimizations?.bid_settings?.bid_adjustments?.placement_bid_adjustments || [];
        const newPlacements = parsedData?.optimizations?.bid_settings?.bid_adjustments?.placement_bid_adjustments || [];
        const placementNames = {
          TOP_OF_SEARCH: "Top of Search",
          REST_OF_SEARCH: "Rest of Search",
          PRODUCT_PAGE: "Product Pages",
        };
        for (const newAdj of newPlacements) {
          const oldAdj = oldPlacements.find((o) => o.placement === newAdj.placement);
          if (
            oldAdj &&
            oldAdj.percentage !== undefined &&
            newAdj.percentage !== undefined &&
            oldAdj.percentage !== newAdj.percentage
          ) {
            const pName = placementNames[newAdj.placement] || newAdj.placement;
            const changeType = `Update ${pName} Placement Bid`;
            const existingAdj = await campaignChangeHistorySchema.findOne({
              configId: profile.configId,
              profileId: numericProfileId,
              changeLevel: numericCampaignId,
              changeType,
              newValue: `${newAdj.percentage}%`,
              createdAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
            }).lean();

            if (!existingAdj) {
              await campaignChangeHistorySchema.create({
                configId: profile.configId,
                profileId: numericProfileId,
                changeLevel: numericCampaignId,
                changeType,
                oldValue: `${oldAdj.percentage}%`,
                newValue: `${newAdj.percentage}%`,
                updatedFrom: "Amazon Stream",
                type: "SP",
              });
            }
          }
        }
      }
    }
  } catch (changeErr) {
    ams_write_logs({
      message: `[updateCampaignManagementData ChangeHistory] ${changeErr?.message || changeErr}`,
      log_type: "error",
    });
  }

    await saveBidDataOnce(profile, parsedData, idempotencyKey);

    if (useLease) {
      await markMessageCompleted(processedSQSMessageSchema, idempotencyKey, leaseOwner, { managementApplied: true });
    } else if (idempotencyKey) {
      try {
        await new processedSQSMessageSchema({ idempotencyId: idempotencyKey }).save();
      } catch (dupErr) {
        const isDup = dupErr?.code === 11000 || dupErr?.code === 11001 || (typeof dupErr?.message === "string" && dupErr.message.includes("E11000"));
        if (!isDup) throw dupErr;
      }
    }
  } catch (e) {
    if (useLease) {
      await releaseMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner).catch(() => {});
    }
    ams_write_logs({
      message: `[updateCampaignManagementData Save] ${e?.message || e}`,
      log_type: "error",
    });
    throw e;
  }

  return true;
}

async function updateAdgroupManagementData(data, profile) {
  let parsedData = data;
  if (typeof data === "string") {
    try {
      parsedData = JSON.parse(data);
    } catch (err) {
      parsedData = data;
    }
  }

  const idempotencyKey = parsedData?.idempotency_id ? String(parsedData.idempotency_id) : null;
  const useLease = Boolean(
    idempotencyKey &&
    typeof processedSQSMessageSchema?.findOneAndUpdate === "function" &&
    typeof acquireMessageLease === "function",
  );
  const leaseOwner = useLease ? `staged-ag-mgmt-${process.pid}-${Math.random().toString(36).slice(2, 10)}` : null;

  if (useLease) {
    const lease = await acquireMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner);
    if (lease.status === "COMPLETED") return true;
    if (lease.status === "BUSY") throw new Error(`Adgroup management message ${idempotencyKey} is currently leased`);
  }

  try {
    try {
      const adGroupId = parsedData?.ad_group_id || parsedData?.adGroupId || parsedData?.data?.ad_group_id;
    const campaignId = parsedData?.campaign_id || parsedData?.campaignId || parsedData?.data?.campaign_id;

    if (adGroupId && profile?.configId) {
      const possibleProfileIds = [];
      if (profile?.profileId !== undefined && profile?.profileId !== null) {
        possibleProfileIds.push(profile.profileId);
        const numPId = Number(profile.profileId);
        if (!isNaN(numPId)) possibleProfileIds.push(numPId);
        possibleProfileIds.push(String(profile.profileId));
      }
      const profileIdList = Array.from(new Set(possibleProfileIds));

      const possibleAdGroupIds = [adGroupId];
      const numAId = Number(adGroupId);
      if (!isNaN(numAId)) possibleAdGroupIds.push(numAId);
      possibleAdGroupIds.push(String(adGroupId));
      const adGroupIdList = Array.from(new Set(possibleAdGroupIds));

      const andConditions = [
        {
          $or: [
            { ad_group_id: { $in: adGroupIdList } },
            { "data.ad_group_id": { $in: adGroupIdList } },
          ],
        },
        {
          $or: [
            { dataset_id: "ads-campaign-management-adgroups" },
            { dataset_id: "adgroups" },
            { "data.dataset_id": "ads-campaign-management-adgroups" },
            { "data.dataset_id": "adgroups" },
          ],
        },
      ];

      if (campaignId) {
        const possibleCampaignIds = [campaignId];
        const numCId = Number(campaignId);
        if (!isNaN(numCId)) possibleCampaignIds.push(numCId);
        possibleCampaignIds.push(String(campaignId));
        andConditions.push({
          $or: [
            { campaign_id: { $in: Array.from(new Set(possibleCampaignIds)) } },
            { "data.campaign_id": { $in: Array.from(new Set(possibleCampaignIds)) } },
          ],
        });
      }

      if (profileIdList.length > 0) {
        andConditions.push({
          $or: [
            { profileId: { $in: profileIdList } },
            { profile_id: { $in: profileIdList } },
            { "data.profile_id": { $in: profileIdList } },
          ],
        });
      }

      const prevRecord = await bidDataSchema
        .findOne({
          configId: profile.configId,
          $and: andConditions,
        })
        .sort({ last_updated_date_time: -1, createdAt: -1 })
        .lean();

      if (prevRecord) {
        let prevParsed = prevRecord;
        if (typeof prevRecord.data === "string") {
          try {
            prevParsed = { ...JSON.parse(prevRecord.data), ...prevRecord };
          } catch (err) { }
        } else if (prevRecord.data && typeof prevRecord.data === "object") {
          prevParsed = { ...prevRecord.data, ...prevRecord };
        }

        const numericProfileId = Number(profile.profileId) || profile.profileId;
        const numericCampaignId = Number(campaignId) || campaignId;
        const numericAdGroupId = Number(adGroupId) || adGroupId;

        // Compare default bid safely
        const oldDefaultBid = prevParsed?.default_bid?.bid !== undefined ? prevParsed.default_bid.bid : (typeof prevParsed?.default_bid === "number" ? prevParsed.default_bid : undefined);
        const newDefaultBid = parsedData?.default_bid?.bid !== undefined ? parsedData.default_bid.bid : (typeof parsedData?.default_bid === "number" ? parsedData.default_bid : undefined);

        if (
          oldDefaultBid !== undefined &&
          oldDefaultBid !== null &&
          oldDefaultBid !== "" &&
          newDefaultBid !== undefined &&
          newDefaultBid !== null &&
          newDefaultBid !== "" &&
          !isNaN(Number(oldDefaultBid)) &&
          !isNaN(Number(newDefaultBid)) &&
          Number(oldDefaultBid) !== Number(newDefaultBid)
        ) {
          const existingBidChange = await campaignChangeHistorySchema.findOne({
            configId: profile.configId,
            profileId: numericProfileId,
            changeLevel: numericCampaignId,
            adGroupId: numericAdGroupId,
            changeType: "Update Default Bid",
            newValue: String(newDefaultBid),
            createdAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
          }).lean();

          if (!existingBidChange) {
            await campaignChangeHistorySchema.create({
              configId: profile.configId,
              profileId: numericProfileId,
              changeLevel: numericCampaignId,
              adGroupId: numericAdGroupId,
              changeType: "Update Default Bid",
              oldValue: String(oldDefaultBid),
              newValue: String(newDefaultBid),
              updatedFrom: "Amazon Stream",
              type: "SP",
            });
          }
        }

        // Compare state safely
        if (
          prevParsed?.state &&
          parsedData?.state &&
          prevParsed.state !== parsedData.state
        ) {
          const existingStateChange = await campaignChangeHistorySchema.findOne({
            configId: profile.configId,
            profileId: numericProfileId,
            changeLevel: numericCampaignId,
            adGroupId: numericAdGroupId,
            changeType: "Update AdGroup State",
            newValue: parsedData.state,
            createdAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
          }).lean();

          if (!existingStateChange) {
            await campaignChangeHistorySchema.create({
              configId: profile.configId,
              profileId: numericProfileId,
              changeLevel: numericCampaignId,
              adGroupId: numericAdGroupId,
              changeType: "Update AdGroup State",
              oldValue: prevParsed.state,
              newValue: parsedData.state,
              updatedFrom: "Amazon Stream",
              type: "SP",
            });
          }
        }
      }
    }
  } catch (changeErr) {
    ams_write_logs({
      message: `[updateAdgroupManagementData ChangeHistory] ${changeErr?.message || changeErr}`,
      log_type: "error",
    });
  }

    await saveBidDataOnce(profile, parsedData, idempotencyKey);

    if (useLease) {
      await markMessageCompleted(processedSQSMessageSchema, idempotencyKey, leaseOwner, { managementApplied: true });
    } else if (idempotencyKey) {
      try {
        await new processedSQSMessageSchema({ idempotencyId: idempotencyKey }).save();
      } catch (dupErr) {
        if (!isDuplicateKeyError(dupErr)) throw dupErr;
      }
    }
  } catch (e) {
    if (useLease) {
      await releaseMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner).catch(() => {});
    }
    ams_write_logs({
      message: `[updateAdgroupManagementData Save] ${e?.message || e}`,
      log_type: "error",
    });
    throw e;
  }

  return true;
}

async function updateTargetManagementData(data, profile) {
  let parsedData = data;
  if (typeof data === "string") {
    try {
      parsedData = JSON.parse(data);
    } catch (err) {
      parsedData = data;
    }
  }

  const idempotencyKey = parsedData?.idempotency_id ? String(parsedData.idempotency_id) : null;
  const useLease = Boolean(
    idempotencyKey &&
    typeof processedSQSMessageSchema?.findOneAndUpdate === "function" &&
    typeof acquireMessageLease === "function",
  );
  const leaseOwner = useLease ? `staged-tgt-mgmt-${process.pid}-${Math.random().toString(36).slice(2, 10)}` : null;

  if (useLease) {
    const lease = await acquireMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner);
    if (lease.status === "COMPLETED") return true;
    if (lease.status === "BUSY") throw new Error(`Target management message ${idempotencyKey} is currently leased`);
  }

  try {
    // 1. Maintain backward compatibility with bidData
    await saveBidDataOnce(profile, parsedData, idempotencyKey);

    // 2. Save structured record in targetingHistory table
    const rawTargetId = String(parsedData?.target_id || parsedData?.targetId || "");
    const campaignId = String(parsedData?.campaign_id || parsedData?.campaignId || "");
    const adGroupId = String(parsedData?.ad_group_id || parsedData?.adGroupId || "");
    const adProduct = parsedData?.ad_product || "SPONSORED_PRODUCTS";
    const targetType = parsedData?.target_type || "";
    const matchType =
      parsedData?.target_details?.theme_target?.match_type ||
      parsedData?.target_details?.keyword_target?.match_type ||
      parsedData?.match_type ||
      "";
    const state = parsedData?.state || "";
    const currencyCode = parsedData?.bid?.currency_code || parsedData?.currency_code || "";
    const lastUpdated = parsedData?.last_updated_date_time || parsedData?.creation_date_time || new Date().toISOString();

    let newBid = null;
    if (parsedData?.bid?.bid !== undefined && parsedData?.bid?.bid !== null && !isNaN(Number(parsedData.bid.bid))) {
      newBid = Number(parsedData.bid.bid);
    } else if (typeof parsedData?.bid === "number" && !isNaN(parsedData.bid)) {
      newBid = parsedData.bid;
    }

    const possibleProfileIds = [];
    if (profile?.profileId !== undefined && profile?.profileId !== null) {
      possibleProfileIds.push(profile.profileId);
      const numPId = Number(profile.profileId);
      if (!isNaN(numPId)) possibleProfileIds.push(numPId);
      possibleProfileIds.push(String(profile.profileId));
    }
    const profileIdList = Array.from(new Set(possibleProfileIds));

    // Look up target metadata for targeting text strictly within the same profile & campaign
    let targetingText = "";
    let targetDoc = null;
    if (rawTargetId) {
      const cleanTId = rawTargetId.replace(/^[TK]-/, "");
      const possibleIds = [rawTargetId, cleanTId, `T-${cleanTId}`, `K-${cleanTId}`];
      let targetModel = targetingSchema;
      if (adProduct === "SPONSORED_BRANDS") targetModel = sbTargetingSchema;
      else if (adProduct === "SPONSORED_DISPLAY") targetModel = sdTargetingSchema;

      const targetFilter = {
        targetId: { $in: possibleIds },
        ...(profile?.configId ? { configId: profile.configId } : {}),
      };

      if (profileIdList.length > 0) {
        targetFilter.$or = [
          { profileId: { $in: profileIdList } },
          { profile_id: { $in: profileIdList } },
        ];
      }

      if (campaignId) {
        const possibleCIds = [campaignId];
        const numCId = Number(campaignId);
        if (!isNaN(numCId)) possibleCIds.push(numCId);
        possibleCIds.push(String(campaignId));
        targetFilter.campaignId = { $in: Array.from(new Set(possibleCIds)) };
      }

      if (adGroupId) {
        const possibleAIds = [adGroupId];
        const numAId = Number(adGroupId);
        if (!isNaN(numAId)) possibleAIds.push(numAId);
        possibleAIds.push(String(adGroupId));
        targetFilter.adGroupId = { $in: Array.from(new Set(possibleAIds)) };
      }

      targetDoc = await targetModel
        .findOne(targetFilter)
        .sort({ reportDate: -1, createdAt: -1, createdDate: -1 })
        .lean();

      if (targetDoc) {
        targetingText = targetDoc.targeting || targetDoc.keywordText || "";
      }
    }

    const cleanTargetId = rawTargetId.replace(/^[TK]-/, "");

    // Look up previous bid from targetingHistory to populate oldBid
    // strictly within the same configId, profileId, campaignId, and targetId
    let oldBid = null;
    let prevRecord = null;
    if (rawTargetId) {
      const historyAndConditions = [
        {
          $or: [
            { targetId: cleanTargetId },
            { targetId: rawTargetId },
            { target_id: cleanTargetId },
            { target_id: rawTargetId },
          ],
        },
      ];

      if (profileIdList.length > 0) {
        historyAndConditions.push({
          $or: [
            { profileId: { $in: profileIdList } },
            { profile_id: { $in: profileIdList } },
          ],
        });
      }

      if (campaignId) {
        const possibleCIds = [campaignId];
        const numCId = Number(campaignId);
        if (!isNaN(numCId)) possibleCIds.push(numCId);
        possibleCIds.push(String(campaignId));
        historyAndConditions.push({
          $or: [
            { campaignId: { $in: Array.from(new Set(possibleCIds)) } },
            { campaign_id: { $in: Array.from(new Set(possibleCIds)) } },
          ],
        });
      }

      if (adGroupId) {
        const possibleAIds = [adGroupId];
        const numAId = Number(adGroupId);
        if (!isNaN(numAId)) possibleAIds.push(numAId);
        possibleAIds.push(String(adGroupId));
        historyAndConditions.push({
          $or: [
            { adGroupId: { $in: Array.from(new Set(possibleAIds)) } },
            { ad_group_id: { $in: Array.from(new Set(possibleAIds)) } },
          ],
        });
      }

      prevRecord = await targetingHistorySchema
        .findOne({
          ...(profile?.configId ? { configId: profile.configId } : {}),
          $and: historyAndConditions,
        })
        .sort({ last_updated_date_time: -1, createdAt: -1 })
        .lean();

      if (prevRecord && prevRecord.bid !== undefined && prevRecord.bid !== null && !isNaN(Number(prevRecord.bid))) {
        oldBid = Number(prevRecord.bid);
      } else if (targetDoc && (targetDoc.keywordBid !== undefined || targetDoc.bid !== undefined)) {
        const docBid = Number(targetDoc.keywordBid || targetDoc.bid);
        if (!isNaN(docBid)) {
          oldBid = docBid;
        }
      }
    }

    // 2. DEDUPLICATION:
    // If targetingHistory already has an entry for this target with the same new bid
    // (e.g. user just updated bid from our portal, or identical AMS event received),
    // DO NOT insert a duplicate entry in targetingHistory!
    if (newBid !== null && prevRecord && Number(prevRecord.bid) === Number(newBid)) {
      if (useLease) {
        await markMessageCompleted(processedSQSMessageSchema, idempotencyKey, leaseOwner, { managementApplied: true });
      } else if (idempotencyKey) {
        try {
          await new processedSQSMessageSchema({ idempotencyId: idempotencyKey }).save();
        } catch (dupErr) {
          if (!isDuplicateKeyError(dupErr)) throw dupErr;
        }
      }
      return true;
    }

    // Store directly at root level without any data wrapper or duplicate snake_case keys
    const {
      data: _unusedData,
      target_id: _unusedTargetId,
      campaign_id: _unusedCampaignId,
      ad_group_id: _unusedAdGroupId,
      currency_code: _unusedCurrencyCode,
      acos: _unusedAcos,
      oldAcos: _unusedOldAcos,
      ...cleanFields
    } = (typeof parsedData === "object" && parsedData !== null) ? parsedData : {};

    await new targetingHistorySchema({
      configId: profile?.configId,
      profileId: Number(profile?.profileId) || profile?.profileId,
      ...cleanFields,
      targetId: cleanTargetId,
      campaignId,
      adGroupId,
      adProduct,
      targetType,
      matchType,
      targeting: targetingText,
      state,
      bid: newBid !== null ? newBid : 0,
      oldBid: (oldBid !== null && !isNaN(oldBid)) ? oldBid : null,
      currencyCode,
      last_updated_date_time: lastUpdated,
      creation_date_time: parsedData?.creation_date_time || "",
      source: "Amazon Marketing Stream",
    }).save();

    if (useLease) {
      await markMessageCompleted(processedSQSMessageSchema, idempotencyKey, leaseOwner, { managementApplied: true });
    } else if (idempotencyKey) {
      try {
        await new processedSQSMessageSchema({ idempotencyId: idempotencyKey }).save();
      } catch (dupErr) {
        if (!isDuplicateKeyError(dupErr)) throw dupErr;
      }
    }
  } catch (historyErr) {
    if (useLease) {
      await releaseMessageLease(processedSQSMessageSchema, idempotencyKey, leaseOwner).catch(() => {});
    }
    ams_write_logs({
      message: `[updateTargetManagementData Save targetingHistory] ${historyErr?.message || historyErr}`,
      log_type: "error",
    });
    throw historyErr;
  }

  return true;
}


exports.getCampaignBidThreshold = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const { profileId, campaignId } = req.body;

    const bidThreshold = await campaignBidThresholdSchema
      .findOne({
        configId,
        profileId,
        campaignId,
      })
      .lean();

    return res.status(200).json({
      isSuccess: true,
      message: "Data fetch successfully",
      data: bidThreshold,
    });
  } catch (error) {
    write_logs({ message: `[getCampaignBidThreshold Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(500).json({
      isSuccess: false,
      message: "Something went wrong",
      error: "An internal server error occurred",
    });
  }
};

exports.saveCamapignBidThreshold = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const { profileId, campaignId, minBid, maxBid, targetACOS } = req.body;

    const thresholdScope = { configId, profileId, campaignId };
    const bidFields = ["minBid", "maxBid", "targetACOS"];
    const previousValue = await readAuditValues(campaignBidThresholdSchema, thresholdScope, bidFields);
    const updatedThreshold = await campaignBidThresholdSchema
      .findOneAndUpdate(
        thresholdScope,
        {
          $set: {
            maxBid,
            minBid,
            targetACOS,
          },
        },
        { new: true, upsert: true },
      )
      .lean();

    const campaign = await campaignsSchema.findOne({
      configId,
      profileId,
      campaignId,
    });
    await logAudit(
      "CAMPAIGN_BID_THRESHOLD",
      `Campaign ${campaign?.name || campaignId} bid threshold saved successfully.`,
      {
        configId, profileId, campaignId, resourceType: "campaign", resourceId: String(campaignId),
        previousValue, newValue: auditValues(updatedThreshold, bidFields),
        campaignName: campaign?.name,
        minBid,
        maxBid,
        targetACOS,
      },
      req?.user?.id,
    );

    return res.status(200).json({
      isSuccess: true,
      message: "Data saved successfully",
    });
  } catch (error) {
    write_logs({ message: `[saveCamapignBidThreshold Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(500).json({
      isSuccess: false,
      message: "Something went wrong",
      error: "An internal server error occurred",
    });
  }
};

exports.removePausedCampaignFromRules = async () => {
  cron_logs({
    message: `India Time = ${moment()
      .tz("Asia/Kolkata")
      .format("HH:mm")} removePausedCampaignFromRules`,
    log_type: "info",
  });

  try {
    const getProfileId = await getActivePlanProfiles();
    const listPromises = getProfileId.map((profile) =>
      limit(async () => {
        const reportDate = moment.tz(profile.timezone).format("YYYY-MM-DD");

        const spCampaigns = await campaignsSchema
          .find({
            configId: profile.configId,
            profileId: profile.profileId,
            reportDate,
            status: { $in: ["PAUSED", "ARCHIVED"] },
          })
          .lean();

        const sbCampaigns = await sbCampaignsSchema
          .find({
            configId: profile.configId,
            profileId: profile.profileId,
            reportDate,
            status: { $in: ["PAUSED", "ARCHIVED"] },
          })
          .lean();

        const sdCampaigns = await sdCampaignsSchema
          .find({
            configId: profile.configId,
            profileId: profile.profileId,
            reportDate,
            status: { $in: ["PAUSED", "ARCHIVED"] },
          })
          .lean();

        if (
          spCampaigns.length > 0 ||
          sbCampaigns.length > 0 ||
          sdCampaigns.length > 0
        ) {
          const pausedSPCampaignIds = spCampaigns.map((cp) => cp.campaignId);
          const pausedSBCampaignIds = sbCampaigns.map((cp) => cp.campaignId);
          const pausedSDCampaignIds = sdCampaigns.map((cp) => cp.campaignId);

          const budgetRuleResult = await budgetRulesSchema.updateMany(
            {
              configId: profile.configId,
              profileId: profile.profileId,
            },
            {
              $pull: {
                "campaignIds.SP": { $in: pausedSPCampaignIds },
                "campaignIds.SB": { $in: pausedSBCampaignIds },
                "campaignIds.SD": { $in: pausedSDCampaignIds },
              },
            },
          );

          const targetingRuleResult = await targetingRuleSchema.updateMany(
            {
              configId: profile.configId,
              profileId: profile.profileId,
            },
            {
              $pull: {
                "campaignIds.SP": { $in: pausedSPCampaignIds },
                "campaignIds.SB": { $in: pausedSBCampaignIds },
                "campaignIds.SD": { $in: pausedSDCampaignIds },
              },
            },
          );

          const placementRuleResult = await placementRulesSchema.updateMany(
            {
              configId: profile.configId,
              profileId: profile.profileId,
            },
            {
              $pull: {
                "campaignIds.SP": { $in: pausedSPCampaignIds },
                "campaignIds.SB": { $in: pausedSBCampaignIds },
                "campaignIds.SD": { $in: pausedSDCampaignIds },
              },
            },
          );
        }

        const createCronHistory = new cronJobHistorySchema({
          configId: profile.configId,
          profileId: profile.profileId,
          cronName: "Rules Update",
          status: "COMPLETED",
          historyDate: reportDate,
        });
        await createCronHistory.save();
      }),
    );

    await Promise.all(listPromises);
    cron_logs({
      message: "Removed Paused Campaigns from rules successfully.",
      log_type: "info",
    });
  } catch (error) {
    cron_logs({
      message: `Removed Paused Campaigns from rules, Error: ${error}`,
      log_type: "error",
    });
  }
};

exports.getPLHistory = async (req, res) => {
  const configId = req?.config?.configId;

  try {
    let { profileId } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required." });
    }

    const pipeline = [
      { $match: { configId, profileId: Number(profileId) } },
      { $sort: { createdAt: -1 } },
      {
        $project: {
          _id: 1,
          profileId: 1,
          units: "$totalUnitsOrdered",
          revenue: "$totalOrderedProductSales",
          cogs: "$totalProductCosts",
          amazonFees: "$totalAmazonFees",
          shipping: "$totalAmazonExp",
          itemFees: "$itemFees",
          adSpend: "$totalAdvertisingSpend",
          netPL: "$netProfit",
          profitPercent: "$profitPercentage",
          tcos: "$tcos",
          createdAt: 1,
        },
      },
    ];

    const result = await profitLossHistorySchema.aggregate(pipeline);
    const history = result || [];

    return res.status(200).send({
      isSuccess: true,
      message: "P/L History fetched successfully",
      data: history,
    });
  } catch (error) {
    write_logs({ message: `[getPLHistory Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.savePLHistory = async (req, res) => {
  const configId = req?.config?.configId;
  try {
    let {
      profileId,
      units,
      revenue,
      cogs,
      amazonFees,
      shipping,
      itemFees,
      adSpend,
      netPL,
      profitPercent,
      tcos,
    } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required." });
    }

    const newItem = new profitLossHistorySchema({
      configId,
      profileId,
      totalUnitsOrdered: units,
      totalOrderedProductSales: revenue,
      totalProductCosts: cogs,
      totalAmazonFees: amazonFees,
      totalAmazonExp: shipping,
      itemFees,
      totalAdvertisingSpend: adSpend,
      netProfit: netPL,
      profitPercentage: profitPercent,
      tcos,
    });
    await newItem.save();

    return res.status(200).send({
      isSuccess: true,
      message: "History Saved Successfully!",
    });
  } catch (error) {
    write_logs({ message: `[savePLHistory Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.removePLHistory = async (req, res) => {
  const configId = req?.config?.configId;

  try {
    const { profileId, ids } = req.body;

    if (!profileId) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "Profile id required." });
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      return res
        .status(203)
        .send({ isSuccess: false, message: "History ids required." });
    }

    const result = await profitLossHistorySchema.deleteMany({
      _id: { $in: ids },
      configId,
      profileId: Number(profileId),
    });

    return res.status(200).send({
      isSuccess: true,
      message: "History removed successfully!",
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    write_logs({ message: `[removePLHistory Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: "Something went wrong, please try again!",
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.cronMaxBidSetting = async () => {
  cron_logs({
    message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronMaxBidSetting`,
    log_type: "info",
  });

  try {
    const profiles = await profileSchema.find({ isActive: true }).lean();
    await Promise.all(
      profiles.map((profile) =>
        limit(async () => {
          const reportDate = moment.tz(profile.timezone).format("YYYY-MM-DD");

          const pipeline = [
            {
              $match: {
                configId: profile?.configId,
                profileId: profile?.profileId,
                status: "ENABLED",
                reportDate,
              },
            },
            {
              $lookup: {
                from: "product_ads",
                let: { campaignId: "$campaignId" },
                pipeline: [
                  {
                    $match: {
                      $expr: {
                        $and: [
                          { $eq: ["$campaignId", "$$campaignId"] },
                          { $eq: ["$profileId", profile?.profileId] },
                          { $eq: ["$configId", profile?.configId] },
                          { $eq: ["$reportDate", reportDate] },
                        ],
                      },
                    },
                  },
                  { $match: { asins: { $ne: null } } },
                  { $project: { asins: 1 } },
                ],
                as: "productAds",
              },
            },
            { $unwind: "$productAds" },
            {
              $lookup: {
                from: "products",
                let: { asin: "$productAds.asins" },
                pipeline: [
                  {
                    $match: {
                      $expr: {
                        $and: [
                          { $eq: ["$asin", "$$asin"] },
                          { $eq: ["$profileId", profile?.profileId] },
                          { $eq: ["$configId", profile?.configId] },
                          { $eq: ["$reportDate", reportDate] },
                          { $gt: ["$amount", 0] },
                        ],
                      },
                    },
                  },
                  { $sort: { amount: 1 } },
                  { $limit: 1 },
                ],
                as: "products",
              },
            },
            { $unwind: "$products" },
            {
              $group: {
                _id: "$campaignId",
                name: { $first: "$name" },
                lowestProduct: {
                  $first: {
                    asin: "$products.asin",
                    amount: "$products.amount",
                  },
                },
                minPrice: { $min: "$products.amount" },
              },
            },
            {
              $project: {
                campaignId: "$_id",
                name: 1,
                asin: "$lowestProduct.asin",
                productPrice: "$minPrice",
                _id: 0,
              },
            },
          ];

          const campaignData = await campaignsSchema.aggregate(pipeline);

          if (!campaignData.length) {
            return;
          }

          const defaultSetting = await camapignSetting
            .findOne({
              configId: profile.configId,
              profileId: profile.profileId,
            })
            .lean();
          const thresholds = await campaignBidThresholdSchema
            .find({ configId: profile.configId, profileId: profile.profileId })
            .lean();

          const thresholdMap = new Map();
          thresholds.forEach((t) => {
            thresholdMap.set(t.campaignId, t);
          });

          const bulkOps = [];
          const auditEntries = [];

          await Promise.all(
            campaignData.map(async (row) => {
              const threshold = thresholdMap.get(row?.campaignId);
              const targetACOS =
                threshold?.targetACOS ||
                defaultSetting?.bidLimitTargetACOS ||
                0;

              if (!targetACOS) return;

              const maxBid = Number(
                (row.productPrice * (targetACOS / 100)).toFixed(2),
              );

              auditEntries.push({
                event: "CAMPAIGN_BID_THRESHOLD", actorType: "system", source: "worker",
                configId: profile.configId, profileId: profile.profileId,
                resourceType: "campaign", resourceId: String(row.campaignId),
                message: "Scheduled campaign bid threshold updated",
                previousValue: auditValues(threshold, ["maxBid", "targetACOS"]),
                newValue: { maxBid, targetACOS },
                metadata: { campaignName: row.name },
              });

              bulkOps.push({
                updateOne: {
                  filter: {
                    configId: profile.configId,
                    profileId: profile.profileId,
                    campaignId: row.campaignId,
                  },
                  update: { $set: { maxBid, targetACOS } },
                  upsert: true,
                },
              });
            }),
          );

          if (bulkOps.length) {
            await campaignBidThresholdSchema.bulkWrite(bulkOps);
            await logAuditBatch(auditEntries);
          }

          const createCronHistory = new cronJobHistorySchema({
            configId: profile.configId,
            profileId: profile.profileId,
            cronName: "Max Bid Setting",
            status: "COMPLETED",
            historyDate: moment().tz(profile.timezone).format("YYYY-MM-DD"),
          });
          await createCronHistory.save();
        }),
      ),
    );

    cron_logs({
      message: "cronMaxBidSetting completed successfully",
      log_type: "info",
    });
  } catch (error) {
    cron_logs({
      message: `cronMaxBidSetting error: ${error.message}`,
      log_type: "error",
    });
  }
};

exports.calculateCampaignMaxBid = async (req, res) => {
  const configId = req.body.configId || req.query.configId || req?.config?.configId || req?.headers?.["x-config-id"];
  try {
    const { profileId, campaignId, targetACOS } = req.body;
    const profile = await profileSchema.findOne({ profileId: Number(profileId), ...(configId && { configId }) }).lean();
    const reportDate = moment.tz(profile.timezone).format("YYYY-MM-DD");

    const pipeline = [
      {
        $match: {
          configId: profile?.configId,
          profileId: profile?.profileId,
          campaignId,
          reportDate,
        },
      },
      {
        $lookup: {
          from: "product_ads",
          let: { campaignId: "$campaignId" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$campaignId", "$$campaignId"] },
                    { $eq: ["$profileId", profile?.profileId] },
                    { $eq: ["$configId", profile?.configId] },
                    { $eq: ["$reportDate", reportDate] },
                  ],
                },
              },
            },
            { $match: { asins: { $ne: null } } },
            { $project: { asins: 1 } },
          ],
          as: "productAds",
        },
      },
      { $unwind: "$productAds" },
      {
        $lookup: {
          from: "products",
          let: { asin: "$productAds.asins" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$asin", "$$asin"] },
                    { $eq: ["$profileId", profile?.profileId] },
                    { $eq: ["$configId", profile?.configId] },
                    { $eq: ["$reportDate", reportDate] },
                    { $gt: ["$amount", 0] },
                  ],
                },
              },
            },
            { $sort: { amount: 1 } },
            { $limit: 1 },
          ],
          as: "products",
        },
      },
      { $unwind: "$products" },
      {
        $group: {
          _id: "$campaignId",
          name: { $first: "$name" },
          lowestProduct: {
            $first: { asin: "$products.asin", amount: "$products.amount" },
          },
          minPrice: { $min: "$products.amount" },
        },
      },
      {
        $project: {
          campaignId: "$_id",
          name: 1,
          asin: "$lowestProduct.asin",
          productPrice: "$minPrice",
          _id: 0,
        },
      },
    ];

    const campaignData = await campaignsSchema.aggregate(pipeline);
    if (!campaignData.length) {
      return res.status(200).send({
        isSuccess: false,
        message: `No product ads found.`,
      });
    }

    const campaign = campaignData[0];
    const maxBid = Number(
      (campaign.productPrice * (targetACOS / 100)).toFixed(2),
    );

    return res.status(200).send({
      isSuccess: true,
      message: `Max bid updated successfully.`,
      maxBid: maxBid,
    });
  } catch (error) {
    write_logs({ message: `[calculateCampaignMaxBid Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: `Something went wrong while updating campaign status, please try again!`,
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.addTargetings = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const { items = [], profileId } = req.body;
    // {
    //   searchTerm: "test",
    //   campaignId: 123,
    //   adGroupId: 123,
    //   suggestedBid: 12,
    //   type: "EXACT" | "PHASE" | "BROAD"
    // }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    if (!items.length) {
      return res
        .status(400)
        .json({ isSuccess: false, message: "No items provided" });
    }

    const results = [];

    for (const item of items) {
      let response = await AddToTargeting(
        item?.campaignType,
        item,
        profile,
        checkConfigAds,
        [item?.type],
      );
      results.push({
        _id: item._id,
        ...response,
      });

      const campaign = await campaignsSchema.findOne({
        configId,
        profileId,
        campaignId: item?.campaignId,
      }).lean();
      const adGroup = await adGroupsSchema.findOne({
        configId,
        profileId,
        adGroupId: item?.adGroupId,
      }).lean();

      await logAudit(
        "SEARCH_TERM_ADD_AS_KEYWORD",
        `Search term added as keyword successfully.`,
        {
          campaignName: campaign?.name,
          adGroupName: adGroup?.name,
          ...item,
          ...response,
        },
        req?.user?.id,
      );
    }

    return res.status(200).send({
      isSuccess: true,
      message: `Keywords added successfully.`,
      results,
    });
  } catch (error) {
    write_logs({ message: `[addTargetings Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: `Something went wrong while adding targetings, please try again!`,
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};

exports.addNegativeTargetings = async (req, res) => {
  try {
    const configId = req?.config?.configId;
    const { items = [], profileId } = req.body;
    // {
    //   searchTerm: "test",
    //   campaignId: 123,
    //   adGroupId: 123,
    //   type: "NEGATIVE_EXACT" | "NEGATIVE_PHRASE"
    // }

    const profile = await getProfile(configId, profileId);
    const checkConfigAds = await getAccessToken(configId);

    if (!items.length) {
      return res
        .status(400)
        .json({ isSuccess: false, message: "No items provided" });
    }

    const results = [];

    for (const item of items) {
      let response = await AddToNegativeTargeting(
        item?.campaignType,
        item,
        profile,
        checkConfigAds,
        [item?.type],
      );
      results.push({
        _id: item._id,
        ...response,
      });

      const campaign = await campaignsSchema.findOne({
        configId,
        profileId,
        campaignId: item?.campaignId,
      }).lean();
      const adGroup = await adGroupsSchema.findOne({
        configId,
        profileId,
        adGroupId: item?.adGroupId,
      }).lean();

      await logAudit(
        "SEARCH_TERM_ADD_AS_NEGATIVE_KEYWORD",
        `Search term added as negative keyword successfully.`,
        {
          campaignName: campaign?.name,
          adGroupName: adGroup?.name,
          ...item,
          ...response,
        },
        req?.user?.id,
      );
    }

    return res.status(200).send({
      isSuccess: true,
      message: `Negative keywords added successfully.`,
      results,
    });
  } catch (error) {
    write_logs({ message: `[addNegativeTargetings Error] ${error?.message || error} [body] ${JSON.stringify(req?.body)}`, log_type: "error" });
    return res.status(203).send({
      message: `Something went wrong while adding negative targetings, please try again!`,
      isSuccess: false,
      error: "An internal server error occurred",
    });
  }
};


const getOutOfBudgetAggregationCondition = () => ({
  $or: [
    { $eq: ["$campaign.campaignStatus", "OUT_OF_BUDGET"] },
    { $eq: ["$campaign.campaignStatus", "out_of_budget"] },
    { $eq: ["$campaign.status", "OUT_OF_BUDGET"] },
    { $eq: ["$campaign.status", "out_of_budget"] },
    { $eq: ["$latestStatus.status", "OUT_OF_BUDGET"] },
    { $eq: ["$latestStatus.status", "out_of_budget"] },
    {
      $gte: [
        { $ifNull: ["$latestStatus.budgetTracking.lastUsagePercentage", { $ifNull: ["$campaign.budgetTracking.lastUsagePercentage", 0] }] },
        100,
      ],
    },
    {
      $and: [
        { $gt: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0] },
        {
          $gte: [
            { $ifNull: ["$latestStatus.budgetTracking.estimatedSpend", { $ifNull: ["$campaign.budgetTracking.estimatedSpend", 0] }] },
            { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
          ],
        },
      ],
    },
    {
      $and: [
        { $gt: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0] },
        {
          $gte: [
            { $ifNull: ["$latestStatus.dailySpend", { $ifNull: ["$campaign.dailySpend", 0] }] },
            { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
          ],
        },
      ],
    },
    {
      $and: [
        { $gt: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0] },
        { $gte: ["$campaign.spend", { $ifNull: ["$latestStatus.budget", "$campaign.budget"] }] },
      ],
    },
    {
      $and: [
        { $gt: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0] },
        { $gte: ["$spend", { $ifNull: ["$latestStatus.budget", "$campaign.budget"] }] },
      ],
    },
    {
      $and: [
        { $gt: [{ $ifNull: ["$latestStatus.timeInBudget", { $ifNull: ["$campaign.timeInBudget", 0] }] }, 0] },
        { $lt: [{ $ifNull: ["$latestStatus.timeInBudget", { $ifNull: ["$campaign.timeInBudget", 100] }] }, 100] },
        { $gt: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0] },
        {
          $or: [
            { $gte: ["$campaign.spend", { $multiply: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0.8] }] },
            { $gte: ["$spend", { $multiply: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0.8] }] },
            { $gte: [{ $ifNull: ["$latestStatus.budgetTracking.estimatedSpend", 0] }, { $multiply: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0.8] }] },
            { $gte: [{ $ifNull: ["$latestStatus.dailySpend", 0] }, { $multiply: [{ $ifNull: ["$latestStatus.budget", "$campaign.budget"] }, 0.8] }] },
          ],
        },
      ],
    },
  ],
});

exports.campaignPipeline = (query, toDate, type = "SP") => {
  const matchStage = {
    $match: query,
  };

  const commonPipeline = [
    matchStage,
    {
      $sort: {
        reportDate: -1,
      },
    },
    {
      $lookup: {
        from: AD_TYPE_COLLECTIONS?.[type]?.["campaign"],
        let: {
          campaignId: "$campaignId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  {
                    $eq: ["$campaignId", "$$campaignId"],
                  },
                ],
              },
            },
          },
          {
            $sort: {
              updatedAt: -1,
            },
          },
          // Get latest before date
          {
            $limit: 1,
          },
        ],
        as: "latestStatus",
      },
    },
    {
      $unwind: "$latestStatus",
    },
    {
      $addFields: {
        campaignStatus: "$latestStatus.status",
      },
    },
    {
      $match: {
        campaignStatus: { $nin: ["ARCHIVED", "archived"] },
        reportDate: {
          $lte: toDate,
        },
      },
    },
    {
      $group: {
        _id: {
          campaignId: "$campaignId",
        },
        campaign: {
          $first: "$$ROOT",
        },
        totalBudget: {
          $sum: "$budget",
        },
        spend: {
          $sum: "$spend",
        },
        sales: {
          $sum: "$sales",
        },
        impressions: {
          $sum: "$impressions",
        },
        clicks: {
          $sum: "$clicks",
        },
        orders: {
          $sum: "$orders",
        },
        timeInBudget: {
          $first: "$timeInBudget",
        },
        configId: {
          $first: "configId",
        },
        profileId: {
          $first: "profileId",
        },
      },
    },
    {
      $project: {
        _id: 0,
        budgetType: "$campaign.budgetType",
        startDate: "$campaign.startDate",
        endDate: "$campaign.endDate",
        daysSinceCreation: {
          $cond: [
            {
              $and: [
                { $ne: ["$campaign.startDate", null] },
                { $ne: ["$campaign.startDate", ""] },
              ],
            },
            {
              $floor: {
                $divide: [
                  {
                    $subtract: [
                      { $toDate: toDate },
                      { $toDate: "$campaign.startDate" },
                    ],
                  },
                  86400000,
                ],
              },
            },
            0,
          ],
        },
        type: "$campaign.type",
        configId: "$campaign.configId",
        profileId: "$campaign.profileId",
        campaignId: "$_id.campaignId",
        targetingType: "$campaign.targetingType",
        costType: "$campaign.costType",
        clicks: 1,
        name: "$campaign.name",
        status: {
          $cond: [
            getOutOfBudgetAggregationCondition(),
            "OUT_OF_BUDGET",
            "$campaign.campaignStatus",
          ],
        },
        isOutOfBudget: {
          $cond: [
            getOutOfBudgetAggregationCondition(),
            true,
            false,
          ],
        },
        budget: { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
        todayBudget: { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
        todaySpend: "$campaign.spend",
        totalBudget: 1,
        timeInBudget: 1,
        cpc: {
          $round: [
            {
              $cond: {
                if: { $gt: ["$clicks", 0] },
                then: { $divide: ["$spend", "$clicks"] },
                else: 0,
              },
            },
            2,
          ],
        },
        ctr: {
          $round: [
            {
              $cond: {
                if: { $gt: ["$impressions", 0] },
                then: { $divide: ["$clicks", "$impressions"] },
                else: 0,
              },
            },
            2,
          ],
        },
        conversionRate: {
          $cond: [
            { $gt: ["$clicks", 0] },
            {
              $round: [
                { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] },
                2,
              ],
            },
            0,
          ],
        },
        impressions: 1,
        orders: 1,
        sales: { $round: ["$sales", 2] },
        spend: { $round: ["$spend", 2] },
        acos: {
          $round: [
            {
              $cond: {
                if: {
                  $gt: ["$sales", 0],
                },
                then: {
                  $multiply: [
                    {
                      $divide: ["$spend", "$sales"],
                    },
                    100,
                  ],
                },
                else: 0,
              },
            },
            2,
          ],
        },
        roas: {
          $round: [
            {
              $cond: {
                if: {
                  $gt: ["$spend", 0],
                },
                then: {
                  $divide: ["$sales", "$spend"],
                },
                else: 9999,
              },
            },
            2,
          ],
        },
      },
    },
    {
      $sort: { acos: -1, updatedAt: -1 },
    },
    // { $match: { roas: { $ne: 9999 } } }
  ];

  return commonPipeline;
};

exports.sbCampaignPipeline = (query, toDate) => {
  const matchStage = {
    $match: query,
  };

  const commonPipeline = [
    matchStage,
    {
      $sort: {
        reportDate: -1,
      },
    },
    {
      $lookup: {
        from: "sbcampaigns",
        let: {
          campaignId: "$campaignId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  {
                    $eq: ["$campaignId", "$$campaignId"],
                  },
                ],
              },
            },
          },
          {
            $sort: {
              updatedAt: -1,
            },
          },
          {
            $limit: 1,
          },
        ],
        as: "latestStatus",
      },
    },
    {
      $unwind: "$latestStatus",
    },
    {
      $addFields: {
        campaignStatus: "$latestStatus.status",
      },
    },
    {
      $match: {
        reportDate: {
          $lte: toDate,
        },
      },
    },
    {
      $group: {
        _id: {
          campaignId: "$campaignId",
        },
        campaign: {
          $first: "$$ROOT",
        },
        spend: {
          $sum: "$spend",
        },
        sales: {
          $sum: "$sales",
        },
        impressions: {
          $sum: "$impressions",
        },
        clicks: {
          $sum: "$clicks",
        },
        orders: {
          $sum: "$orders",
        },
        configId: {
          $first: "configId",
        },
        profileId: {
          $first: "profileId",
        },
      },
    },
    {
      $project: {
        _id: 0,
        budgetType: "$campaign.budgetType",
        startDate: "$campaign.startDate",
        endDate: "$campaign.endDate",
        type: "$campaign.type",
        configId: "$campaign.configId",
        profileId: "$campaign.profileId",
        campaignId: "$_id.campaignId",
        costType: "$campaign.costType",
        clicks: 1,
        name: "$campaign.name",
        status: {
          $cond: [
            getOutOfBudgetAggregationCondition(),
            "OUT_OF_BUDGET",
            "$campaign.campaignStatus",
          ],
        },
        isOutOfBudget: {
          $cond: [
            getOutOfBudgetAggregationCondition(),
            true,
            false,
          ],
        },
        budget: { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
        todayBudget: { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
        todaySpend: "$spend",
        cpc: {
          $round: [
            {
              $cond: {
                if: { $gt: ["$clicks", 0] },
                then: { $divide: ["$spend", "$clicks"] },
                else: 0,
              },
            },
            2,
          ],
        },
        ctr: {
          $round: [
            {
              $cond: {
                if: { $gt: ["$impressions", 0] },
                then: { $divide: ["$clicks", "$impressions"] },
                else: 0,
              },
            },
            2,
          ],
        },
        conversionRate: {
          $cond: [
            { $gt: ["$clicks", 0] },
            {
              $round: [
                { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] },
                2,
              ],
            },
            0,
          ],
        },
        impressions: 1,
        orders: 1,
        sales: { $round: ["$sales", 2] },
        spend: { $round: ["$spend", 2] },
        acos: {
          $round: [
            {
              $cond: {
                if: {
                  $gt: ["$sales", 0],
                },
                then: {
                  $multiply: [
                    {
                      $divide: ["$spend", "$sales"],
                    },
                    100,
                  ],
                },
                else: 0,
              },
            },
            2,
          ],
        },
        roas: {
          $round: [
            {
              $cond: {
                if: {
                  $gt: ["$spend", 0],
                },
                then: {
                  $divide: ["$sales", "$spend"],
                },
                else: 0,
              },
            },
            2,
          ],
        },
      },
    },
    {
      $sort: { acos: -1, updatedAt: -1 },
    },
  ];

  return commonPipeline;
};

exports.sdCampaignPipeline = (query, toDate) => {
  const matchStage = {
    $match: query,
  };

  const commonPipeline = [
    matchStage,
    {
      $sort: {
        reportDate: -1,
      },
    },
    {
      $lookup: {
        from: "sdcampaigns",
        let: {
          campaignId: "$campaignId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  {
                    $eq: ["$campaignId", "$$campaignId"],
                  },
                ],
              },
            },
          },
          {
            $sort: {
              updatedAt: -1,
            },
          },
          {
            $limit: 1,
          },
        ],
        as: "latestStatus",
      },
    },
    {
      $unwind: "$latestStatus",
    },
    {
      $addFields: {
        campaignStatus: "$latestStatus.status",
      },
    },
    {
      $match: {
        reportDate: {
          $lte: toDate,
        },
      },
    },
    {
      $group: {
        _id: {
          campaignId: "$campaignId",
        },
        campaign: {
          $first: "$$ROOT",
        },
        spend: {
          $sum: "$spend",
        },
        sales: {
          $sum: "$sales",
        },
        impressions: {
          $sum: "$impressions",
        },
        clicks: {
          $sum: "$clicks",
        },
        orders: {
          $sum: "$orders",
        },
        configId: {
          $first: "configId",
        },
        profileId: {
          $first: "profileId",
        },
      },
    },
    {
      $project: {
        _id: 0,
        budgetType: "$campaign.budgetType",
        startDate: "$campaign.startDate",
        endDate: "$campaign.endDate",
        type: "$campaign.type",
        configId: "$campaign.configId",
        profileId: "$campaign.profileId",
        campaignId: "$_id.campaignId",
        costType: "$campaign.costType",
        clicks: 1,
        name: "$campaign.name",
        status: {
          $cond: [
            getOutOfBudgetAggregationCondition(),
            "OUT_OF_BUDGET",
            "$campaign.campaignStatus",
          ],
        },
        isOutOfBudget: {
          $cond: [
            getOutOfBudgetAggregationCondition(),
            true,
            false,
          ],
        },
        budget: { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
        todayBudget: { $ifNull: ["$latestStatus.budget", "$campaign.budget"] },
        todaySpend: "$spend",
        cpc: {
          $round: [
            {
              $cond: {
                if: { $gt: ["$clicks", 0] },
                then: { $divide: ["$spend", "$clicks"] },
                else: 0,
              },
            },
            2,
          ],
        },
        ctr: {
          $round: [
            {
              $cond: {
                if: { $gt: ["$impressions", 0] },
                then: { $divide: ["$clicks", "$impressions"] },
                else: 0,
              },
            },
            2,
          ],
        },
        conversionRate: {
          $cond: [
            { $gt: ["$clicks", 0] },
            {
              $round: [
                { $multiply: [{ $divide: ["$orders", "$clicks"] }, 100] },
                2,
              ],
            },
            0,
          ],
        },
        impressions: 1,
        orders: 1,
        sales: { $round: ["$sales", 2] },
        spend: { $round: ["$spend", 2] },
        acos: {
          $round: [
            {
              $cond: {
                if: {
                  $gt: ["$sales", 0],
                },
                then: {
                  $multiply: [
                    {
                      $divide: ["$spend", "$sales"],
                    },
                    100,
                  ],
                },
                else: 0,
              },
            },
            2,
          ],
        },
        roas: {
          $round: [
            {
              $cond: {
                if: {
                  $gt: ["$spend", 0],
                },
                then: {
                  $divide: ["$sales", "$spend"],
                },
                else: 0,
              },
            },
            2,
          ],
        },
      },
    },
    {
      $sort: { acos: -1, updatedAt: -1 },
    },
  ];

  return commonPipeline;
};

exports.cronCampaignHealthCheck = async (req, res) => {
  cron_logs({
    message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} cronCampaignHealthCheck`,
    log_type: "info",
  });

  try {
    const profiles = await profileSchema.find({ isActive: true }).lean();
    await Promise.all(
      profiles.map((profile) =>
        limit(async () => {
          const currentDate = moment.tz(profile.timezone).format("YYYY-MM-DD");

          let query = {
            configId: profile.configId,
            profileId: profile.profileId,
          };

          let { fromDate, toDate } = getRuleDate(
            profile.timezone,
            "LAST_7_DAYS",
          );
          if (fromDate) {
            query.reportDate = {
              $gte: fromDate,
            };
          }

          const pipeline = await this.campaignPipeline(query, toDate);
          pipeline.push({ $match: { status: "ENABLED" } });
          const campaignData = await campaignsSchema.aggregate(pipeline);

          if (!campaignData.length) {
            return;
          }

          const cpSetting = await camapignSetting
            .findOne({ profileId: profile.profileId })
            .lean();
          const bulkOps = [];

          const healthScore = await healthScoreSettingSchema
            .find({
              configId: profile.configId,
              profileId: profile.profileId,
            })
            .lean();

          const page = await pageSchema
            .findOne({ pageName: "Campaign Setting" })
            .lean();
          const filtes = await filterSchema.find({ pageId: page._id }).lean();

          const healthScoreRules = healthScore.map((hs) => ({
            score: hs.scoreName,
            criteria: addHealthScoreSettingQuery(
              hs.conditions,
              filtes,
              cpSetting,
            ),
          }));

          campaignData.forEach((campaign) => {
            let matchedRule = healthScoreRules.find((rule) =>
              sift(rule.criteria)(campaign),
            );

            const score = matchedRule ? matchedRule.score : null;
            if (score) {
              bulkOps.push({
                updateOne: {
                  filter: {
                    configId: profile.configId,
                    profileId: profile.profileId,
                    reportDate: currentDate,
                    campaignId: campaign.campaignId,
                  },
                  update: {
                    $set: { healthScore: score },
                  },
                  upsert: true,
                },
              });
            }
          });

          if (bulkOps.length) {
            await campaignsSchema.bulkWrite(bulkOps);
          }

          const createCronHistory = new cronJobHistorySchema({
            configId: profile.configId,
            profileId: profile.profileId,
            cronName: "Campaign Health Check",
            status: "COMPLETED",
            historyDate: currentDate,
          });
          await createCronHistory.save();
        }),
      ),
    );

    cron_logs({
      message: "Campaign Health Check completed successfully",
      log_type: "info",
    });
  } catch (error) {
    cron_logs({
      message: `campaignHealthCheck error: ${error.message}`,
      log_type: "error",
    });
  }
};

exports.cronMonitorSQSMessageCount = async () => {
  cron_logs({
    message: "cronMonitorSQSMessageCount",
    log_type: "info",
  });

  try {
    const REGION_CONFIGS = Object.values(ARN_MAP).filter(
      (r) => r?.sqsQueueUrl && r?.regionName,
    );

    await Promise.all(
      REGION_CONFIGS.map(async (config) => {
        const sqsClient = new SQSClient({
          region: config.regionName,
          credentials: {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID,
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
          },
        });

        const command = new GetQueueAttributesCommand({
          QueueUrl: config.sqsQueueUrl,
          AttributeNames: [
            "ApproximateNumberOfMessages",
            "ApproximateNumberOfMessagesNotVisible",
            "ApproximateNumberOfMessagesDelayed",
          ],
        });

        const response = await sqsClient.send(command);

        const visible = Number(response.Attributes.ApproximateNumberOfMessages);
        const inFlight = Number(
          response.Attributes.ApproximateNumberOfMessagesNotVisible,
        );
        const delayed = Number(
          response.Attributes.ApproximateNumberOfMessagesDelayed,
        );
        const total = visible + inFlight + delayed;

        if (total > 10000) {
          await sendEmailHelper(
            process.env.RECEIVER_EMAIL,
            "Alert: SQS Queue Pending Message Count",
            buildSqsQueueAlertEmail({
              queueName: config.regionName,
              visibleCount: visible,
              inFlightCount: inFlight,
              delayedCount: delayed,
              totalCount: total,
            }),
          );
        }

        return true;
      }),
    );

    cron_logs({
      message: `Monitor SQS Message Count successfully.`,
      log_type: "info",
    });
  } catch (error) {
    cron_logs({
      message: `cronMonitorSQSMessageCount error: ${error.message}`,
      log_type: "error",
    });
  }

  // AMS V2 queues and dead-letter queues (only when V2 is switched on); separate from V1 above so a
  // V2 problem never stops V1 monitoring.
  if (process.env.AMS_V2_ENABLED === "true") {
    try {
      const { loadAmsV2Config, awsClientOptions } = require("../../ams-v2/config.cjs");
      const { checkV2Queues } = require("../../ams-v2/sqsMonitor.cjs");
      const v2Config = loadAmsV2Config();
      const clients = [];
      try {
        await checkV2Queues({
          config: v2Config,
          sqsFor: (realm) => { const client = new SQSClient(awsClientOptions(v2Config, realm)); clients.push(client); return client; },
          alert: (details) => sendEmailHelper(process.env.RECEIVER_EMAIL, "Alert: AMS V2 SQS Queue", buildSqsQueueAlertEmail(details)),
          log: (message) => cron_logs({ message, log_type: "error" }),
        });
      } finally {
        clients.forEach((client) => client.destroy());
      }
    } catch (error) {
      cron_logs({ message: `cronMonitorSQSMessageCount AMS V2 error: ${error.message}`, log_type: "error" });
    }
  }
};

exports.processReportFileStream = processReportFileStream;
exports.spGenerateReport = spGenerateReport;
