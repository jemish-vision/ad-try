const axios = require("axios");
const moment = require("moment-timezone");
const zlib = require("zlib");

const reportsSchema = require("../models/report.model");
const profilesSchema = require("../models/profiles.model");
const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const vendorSalesSchema = require("../models/vendorSales.model");
const { cron_logs } = require("../../winston/cronAutomation/logger");
const { getVendorAccessToken } = require("../helper/common");
const {
  normalizeVendorSalesRow,
} = require("../helper/vendorDataValidation.helper");
const { stageVendorImport } = require("./vendorImportStaging.service");
const { processStagedReportBatches } = require("./reportBatchWriter.service");
const { getRunManifest, RUN_STATUS } = require("./reportStaging.service");
const { isQueueModeEnabled } = require("../../shared/automationMode");

const inFlightVendorSales = new Set();
const READY_REPORT_STATUSES = new Set(["DONE", "ALREADY_COMPLETED"]);

const makeKey = (configId, profileId, vendorId, startDate, endDate) =>
  `${String(configId || "")}:${Number(profileId)}:${String(vendorId || "")}:${startDate}:${endDate}`;

exports.isVendorSalesSyncInFlight = (configId, profileId, vendorId, startDate, endDate) =>
  inFlightVendorSales.has(makeKey(configId, profileId, vendorId, startDate, endDate));

/**
 * Fetch or poll a single GET_VENDOR_SALES_REPORT for [effectiveStart, effectiveEnd]
 * and return parsed salesByAsin rows.
 */
