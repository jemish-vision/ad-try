'use strict';

/**
 * AI Advertising Advisor — orchestration (Dashboard only; never changes anything on Amazon).
 *
 *  preflight  → profile, marketplace, periods, billing source and estimate; signed token
 *  generate   → (explicit user confirmation + token) rules → selection → one AI call → validation → save
 *  latest     → saved findings, revalidated against current bids/budgets/status, staleness flag
 *  feedback   → mark reviewed / dismiss (with reason) / restore
 *
 * Nothing here runs on page load, reload, filters, schedules or report syncs: only `generate`
 * calls the AI, and only with a valid confirmation.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const { DEFAULTS } = require('./advisorConfig');
const rules = require('./advisorRules');
const { select } = require('./advisorSelect');
const ai = require('./advisorAi');
const data = require('./advisorData.service');
const M = require('./advisorMetrics');
const Run = require('../../models/adAdvisorRun.model');
const Feedback = require('../../models/adAdvisorFeedback.model');
const { write_logs } = require('../../../winston/utility/logger');

const FEATURE = 'AD_ADVISOR';
const LANG_CODES = Object.keys(ai.LANGS);

class AdvisorError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'AdvisorError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// ── Scope (organization / profile authorization) ─────────────────────────────
const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null);

/**
 * The organization, account (config) and profile this request may use. The profile must be
 * active and in the verified account; the account's organization must match the request's;
 * the user must own/belong to that organization (owners/admins) or have access to this exact
 * profile (members). Every read, job, AI input and saved result is filtered by this scope.
 */
async function resolveScope(req, requestedProfileId, deps = {}) {
  const Profile = deps.Profile || require('../../models/profiles.model');
  const Config = deps.Config || require('../../models/config.model');
  const PBP = deps.ProfileBasedPermission || require('../../models/profileBasedPermission.model');
  const Org = deps.Organization || require('../../models/organization.model');
  const RBP = deps.RoleBasedPermission || require('../../models/roleBasedPermission.model');
  const profileId = Number(requestedProfileId);
  if (!Number.isSafeInteger(profileId) || profileId <= 0) throw new AdvisorError('PROFILE_REQUIRED', 'Select an advertising profile.');
  const configId = oid(req.config?.configId);
  if (!configId || !req.user?._id) throw new AdvisorError('PROFILE_NOT_ALLOWED', 'You do not have access to this profile.');
  const [profile, config] = await Promise.all([
    Profile.findOne({ configId, profileId, isActive: true }).lean(),
    Config.findById(configId).select('organizationId').lean(),
  ]);
  const organizationId = config?.organizationId ? oid(config.organizationId) : null;
  if (!profile || !organizationId) throw new AdvisorError('PROFILE_NOT_ALLOWED', 'You do not have access to this profile.');
  if (req.organizationId && String(req.organizationId) !== String(organizationId)) throw new AdvisorError('PROFILE_NOT_ALLOWED', 'You do not have access to this profile.');
  const role = req.role?.roleName;
  const userId = req.user._id;
  let allowed = false;
  if (role === 'SUPER_ADMIN') allowed = true;
  else if (role === 'ADMIN') {
    allowed = String(req.user.organizationId || '') === String(organizationId)
      || Boolean(await Org.exists({ _id: organizationId, userId }))
      || Boolean(await RBP.exists({ userId, organizationId }));
  }
  if (!allowed) allowed = Boolean(await PBP.exists({ userId, configId, profileId, hasAccess: true }));
  if (!allowed) throw new AdvisorError('PROFILE_NOT_ALLOWED', 'You do not have access to this profile.');
  return { organizationId, configId, profileId, profile, userId };
}

// ── Indexes: autoIndex is off for the app connection, so create them once, lazily (as aiCredit.service does).
// The partial unique lockKey index is what makes "one running generation per profile" atomic.
let indexesReady = null;
function ensureIndexes() {
  if (!indexesReady) {
    indexesReady = Promise.all([Run, Feedback].map((m) => (typeof m.createIndexes === 'function' ? m.createIndexes() : null))).catch((err) => {
      indexesReady = null;
      write_logs({ message: `[adAdvisor] index creation failed: ${err.message}`, log_type: 'error' });
    });
  }
  return indexesReady;
}

