const axios = require("axios");
const moment = require("moment-timezone");

const marketPlaceConfigSchema = require("../models/marketPlaceConfig.model");
const vendorRemittanceSchema = require("../models/vendorRemittance.model");
const vendorRemittanceLineSchema = require("../models/vendorRemittanceLine.model");
const orderSchema = require("../models/order.model");
const {
  normalizeRemittanceHeader,
  normalizeRemittanceLine,
} = require("../helper/vendorRemittance.helper");
const { verifyVendorBulkWriteResult } = require("../helper/vendorDataValidation.helper");
const { guardedUpdate } = require("../helper/vendorStagedImport.helper");
const { cron_logs } = require("../../winston/cronAutomation/logger");

/**
 * Vendor Remittance sync (SP-API Finance Remittance v2026-03-17)
 * ---------------------------------------------------------------------------
 * Amazon exposes vendor payment remittances only through two operations:
 *   GET /finances/remittances/{version}/remittances                    (headers)
 *   GET /finances/remittances/{version}/remittances/{uniquePaymentId}  (lines)
 *
 * Both are paginated by *nextToken. There is no report to stage, so this
 * service writes directly with an idempotent, source-version-guarded bulk
 * upsert (same guard semantics as the Vendor Sales / Purchase Order importers).
 *
 * Scope: strictly (configId, profileId, vendorId) — Vendor accounts only.
 */
const REMITTANCE_API_VERSION = "2026-03-17";
const MAX_HEADER_PAGES = 40; // 40 * 100 = 4000 payments per window
const MAX_LINE_PAGES = 100;
const HEADER_PAGE_SIZE_HINT = 100;
const WRITE_CHUNK_SIZE = 500;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const inFlightRemittances = new Set();

const makeLockKey = (configId, profileId, vendorId, startDate, endDate) =>
  `${String(configId || "")}:${Number(profileId)}:${String(vendorId || "")}:${startDate}:${endDate}`;

exports.isVendorRemittanceSyncInFlight = (configId, profileId, vendorId, startDate, endDate) =>
  inFlightRemittances.has(makeLockKey(configId, profileId, vendorId, startDate, endDate));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Authenticated GET with bounded retries on throttling / transient 5xx.
 * 403 is surfaced verbatim — it usually means the Finance and Accounting role
 * is not granted to the SP-API application, which the UI must explain.
 */