async function fetchVendorSalesReport({
  endPoint,
  accessToken,
  marketplaceId,
  profile,
  vendorId,
  startDate,
  endDate,
  distributorView = "SOURCING",
  forceSync = false,
  maxPollAttempts = 8,
}) {
  const reportTypeTag = distributorView === "MANUFACTURING" ? "VENDOR_SALES_DAY_MFG" : "VENDOR_SALES_DAY";
  const vendorScope = vendorId || "VENDOR_SALES";

  let existingReport = await reportsSchema
    .findOne({
      profileId: profile.profileId,
      configId: profile.configId,
      reportTypeId: reportTypeTag,
      adProduct: vendorScope,
      startDate,
      endDate,
      status: {
        $in: [
          "PENDING", "IN_QUEUE", "IN_PROGRESS", "PROCESSING",
          "STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED",
        ],
      },
    })
    .sort({ createdAt: -1 });

  if (!existingReport && !forceSync) {
    const alreadyCompleted = await reportsSchema
      .findOne({
        profileId: profile.profileId,
        configId: profile.configId,
        reportTypeId: reportTypeTag,
        adProduct: vendorScope,
        startDate,
        endDate,
        status: "COMPLETED",
      })
      .lean();
    if (alreadyCompleted) {
      if (Number.isInteger(alreadyCompleted.verifiedRows) && alreadyCompleted.verifiedRows >= 0) {
        return { status: "ALREADY_COMPLETED", items: [] };
      }

      const adoption = await reportsSchema.updateOne(
        { _id: alreadyCompleted._id, status: "COMPLETED" },
        {
          $set: { status: "IN_PROGRESS" },
          $unset: { completedAt: "", verifiedRows: "" },
        }
      );
      if (adoption?.matchedCount === 0) {
        return {
          status: "REQUEST_FAILED",
          items: [],
          errorMessage: "Legacy Vendor Sales report changed state before it could be revalidated.",
        };
      }
      existingReport = { ...alreadyCompleted, status: "IN_PROGRESS" };
    }

    const cooldownCutoff = new Date(Date.now() - 30 * 60 * 1000);
    const recentFatal = await reportsSchema
      .findOne({
        profileId: profile.profileId,
        configId: profile.configId,
        reportTypeId: reportTypeTag,
        adProduct: vendorScope,
        startDate,
        endDate,
        status: { $in: ["FATAL", "FAILED", "VALIDATION_FAILED"] },
        updatedAt: { $gte: cooldownCutoff },
      })
      .lean();
    if (recentFatal) {
      return {
        status: "FATAL_COOLDOWN",
        items: [],
        errorMessage: "A recent Vendor Sales report failed validation or processing.",
      };
    }
  }

  if (!existingReport) {
    try {
      const dataStartTime = moment.utc(`${startDate}T00:00:00Z`).toISOString();
      const dataEndTime = moment.utc(`${endDate}T23:59:59Z`).toISOString();
      const createResp = await axios({
        method: "POST",
        url: `${endPoint}/reports/2021-06-30/reports`,
        headers: {
          "x-amz-access-token": accessToken,
          "Content-Type": "application/json",
        },
        data: {
          reportType: "GET_VENDOR_SALES_REPORT",
          marketplaceIds: [marketplaceId],
          dataStartTime,
          dataEndTime,
          reportOptions: {
            reportPeriod: "DAY",
            sellingProgram: "RETAIL",
            distributorView,
          },
        },
        timeout: 30000,
      });

      if (createResp?.data?.reportId) {
        cron_logs({
          message: `[Vendor Sales] Created GET_VENDOR_SALES_REPORT (${distributorView}) Report ID: ${createResp.data.reportId} for profile ${profile.profileId} (${startDate}..${endDate})`,
          log_type: "info",
        });
        existingReport = await reportsSchema.create({
          profileId: profile.profileId,
          configId: profile.configId,
          reportId: createResp.data.reportId,
          startDate,
          endDate,
          adProduct: vendorScope,
          reportTypeId: reportTypeTag,
          reportName: reportTypeTag,
          status: "IN_QUEUE",
        });
      } else {
        return {
          status: "REQUEST_FAILED",
          items: [],
          errorMessage: "Vendor Sales API did not return a report ID.",
        };
      }
    } catch (repErr) {
      cron_logs({
        message: `[Vendor Sales] GET_VENDOR_SALES_REPORT (${distributorView}) failed: ${repErr?.response?.data?.errors?.[0]?.message || repErr?.response?.data?.message || repErr.message}`,
        log_type: "warn",
      });
      return {
        status: "REQUEST_FAILED",
        items: [],
        errorMessage:
          repErr?.response?.data?.errors?.[0]?.message ||
          repErr?.response?.data?.message ||
          repErr.message ||
          "Vendor Sales report request failed.",
      };
    }
  }

  if (
    existingReport?.importRunId &&
    ["STAGED", "IMPORTING", "VERIFYING", "WRITE_FAILED"].includes(existingReport.status)
  ) {
    return { status: existingReport.status, items: [] };
  }

  if (existingReport && existingReport.status !== "COMPLETED") {
    let processingStatus = existingReport.status;
    let reportDocumentId = null;

    const attempts = Math.max(1, Number(maxPollAttempts) || 8);
    for (let attempt = 0; attempt < attempts; attempt++) {
      const statusRes = await axios.get(
        `${endPoint}/reports/2021-06-30/reports/${existingReport.reportId}`,
        {
          headers: { "x-amz-access-token": accessToken },
          timeout: 15000,
        }
      );
      processingStatus = statusRes?.data?.processingStatus;
      reportDocumentId = statusRes?.data?.reportDocumentId;

      if (processingStatus === "DONE" || processingStatus === "FATAL" || processingStatus === "CANCELLED") {
        break;
      }
      if (attempt + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 4000));
      }
    }

    if (processingStatus === "DONE") {
      if (!reportDocumentId) {
        const error = new Error("Vendor Sales report completed without a document ID.");
        await reportsSchema.updateOne(
          { _id: existingReport._id },
          {
            $set: {
              status: "VALIDATION_FAILED",
              errorMessage: error.message,
              failedAt: new Date(),
            },
          }
        );
        throw error;
      }

      const docRes = await axios.get(
        `${endPoint}/reports/2021-06-30/documents/${reportDocumentId}`,
        {
          headers: { "x-amz-access-token": accessToken },
          timeout: 15000,
        }
      );
      if (!docRes?.data?.url) {
        const error = new Error("Vendor Sales report document URL is missing.");
        await reportsSchema.updateOne(
          { _id: existingReport._id },
          {
            $set: {
              status: "VALIDATION_FAILED",
              errorMessage: error.message,
              failedAt: new Date(),
            },
          }
        );
        throw error;
      }

      const fileResp = await axios.get(docRes.data.url, {
        responseType: "arraybuffer",
        timeout: 30000,
      });
      let rawItems;
      let items;
      try {
        let fileContent = fileResp.data;
        if (docRes.data.compressionAlgorithm === "GZIP") {
          fileContent = zlib.gunzipSync(fileContent);
        }
        const parsedData = JSON.parse(fileContent.toString("utf-8"));
        if (Array.isArray(parsedData)) {
          rawItems = parsedData;
        } else if (isRecord(parsedData)) {
          const rowsKey = ["salesByAsin", "salesAggregate", "data"].find(
            (key) => Object.prototype.hasOwnProperty.call(parsedData, key)
          );
          if (!rowsKey || !Array.isArray(parsedData[rowsKey])) {
            throw new Error("Vendor Sales report has an invalid row collection.");
          }
          rawItems = parsedData[rowsKey];
        } else {
          throw new Error("Vendor Sales report has an invalid document shape.");
        }
        items = rawItems.map((row, index) => {
          const normalized = normalizeVendorSalesRow(row, index);
          if (normalized.startDate < startDate || normalized.startDate > endDate) {
            throw new Error(
              `[Vendor Validation Failure] salesRows[${index}].startDate is outside ${startDate}..${endDate}`
            );
          }
          return normalized;
        });
      } catch (validationError) {
        await reportsSchema.updateOne(
          { _id: existingReport._id },
          {
            $set: {
              status: "VALIDATION_FAILED",
              errorMessage: validationError.message,
              failedAt: new Date(),
            },
          }
        );
        throw validationError;
      }

      await reportsSchema.updateOne(
        { _id: existingReport._id },
        {
          $set: {
            status: "IN_PROGRESS",
          },
          $unset: {
            errorMessage: "",
            failedAt: "",
            completedAt: "",
            verifiedRows: "",
          },
        }
      );
      cron_logs({
        message: `[Vendor Sales] Downloaded ${reportTypeTag} report ${existingReport.reportId}. Found ${items.length} row(s).`,
        log_type: "info",
      });
      return {
        status: "DONE",
        items,
        reportRecordId: existingReport._id,
        verifiedRows: items.length,
      };
    } else if (processingStatus === "FATAL" || processingStatus === "CANCELLED") {
      await reportsSchema.updateOne(
        { _id: existingReport._id },
        {
          $set: {
            status: "FATAL",
            errorMessage: `Vendor Sales report processing ended with ${processingStatus}.`,
            failedAt: new Date(),
          },
        }
      );
      return {
        status: "FATAL",
        items: [],
        errorMessage: `Vendor Sales report processing ended with ${processingStatus}.`,
      };
    } else {
      await reportsSchema.updateOne(
        { _id: existingReport._id },
        { $set: { status: processingStatus || existingReport.status } }
      );
      return { status: processingStatus || existingReport.status, items: [] };
    }
  }

  return {
    status: "REQUEST_FAILED",
    items: [],
    errorMessage: "Vendor Sales report was not created or found.",
  };
}

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const PENDING_RESUME_STATUSES = new Set(["PENDING", "IN_QUEUE", "IN_PROGRESS", "PROCESSING"]);

