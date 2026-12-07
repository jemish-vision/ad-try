/**
 * Sponsored Brands campaign creation: step tracking, failure classification, resume and reconciliation.
 *
 * createSBCampaigns (campaign.controller.js) runs these steps in order. Each one must be confirmed by Amazon
 * (an ID in the response, or for steps without IDs an explicit success) before the next one starts:
 *
 *   campaign -> adGroup -> ad -> targeting -> negativeKeywords -> negativeTargets
 *
 * When a step fails, the caller gets a structured result: which step failed, how (rejected / ambiguous /
 * conflict / lookup_failed), every ID Amazon confirmed so far, and a `resume` object. Sending the same request
 * again with that `resume` object continues from the failed step instead of creating a second campaign.
 *
 * Reconciliation uses the SB v4 list operations (SponsoredBrands_prod_3p.json: POST /sb/v4/campaigns/list,
 * /sb/v4/adGroups/list, /sb/v4/ads/list with campaignIdFilter / adGroupIdFilter / adIdFilter and
 * nameFilter {queryTermMatchType: "EXACT_MATCH"}). Targeting and negative targeting go through the v3 SB
 * keyword/target operations; no list contract for those was verified here, so an unclear outcome there is
 * reported and the caller must confirm before it is sent again.
 */

const STEPS = Object.freeze(["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"]);
const ACTIVE_STATES = Object.freeze(["ENABLED", "PAUSED"]);

const LIST = Object.freeze({
    campaigns: { path: "/sb/v4/campaigns/list", media: "application/vnd.sbcampaignresource.v4+json", key: "campaigns" },
    adGroups: { path: "/sb/v4/adGroups/list", media: "application/vnd.sbadgroupresource.v4+json", key: "adGroups" },
    ads: { path: "/sb/v4/ads/list", media: "application/vnd.sbadresource.v4+json", key: "ads" },
});

const isId = (v) => typeof v === "string" ? /^\d{1,30}$/.test(v) : Number.isSafeInteger(v) && v > 0;

/**
 * How a thrown request failed. A 4xx other than 408/429 means Amazon refused it: nothing was created.
 * 429 means it was throttled before processing: nothing was created, retry later. Anything without a
 * response (timeout, reset), a 408, or a 5xx means the outcome is unknown: Amazon may have created it.
 */
function classifyError(error) {
    const status = error?.response?.status;
    const amazonMessage = error?.response?.data?.message || error?.response?.data?.details || error?.response?.data?.code;
    if (status === 429) return { outcome: "rejected", retryable: true, httpStatus: status, message: `Amazon throttled the request (429). Nothing was created; retry later.` };
    if (status && status >= 400 && status < 500 && status !== 408) {
        return { outcome: "rejected", retryable: false, httpStatus: status, message: `Amazon refused the request (${status})${amazonMessage ? `: ${amazonMessage}` : "."}` };
    }
    return { outcome: "ambiguous", retryable: true, httpStatus: status || null,
        message: `No confirmed answer from Amazon (${status ? `HTTP ${status}` : error?.code || error?.message || "no response"}). The request may have been applied.` };
}

/** Validate the `resume` object a caller sends back. Returns { resume, errors }. */
function normalizeResume(input) {
    if (input === undefined || input === null) return { resume: { completedSteps: [] }, errors: [] };
    const errors = [];
    if (typeof input !== "object" || Array.isArray(input)) return { resume: { completedSteps: [] }, errors: [{ field: "resume", message: "resume must be the object returned by the previous attempt." }] };
    const resume = { completedSteps: [] };
    for (const key of ["campaignId", "adGroupId", "adId"]) {
        if (input[key] === undefined || input[key] === null || input[key] === "") continue;
        if (!isId(input[key])) errors.push({ field: `resume.${key}`, message: `resume.${key} must be a numeric Amazon ID.` });
        else resume[key] = String(input[key]);
    }
    if (resume.adGroupId && !resume.campaignId) errors.push({ field: "resume.campaignId", message: "resume.adGroupId needs resume.campaignId." });
    if (resume.adId && !resume.adGroupId) errors.push({ field: "resume.adGroupId", message: "resume.adId needs resume.adGroupId." });
    const steps = input.completedSteps === undefined ? [] : input.completedSteps;
    if (!Array.isArray(steps) || steps.some((s) => !STEPS.includes(s))) {
        errors.push({ field: "resume.completedSteps", message: `resume.completedSteps may only contain: ${STEPS.join(", ")}.` });
    } else {
        resume.completedSteps = [...new Set(steps)];
    }
    if (input.ambiguousStep !== undefined && input.ambiguousStep !== null) {
        if (!STEPS.includes(input.ambiguousStep)) errors.push({ field: "resume.ambiguousStep", message: `resume.ambiguousStep must be one of: ${STEPS.join(", ")}.` });
        else resume.ambiguousStep = input.ambiguousStep;
    }
    if (input.retryAmbiguousStep !== undefined) {
        if (typeof input.retryAmbiguousStep !== "boolean") errors.push({ field: "resume.retryAmbiguousStep", message: "resume.retryAmbiguousStep must be true or false." });
        else resume.retryAmbiguousStep = input.retryAmbiguousStep;
    }
    return { resume, errors };
}