async function amazonGet(url, accessToken, { timeout = 20000 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await axios.get(url, {
        headers: { "x-amz-access-token": accessToken, "Content-Type": "application/json" },
        timeout,
      });
      return response.data;
    } catch (error) {
      lastError = error;
      const status = error?.response?.status;
      if (!RETRYABLE_STATUS.has(status) || attempt === 2) break;
      await sleep(400 * Math.pow(2, attempt));
    }
  }
  const status = lastError?.response?.status;
  const amazonErrors = lastError?.response?.data?.errors;
  const firstError = Array.isArray(amazonErrors) ? amazonErrors[0] : null;
  const amazonCode = firstError?.code ? String(firstError.code) : "";
  const amazonDetails = firstError?.details
    ? typeof firstError.details === "string"
      ? firstError.details
      : JSON.stringify(firstError.details)
    : "";
  const baseMessage =
    firstError?.message ||
    lastError?.response?.data?.message ||
    lastError?.message ||
    "Remittance request failed";
  const amazonMessage = [
    baseMessage,
    amazonCode ? `code=${amazonCode}` : "",
    amazonDetails ? `details=${amazonDetails}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
  const error = new Error(amazonMessage);
  error.statusCode = status || 0;
  error.isFinanceRoleMissing = status === 403;
  error.amazonCode = amazonCode;
  error.amazonDetails = amazonDetails;
  throw error;
}

async function resolveMarketplaceEndpoint(profile) {
  const marketplaceId = profile?.marketplaceStringId;
  if (!marketplaceId) return null;
  const marketPlaceConfig = await marketPlaceConfigSchema
    .findOne({ marketPlaceId: marketplaceId })
    .lean();
  if (!marketPlaceConfig?.endPoint) return null;
  return { endPoint: marketPlaceConfig.endPoint, marketplaceId };
}

async function resolveVendorCodes(profile, checkVendorConfig, explicitVendorCodes = null) {
  const isVendorGroupId = (code) => /^amzn1\.vg\./i.test(String(code || "").trim());
  const addCode = (set, raw) => {
    const clean = String(raw || "").trim();
    if (clean && !isVendorGroupId(clean)) set.add(clean);
  };

  const codes = new Set();
  if (Array.isArray(explicitVendorCodes)) {
    explicitVendorCodes.forEach((c) => addCode(codes, c));
  } else if (typeof explicitVendorCodes === "string") {
    explicitVendorCodes.split(",").forEach((c) => addCode(codes, c));
  }

  if (Array.isArray(checkVendorConfig?.vendorCodes)) {
    checkVendorConfig.vendorCodes.forEach((c) => addCode(codes, c));
  } else if (typeof checkVendorConfig?.vendorCode === "string") {
    addCode(codes, checkVendorConfig.vendorCode);
  }
  addCode(codes, checkVendorConfig?.vendorId);
  addCode(codes, profile?.vendorId);

  if (codes.size === 0 && profile?.profileId) {
    const orderFilter = {
      profileId: Number(profile.profileId),
      ...(profile.configId ? { configId: profile.configId } : {}),
      ...(checkVendorConfig?.vendorId ? { vendorId: String(checkVendorConfig.vendorId).trim() } : {}),
    };
    const orderParties = await orderSchema.distinct("sellingParty.partyId", orderFilter);
    (orderParties || []).forEach((c) => addCode(codes, c));
  }

  return Array.from(codes);
}

/** Paginated `getRemittanceHeaders` for [startDate, endDate]. */
async function fetchRemittanceHeaders({ endPoint, accessToken, marketplaceId, vendorCodes, startDate, endDate }) {
  const collected = [];
  let nextToken = null;
  for (let page = 0; page < MAX_HEADER_PAGES; page++) {
    const query = new URLSearchParams({ marketplaceId });
    if (Array.isArray(vendorCodes) && vendorCodes.length > 0) {
      vendorCodes.forEach((code) => query.append("vendorCodes", code));
    }
    if (startDate) query.set("startDate", `${startDate}T00:00:00Z`);
    if (endDate) query.set("endDate", `${endDate}T23:59:59Z`);
    if (nextToken) query.set("nextToken", nextToken);
    const url = `${endPoint}/finances/remittances/${REMITTANCE_API_VERSION}/remittances?${query.toString()}`;
    const data = await amazonGet(url, accessToken);
    const batch = Array.isArray(data?.remittances) ? data.remittances : [];
    collected.push(...batch);
    nextToken = data?.nextToken || null;
    if (!nextToken || batch.length === 0) break;
    if (batch.length < HEADER_PAGE_SIZE_HINT && !nextToken) break;
  }
  return collected;
}

/** Paginated `getRemittance` line items for one payment. */
async function fetchRemittanceDetail({ endPoint, accessToken, marketplaceId, uniquePaymentId }) {
  const items = [];
  let header = null;
  let nextToken = null;
  for (let page = 0; page < MAX_LINE_PAGES; page++) {
    const query = new URLSearchParams({ marketplaceId });
    if (nextToken) query.set("nextTokenForLineItems", nextToken);
    const url = `${endPoint}/finances/remittances/${REMITTANCE_API_VERSION}/remittances/${encodeURIComponent(
      uniquePaymentId
    )}?${query.toString()}`;
    const data = await amazonGet(url, accessToken);
    if (!header && data?.remittanceHeader) header = data.remittanceHeader;
    const batch = Array.isArray(data?.remittanceItems) ? data.remittanceItems : [];
    items.push(...batch);
    nextToken = data?.nextTokenForLineItems || null;
    if (!nextToken || batch.length === 0) break;
  }
  return { header, items };
}

/**
 * Resolve the effective [start, end] window for a sync.
 * Payment data lags Amazon's books, so the end date is clamped to T-2.
 */
function resolveWindow(profile, rangeStart, rangeEnd) {
  const tz = profile?.timezone || "America/Los_Angeles";
  const maxAvailableDate = moment().tz(tz).subtract(2, "days").format("YYYY-MM-DD");
  const effectiveEnd = rangeEnd && rangeEnd < maxAvailableDate ? rangeEnd : maxAvailableDate;
  const effectiveStart =
    rangeStart || moment(effectiveEnd).subtract(29, "days").format("YYYY-MM-DD");
  return { effectiveStart, effectiveEnd };
}

/**
 * Sync vendor remittance headers + line items for [rangeStart, rangeEnd].
 * Idempotent: re-running a window only rewrites rows whose source version is
 * not newer, so concurrent/duplicate cron runs cannot corrupt data.
 */
exports.syncVendorRemittancesForRange = async (
  profile,
  checkVendorConfig,
  rangeStart,
  rangeEnd,
  { vendorId = "", vendorCodes = null, forceSync = false } = {}
) => {
  if (!profile || !checkVendorConfig?.vendorAccessToken) {
    return { isSuccess: false, headers: 0, lines: 0, message: "Vendor access token missing." };
  }
  if (
    (rangeStart && !moment(rangeStart, "YYYY-MM-DD", true).isValid()) ||
    (rangeEnd && !moment(rangeEnd, "YYYY-MM-DD", true).isValid())
  ) {
    return { isSuccess: false, headers: 0, lines: 0, message: "Invalid Vendor Remittance date range." };
  }

  const { effectiveStart, effectiveEnd } = resolveWindow(profile, rangeStart, rangeEnd);
  const effectiveVendorId = String(vendorId || checkVendorConfig?.vendorId || "").trim();
  const lockKey = makeLockKey(profile.configId, profile.profileId, effectiveVendorId, effectiveStart, effectiveEnd);
  if (inFlightRemittances.has(lockKey)) {
    return { isSuccess: true, headers: 0, lines: 0, inFlight: true, status: "IN_FLIGHT" };
  }

  inFlightRemittances.add(lockKey);
  try {
    const endpointInfo = await resolveMarketplaceEndpoint(profile);
    if (!endpointInfo) {
      return { isSuccess: false, headers: 0, lines: 0, message: "Marketplace endpoint not configured." };
    }

    const resolvedVendorCodes = await resolveVendorCodes(profile, checkVendorConfig, vendorCodes);
    if (resolvedVendorCodes.length === 0) {
      return {
        isSuccess: false,
        headers: 0,
        lines: 0,
        status: "FAILED",
        financeRoleMissing: false,
        message: "No Vendor Codes found for this profile. Please sync Vendor Purchase Orders first.",
      };
    }

    const headers = await fetchRemittanceHeaders({
      endPoint: endpointInfo.endPoint,
      accessToken: checkVendorConfig.vendorAccessToken,
      marketplaceId: endpointInfo.marketplaceId,
      vendorCodes: resolvedVendorCodes,
      startDate: effectiveStart,
      endDate: effectiveEnd,
    });

    const scope = { configId: profile.configId, profileId: Number(profile.profileId), vendorId: effectiveVendorId };
    const existingHeaders = headers.length
      ? await vendorRemittanceSchema
          .find({ ...scope, uniquePaymentId: { $in: headers.map((h) => String(h?.uniquePaymentId || "")) } })
          .select("uniquePaymentId linesSynced vendorImportSourceVersion")
          .lean()
      : [];
    const existingByPaymentId = new Map(existingHeaders.map((h) => [h.uniquePaymentId, h]));

    let headersWritten = 0;
    let linesWritten = 0;
    let skipped = 0;
    let lastStatus = "DONE";

    for (const rawHeader of headers) {
      const uniquePaymentId = String(rawHeader?.uniquePaymentId || "").trim();
      if (!uniquePaymentId) {
        skipped++;
        continue;
      }
      const existing = existingByPaymentId.get(uniquePaymentId);
      if (!forceSync && existing?.linesSynced) {
        skipped++;
        continue;
      }

      // The detail call returns the authoritative remittance header — prefer it.
      const detail = await fetchRemittanceDetail({
        endPoint: endpointInfo.endPoint,
        accessToken: checkVendorConfig.vendorAccessToken,
        marketplaceId: endpointInfo.marketplaceId,
        uniquePaymentId,
      });

      const headerDoc = normalizeRemittanceHeader(detail.header || rawHeader, {
        configId: profile.configId,
        profileId: profile.profileId,
        vendorId: effectiveVendorId,
      });

      const sourceVersion = Date.now();
      const runId = `vrr_${uniquePaymentId}_${sourceVersion}`;

      const lineDocs = (detail.items || []).map((item) => normalizeRemittanceLine(item, { header: headerDoc }));

      // De-duplicate within the page (identical invoice lines can repeat).
      const dedupedLines = new Map();
      for (const line of lineDocs) dedupedLines.set(line.lineKey, line);

      if (dedupedLines.size > 0) {
        const lineValues = [...dedupedLines.values()];
        for (let offset = 0; offset < lineValues.length; offset += WRITE_CHUNK_SIZE) {
          const batch = lineValues.slice(offset, offset + WRITE_CHUNK_SIZE);
          const operations = batch.map((line) => ({
            updateOne: {
              filter: {
                configId: headerDoc.configId,
                profileId: headerDoc.profileId,
                vendorId: headerDoc.vendorId,
                uniquePaymentId: headerDoc.uniquePaymentId,
                lineKey: line.lineKey,
              },
              update: guardedUpdate(
                {
                  ...line,
                  paymentDate: headerDoc.paymentDate,
                  paymentNumber: headerDoc.paymentNumber,
                },
                sourceVersion,
                runId
              ),
              upsert: true,
            },
          }));
          const result = await vendorRemittanceLineSchema.bulkWrite(operations, { ordered: false });
          verifyVendorBulkWriteResult(result, operations.length, `Vendor Remittance lines (${uniquePaymentId})`);
          linesWritten += batch.length;
        }
      }

      const headerFields = {
        ...headerDoc,
        linesSynced: true,
        linesSyncedAt: new Date(),
        linesSyncedCount: dedupedLines.size,
      };
      const headerUpdate = await vendorRemittanceSchema.updateOne(
        {
          configId: headerDoc.configId,
          profileId: headerDoc.profileId,
          vendorId: headerDoc.vendorId,
          uniquePaymentId: headerDoc.uniquePaymentId,
        },
        guardedUpdate(headerFields, sourceVersion, runId),
        { upsert: true }
      );
      verifyVendorBulkWriteResult(headerUpdate, 1, `Vendor Remittance header (${uniquePaymentId})`);
      headersWritten++;
      lastStatus = "DONE";
    }

    cron_logs({
      message: `[Vendor Remittance] profile=${profile.profileId} window=${effectiveStart}..${effectiveEnd} headers=${headersWritten} lines=${linesWritten} skipped=${skipped}`,
      log_type: "info",
    });

    return {
      isSuccess: true,
      headers: headersWritten,
      lines: linesWritten,
      skipped,
      status: lastStatus,
      startDate: effectiveStart,
      endDate: effectiveEnd,
    };
  } catch (err) {
    cron_logs({
      message: `[Vendor Remittance] sync error profile=${profile?.profileId} status=${err?.statusCode || 0} code=${err?.amazonCode || ""} details=${err?.amazonDetails || ""}: ${err?.message || err}`,
      log_type: "error",
    });
    return {
      isSuccess: false,
      headers: 0,
      lines: 0,
      status: err?.isFinanceRoleMissing ? "FINANCE_ROLE_MISSING" : "FAILED",
      financeRoleMissing: Boolean(err?.isFinanceRoleMissing),
      message: err?.message || "Vendor remittance sync failed",
      errorCode: err?.amazonCode || "",
      errorDetails: err?.amazonDetails || "",
    };
  } finally {
    inFlightRemittances.delete(lockKey);
  }
};

exports.resolveMarketplaceEndpoint = resolveMarketplaceEndpoint;
exports.fetchRemittanceHeaders = fetchRemittanceHeaders;
exports.fetchRemittanceDetail = fetchRemittanceDetail;
exports.resolveWindow = resolveWindow;
