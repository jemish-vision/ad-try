/**
 * Sponsored Brands campaign creation: step tracking, failure classification, resume and reconciliation.
 *
 * createSBCampaigns (campaign.controller.js) runs these steps in order. Each one must be confirmed by Amazon
 * (an ID in the response, or for steps without IDs an explicit success) before the next one starts:
 *
 *   campaign -> adGroup -> ad -> targeting -> negativeKeywords -> negativeTargets
 *
 * When a step fails, the caller gets a structured result: which step failed, how (rejected / ambiguous /
 * conflict / not_found / lookup_failed), every ID Amazon confirmed so far, and `resume.token`, a server-signed
 * state bound to the account, profile and request. Sending the same request again with that `resume` object
 * continues from the failed step instead of creating a second campaign.
 *
 * Reconciliation uses the SB v4 list operations (SponsoredBrands_prod_3p.json: POST /sb/v4/campaigns/list,
 * /sb/v4/adGroups/list, /sb/v4/ads/list with campaignIdFilter / adGroupIdFilter / adIdFilter and
 * nameFilter {queryTermMatchType: "EXACT_MATCH"}). An unclear create whose lookup finds nothing stays pending:
 * it is sent again only when the caller confirms (resume.retryAmbiguousStep), because a list can lag behind a
 * create. Targeting and negative targeting are tracked per item (see the v3 contract below); unconfirmed items
 * are likewise sent again only after the caller confirms.
 */

const crypto = require("crypto");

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

// ---- Resume tokens -------------------------------------------------------------------------
//
// The resume state (confirmed IDs, completed steps, which step was unclear, which targeting items Amazon
// confirmed) is issued by the server as a signed token. A caller cannot write it: any other field in `resume`
// is refused, and a token is accepted only for the same account (configId and user), the same profile and the
// same request identity (campaign name, ad group name, ad format and ad name). Other fields (bids, ASINs,
// title) may change between attempts so a rejected step can be corrected and retried.

const TOKEN_VERSION = 1;
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESUME_FIELDS = Object.freeze(["token", "retryAmbiguousStep"]);

/** Key for resume tokens: SB_RESUME_SECRET, else derived from the app's JWT_SECRET. Null when neither is set. */
function resumeKey(env = process.env) {
    const secret = env.SB_RESUME_SECRET || env.JWT_SECRET;
    if (!secret) return null;
    return crypto.createHmac("sha256", String(secret)).update("sb-create-resume-v1").digest();
}

const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sign = (key, payload) => crypto.createHmac("sha256", key).update(payload).digest();

/** The request fields that identify what is being created. A token from a different request is refused. */
function requestFingerprint({ campaignName, adGroupName, adFormat, adName }) {
    const identity = JSON.stringify([String(campaignName ?? ""), String(adGroupName ?? ""), String(adFormat ?? ""), String(adName ?? "")]);
    return crypto.createHash("sha256").update(identity).digest("base64url");
}

function bindingOf({ configId, userId, profileId, fingerprint }) {
    return { c: String(configId ?? ""), u: String(userId ?? ""), p: String(profileId ?? ""), f: String(fingerprint ?? "") };
}

function issueResumeToken(state, binding, { env = process.env, now = Date.now() } = {}) {
    const key = resumeKey(env);
    if (!key) return null;
    const payload = b64(JSON.stringify({ v: TOKEN_VERSION, b: bindingOf(binding), s: state, iat: now, exp: now + TOKEN_TTL_MS }));
    return `${payload}.${b64(sign(key, payload))}`;
}