const scopeFilter = (s) => ({ organizationId: s.organizationId, configId: s.configId, profileId: s.profileId });
const lockKeyOf = (s) => `${s.organizationId}:${s.configId}:${s.profileId}`;
const profileInfo = (p = {}) => ({ name: p.name || null, countryCode: p.countryCode || null, marketplaceId: p.marketplaceStringId || null, currencyCode: p.currencyCode || null, timezone: p.timezone || 'UTC', type: p.type || null });

// ── Billing (reuses the AI credit wallet and the organization's own API keys) ──
async function billingFor(scope, deps = {}) {
  const credits = deps.credits || require('../aiCredits/aiCredit.service');
  const aiKeys = deps.aiKeys || require('../aiKeys/aiKey.service');
  const { usesOwnKeys } = require('../aiCredits/withAiCredits');
  const { resolveConfig } = require('../aiProvider.service');
  let provider = null;
  let model = null;
  try { ({ provider, model } = resolveConfig({})); } catch (_) { /* unsupported provider configured */ }
  const [settings, keyConfig] = await Promise.all([credits.getSettings(), aiKeys.getOrgKeyConfig(scope.organizationId)]);
  const ownKey = usesOwnKeys(FEATURE, keyConfig);
  const source = ownKey ? 'OWN_KEY' : 'AI_CREDITS';
  let walletAvailable = null;
  if (!ownKey && settings.enforcementEnabled) {
    try { walletAvailable = credits.walletView(await credits.getWallet(scope.organizationId, { settings }))?.available ?? null; } catch (_) { walletAvailable = null; }
  }
  const hold = settings.featureReserves?.[FEATURE];
  return {
    source,
    provider,
    model,
    enforcementEnabled: settings.enforcementEnabled !== false,
    estimate: ownKey
      ? { credits: 0, maxInputTokens: DEFAULTS.maxInputTokens, maxOutputTokens: DEFAULTS.maxOutputTokens, note: 'OWN_KEY_PROVIDER_BILLS' }
      : settings.enforcementEnabled !== false && Number.isFinite(Number(hold))
        ? { maxCredits: Number(hold), maxInputTokens: DEFAULTS.maxInputTokens, maxOutputTokens: DEFAULTS.maxOutputTokens, note: 'HOLD_THEN_ACTUAL' }
        : null,
    walletAvailable,
  };
}