const STATUS = { rejected: 203, ambiguous: 202, conflict: 409, lookup_failed: 502, not_found: 409 };

const NEXT_ACTION = {
    rejected: "Fix the cause in Amazon's message, then send the same request again with `resume` to continue from the failed step.",
    ambiguous: "Send the same request again with `resume`; the failed step is looked up at Amazon before anything is created again.",
    ambiguous_unverifiable: "Check this ad group's targeting in Amazon. If it is missing, send the same request again with `resume` and resume.retryAmbiguousStep: true.",
    conflict: "Send the request again with resume.campaignId to continue that campaign, or choose another campaign name.",
    lookup_failed: "Nothing was created in this attempt. Send the same request again with `resume`.",
    not_found: "The ID in `resume` does not exist (or is archived) at Amazon. Remove it from `resume` or start a new request.",
};

/**
 * Structured failure. `confirmed` lists only IDs Amazon confirmed (created, or found by lookup);
 * `resume` is what the caller sends back to continue.
 */
function failureResult({ failedStep, outcome, message, errors, progress, nextAction, details }) {
    const confirmed = {};
    for (const key of ["campaignId", "adGroupId", "adId"]) if (progress[key]) confirmed[key] = progress[key];
    const completedSteps = [...progress.completedSteps];
    return {
        statusCode: STATUS[outcome] || 500,
        isSuccess: false,
        partial: completedSteps.length > 0,
        failedStep,
        outcome,
        message,
        ...(errors && errors.length ? { errors } : {}),
        ...(details ? { details } : {}),
        confirmed,
        completedSteps,
        ...(progress.reconciled.length ? { reconciled: [...progress.reconciled] } : {}),
        resume: { ...confirmed, completedSteps, ...(outcome === "ambiguous" ? { ambiguousStep: failedStep } : {}) },
        nextAction: nextAction || NEXT_ACTION[outcome],
    };
}

function createProgress(resume) {
    return {
        campaignId: resume.campaignId,
        adGroupId: resume.adGroupId,
        adId: resume.adId,
        completedSteps: new Set(resume.completedSteps || []),
        reconciled: [],
    };
}

/** v4 list body that finds one entity by ID or exact name, inside its parent. */
function listBody(kind, { id, name, campaignId, adGroupId }) {
    const stateFilter = { include: [...ACTIVE_STATES] };
    const nameFilter = name ? { nameFilter: { queryTermMatchType: "EXACT_MATCH", include: [String(name)] } } : {};
    if (kind === "campaigns") return { stateFilter, maxResults: 10, ...(id ? { campaignIdFilter: { include: [String(id)] } } : nameFilter) };
    if (kind === "adGroups") return { stateFilter, maxResults: 10, campaignIdFilter: { include: [String(campaignId)] },
        ...(id ? { adGroupIdFilter: { include: [String(id)] } } : nameFilter) };
    if (kind === "ads") return { stateFilter, maxResults: 10, adGroupIdFilter: { include: [String(adGroupId)] },
        ...(id ? { adIdFilter: { include: [String(id)] } } : nameFilter) };
    throw new Error(`Unknown SB list kind: ${kind}`);
}

/** The v4 create responses are 207 multi-status: { <key>: { success: [{ index, <idKey> }], error: [...] } }. */
function confirmedId(data, key, idKey) {
    const block = data?.[key];
    const failure = block?.error?.[0];
    if (failure) {
        const messages = (failure.errors || []).map((e) => {
            const value = e?.errorValue && Object.values(e.errorValue)[0];
            return value?.message || e?.errorType || "Amazon rejected the request";
        });
        return { ok: false, outcome: "rejected", message: messages.join(" ") || "Amazon rejected the request." };
    }
    const id = block?.success?.[0]?.[idKey];
    if (id === undefined || id === null || id === "") {
        return { ok: false, outcome: "ambiguous", message: `Amazon did not return a ${idKey}; the result is unconfirmed.` };
    }
    return { ok: true, id: String(id) };
}

module.exports = { STEPS, LIST, classifyError, normalizeResume, failureResult, createProgress, listBody, confirmedId, NEXT_ACTION };