function readResumeToken(token, binding, { env = process.env, now = Date.now() } = {}) {
    const key = resumeKey(env);
    if (!key) return { unavailable: true, error: "Resume is unavailable: no signing secret is configured on the server." };
    const [payload, mac, extra] = typeof token === "string" ? token.split(".") : [];
    if (!payload || !mac || extra !== undefined) return { error: "resume.token is not a token issued by this server." };
    const expected = sign(key, payload);
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { error: "resume.token was altered or was not issued by this server." };
    let body;
    try { body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch { return { error: "resume.token could not be read." }; }
    if (body.v !== TOKEN_VERSION) return { error: "resume.token is from an older version; start a new request." };
    if (!(now <= body.exp)) return { error: "resume.token has expired; check Amazon and start a new request." };
    const b = bindingOf(binding);
    if (body.b?.c !== b.c || body.b?.u !== b.u) return { error: "resume.token belongs to a different account." };
    if (body.b?.p !== b.p) return { error: "resume.token belongs to a different profile." };
    if (body.b?.f !== b.f) return { error: "resume.token belongs to a different request (campaign name, ad group name, ad format or ad name changed)." };
    return { state: body.s };
}

function emptyState() { return { completedSteps: [], items: {} }; }

/**
 * Validate the `resume` object a caller sends back: only { token, retryAmbiguousStep } is accepted, and the
 * token must verify for this account, profile and request. Returns { resume, errors, unavailable }.
 */
function normalizeResume(input, binding, opts = {}) {
    if (input === undefined || input === null) return { resume: emptyState(), errors: [] };
    if (typeof input !== "object" || Array.isArray(input)) return { resume: emptyState(), errors: [{ field: "resume", message: "resume must be the object returned by the previous attempt." }] };
    const errors = [];
    for (const key of Object.keys(input)) {
        if (!RESUME_FIELDS.includes(key)) errors.push({ field: `resume.${key}`, message: `resume.${key} is not accepted: resume state is issued by the server. Send back resume.token unchanged.` });
    }
    if (input.retryAmbiguousStep !== undefined && typeof input.retryAmbiguousStep !== "boolean") {
        errors.push({ field: "resume.retryAmbiguousStep", message: "resume.retryAmbiguousStep must be true or false." });
    }
    if (input.token === undefined) errors.push({ field: "resume.token", message: "resume.token is required: send back the resume object from the previous attempt." });
    if (errors.length) return { resume: emptyState(), errors };
    const read = readResumeToken(input.token, binding, opts);
    if (read.error) return { resume: emptyState(), errors: [{ field: "resume.token", message: read.error }], unavailable: Boolean(read.unavailable) };
    const s = read.state || {};
    const resume = {
        completedSteps: (s.completedSteps || []).filter((step) => STEPS.includes(step)),
        items: s.items || {},
        ...(isId(s.campaignId) ? { campaignId: String(s.campaignId) } : {}),
        ...(isId(s.adGroupId) ? { adGroupId: String(s.adGroupId) } : {}),
        ...(isId(s.adId) ? { adId: String(s.adId) } : {}),
        ...(STEPS.includes(s.ambiguousStep) ? { ambiguousStep: s.ambiguousStep } : {}),
        ...(input.retryAmbiguousStep === true ? { retryAmbiguousStep: true } : {}),
    };
    return { resume, errors: [] };
}

const STATUS = { rejected: 203, ambiguous: 202, conflict: 409, lookup_failed: 502, not_found: 409 };

const NEXT_ACTION = {
    rejected: "Fix the cause in Amazon's message, then send the same request again with `resume` to continue from the failed step.",
    ambiguous: "Send the same request again with `resume`; the step is looked up at Amazon before anything is created again.",
    ambiguous_pending: "Amazon has not confirmed this step and a lookup did not find it. Check Amazon (the list can lag). If it is still missing, send the same request again with `resume` and resume.retryAmbiguousStep: true.",
    ambiguous_unverifiable: "Check this ad group in Amazon. If the unconfirmed items are missing, send the same request again with `resume` and resume.retryAmbiguousStep: true.",
    conflict: "Send the request again with one of resume.options (its token continues that existing resource), or choose another name.",
    lookup_failed: "Nothing was created in this attempt. Send the same request again with `resume`.",
    not_found: "A resource from the previous attempt no longer exists (or is archived) at Amazon. Send the request again with `resume` to look it up by name, or start a new request.",
};

/** The state a token carries: confirmed IDs, completed steps, the unclear step, and per-item targeting results. */
function stateOf(progress, ambiguousStep) {
    const items = {};
    for (const [step, st] of Object.entries(progress.items || {})) {
        if (st.done.size || st.pending.size) items[step] = { done: [...st.done], pending: [...st.pending] };
    }
    return {
        ...(progress.campaignId ? { campaignId: progress.campaignId } : {}),
        ...(progress.adGroupId ? { adGroupId: progress.adGroupId } : {}),
        ...(progress.adId ? { adId: progress.adId } : {}),
        completedSteps: [...progress.completedSteps],
        ...(ambiguousStep ? { ambiguousStep } : {}),
        items,
    };
}

/**
 * Structured failure. `confirmed` lists only IDs Amazon confirmed (created, or found by lookup);
 * `resume.token` is what the caller sends back to continue. `resumeOptions` ([{ label, state }]) adds one token
 * per existing resource the caller may pick after a name conflict.
 */
function failureResult({ failedStep, outcome, message, errors, progress, nextAction, details, binding, resumeOptions, env, now }) {
    const confirmed = {};
    for (const key of ["campaignId", "adGroupId", "adId"]) if (progress[key]) confirmed[key] = progress[key];
    const completedSteps = [...progress.completedSteps];
    const ambiguousStep = outcome === "ambiguous" ? failedStep : undefined;
    const token = issueResumeToken(stateOf(progress, ambiguousStep), binding, { env, now });
    const options = (resumeOptions || []).map((o) => ({ ...o.label, token: issueResumeToken(o.state, binding, { env, now }) }));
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
        ...(ambiguousStep ? { pendingConfirmation: ambiguousStep } : {}),
        ...(progress.reconciled.length ? { reconciled: [...progress.reconciled] } : {}),
        resume: token ? { token, ...(options.length ? { options } : {}) } : null,
        nextAction: token ? (nextAction || NEXT_ACTION[outcome]) : "Resume is unavailable (no signing secret configured on the server). Use the confirmed IDs above and finish in Amazon, or ask an administrator.",
    };
}