// ── Preflight token: the user saw these details before continuing ────────────
const SECRET = crypto.createHash('sha256').update(`${process.env.CUSTOMER_TOKEN_KEY || crypto.randomBytes(32).toString('hex')}|ad-advisor-preflight`).digest();
function signPreflight(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readPreflight(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (_) { return null; }
}

async function preflight(scope, { cfg = DEFAULTS, now = new Date(), deps = {} } = {}) {
  const latest = await (deps.latestDataDates || data.latestDataDates)(scope, cfg);
  const latestDataDate = Object.values(latest).filter(Boolean).sort().pop() || null;
  const periods = M.buildPeriods({ latestDataDate, timezone: scope.profile?.timezone, now, cfg, vendor: String(scope.profile?.type || '').toLowerCase() === 'vendor' });
  const billing = await billingFor(scope, deps);
  const running = await Run.findOne({ ...scopeFilter(scope), status: 'RUNNING' }).select('_id startedAt').lean();
  const token = signPreflight({
    o: String(scope.organizationId), c: String(scope.configId), p: scope.profileId, u: String(scope.userId),
    src: billing.source, prov: billing.provider, exp: now.getTime() + cfg.preflightTtlMs,
    n: crypto.randomBytes(12).toString('base64url'), // single use: one confirmation → one generation
  });
  return {
    profile: { profileId: scope.profileId, ...profileInfo(scope.profile) },
    periods: { start: periods.start, end: periods.end, compStart: periods.compStart, compEnd: periods.compEnd, matureEnd: periods.matureEnd, stale: periods.stale, dataAgeDays: periods.dataAgeDays },
    latestDataDates: latest,
    hasData: Boolean(latestDataDate),
    billing,
    running: running ? { runId: String(running._id), startedAt: running.startedAt } : null,
    preflightToken: token,
    expiresAt: new Date(now.getTime() + cfg.preflightTtlMs),
  };
}

// ── Generation ───────────────────────────────────────────────────────────────
let activeRuns = 0;

function langOf(req, body) {
  const fromBody = String(body?.lang || '').slice(0, 2).toLowerCase();
  if (LANG_CODES.includes(fromBody)) return fromBody;
  const header = String(req.headers?.['accept-language'] || '').slice(0, 2).toLowerCase();
  return LANG_CODES.includes(header) ? header : 'en';
}

/** Final card from a selected candidate and the validated AI narrative. */
function toFinding(c, n) {
  const narrative = n && n.include !== false ? {
    why: n.whyItMatters || null, improve: n.whatMayImprove || null, confidenceRationale: n.confidenceRationale || null,
  } : null;
  const aiOk = Boolean(narrative && (narrative.why || narrative.improve));
  return {
    id: c.id,
    fingerprint: c.fingerprint,
    type: c.type,
    caseId: c.caseId,
    outcome: c.outcome,
    entityLevel: c.entityLevel,
    priority: n?.priority || c.priority || 'MEDIUM',
    confidence: n?.confidence || c.confidence || (c.outcome === 'SUPPORTED' ? 'MEDIUM' : 'LOW'),
    action: c.action,
    title: c.title,
    basis: c.basis,
    nextStep: c.nextStep,
    defaultNarrative: { why: c.why, improve: c.improve },
    narrative: aiOk ? narrative : null,
    narrativeSource: aiOk ? 'AI' : 'RULES',
    narrativeRejected: n?.fieldsRejected?.length ? n.fieldsRejected : undefined,
    keyMetrics: c.keyMetrics,
    items: c.items,
    evidence: c.evidence,
    limitations: c.limitations || [],
    reviewAfter: c.reviewAfter || null,
    relatedFindingIds: c.relatedFindingIds || [],
    grouped: Boolean(c.grouped),
    groupSize: c.groupSize || 1,
    hiddenItems: c.hiddenItems || 0,
    snapshot: c.snapshot || [],
    score: c.score,
  };
}

const PRI_ORDER = { HIGH: 3, MEDIUM: 2, LOW: 1 };

/** Audit details for the generation (read by the audit middleware when the response ends). */
function auditGeneration(req, scope, out) {
  const run = out?.data?.run;
  if (!run) return;
  req.auditChange = { resourceType: 'ai advisor insights', resourceId: run.runId, organizationId: scope.organizationId, newValue: { profileId: scope.profileId, findings: (out.data.findings || []).length, billing: run.billing?.source || null } };
}

/**
 * Runs one generation. `res` is the Express response (the request is metered by
 * withAiCredits('AD_ADVISOR')). Returns the response body it sent, or null if the client left.
 */
async function generate(req, res, scope, body, { cfg = DEFAULTS, now = new Date(), deps = {} } = {}) {
  const loadContext = deps.loadContext || data.loadContext;
  const interpret = deps.interpret || ai.interpret;
  const reserve = deps.reserveAiCredits || require('../aiCredits/withAiCredits').reserveAiCredits;
  const { isAiAccessError, sendAiAccessError } = require('../aiKeys/aiKeyRouting');

  // 1. explicit continuation after the usage details were shown
  if (body?.confirmed !== true) throw new AdvisorError('CONFIRMATION_REQUIRED', 'Review the usage details and continue to generate insights.');
  const pf = readPreflight(body?.preflightToken);
  if (!pf || pf.exp < now.getTime()) throw new AdvisorError('PREFLIGHT_EXPIRED', 'The usage details expired. Review them again before generating.');
  if (pf.o !== String(scope.organizationId) || pf.c !== String(scope.configId) || pf.p !== scope.profileId || pf.u !== String(scope.userId)) {
    throw new AdvisorError('PREFLIGHT_MISMATCH', 'The usage details were for a different profile. Review them again.');
  }
  // 2. never silently switch provider or billing source
  const billing = await billingFor(scope, deps);
  if (billing.source !== pf.src || billing.provider !== pf.prov) {
    throw new AdvisorError('BILLING_CHANGED', 'How this request is billed changed since you reviewed it. Review the details again.', { billing });
  }
  // checked and counted in the same tick, so concurrent requests can't all pass the check
  if (activeRuns >= cfg.maxConcurrentRuns) throw new AdvisorError('BUSY', 'Too many insight generations are running right now. Please try again in a minute.');
  activeRuns += 1;
  let released = false;
  const release = () => { if (!released) { released = true; activeRuns -= 1; } };

  // 3. one running generation per organization/profile (stale locks expire); one generation per confirmation
  const filter = scopeFilter(scope);
  let run;
  try {
    await ensureIndexes();
    if (!pf.n || await Run.exists({ ...filter, preflightNonce: pf.n })) {
      throw new AdvisorError('PREFLIGHT_USED', 'These usage details were already used for a generation. Review them again to generate once more.');
    }
    await Run.updateMany({ ...filter, status: 'RUNNING', startedAt: { $lt: new Date(now.getTime() - cfg.maxRunMs * 2) } },
      { $set: { status: 'FAILED', error: { code: 'TIMED_OUT', message: 'The generation did not finish.' }, completedAt: now } });
    run = await Run.create({
      ...filter, userId: scope.userId, status: 'RUNNING', lockKey: lockKeyOf(scope), aiRequestId: req.aiMeter?.requestId || null, preflightNonce: pf.n,
      lang: langOf(req, body), profileInfo: { profileId: scope.profileId, ...profileInfo(scope.profile) }, billing, startedAt: now,
      versions: { rules: cfg.version, prompt: ai.PROMPT_VERSION, limits: { maxCandidatesToAi: cfg.maxCandidatesToAi, maxInputTokens: cfg.maxInputTokens, maxOutputTokens: cfg.maxOutputTokens, maxTargetsScanned: cfg.maxTargetsScanned, maxSearchTermsScanned: cfg.maxSearchTermsScanned } },
    });
    // second line of defence if the unique index is missing: the earliest RUNNING run wins
    const runningNow = await Run.find({ ...filter, status: 'RUNNING' }).sort({ startedAt: 1 }).limit(2).lean();
    if (runningNow.length > 1 && String(runningNow[0]._id) !== String(run._id)) {
      await Run.updateOne({ _id: run._id }, { $set: { status: 'FAILED', error: { code: 'ALREADY_RUNNING', message: 'Another generation was already running.' }, completedAt: new Date() } });
      throw Object.assign(new Error('duplicate'), { code: 11000 });
    }
  } catch (err) {
    release();
    if (err?.code === 11000) {
      if (/preflightNonce/.test(String(err.message))) throw new AdvisorError('PREFLIGHT_USED', 'These usage details were already used for a generation. Review them again to generate once more.');
      const existing = await Run.findOne({ ...filter, status: 'RUNNING' }).select('_id startedAt').lean();
      throw new AdvisorError('ALREADY_RUNNING', 'Insights are already being generated for this profile.', { runId: existing ? String(existing._id) : null });
    }
    throw err;
  }

  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(new Error('CLIENT_CLOSED')); };
  res.on?.('close', onClose);
  // cleared in `finally`; kept referenced so the deadline always fires while a run is open
  const timer = setTimeout(() => controller.abort(new Error('RUN_TIMEOUT')), cfg.maxRunMs);
  const started = Date.now();
  const finish = async (set) => Run.updateOne({ _id: run._id, status: 'RUNNING' }, { $set: { ...set, completedAt: new Date(), durationMs: Date.now() - started } });
  const aborted = () => controller.signal.aborted;

  try {
    // 4. backend metrics + rules + selection (no AI yet, nothing charged)
    const ctx = await loadContext(scope, cfg, { now });
    if (aborted()) throw controller.signal.reason || new Error('ABORTED');
    const evalOut = rules.evaluate(ctx, cfg);
    const accountSpend = (ctx.campaigns || []).reduce((s, c) => s + (c.cur?.spend || 0), 0);
    const sel = select(evalOut.candidates, { cfg, accountSpend, compact: (c) => ai.compact(c) });
    const partialReasons = [];
    if (ctx.periods.stale) partialReasons.push('DATA_STALE');
    if (ctx.truncated?.targets) partialReasons.push('TARGETS_TRUNCATED');
    if (ctx.truncated?.searchTerms) partialReasons.push('SEARCH_TERMS_TRUNCATED');
    if (!ctx.adTypes.length) partialReasons.push('NO_DATA');
    const common = {
      periods: ctx.periods, latestDataDates: ctx.latestDataDates,
      coverage: { summary: rules.summarize(evalOut.evaluations), evaluated: evalOut.evaluations.length, adTypes: ctx.adTypes, goals: ctx.goals?.profile || {}, peaks: evalOut.peaks },
      partial: partialReasons.length > 0, partialReasons,
    };

    // 5. nothing worth interpreting → saved without any AI call (no usage, no charge)
    if (!sel.selected.length) {
      await finish({ ...common, status: 'COMPLETED', findings: [], selection: { candidates: sel.totalCandidates, selected: 0, dropped: sel.dropped }, usage: null });
      const out = { isSuccess: true, data: await latest(scope, { cfg, deps }) };
      auditGeneration(req, scope, out);
      res.status(200).json(out);
      return out;
    }

    // 6. hold credits right before the model call (existing wallet / own-key rules)
    if (!(await reserve(req, res))) {
      // reserveAiCredits already answered (out of credits, or this request id was already used)
      await finish({ ...common, status: 'FAILED', error: { code: 'CREDITS_NOT_RESERVED', message: 'AI credits could not be held for this request.' } });
      return null;
    }
    const context = {
      marketplace: scope.profile?.countryCode || null, currency: scope.profile?.currencyCode || null,
      analysisPeriod: `${ctx.periods.start} – ${ctx.periods.end}`, comparisonPeriod: `${ctx.periods.compStart} – ${ctx.periods.compEnd}`,
      seasonalPeaks: evalOut.peaks,
    };
    const aiOut = await interpret(sel.selected, { lang: run.lang, context, cfg, signal: controller.signal });
    if (aborted()) throw controller.signal.reason || new Error('ABORTED');
    if (!aiOut.ok) throw new AdvisorError('AI_INVALID_OUTPUT', 'The AI returned an unusable response. Nothing was saved; please try again.', { issues: aiOut.issues });

    // 7. validated narrative + rule facts → findings
    const dropped = [...sel.dropped];
    const findings = [];
    for (const c of sel.selected) {
      const n = aiOut.byRef[c.ref];
      if (n && n.include === false) { dropped.push({ id: c.id, reason: 'AI_EXCLUDED', note: n.excludeReason || null }); continue; }
      findings.push(toFinding(c, n));
    }
    findings.sort((a, b) => (PRI_ORDER[b.priority] - PRI_ORDER[a.priority]) || (b.score - a.score));
    await finish({
      ...common, status: 'COMPLETED', findings,
      selection: { candidates: sel.totalCandidates, selected: sel.selected.length, shown: findings.length, dropped, estimatedInputTokens: sel.estimatedInputTokens },
      usage: aiOut.usage, aiIssues: aiOut.issues.slice(0, 100),
      billing: { ...billing, provider: aiOut.provider || billing.provider, model: aiOut.model || billing.model },
    });
    const out = { isSuccess: true, data: await latest(scope, { cfg, deps }) };
    auditGeneration(req, scope, out);
    res.status(200).json(out);
    return out;
  } catch (err) {
    const reason = controller.signal.aborted ? String(controller.signal.reason?.message || 'ABORTED') : null;
    if (reason === 'CLIENT_CLOSED') {
      req.aiMeter?.markFailed('Cancelled by the user');
      await finish({ status: 'CANCELLED', error: { code: 'CANCELLED', message: 'The generation was cancelled.' } }).catch(() => {});
      return null;
    }
    const code = reason === 'RUN_TIMEOUT' ? 'TIMED_OUT' : err?.code && /^[A-Z_]+$/.test(String(err.code)) ? err.code : 'GENERATION_FAILED';
    req.aiMeter?.markFailed(code);
    await finish({ status: 'FAILED', error: { code, message: String(err?.message || '').slice(0, 300) } }).catch(() => {});
    write_logs({ message: `[adAdvisor] generation failed for profile ${scope.profileId}: ${code}`, log_type: 'warn' });
    if (isAiAccessError(err)) { sendAiAccessError(res, err); return null; }
    if (err instanceof AdvisorError) throw err;
    throw new AdvisorError(code, code === 'TIMED_OUT' ? 'Generating insights took too long. Your previous insights are still shown; please try again.' : 'Insights could not be generated. Your previous insights are still shown.');
  } finally {
    release();
    clearTimeout(timer);
    res.off?.('close', onClose);
  }
}

