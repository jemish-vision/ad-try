const { QUEUES, RULE_TASKS, SYNC_TASKS, SP_API_TASKS } = require("../queues/queueNames");

const CRON_NAME_MAP = Object.freeze({
  // Rule families
  "budgetruleschedules": { queue: QUEUES.RULES, task: RULE_TASKS.BUDGET, family: "rules" },
  "targetingruleschedules": { queue: QUEUES.RULES, task: RULE_TASKS.TARGETING, family: "rules" },
  "placementruleschedules": { queue: QUEUES.RULES, task: RULE_TASKS.PLACEMENT, family: "rules" },
  "daypartingruleschedules": { queue: QUEUES.RULES, task: RULE_TASKS.DAYPARTING, family: "rules" },

  // Hourly sync chain
  "campaignlisting": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.CAMPAIGN_LISTING, family: "sync" },
  "adgroupslisting": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.ADGROUP_LISTING, family: "sync" },
  "adgrouplisting": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.ADGROUP_LISTING, family: "sync" },
  "targetinglisting": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.TARGETING_LISTING, family: "sync" },
  "productadslisting": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.PRODUCT_ADS_LISTING, family: "sync" },
  "campaignreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.CAMPAIGN_REPORT, family: "sync" },
  "adgroupreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.ADGROUP_REPORT, family: "sync" },
  "targetingreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.TARGETING_REPORT, family: "sync" },
  "productadsreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.PRODUCT_ADS_REPORT, family: "sync" },
  "placementreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.PLACEMENT_REPORT, family: "sync" },
  "searchtermreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.SEARCH_TERM_REPORT, family: "sync" },
  "biweeklyreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.BIWEEKLY_REPORT, family: "sync" },
  "weeklyreport": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.WEEKLY_REPORT, family: "sync" },
  "reportbatchwriter": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.REPORT_BATCH_WRITER, family: "sync" },
  "hourlydataconsolidation": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.HOURLY_DATA_CONSOLIDATION, family: "sync" },
  "adblackoutmonitor": { queue: QUEUES.HOURLY_SYNC, task: SYNC_TASKS.AD_BLACKOUT_MONITOR, family: "sync" },

  // SP-API tasks (heavy / periodic)
  "syncorder": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_ORDER, family: "sp-api" },
  "transactionreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_ORDER, family: "sp-api" },
  "refundreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_ORDER, family: "sp-api" },
  "orderlisting": { queue: QUEUES.SP_API, task: SP_API_TASKS.ORDER_LISTING, family: "sp-api" },
  "syncinventory": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_INVENTORY, family: "sp-api" },
  "detectdeadinventory": { queue: QUEUES.SP_API, task: SP_API_TASKS.DETECT_DEAD_INVENTORY, family: "sp-api" },
  "monitorinventory": { queue: QUEUES.SP_API, task: SP_API_TASKS.MONITOR_INVENTORY, family: "sp-api" },
  "inventoryforecastalerts": { queue: QUEUES.SP_API, task: SP_API_TASKS.INVENTORY_FORECAST_ALERTS, family: "sp-api" },
  "brandanalyticsreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.BRAND_ANALYTICS_REPORT, family: "sp-api" },
  "brandanalytics": { queue: QUEUES.SP_API, task: SP_API_TASKS.BRAND_ANALYTICS_REPORT, family: "sp-api" },
  "competitoranalysis": { queue: QUEUES.SP_API, task: SP_API_TASKS.COMPETITOR_ANALYSIS, family: "sp-api" },
  "vendorcompetitoranalysis": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_COMPETITOR_ANALYSIS, family: "sp-api" },
  "apluscontentsync": { queue: QUEUES.SP_API, task: SP_API_TASKS.APLUS_CONTENT_SYNC, family: "sp-api" },
  "aplusbatchpoll": { queue: QUEUES.SP_API, task: SP_API_TASKS.APLUS_BATCH_POLL, family: "sp-api" },
  "aplusbatchjobs": { queue: QUEUES.SP_API, task: SP_API_TASKS.APLUS_BATCH_POLL, family: "sp-api" },
  "accountdatacleanup": { queue: QUEUES.SP_API, task: SP_API_TASKS.ACCOUNT_DATA_CLEANUP, family: "sp-api" },
  "reportfilecleanup": { queue: QUEUES.SP_API, task: SP_API_TASKS.REPORT_FILE_CLEANUP, family: "sp-api" },
  "transactionsreconciliation": { queue: QUEUES.SP_API, task: SP_API_TASKS.TRANSACTIONS_RECONCILIATION, family: "sp-api" },
  "syncdealsdashboard": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_DEALS_DASHBOARD, family: "sp-api" },
  "dealsdashboard": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_DEALS_DASHBOARD, family: "sp-api" },
  "synccoupons": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_COUPONS, family: "sp-api" },
  "coupons": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_COUPONS, family: "sp-api" },
  "salesreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.SALES_REPORT, family: "sp-api" },
  "reimbursementreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.REIMBURSEMENT_REPORT, family: "sp-api" },
  "shipmentqueuereport": { queue: QUEUES.SP_API, task: SP_API_TASKS.SHIPMENT_QUEUE_REPORT, family: "sp-api" },
  "reminderforreimbursement": { queue: QUEUES.SP_API, task: SP_API_TASKS.REMINDER_FOR_REIMBURSEMENT, family: "sp-api" },
  "bestperformerreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.BEST_PERFORMER_REPORT, family: "sp-api" },
  "keywordanalysisreport": { queue: QUEUES.SP_API, task: SP_API_TASKS.KEYWORD_ANALYSIS_REPORT, family: "sp-api" },
  "bestsellerrank": { queue: QUEUES.SP_API, task: SP_API_TASKS.BEST_SELLER_RANK, family: "sp-api" },
  "productslisting": { queue: QUEUES.SP_API, task: SP_API_TASKS.PRODUCTS_LISTING, family: "sp-api" },
  "productsmetalisting": { queue: QUEUES.SP_API, task: SP_API_TASKS.PRODUCTS_META_LISTING, family: "sp-api" },
  "syncpastdata": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_PAST_DATA, family: "sp-api" },
  "asinsnapshot": { queue: QUEUES.ASIN_SNAPSHOT, task: SP_API_TASKS.ASIN_SNAPSHOT, family: "sp-api" },
  "fcinventoryledger": { queue: QUEUES.FC_INVENTORY_LEDGER, task: SP_API_TASKS.FC_INVENTORY_LEDGER, family: "sp-api" },
  "fcstoragefee": { queue: QUEUES.SP_API, task: SP_API_TASKS.FC_STORAGE_FEE, family: "sp-api" },
  "outofstockads": { queue: QUEUES.OUT_OF_STOCK_ADS, task: SP_API_TASKS.OUT_OF_STOCK_ADS, family: "sp-api" },
  // Monthly AI credit reset (+ returns holds left by unfinished AI requests); cheap, runs hourly
  "aicreditmaintenance": { queue: QUEUES.SP_API, task: SP_API_TASKS.AI_CREDIT_MAINTENANCE, family: "sp-api" },
  // Combine AI usage logs older than the Super Admin retention setting into daily totals; daily
  "aiusagelogretention": { queue: QUEUES.SP_API, task: SP_API_TASKS.AI_USAGE_LOG_RETENTION, family: "sp-api" },
  "amazonvendorcatalogbsrsync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_CATALOG_SYNC, family: "sp-api" },
  "vendorcatalogsync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_CATALOG_SYNC, family: "sp-api" },
  "amazonvendorpurchaseorderssync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_ORDER_SYNC, family: "sp-api" },
  "vendorordersync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_ORDER_SYNC, family: "sp-api" },
  "amazonvendorsalessync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_SALES_SYNC, family: "sp-api" },
  "syncvendorsales": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_SALES_SYNC, family: "sp-api" },
  "vendorremittancesync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_REMITTANCE_SYNC, family: "sp-api" },
  "amazonvendorremittancesync": { queue: QUEUES.SP_API, task: SP_API_TASKS.VENDOR_REMITTANCE_SYNC, family: "sp-api" },
  "syncvendorinventory": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_VENDOR_INVENTORY, family: "sp-api" },
  "syncvendorcoupons": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_VENDOR_COUPONS, family: "sp-api" },
  "vendorcoupons": { queue: QUEUES.SP_API, task: SP_API_TASKS.SYNC_VENDOR_COUPONS, family: "sp-api" },
});

/**
 * Resolves a Mongo cronJob record to its BullMQ queue and task target.
 * Returns null if the cronJob is not part of the migrated set.
 *
 * @param {string} cronName
 * @returns {{ queue: string, task: string, family: 'rules'|'sync'|'sp-api' } | null}
 */
function resolveMigratedSchedule(cronName) {
  if (!cronName) return null;
  const normalized = cronName.toLowerCase().replace(/[^a-z0-9]/g, "");
  return CRON_NAME_MAP[normalized] || null;
}

module.exports = {
  resolveMigratedSchedule,
  CRON_NAME_MAP,
};
