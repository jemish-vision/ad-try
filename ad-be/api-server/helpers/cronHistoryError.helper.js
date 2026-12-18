/**
 * Builds the `error` text stored on a FAILED cronJobHistory row, so FAILED rows explain themselves.
 */

/**
 * @param {Object<string,string>} statuses e.g. { SP: "COMPLETED", SB: "ERROR", SD: "ERROR" }
 * @returns {string}
 */
const reportRequestFailureReason = (statuses = {}) => {
  const entries = Object.entries(statuses);
  const failed = entries.filter(([, s]) => s === "ERROR").map(([k]) => k);
  const detail = entries.map(([k, s]) => `${k}: ${s ?? "N/A"}`).join(", ");
  return `Amazon report request failed for ${failed.join(", ") || "unknown ad type"} (${detail}). See reports.errorMessage / utility logs for Amazon's response.`;
};

/**
 * @param {string} groupId synchronizeDetails group the guard checks, e.g. "CAMPAIGNS"
 * @param {string} type "ads" | "seller"
 */
const syncNotCompletedReason = (groupId, type = "ads") =>
  `Skipped: profile has no COMPLETED synchronizeDetails row for group ${groupId} (${type}). Execute the profile's sync request to enable this report.`;

const SB_REPORT_UNSUPPORTED = "SKIPPED_UNSUPPORTED";
const SB_REPORT_RETRY = "REQUEST_RETRY";

async function recordSponsoredBrandsRequestError(model, identity, error, formatError) {
  const response = error?.response;
  const detail = String(response?.data?.detail || response?.data?.message || formatError(error));
  const throttled = [425, 429].includes(Number(response?.status || error?.status)) || error?.isRateLimit === true ||
    /^LOCAL_RATE_LIMIT:|^Pre-flight rate limit wait budget exhausted/i.test(error?.message || "");
  // A rejected report schema or a transport/permission error needs investigation.
  // Skip only when Amazon explicitly identifies report availability for the account.
  const unsupported = [400, 403, 422].includes(response?.status) &&
    /\b(?:profile|account|advertiser|marketplace|country|region)\b/i.test(detail) &&
    /\b(?:not supported|unsupported|not available|not eligible|not enabled|does not support)\b/i.test(detail) &&
    /\b(?:report|sponsored brands)\b/i.test(detail) &&
    !/\b(?:column|groupby|timeunit|configuration|scope|token|date range)\b/i.test(detail);
  const status = throttled ? SB_REPORT_RETRY : unsupported ? SB_REPORT_UNSUPPORTED : "FAILED";
  await model.updateOne({ ...identity, reportId: { $exists: false } }, {
    $set: { adProduct: "SPONSORED_BRANDS", status, errorMessage: detail },
    ...(status === "FAILED" ? { $currentDate: { failedAt: true } } : { $unset: { failedAt: "" } }),
  }, { upsert: true });
  return status === "FAILED" ? "ERROR" : status;
}

module.exports = { reportRequestFailureReason, syncNotCompletedReason, SB_REPORT_UNSUPPORTED, SB_REPORT_RETRY, recordSponsoredBrandsRequestError };