// ── Saved results ────────────────────────────────────────────────────────────
const sameNumber = (a, b) => (a === null || a === undefined || b === null || b === undefined ? a === b : Math.abs(Number(a) - Number(b)) < 0.005);

/** Compares saved actionable values with the current ones; flags changed / inactive entities. */
async function revalidate(scope, findings, cfg, deps = {}) {
  const currentValues = deps.currentValues || data.currentValues;
  const snapshot = findings.flatMap((f) => f.snapshot || []);
  if (!snapshot.length) return findings.map((f) => ({ ...f, outdated: false, changes: [] }));
  let now = {};
  try { now = await currentValues(scope, snapshot, cfg); } catch (_) { return findings.map((f) => ({ ...f, outdated: null, changes: [] })); }
  return findings.map((f) => {
    const changes = [];
    for (const s of f.snapshot || []) {
      const id = s.entity === 'TARGET' ? s.targetId : s.entity === 'AD_GROUP' ? Number(s.adGroupId) : Number(s.campaignId);
      const cur = now[`${s.adType}|${s.entity}|${id}`];
      if (!cur) { changes.push({ entity: s.entity, field: s.field, saved: s.value, current: null, reason: 'NOT_FOUND' }); continue; }
      const value = cur[s.field];
      const changed = s.field === 'status' ? String(value || '').toUpperCase() !== String(s.value || '').toUpperCase() : !sameNumber(value, s.value);
      if (changed) changes.push({ entity: s.entity, field: s.field, saved: s.value, current: value ?? null });
      else if (s.field !== 'status' && cur.status && String(cur.status).toUpperCase() !== 'ENABLED') changes.push({ entity: s.entity, field: 'status', saved: 'ENABLED', current: cur.status });
    }
    return { ...f, outdated: changes.length > 0, changes };
  });
}