async function scheduleVendorSalesResumeJob({ profileId, configId, startDate, endDate, vendorId = "" }) {
  if (!isQueueModeEnabled() || !profileId || !startDate || !endDate) return;
  try {
    const { getQueue } = require("../../queue-service/queues/queueFactory");
    const { QUEUES, SP_API_TASKS } = require("../../queue-service/queues/queueNames");
    const spApiQueue = getQueue(QUEUES.SP_API);
    const jobId = `vendor-sales-resume-${Number(profileId)}-${startDate}-${endDate}`;
    await spApiQueue.add(
      SP_API_TASKS.VENDOR_SALES_SYNC,
      {
        task: SP_API_TASKS.VENDOR_SALES_SYNC,
        resumeOnly: true,
        profileId: Number(profileId),
        configId: configId ? String(configId) : undefined,
        vendorId: String(vendorId || ""),
        startDate,
        endDate,
      },
      {
        jobId,
        delay: 2 * 60 * 1000,
        removeOnComplete: 50,
        removeOnFail: 20,
      }
    );
  } catch (err) {
    cron_logs({
      message: `[Vendor Sales] Failed to schedule resume job for profile=${profileId}: ${err?.message || err}`,
      log_type: "warn",
    });
  }
}

/**
 * Sync daily Vendor Retail Analytics Sales (GET_VENDOR_SALES_REPORT) for [rangeStart, rangeEnd].
 * Clamps end date to T-2 (Vendor Sales SP-API availability) and supports multi-profile allowedAsins isolation.
 */