function createProgress(resume) {
    const items = {};
    for (const [step, st] of Object.entries(resume.items || {})) {
        items[step] = { done: new Set(st?.done || []), pending: new Set(st?.pending || []) };
    }
    return {
        campaignId: resume.campaignId,
        adGroupId: resume.adGroupId,
        adId: resume.adId,
        completedSteps: new Set(resume.completedSteps || []),
        items,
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

// ---- Targeting and negative targeting, per item ---------------------------------------------
//
// Contract: Amazon Ads API - Sponsored Brands v3 (sponsored-brands/3-0/openapi.yaml, info.version 3.0).
//   POST /sb/keywords          body: array (max 100)               207 application/vnd.sbkeywordresponse.v3+json:
//                              one result per request item, in request order: { keywordId, code, errors[] }
//   POST /sb/negativeKeywords  body: array (max 100)               207 same keyword response, an array
//   POST /sb/targets           body: { targets: [...] } (max 100)  { createTargetSuccessResults: [{ targetRequestIndex, targetId }],
//                                                                    createTargetErrorResults: [{ targetRequestIndex, code, details }] }
//   POST /sb/negativeTargets   body: { negativeTargets: [...] }     same two lists
// An item counts as created only when Amazon returns its ID with no error. An item Amazon rejects is "failed"
// (safe to correct and send again); an item with no result is "unconfirmed" (Amazon may have created it).

const ITEM_STEPS = Object.freeze(["targeting", "negativeKeywords", "negativeTargets"]);
const ITEM_BATCH = 100;

const ITEM_KIND = Object.freeze({
    keywords: { path: "/sb/keywords", shape: "keywordList", wrap: null, accept: null },
    targets: { path: "/sb/targets", shape: "targetLists", wrap: "targets", accept: null },
    negativeKeywords: { path: "/sb/negativeKeywords", shape: "keywordList", wrap: null, accept: "application/vnd.sbkeywordresponse.v3+json" },
    negativeTargets: { path: "/sb/negativeTargets", shape: "targetLists", wrap: "negativeTargets", accept: "application/vnd.sbcreatenegativetargetsrequest.v3+json" },
});

/**
 * The items one step sends, each with a stable identity (so a retry skips what Amazon already confirmed, even
 * if bids or order change) and a builder for the request item. Bodies are unchanged from the earlier
 * AddSBTargeting / AddSBNegativeTargeting. Duplicate identities in one step are refused before any call.
 */
function targetingPlan(step, body = {}) {
    let kind = null;
    let items = [];
    if (step === "targeting" && body.sbTargetType === "keyword" && body.sbKeywordTargeting?.length) {
        kind = "keywords";
        items = body.sbKeywordTargeting.map((k, index) => {
            const keywordText = `${k?.keyword}`;
            const matchType = `${k?.matchType}`.toLowerCase();
            return { index, field: `sbKeywordTargeting[${index}]`, identity: `kw|${matchType}|${keywordText}`, label: { keywordText, matchType },
                build: (ids) => ({ ...ids, keywordText, matchType, bid: parseFloat(k?.bid) }) };
        });
    } else if (step === "targeting" && body.sbTargetType === "product" && body.sbProductTargeting?.length) {
        kind = "targets";
        items = body.sbProductTargeting.map((t, index) => ({ index, field: `sbProductTargeting[${index}]`, identity: `asin|${t?.asin}`, label: { asin: t?.asin },
            build: (ids) => ({ ...ids, bid: parseFloat(t?.bid), expressions: [{ type: "asinSameAs", value: t?.asin }] }) }));
    } else if (step === "negativeKeywords" && body.negativeKeywords?.length) {
        kind = "negativeKeywords";
        items = body.negativeKeywords.map((k, index) => {
            const keywordText = `${k?.keyword}`;
            const matchType = k?.matchType?.toUpperCase() === "NEGATIVE_EXACT" ? "negativeExact" : "negativePhrase";
            return { index, field: `negativeKeywords[${index}]`, identity: `nkw|${matchType}|${keywordText}`, label: { keywordText, matchType },
                build: (ids) => ({ ...ids, keywordText, matchType }) };
        });
    } else if (step === "negativeTargets" && body.negativeProducts?.length) {
        kind = "negativeTargets";
        items = body.negativeProducts.map((p, index) => ({ index, field: `negativeProducts[${index}]`, identity: `nasin|${p?.product?.asin}`, label: { asin: p?.product?.asin },
            build: (ids) => ({ ...ids, expressions: [{ type: "asinSameAs", value: p?.product?.asin }] }) }));
    }
    const errors = [];
    const seen = new Map();
    for (const item of items) {
        if (seen.has(item.identity)) errors.push({ field: item.field, message: `${item.field} repeats ${item.field.split("[")[0]}[${seen.get(item.identity)}]; each item may appear once.` });
        else seen.set(item.identity, item.index);
    }
    return { step, kind, items, errors };
}

/** Request path, body and Accept header for one batch of items. */
function itemRequest(kind, payloads) {
    const k = ITEM_KIND[kind];
    return { path: k.path, data: k.wrap ? { [k.wrap]: payloads } : payloads, accept: k.accept };
}

const keywordErrorMessage = (r) => {
    const e = (r?.errors || [])[0];
    const detail = e?.KeywordError || e;
    return detail?.message || detail?.reason || r?.details || r?.code || "Amazon rejected the item.";
};

/**
 * Per-item results for a batch of `count` items, in request order: { status: succeeded | failed | unconfirmed, id?, message? }.
 * Anything that does not match the documented shape leaves the item unconfirmed, never succeeded.
 */
function parseItemResults(kind, data, count) {
    const out = Array.from({ length: count }, () => ({ status: "unconfirmed", message: "Amazon returned no result for this item." }));
    if (ITEM_KIND[kind].shape === "keywordList") {
        const list = Array.isArray(data) ? data : (count === 1 && data && typeof data === "object" ? [data] : null);
        if (!list) return out;
        for (let i = 0; i < count; i++) {
            const r = list[i];
            if (!r || typeof r !== "object") continue;
            const failed = (Array.isArray(r.errors) && r.errors.length > 0) || (r.code !== undefined && r.code !== "SUCCESS");
            if (failed) out[i] = { status: "failed", code: r.code, message: keywordErrorMessage(r) };
            else if (isId(r.keywordId) || (typeof r.keywordId === "number" && r.keywordId > 0)) out[i] = { status: "succeeded", id: String(r.keywordId) };
        }
        return out;
    }
    const success = Array.isArray(data?.createTargetSuccessResults) ? data.createTargetSuccessResults : [];
    const failure = Array.isArray(data?.createTargetErrorResults) ? data.createTargetErrorResults : [];
    for (const r of failure) {
        const i = Number(r?.targetRequestIndex);
        if (Number.isInteger(i) && i >= 0 && i < count) out[i] = { status: "failed", code: r.code, message: r.details || r.code || "Amazon rejected the item." };
    }
    for (const r of success) {
        const i = Number(r?.targetRequestIndex);
        if (!Number.isInteger(i) || i < 0 || i >= count || out[i].status === "failed") continue;
        if (r.targetId !== undefined && r.targetId !== null && r.targetId !== "") out[i] = { status: "succeeded", id: String(r.targetId) };
    }
    return out;
}

module.exports = {
    STEPS, LIST, ITEM_STEPS, ITEM_BATCH, classifyError, normalizeResume, failureResult, createProgress, listBody, confirmedId, NEXT_ACTION,
    requestFingerprint, issueResumeToken, readResumeToken, stateOf, targetingPlan, itemRequest, parseItemResults,
};