/** Saved insights for the scope (no AI). */
async function latest(scope, { cfg = DEFAULTS, deps = {}, now = new Date() } = {}) {
  const filter = scopeFilter(scope);
  await ensureIndexes();
  await Run.updateMany({ ...filter, status: 'RUNNING', startedAt: { $lt: new Date(now.getTime() - cfg.maxRunMs * 2) } },
    { $set: { status: 'FAILED', error: { code: 'TIMED_OUT', message: 'The generation did not finish.' }, completedAt: now } });
  // read separately: any number of failed / cancelled runs never hides the last completed insights
  const [running, completed, failure] = await Promise.all([
    Run.findOne({ ...filter, status: 'RUNNING' }).sort({ createdAt: -1 }).lean(),
    Run.findOne({ ...filter, status: 'COMPLETED' }).sort({ createdAt: -1 }).lean(),
    Run.findOne({ ...filter, status: { $in: ['FAILED', 'CANCELLED'] } }).sort({ createdAt: -1 }).lean(),
  ]);
  const lastFailure = failure && (!completed || failure.createdAt > completed.createdAt) ? failure : null;
  if (!completed) {
    return { run: null, findings: [], running: running ? { runId: String(running._id), startedAt: running.startedAt } : null, lastFailure: lastFailure ? { status: lastFailure.status, error: lastFailure.error, at: lastFailure.completedAt || lastFailure.createdAt } : null, newDataAvailable: false };
  }
  const latestNow = await (deps.latestDataDates || data.latestDataDates)(scope, cfg).catch(() => null);
  const newDataAvailable = Boolean(latestNow && Object.entries(latestNow).some(([t, d]) => d && (!completed.latestDataDates?.[t] || d > completed.latestDataDates[t])));
  const findings = await revalidate(scope, completed.findings || [], cfg, deps);
  const fb = await Feedback.find({ ...filter, fingerprint: { $in: findings.map((f) => f.fingerprint) } }).lean();
  const fbBy = new Map(fb.map((x) => [x.fingerprint, x]));
  return {
    run: {
      runId: String(completed._id),
      createdAt: completed.createdAt,
      completedAt: completed.completedAt,
      profile: completed.profileInfo,
      periods: completed.periods ? { start: completed.periods.start, end: completed.periods.end, compStart: completed.periods.compStart, compEnd: completed.periods.compEnd, matureEnd: completed.periods.matureEnd } : null,
      billing: completed.billing ? { source: completed.billing.source, provider: completed.billing.provider, model: completed.billing.model } : null,
      usage: completed.usage ? { inputTokens: completed.usage.inputTokens || 0, outputTokens: completed.usage.outputTokens || 0 } : null,
      coverage: completed.coverage,
      partial: completed.partial,
      partialReasons: completed.partialReasons,
      lang: completed.lang,
      selection: completed.selection ? { candidates: completed.selection.candidates, selected: completed.selection.selected, shown: completed.selection.shown ?? (completed.findings || []).length } : null,
    },
    findings: findings.map(({ snapshot, score, ...f }) => {
      const st = fbBy.get(f.fingerprint);
      return { ...f, userState: st ? { state: st.state, reason: st.reason, note: st.note, at: st.updatedAt } : null };
    }),
    running: running ? { runId: String(running._id), startedAt: running.startedAt } : null,
    lastFailure: lastFailure ? { status: lastFailure.status, error: lastFailure.error, at: lastFailure.completedAt || lastFailure.createdAt } : null,
    newDataAvailable,
  };
}

