const { writeAuditEvent } = require("../helpers/auditHelper");
const ruleConditionSnapshotSchema = require("../models/ruleConditionSnapshot.model");
const moment = require("moment-timezone");
const { cron_logs } = require("../../winston/cronAutomation/logger");
const { sendEmailHelper } = require("../helper/emailHelper");

/* ---- Config & Auth Models ---- */
const configSchema = require("../models/config.model");
const sellerConfigSchema = require("../models/sellerConfig.model");
const profileSchema = require("../models/profiles.model");
const configHistorySchema = require("../models/configHistory.model");
const profileBasedPermissionSchema = require("../models/profileBasedPermission.model");
const userSchema = require("../models/user.model");
const organizationSchema = require("../models/organization.model");

/* ---- SP Ads Data (Tier 1) ---- */
const campaignSchema = require("../models/campaign.model");
const adGroupSchema = require("../models/adGroups.model");
const keywordSchema = require("../models/keyword.model");
const placementSchema = require("../models/placement.model");
const targetingSchema = require("../models/targeting.model");
const productAdSchema = require("../models/productAds.model");
const searchTermSchema = require("../models/searchTerm.model");

/* ---- SB Ads Data ---- */
const sbCampaignSchema = require("../models/sbCampaign.model");
const sbAdGroupSchema = require("../models/sbAdGroups.model");
const sbProductAdSchema = require("../models/sbProductAds.model");
const sbPlacementSchema = require("../models/sbPlacement.model");
const sbTargetingSchema = require("../models/sbTargeting.model");
const sbSearchTermSchema = require("../models/sbSearchTerm.model");
const sbProductSchema = require("../models/sbProduct.model");

/* ---- SD Ads Data ---- */
const sdCampaignSchema = require("../models/sdCampaign.model");
const sdAdGroupSchema = require("../models/sdAdGroups.model");
const sdProductAdSchema = require("../models/sdProductAds.model");
const sdPlacementSchema = require("../models/sdPlacement.model");
const sdTargetingSchema = require("../models/sdTargeting.model");
const sdSearchTermSchema = require("../models/sdSearchTerm.model");
const sdProductSchema = require("../models/sdProduct.model");

/* ---- Seller & Order Data (Tier 2) ---- */
const orderSchema = require("../models/order.model");
const orderDetailSchema = require("../models/orderDetails.model");
const inventorySchema = require("../models/inventory.model");
const returnSchema = require("../models/return.model");
const reimbursementSchema = require("../models/reimbursement.model");
const transactionSchema = require("../models/transactions.model");
const productListingSchema = require("../models/productListing.model");
const productSchema = require("../models/product.model");
const couponSchema = require("../models/coupons.model");
const dealPerformanceSchema = require("../models/dealPerformance.model");
const businessProductSalesSchema = require("../models/businessProductSales.model");

/* ---- Rules & Settings (Tier 3) ---- */
const budgetRuleSchema = require("../models/budgetRules.model");
const budgetRuleHistorySchema = require("../models/budgetRuleHistory.model");
const placementRuleSchema = require("../models/placementRules.model");
const placementRuleHistorySchema = require("../models/placementRuleHistory.model");
const searchTermRuleSchema = require("../models/searchTermRules.model");
const searchTermRuleHistorySchema = require("../models/searchTermRuleHistory.model");
const searchTermAppliedSchema = require("../models/searchTermApplied.model");
const searchTermBlockedSchema = require("../models/searchTermBlocked.model");
const searchTermDeletedSchema = require("../models/searchTermDeleted.model");
const targetingRuleSchema = require("../models/targetingRuleSchema.model");
const targetingRuleHistorySchema = require("../models/targetingRuleHistory.model");
const daypartingRuleSchema = require("../models/daypartingRule.model");
const daypartingRuleHistorySchema = require("../models/daypartingRuleHistory.model");
const recommendationRuleSchema = require("../models/recomandationRules.model");
const recommendationCampaignSchema = require("../models/recommandationCampaignByRule.model");
const recommendationStatusSchema = require("../models/recommandationStatus.model");
const recommendationSchema = require("../models/recommendation.model");
const defaultTargetAcosSchema = require("../models/defaultTargetAcos.model");
const campaignSettingSchema = require("../models/camapignSetting.model");
const campaignBidThresholdSchema = require("../models/campaignBidThreshold.model");