exports.syncVendorSalesForRange = async (
  profile,
  checkVendorConfig,
  rangeStart,
  rangeEnd,
  { vendorId = "", allowedAsins = null, forceSync = false, maxPollAttempts = 8, skipFollowUpSchedule = false } = {}
) => {
  if (!profile || !checkVendorConfig?.vendorAccessToken) {
    return { isSuccess: false, count: 0, message: "Vendor access token missing." };
  }
  if (
    (rangeStart && !moment(rangeStart, "YYYY-MM-DD", true).isValid()) ||
    (rangeEnd && !moment(rangeEnd, "YYYY-MM-DD", true).isValid())
  ) {
    return { isSuccess: false, count: 0, message: "Invalid Vendor Sales date range." };
  }

  const tz = profile.timezone || "America/Los_Angeles";
  const maxAvailableDate = moment().tz(tz).subtract(3, "days").format("YYYY-MM-DD");
  const effectiveEnd = rangeEnd && rangeEnd < maxAvailableDate ? rangeEnd : maxAvailableDate;
  const effectiveStart = rangeStart || moment(effectiveEnd).subtract(29, "days").format("YYYY-MM-DD");
  if (effectiveStart > effectiveEnd) {
    return { isSuccess: false, count: 0, message: "Vendor Sales start date must not be after end date." };
  }

  if (Array.isArray(allowedAsins) && allowedAsins.length === 0) {
    return {
      isSuccess: true,
      count: 0,
      status: "SKIPPED",
      message: "No ASINs matched configured brand restriction.",
    };
  }

  const effectiveVendorId = String(
    vendorId || checkVendorConfig.vendorId || ""
  ).trim();
  const lockKey = makeKey(
    profile.configId,
    profile.profileId,
    effectiveVendorId,
    effectiveStart,
    effectiveEnd
  );
  if (inFlightVendorSales.has(lockKey)) {
    return { isSuccess: true, count: 0, inFlight: true };
  }

  inFlightVendorSales.add(lockKey);
  try {
    await processStagedReportBatches(["vendorSales"]);
    const marketPlaceConfig = await marketPlaceConfigSchema
      .findOne({ marketPlaceId: profile.marketplaceStringId })
      .lean();
    if (!marketPlaceConfig?.endPoint) {
      return { isSuccess: false, count: 0, message: "Marketplace endpoint not configured." };
    }

    // GET_VENDOR_SALES_REPORT (reportPeriod=DAY) allows max 15 days per request — chunk into <=14-day windows
    const chunks = [];
    let cursor = moment(effectiveStart, "YYYY-MM-DD");
    const endMom = moment(effectiveEnd, "YYYY-MM-DD");
    while (cursor.isSameOrBefore(endMom)) {
      const chunkStart = cursor.format("YYYY-MM-DD");
      const chunkEndMom = moment.min(cursor.clone().add(13, "days"), endMom);
      chunks.push({ startDate: chunkStart, endDate: chunkEndMom.format("YYYY-MM-DD") });
      cursor = chunkEndMom.clone().add(1, "days");
    }

    let items = [];
    let lastStatus = "DONE";
    const reportsToComplete = new Map();
    for (const chunk of chunks) {
      const srcRes = await fetchVendorSalesReport({
        endPoint: marketPlaceConfig.endPoint,
        accessToken: checkVendorConfig.vendorAccessToken,
        marketplaceId: profile.marketplaceStringId,
        profile,
        vendorId: effectiveVendorId,
        startDate: chunk.startDate,
        endDate: chunk.endDate,
        distributorView: "SOURCING",
        forceSync,
        maxPollAttempts,
      });

      const mfgRes = await fetchVendorSalesReport({
        endPoint: marketPlaceConfig.endPoint,
        accessToken: checkVendorConfig.vendorAccessToken,
        marketplaceId: profile.marketplaceStringId,
        profile,
        vendorId: effectiveVendorId,
        startDate: chunk.startDate,
        endDate: chunk.endDate,
        distributorView: "MANUFACTURING",
        forceSync,
        maxPollAttempts,
      });

      const reportResults = [srcRes, mfgRes];
      const incompleteReport = reportResults.find(
        (result) => !READY_REPORT_STATUSES.has(result.status)
      );
      if (incompleteReport) {
        if (!skipFollowUpSchedule && PENDING_RESUME_STATUSES.has(incompleteReport.status)) {
          await scheduleVendorSalesResumeJob({
            profileId: profile.profileId,
            configId: profile.configId,
            startDate: chunk.startDate,
            endDate: chunk.endDate,
            vendorId: effectiveVendorId,
          });
        }
        return {
          isSuccess: false,
          count: 0,
          status: incompleteReport.status,
          message:
            incompleteReport.errorMessage ||
            `Vendor Sales report is not complete (${incompleteReport.status || "unknown status"}).`,
        };
      }

      for (const result of reportResults) {
        if (result.reportRecordId) {
          reportsToComplete.set(String(result.reportRecordId), result);
        }
      }

      const mergedMap = new Map();
      const mergeRow = (row) => {
        const asin = String(row.asin || "").trim();
        const rDate = String(row.startDate || "").slice(0, 10);
        if (!asin || !rDate) return;
        const key = `${asin}::${rDate}`;
        const prev = mergedMap.get(key);
        if (!prev) {
          mergedMap.set(key, { ...row });
          return;
        }
        const pickAmt = (a, b) => (Number(b?.amount ?? 0) !== 0 ? b : a);
        const pickNum = (a, b) => (Number(b ?? 0) !== 0 ? b : a);
        prev.orderedRevenue = pickAmt(prev.orderedRevenue, row.orderedRevenue);
        prev.shippedRevenue = pickAmt(prev.shippedRevenue, row.shippedRevenue);
        prev.shippedCogs = pickAmt(prev.shippedCogs, row.shippedCogs);
        prev.orderedUnits = pickNum(prev.orderedUnits, row.orderedUnits);
        prev.shippedUnits = pickNum(prev.shippedUnits, row.shippedUnits);
        prev.customerReturns = pickNum(prev.customerReturns, row.customerReturns);
      };

      for (const r of srcRes.items || []) mergeRow(r);
      for (const r of mfgRes.items || []) mergeRow(r);

      if (
        reportResults.some((result) => result.status === "ALREADY_COMPLETED") &&
        mergedMap.size > 0
      ) {
        const rows = [...mergedMap.values()];
        for (let offset = 0; offset < rows.length; offset += 500) {
          const batch = rows.slice(offset, offset + 500);
          const existingRows = await vendorSalesSchema
            .find({
              configId: profile.configId,
              profileId: profile.profileId,
              vendorId: effectiveVendorId,
              $or: batch.map((row) => ({
                asin: row.asin,
                reportDate: row.startDate,
              })),
            })
            .select(
              "asin reportDate orderedRevenue orderedUnits shippedRevenue shippedUnits shippedCogs customerReturns currencyCode"
            )
            .lean();

          for (const existing of existingRows) {
            const current = mergedMap.get(`${existing.asin}::${existing.reportDate}`);
            if (!current) continue;

            const previousNumber = (value) => {
              const number = Number(value);
              return Number.isFinite(number) ? number : 0;
            };
            const retainMetric = (currentValue, previousValue) =>
              currentValue !== 0 ? currentValue : previousNumber(previousValue);
            const currencyCode = current.currencyCode || existing.currencyCode || "INR";

            current.orderedRevenue = {
              ...current.orderedRevenue,
              amount: retainMetric(
                current.orderedRevenue.amount,
                existing.orderedRevenue
              ),
              currencyCode,
            };
            current.orderedUnits = retainMetric(
              current.orderedUnits,
              existing.orderedUnits
            );
            current.shippedRevenue = {
              ...current.shippedRevenue,
              amount: retainMetric(
                current.shippedRevenue.amount,
                existing.shippedRevenue
              ),
              currencyCode,
            };
            current.shippedUnits = retainMetric(
              current.shippedUnits,
              existing.shippedUnits
            );
            current.shippedCogs = {
              ...current.shippedCogs,
              amount: retainMetric(
                current.shippedCogs.amount,
                existing.shippedCogs
              ),
              currencyCode,
            };
            current.customerReturns = retainMetric(
              current.customerReturns,
              existing.customerReturns
            );
            current.currencyCode = currencyCode;
          }
        }
      }

      lastStatus = "DONE";
      if (mergedMap.size > 0) items.push(...mergedMap.values());
    }
    if (Array.isArray(allowedAsins)) {
      const allowedSet = new Set(
        allowedAsins.map((asin) => String(asin).trim().toUpperCase())
      );
      items = items.filter((it) => allowedSet.has(String(it.asin || "").trim()));
    }

    const stagedRows = [];
    for (const item of items) {
      const asin = String(item.asin || "").trim();
      const reportDate = String(item.startDate || "").slice(0, 10);
      if (!asin || !reportDate) {
        throw new Error("Validated Vendor Sales row lost its ASIN or report date before writing.");
      }

      const orderedRevenue = item.orderedRevenue.amount;
      const orderedUnits = item.orderedUnits;
      const shippedRevenue = item.shippedRevenue.amount;
      const shippedUnits = item.shippedUnits;
      const shippedCogs = item.shippedCogs.amount;
      const customerReturns = item.customerReturns;
      const currencyCode =
        item.orderedRevenue?.currencyCode ||
        item.shippedRevenue?.currencyCode ||
        item.shippedCogs?.currencyCode ||
        "INR";

      stagedRows.push({
        configId: String(profile.configId),
        profileId: Number(profile.profileId),
        vendorId: effectiveVendorId,
        asin,
        reportDate,
        orderedRevenue,
        orderedUnits,
        shippedRevenue,
        shippedUnits,
        shippedCogs,
        customerReturns,
        currencyCode,
      });
    }

    const reportRecords = [...reportsToComplete.entries()].map(([id, report]) => ({
      id,
      verifiedRows: report.verifiedRows,
    }));
    const expectedVendorMetrics = stagedRows.reduce((totals, row) => {
      for (const field of [
        "orderedRevenue",
        "orderedUnits",
        "shippedRevenue",
        "shippedUnits",
        "shippedCogs",
        "customerReturns",
      ]) {
        totals[field] = (totals[field] || 0) + Number(row[field] || 0);
      }
      return totals;
    }, {});
    const staged = await stageVendorImport({
      entity: "vendorSales",
      configId: profile.configId,
      profileId: Number(profile.profileId),
      vendorId: effectiveVendorId,
      startDate: effectiveStart,
      endDate: effectiveEnd,
      rows: stagedRows,
      reportRecords,
      expectedVendorMetrics,
    });
    if (staged.importRunId) {
      await processStagedReportBatches(["vendorSales"]);
      const manifest = await getRunManifest(staged.importRunId);
      if (manifest?.status !== RUN_STATUS.COMPLETED) {
        throw new Error(
          manifest?.lastError ||
          `Vendor Sales import ${staged.importRunId} remains staged for retry.`
        );
      }
    }

    return { isSuccess: true, count: stagedRows.length, status: lastStatus };
  } catch (err) {
    cron_logs({
      message: `[Vendor Sales] syncVendorSalesForRange error: ${err?.message || err}`,
      log_type: "error",
    });
    return { isSuccess: false, count: 0, message: err?.message || "Sync failed" };
  } finally {
    inFlightVendorSales.delete(lockKey);
  }
};