// ── Feedback ─────────────────────────────────────────────────────────────────
const REASONS = ['INTENTIONAL_LAUNCH', 'NOT_RELEVANT', 'ALREADY_HANDLED', 'DISAGREE', 'OTHER'];
async function feedback(scope, body) {
  const action = String(body?.action || '').toUpperCase();
  if (!['REVIEWED', 'DISMISSED', 'RESTORE'].includes(action)) throw new AdvisorError('INVALID_ACTION', 'Unknown action.');
  const runId = oid(body?.runId);
  if (!runId) throw new AdvisorError('FINDING_NOT_FOUND', 'This finding no longer exists.');
  const run = await Run.findOne({ _id: runId, ...scopeFilter(scope), status: 'COMPLETED' }).select('findings.id findings.fingerprint findings.type').lean();
  const finding = run?.findings?.find((f) => f.id === body?.findingId);
  if (!finding) throw new AdvisorError('FINDING_NOT_FOUND', 'This finding no longer exists.');
  await ensureIndexes();
  const key = { ...scopeFilter(scope), fingerprint: finding.fingerprint };
  if (action === 'RESTORE') {
    const before = await Feedback.findOneAndDelete(key).lean();
    return { before: before ? { state: before.state, reason: before.reason } : null, after: null, findingId: finding.id };
  }
  const reason = action === 'DISMISSED' ? (REASONS.includes(body?.reason) ? body.reason : 'OTHER') : null;
  const note = body?.note ? M.cleanText(body.note, 300) : null;
  const before = await Feedback.findOne(key).lean();
  await Feedback.updateOne(key, { $set: { state: action, reason, note, runId, userId: scope.userId, findingType: finding.type } }, { upsert: true });
  return { before: before ? { state: before.state, reason: before.reason } : null, after: { state: action, reason }, findingId: finding.id };
}

module.exports = {
  AdvisorError, resolveScope, preflight, generate, latest, feedback, billingFor, revalidate,
  signPreflight, readPreflight, toFinding, FEATURE, REASONS,
  _activeRuns: () => activeRuns,
};