/* ---- History & Logs (Tier 4) ---- */
// const campaignHistorySchema = require("../models/campaignHistory.model");
const campaignChangeHistorySchema = require("../models/campaignChangeHistory.model");
const cronJobHistorySchema = require("../models/cronJobHistory.model");
const ruleRunHistorySchema = require("../models/ruleRunHistory.model");
const affectedCampaignSchema = require("../models/affectedCampaignByRule.model");
const reportSchema = require("../models/report.model");
const profitLossHistorySchema = require("../models/profitLossHistory.model");
const averageAOVSchema = require("../models/averageAOV.model");

/* ---- Other ---- */
const spProfileSettingSchema = require("../models/spProfileSetting.model");
const keywordsHourlyPerformanceSchema = require("../models/keywordsHourlyPerformanceSchema.model");
const amsSubscriptionSchema = require("../models/amsSubscription.model");
const filterSchema = require("../models/filter.model");
const { buildDataDeletedEmail } = require("../../emailTemplate/buildDataDeletedEmail");

exports.cronDeleteExpiredAccountsData = async () => {
  const currentDate = moment().tz("Asia/Kolkata").format("YYYY-MM-DD");
  let cronDoc = null;
  let grandTotalDeleted = 0;
  try {
    cronDoc = new cronJobHistorySchema({
      cronName: "Account Data Cleanup",
      historyDate: currentDate,
      configId: null,
      profileId: null,
      status: "PENDING",
      details: { startedAt: new Date().toISOString() },
    });
    await cronDoc.save();
  } catch (_e) {}
  cron_logs({
    message: `India Time = ${moment().tz("Asia/Kolkata").format("HH:mm")} Cleanup Expired Inactive Accounts`,
    log_type: "info",
  });

  try {
    const cutoffDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    /* ====================================================================
       1. SURGICAL ADS CLEANUP (Type 1 — expired disconnected config records)
       ==================================================================== */
    const expiredConfigs = await configSchema.find({
      isActive: false,
      disconnectedAt: { $ne: null, $lte: cutoffDate },
      isDataDeletionStopped: { $ne: true },
    }).lean();

    if (expiredConfigs.length > 0) {
      cron_logs({
        message: `Found ${expiredConfigs.length} expired Ads configs to clean up`,
        log_type: "info",
      });

      for (const config of expiredConfigs) {
        const configId = config._id;
        if (config.organizationId) {
          const org = await organizationSchema.findById(config.organizationId).lean();
          if (org?.isDataDeletionStopped) {
            cron_logs({
              message: `Skipping Ads cleanup for configId=${configId} (company: ${config.companyName || "N/A"}): Data deletion stopped at organization level (orgId=${org._id}).`,
              log_type: "info",
            });
            continue;
          }
        }

        try {
          const profiles = await profileSchema.find({ configId }).lean();
          const protectedProfiles = profiles.filter(p => p.isDataDeletionStopped);
          const unprotectedProfiles = profiles.filter(p => !p.isDataDeletionStopped);

          if (profiles.length > 0 && protectedProfiles.length === profiles.length) {
            cron_logs({
              message: `Skipping Ads cleanup for configId=${configId}: All ${profiles.length} profiles have isDataDeletionStopped=true.`,
              log_type: "info",
            });
            continue;
          }

          const hasProtected = protectedProfiles.length > 0;
          const unprotectedProfileIds = unprotectedProfiles.map(p => p.profileId);

          cron_logs({
            message: `Cleaning up Ads data for configId=${configId}, totalProfiles=${profiles.length}, unprotected=${unprotectedProfiles.length}, protected=${protectedProfiles.length}`,
            log_type: "info",
          });

          const filter = hasProtected
            ? { configId, profileId: { $in: unprotectedProfileIds } }
            : { configId };
          let totalDeleted = 0;
          const failedCollections = [];

          // Collections related solely to Ads (Tiers 1, 3, 4)
          const adsCollections = [
            // Tier 1: SP Ads Data
            { model: campaignSchema, name: "campaigns" },
            { model: adGroupSchema, name: "adgroups" },
            { model: keywordSchema, name: "keywords" },
            { model: placementSchema, name: "placements" },
            { model: targetingSchema, name: "targetings" },
            { model: productAdSchema, name: "productads" },
            { model: searchTermSchema, name: "searchterms" },
            // Tier 1: SB Ads Data
            { model: sbCampaignSchema, name: "sbcampaigns" },
            { model: sbAdGroupSchema, name: "sbadgroups" },
            { model: sbProductAdSchema, name: "sbproductads" },
            { model: sbPlacementSchema, name: "sbplacements" },
            { model: sbTargetingSchema, name: "sbtargetings" },
            { model: sbSearchTermSchema, name: "sbsearchterms" },
            { model: sbProductSchema, name: "sbproducts" },
            // Tier 1: SD Ads Data
            { model: sdCampaignSchema, name: "sdcampaigns" },
            { model: sdAdGroupSchema, name: "sdadgroups" },
            { model: sdProductAdSchema, name: "sdproductads" },
            { model: sdPlacementSchema, name: "sdplacements" },
            { model: sdTargetingSchema, name: "sdtargetings" },
            { model: sdSearchTermSchema, name: "sdsearchterms" },
            { model: sdProductSchema, name: "sdproducts" },
            // Tier 3: Rules & Settings
            { model: ruleConditionSnapshotSchema, name: "ruleconditionsnapshots" },
            { model: budgetRuleSchema, name: "budgetrules" },
            { model: budgetRuleHistorySchema, name: "budgetrulehistories" },
            { model: placementRuleSchema, name: "placementrules" },
            { model: placementRuleHistorySchema, name: "placementrulehistories" },
            { model: searchTermRuleSchema, name: "searchtermrules" },
            { model: searchTermRuleHistorySchema, name: "searchtermrulehistories" },
            { model: searchTermAppliedSchema, name: "searchtermapplieds" },
            { model: searchTermBlockedSchema, name: "searchtermblockeds" },
            { model: searchTermDeletedSchema, name: "searchtermdeleteds" },
            { model: targetingRuleSchema, name: "targetingrules" },
            { model: targetingRuleHistorySchema, name: "targetingrulehistories" },
            { model: daypartingRuleSchema, name: "daypartingrules" },
            { model: daypartingRuleHistorySchema, name: "daypartingrulehistories" },
            { model: recommendationRuleSchema, name: "recomandationrules" },
            { model: recommendationCampaignSchema, name: "recommandationcampaignbyrules" },
            { model: recommendationStatusSchema, name: "recommandationstatuses" },
            { model: recommendationSchema, name: "recommendations" },
            { model: defaultTargetAcosSchema, name: "defaulttargetacos" },
            { model: campaignSettingSchema, name: "campaignsettings" },
            { model: campaignBidThresholdSchema, name: "campaignbidthresholds" },
            // Tier 4: History & Logs
            // { model: campaignHistorySchema, name: "campaignhistories" },
            { model: campaignChangeHistorySchema, name: "campaignchangehistories" },
            { model: cronJobHistorySchema, name: "cronjobhistories" },
            { model: ruleRunHistorySchema, name: "rulerunhistories" },
            { model: affectedCampaignSchema, name: "affectedcampaignbyrules" },
            { model: reportSchema, name: "reports" },
            { model: profitLossHistorySchema, name: "profitlosshistories" },
            { model: averageAOVSchema, name: "averageaovs" },
            // Other settings
            { model: spProfileSettingSchema, name: "spprofilesettings" },
            { model: amsSubscriptionSchema, name: "amssubscriptions" },
            { model: filterSchema, name: "filters" },
            { model: keywordsHourlyPerformanceSchema, name: "keywordsHourlyPerformance" },
            // AMS V2 per-customer data. Every store has configId/profileId, so the same filter
            // applies; removing the account mappings also stops old inbox files from routing rows
            // to these profiles again. Notifications and file tasks (shared Amazon deliveries) and
            // V2 subscriptions (shared per Global Account) are not removed here.
            { model: require("../models/amsV2Fact.model"), name: "amsv2facts" },
            { model: require("../models/amsV2FactConflict.model"), name: "amsv2factconflicts" },
            { model: require("../models/amsV2Generation.model"), name: "amsv2generations" },
            { model: require("../models/amsV2ReportRow.model"), name: "amsv2reportrows" },
            { model: require("../models/amsV2Publication.model"), name: "amsv2publications" },
            { model: require("../models/amsV2SourceOwnership.model"), name: "amsv2sourceownerships" },
            { model: require("../models/amsV2ManagementObservation.model"), name: "amsv2managementobservations" },
            { model: require("../models/amsV2V1ShadowHourly.model"), name: "amsv2v1shadowhourlies" },
            { model: require("../models/amsV2AccountMapping.model"), name: "amsv2accountmappings" },
            { model: require("../models/amsV2Activation.model"), name: "amsv2activations" },
          ];

          // Delete Ads data
          for (const { model, name } of adsCollections) {
            try {
              const result = await model.deleteMany(filter);
              if (result.deletedCount > 0) {
                totalDeleted += result.deletedCount;
                cron_logs({
                  message: `  ✓ ${name}: ${result.deletedCount} deleted`,
                  log_type: "info",
                });
              }
            } catch (err) {
              failedCollections.push(name);
              cron_logs({
                message: `  ✗ ${name}: ${err.message}`,
                log_type: "error",
              });
            }
          }

          // AMS V2 subscriptions are shared per Global Account and are not deleted here; report those
          // that used this configuration's Amazon authorization so they can be archived or moved.
          if (!hasProtected) {
            try {
              const orphaned = await require("../models/amsV2Subscription.model")
                .find({ grantConfigId: configId, isCurrent: true }).select("advertiserAccountId realm").lean();
              if (orphaned.length) {
                cron_logs({
                  message: `  ! AMS V2: ${orphaned.length} subscription(s) used this configuration's authorization `
                    + `(${orphaned.map((s) => `${s.realm} ${s.advertiserAccountId}`).join(", ")}); archive or re-own them (scripts/ams-v2-subscriptions.js)`,
                  log_type: "error",
                });
              }
            } catch (err) {
              cron_logs({ message: `  ✗ AMS V2 subscription check: ${err.message}`, log_type: "error" });
            }
          }

          // Delete profiles (only unprotected ones if some are protected)
          const profileDeleteFilter = hasProtected
            ? { configId, _id: { $in: unprotectedProfiles.map(p => p._id) } }
            : { configId };
          const profileResult = await profileSchema.deleteMany(profileDeleteFilter);
          totalDeleted += profileResult.deletedCount;

          // Only delete config history and config if NO protected profiles remain
          if (!hasProtected) {
            const historyResult = await configHistorySchema.deleteMany({ configId });
            totalDeleted += historyResult.deletedCount;
            const deletedConfig = await configSchema.deleteOne({ _id: configId });
            totalDeleted += deletedConfig.deletedCount || 0;
          } else {
            cron_logs({
              message: `Preserved configId=${configId} because ${protectedProfiles.length} protected profile(s) remain.`,
              log_type: "info",
            });
          }

          // Send confirmation email
          try {
            const userAccess = await profileBasedPermissionSchema.findOne({ configId: configId }).lean();
            if (userAccess) {
              const user = await userSchema.findById(userAccess.userId).lean();
              if (user?.email) {
                await sendEmailHelper(
                  user.email,
                  "Your AdvertiseIQ Advertising data has been permanently deleted",
                  buildDataDeletedEmail({ userName: user?.fullName || "there", type: "ads" })
                );
              }
              await profileBasedPermissionSchema.deleteMany({ configId: configId });
            }
          } catch (emailErr) {
            cron_logs({ message: `Ads Deletion email failed: ${emailErr.message}`, log_type: "error" });
          }

          grandTotalDeleted += totalDeleted;
          await writeAuditEvent({ actorType: "system", source: "worker", event: "ACCOUNT_DATA_CLEANUP",
            message: "Ads account data cleanup finished", outcome: failedCollections.length ? "PARTIAL" : "SUCCESS", configId, organizationId: config.organizationId,
            operationId: cronDoc?._id && String(cronDoc._id), metadata: { type: "ads", deletedCount: totalDeleted, failedCollections } });
          cron_logs({
            message: `✅ Ads Cleanup COMPLETE for configId=${configId}. Total records deleted: ${totalDeleted}`,
            log_type: "info",
          });

        } catch (innerErr) {
          await writeAuditEvent({ actorType: "system", source: "worker", event: "ACCOUNT_DATA_CLEANUP",
            message: "Ads account data cleanup failed", outcome: "FAILED", configId, organizationId: config.organizationId,
            operationId: cronDoc?._id && String(cronDoc._id), metadata: { type: "ads", reason: "CLEANUP_EXECUTION_FAILED" } });
          cron_logs({
            message: `Ads Cleanup FAILED for configId=${configId}: ${innerErr.message}`,
            log_type: "error",
          });
        }
      }
    }

    /* ====================================================================
       2. SURGICAL SP-API CLEANUP (Type 2 — expired disconnected sellerConfigs)
       ==================================================================== */
    const expiredSellerConfigs = await sellerConfigSchema.find({
      isActive: false,
      disconnectedAt: { $ne: null, $lte: cutoffDate },
      isDataDeletionStopped: { $ne: true },
    }).lean();

    if (expiredSellerConfigs.length > 0) {
      cron_logs({
        message: `Found ${expiredSellerConfigs.length} expired SP-API sellerConfigs to clean up`,
        log_type: "info",
      });

      for (const sellerConfig of expiredSellerConfigs) {
        const sellerConfigId = sellerConfig._id;
        const configId = sellerConfig?.configId;
        const profileId = sellerConfig?.profileId;
        if (sellerConfig.organizationId) {
          const org = await organizationSchema.findById(sellerConfig.organizationId).lean();
          if (org?.isDataDeletionStopped) {
            cron_logs({
              message: `Skipping SP-API cleanup for sellerConfigId=${sellerConfigId}: Data deletion stopped at organization level (orgId=${org._id}).`,
              log_type: "info",
            });
            continue;
          }
        }
        if (configId) {
          const parentConfig = await configSchema.findById(configId).lean();
          if (parentConfig?.isDataDeletionStopped) {
            cron_logs({
              message: `Skipping SP-API cleanup for sellerConfigId=${sellerConfigId}: Data deletion stopped on parent Ads config (configId=${configId}).`,
              log_type: "info",
            });
            continue;
          }
        }

        try {
          cron_logs({
            message: `Cleaning up SP-API seller data for configId=${configId}, sellerConfigId=${sellerConfigId}, profileId=${profileId}`,
            log_type: "info",
          });

          // Delete from SP-API Seller tables using configId (Tier 2 Data)
          const filter = { configId, profileId };
          let totalDeleted = 0;
          const failedCollections = [];

          const sellerCollections = [
            { model: orderSchema, name: "orders" },
            { model: orderDetailSchema, name: "orderdetails" },
            { model: inventorySchema, name: "inventories" },
            { model: returnSchema, name: "returns" },
            { model: reimbursementSchema, name: "reimbursements" },
            { model: transactionSchema, name: "transactions" },
            { model: productListingSchema, name: "productlistings" },
            { model: productSchema, name: "products" },
            { model: couponSchema, name: "coupons" },
            { model: dealPerformanceSchema, name: "dealperformances" },
            { model: businessProductSalesSchema, name: "businessproductsales" },
          ];

          // Delete Seller Data
          for (const { model, name } of sellerCollections) {
            try {
              const result = await model.deleteMany(filter);
              if (result.deletedCount > 0) {
                totalDeleted += result.deletedCount;
                cron_logs({
                  message: `  ✓ ${name}: ${result.deletedCount} deleted`,
                  log_type: "info",
                });
              }
            } catch (err) {
              failedCollections.push(name);
              cron_logs({
                message: `  ✗ ${name}: ${err.message}`,
                log_type: "error",
              });
            }
          }

          // Delete the sellerConfig itself
          const deletedSellerConfig = await sellerConfigSchema.deleteOne({ _id: sellerConfigId });
          totalDeleted += deletedSellerConfig.deletedCount || 0;

          // Send confirmation email
          try {
            const userAccess = await profileBasedPermissionSchema.findOne({ configId: configId }).lean();
            if (userAccess) {
              const user = await userSchema.findById(userAccess.userId).lean();
              if (user?.email) {
                await sendEmailHelper(
                  user.email,
                  "Your AdvertiseIQ Seller SP-API data has been permanently deleted",
                  buildDataDeletedEmail({ userName: user?.fullName || "there", type: "sp" })
                );
              }
            }
          } catch (emailErr) {
            cron_logs({ message: `SP Deletion email failed: ${emailErr.message}`, log_type: "error" });
          }

          grandTotalDeleted += totalDeleted;
          await writeAuditEvent({ actorType: "system", source: "worker", event: "ACCOUNT_DATA_CLEANUP",
            message: "SP-API account data cleanup finished", outcome: failedCollections.length ? "PARTIAL" : "SUCCESS", configId, sellerConfigId, profileId, organizationId: sellerConfig.organizationId,
            operationId: cronDoc?._id && String(cronDoc._id), metadata: { type: "seller", deletedCount: totalDeleted, failedCollections } });
          cron_logs({
            message: `✅ SP-API Cleanup COMPLETE for sellerConfigId=${sellerConfigId}. Total records deleted: ${totalDeleted}`,
            log_type: "info",
          });

        } catch (innerErr) {
          await writeAuditEvent({ actorType: "system", source: "worker", event: "ACCOUNT_DATA_CLEANUP",
            message: "SP-API account data cleanup failed", outcome: "FAILED", configId, sellerConfigId, profileId, organizationId: sellerConfig.organizationId,
            operationId: cronDoc?._id && String(cronDoc._id), metadata: { type: "seller", reason: "CLEANUP_EXECUTION_FAILED" } });
          cron_logs({
            message: `SP-API Cleanup FAILED for sellerConfigId=${sellerConfigId}: ${innerErr.message}`,
            log_type: "error",
          });
        }
      }
    }

    /* ====================================================================
       3. REPORT FILES DISK CLEANUP (Files older than 15 days in uploads/)
       ==================================================================== */
    try {
      const { cronDeleteOldReportFiles } = require("./reportCleanup.service");
      await cronDeleteOldReportFiles(15);
    } catch (cleanupErr) {
      cron_logs({
        message: `Report files cleanup error: ${cleanupErr.message}`,
        log_type: "warn",
      });
    }

    if (cronDoc?._id) {
      await cronJobHistorySchema.findByIdAndUpdate(cronDoc._id, {
        status: "COMPLETED",
        recordsCount: grandTotalDeleted,
        $set: {
          "details.completedAt": new Date().toISOString(),
          "details.totalDeleted": grandTotalDeleted,
        },
      });
    }
    cron_logs({
      message: "Account Data Cleanup cron completed successfully.",
      log_type: "info",
    });

  } catch (error) {
    cron_logs({
      message: `Account Data Cleanup Main Error: ${error.message}`,
      log_type: "error",
    });
    if (cronDoc?._id) {
      await cronJobHistorySchema.findByIdAndUpdate(cronDoc._id, {
        status: "FAILED",
        error: error.message,
        $set: {
          "details.failedAt": new Date().toISOString(),
        },
      });
    }
  }
};