/**
 * Resumes IN_PROGRESS / IN_QUEUE Vendor Sales reports without blocking HTTP requests.
 * Safe for both scheduled cron runs and delayed BullMQ follow-up jobs.
 */
exports.resumePendingVendorSalesReports = async ({
  profileId = null,
  configId = null,
  startDate = null,
  endDate = null,
  maxReports = 12,
  lookbackDays = 7,
} = {}) => {
  const query = {
    reportTypeId: { $in: ["VENDOR_SALES_DAY", "VENDOR_SALES_DAY_MFG"] },
    status: { $in: ["PENDING", "IN_QUEUE", "IN_PROGRESS", "PROCESSING"] },
    ...(profileId ? { profileId: Number(profileId) } : {}),
    ...(configId ? { configId } : {}),
    ...(startDate && endDate
      ? { startDate, endDate }
      : { createdAt: { $gte: moment().subtract(lookbackDays, "days").toDate() } }),
  };

  const pendingDocs = await reportsSchema
    .find(query)
    .sort({ createdAt: -1 })
    .limit(Math.max(1, Number(maxReports) || 12) * 2)
    .select("profileId configId adProduct startDate endDate")
    .lean();

  const windows = new Map();
  for (const doc of pendingDocs) {
    if (!doc?.profileId || !doc?.startDate || !doc?.endDate) continue;
    const key = `${doc.configId || ""}:${doc.profileId}:${doc.adProduct || ""}:${doc.startDate}:${doc.endDate}`;
    if (!windows.has(key)) {
      windows.set(key, doc);
    }
    if (windows.size >= maxReports) break;
  }

  let completed = 0;
  let stillPending = 0;
  let failed = 0;

  for (const win of windows.values()) {
    try {
      const profile = await profilesSchema
        .findOne({
          profileId: Number(win.profileId),
          ...(win.configId ? { configId: win.configId } : {}),
          isActive: true,
        })
        .lean();
      if (!profile) continue;

      const tokenCfg = await getVendorAccessToken(profile.configId, profile.profileId);
      if (!tokenCfg?.vendorAccessToken) continue;

      const res = await exports.syncVendorSalesForRange(profile, tokenCfg, win.startDate, win.endDate, {
        vendorId: win.adProduct && win.adProduct !== "VENDOR_SALES" ? win.adProduct : "",
        maxPollAttempts: 1,
        skipFollowUpSchedule: true,
      });

      if (res?.isSuccess) completed++;
      else if (PENDING_RESUME_STATUSES.has(res?.status)) stillPending++;
      else failed++;
    } catch (err) {
      failed++;
      cron_logs({
        message: `[Vendor Sales] resumePendingVendorSalesReports error profile=${win.profileId}: ${err?.message || err}`,
        log_type: "warn",
      });
    }
  }

  return { checkedWindows: windows.size, completed, stillPending, failed };
};

exports.triggerVendorSalesBackgroundSync = (
  profile,
  rangeStart,
  rangeEnd,
  { vendorId = "", allowedAsins = null } = {}
) => {
  const tz = profile?.timezone || "America/Los_Angeles";
  const maxAvailableDate = moment().tz(tz).subtract(3, "days").format("YYYY-MM-DD");
  const effectiveEnd = rangeEnd && rangeEnd < maxAvailableDate ? rangeEnd : maxAvailableDate;
  const effectiveStart =
    rangeStart && rangeStart <= effectiveEnd
      ? rangeStart
      : moment(effectiveEnd).subtract(29, "days").format("YYYY-MM-DD");

  if (exports.isVendorSalesSyncInFlight(profile.configId, profile.profileId, vendorId, effectiveStart, effectiveEnd)) {
    return true;
  }

  getVendorAccessToken(profile.configId, profile.profileId)
    .then((tokenCfg) => {
      if (tokenCfg?.vendorAccessToken) {
        const effectiveVendorId = vendorId || tokenCfg.vendorId || "";
        if (
          exports.isVendorSalesSyncInFlight(
            profile.configId,
            profile.profileId,
            effectiveVendorId,
            effectiveStart,
            effectiveEnd
          )
        ) {
          return;
        }
        return exports.syncVendorSalesForRange(profile, tokenCfg, effectiveStart, effectiveEnd, {
          vendorId: effectiveVendorId,
          allowedAsins,
        });
      }
    })
    .catch((err) => {
      cron_logs({
        message: `[Vendor Sales Background Sync Error] ${err?.message || err}`,
        log_type: "warn",
      });
    });
  return true;
};
