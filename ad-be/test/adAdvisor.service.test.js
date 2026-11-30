/**
 * AI Advertising Advisor — orchestration: authorization and isolation, manual-only generation,
 * preflight confirmation, billing-source changes, duplicates, cancellation, failures keeping
 * the previous results, revalidation of saved findings and feedback. In-memory models; the
 * data loader and the paid model call are injected fakes.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test, describe, beforeEach } = require('node:test');
const mongoose = require('mongoose');
const { createFakeModel } = require('./helpers/fakeMongoModel');

const root = path.join(__dirname, '..');
const stub = (rel, exp) => {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exp };
};
const runs = createFakeModel('adadvisorruns', { unique: [{ keys: ['lockKey'], partial: { status: 'RUNNING' } }] });
const feedbacks = createFakeModel('adadvisorfeedbacks', { unique: [['organizationId', 'configId', 'profileId', 'fingerprint']] });
stub('api-server/models/adAdvisorRun.model.js', runs);
stub('api-server/models/adAdvisorFeedback.model.js', feedbacks);
stub('winston/utility/logger.js', { write_logs: () => {} });

const svc = require('../api-server/services/adAdvisor/adAdvisor.service');
const F = require('./helpers/advisorFixture');
const { withOverrides } = require('../api-server/services/adAdvisor/advisorConfig');
const AI = require('../api-server/services/adAdvisor/advisorAi');

const { both } = F;
const oid = () => new mongoose.Types.ObjectId();
const ORG = oid();
const OTHER_ORG = oid();
const CONFIG = oid();
const USER = oid();
const NOW = F.NOW;

// ── authorization fakes ──
const profiles = createFakeModel('profiles');
const configs = createFakeModel('configs');
const pbp = createFakeModel('profilebasedpermissions');
const orgs = createFakeModel('organizations');
const rbp = createFakeModel('rolebasedpermissions');
const authDeps = { Profile: profiles, Config: configs, ProfileBasedPermission: pbp, Organization: orgs, RoleBasedPermission: rbp };

const scopeFor = (profileId = 111) => ({ organizationId: ORG, configId: CONFIG, profileId, profile: { name: 'Main', countryCode: 'US', currencyCode: 'USD', timezone: 'UTC' }, userId: USER });

// ── billing fakes ──
let ownKeys = false;
let enforcement = true;
const billingDeps = () => ({
  credits: {
    getSettings: async () => ({ enforcementEnabled: enforcement, featureReserves: { AD_ADVISOR: 20 } }),
    getWallet: async () => ({}),
    walletView: () => ({ available: 640 }),
  },
  aiKeys: { getOrgKeyConfig: async () => ({ enabled: ownKeys, keys: ownKeys ? { anthropic: { encryptedKey: 'x' } } : {} }) },
});

// ── request / response fakes ──
function fakeRes() {
  const r = new EventEmitter();
  r.statusCode = 200;
  r.writableEnded = false;
  r.headersSent = false;
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; r.headersSent = true; r.writableEnded = true; return r; };
  return r;
}
const fakeReq = () => ({ headers: { 'accept-language': 'de-DE' }, aiMeter: { requestId: `${ORG}:req1`, failedWith: null, markFailed(reason) { this.failedWith = reason; } } });

// a small account with one finding of each simple kind
const sampleCtx = () => F.ctx({
  targets: [F.target({ ...both(2000, 40, 40, 0, 0) })],
  searchTerms: [F.searchTerm({ adGroupId: 2002, query: 'garden hose', sourceTargetId: null, ...both(900, 30, 30, 0, 0) })],
  adGroups: [F.adGroup(), F.adGroup({ adGroupId: 2002, name: 'AG Two' })],
  productAds: [F.productAd(), F.productAd({ adGroupId: 2002, adId: 4002 })],
});
const goodReply = (selected) => ({ ok: true, byRef: Object.fromEntries(selected.map((c) => [c.ref, { include: true, priority: c.priority, confidence: 'MEDIUM', whyItMatters: 'It spent without orders in mature days.', whatMayImprove: 'Spend stops going forward.', fieldsRejected: [] }])), issues: [], provider: 'anthropic', model: 'claude-haiku-5-5', usage: { inputTokens: 3200, outputTokens: 410 } });

let aiCalls;
let reserveCalls;
function deps(over = {}) {
  return {
    ...billingDeps(),
    latestDataDates: async () => ({ SP: '2026-10-30' }),
    loadContext: async () => sampleCtx(),
    currentValues: async () => ({}),
    interpret: async (selected, opts) => { aiCalls.push({ selected, opts }); selected.forEach((c, i) => { c.ref = `F${i + 1}`; }); return goodReply(selected); },
    reserveAiCredits: async () => { reserveCalls += 1; return true; },
    ...over,
  };
}
async function token(scope = scopeFor(), d = deps()) {
  return (await svc.preflight(scope, { now: NOW, deps: d })).preflightToken;
}
async function generate(body = {}, { scope = scopeFor(), d = deps(), cfg, req = fakeReq(), res = fakeRes() } = {}) {
  const preflightToken = body.preflightToken === undefined ? await token(scope, d) : body.preflightToken;
  const out = await svc.generate(req, res, scope, { confirmed: true, ...body, preflightToken }, { now: NOW, deps: d, ...(cfg ? { cfg } : {}) });
  return { out, req, res };
}

beforeEach(async () => {
  for (const mdl of [runs, feedbacks, profiles, configs, pbp, orgs, rbp]) mdl.reset();
  aiCalls = [];
  reserveCalls = 0;
  ownKeys = false;
  enforcement = true;
  await profiles.create({ configId: CONFIG, profileId: 111, isActive: true, name: 'Main', countryCode: 'US', currencyCode: 'USD', timezone: 'UTC' });
  await profiles.create({ configId: CONFIG, profileId: 222, isActive: true, name: 'Second' });
  await profiles.create({ configId: CONFIG, profileId: 333, isActive: false, name: 'Inactive' });
  await configs.create({ _id: CONFIG, organizationId: ORG });
});

describe('authorization and isolation', () => {
  const req = (over = {}) => ({ user: { _id: USER }, role: { roleName: 'USER' }, config: { configId: CONFIG }, organizationId: ORG, ...over });

  test('a member needs access to this exact profile', async () => {
    await pbp.create({ userId: USER, configId: CONFIG, profileId: 111, hasAccess: true });
    const s = await svc.resolveScope(req(), '111', authDeps);
    assert.deepEqual([String(s.organizationId), String(s.configId), s.profileId], [String(ORG), String(CONFIG), 111]);
    await assert.rejects(svc.resolveScope(req(), 222, authDeps), { code: 'PROFILE_NOT_ALLOWED' });
  });

  test('inactive, unknown or missing profiles are refused', async () => {
    await pbp.create({ userId: USER, configId: CONFIG, profileId: 333, hasAccess: true });
    await assert.rejects(svc.resolveScope(req(), 333, authDeps), { code: 'PROFILE_NOT_ALLOWED' });
    await assert.rejects(svc.resolveScope(req(), 999, authDeps), { code: 'PROFILE_NOT_ALLOWED' });
    await assert.rejects(svc.resolveScope(req(), undefined, authDeps), { code: 'PROFILE_REQUIRED' });
  });

  test('cross-organization: the account must belong to the request organization; admins only of their own organization', async () => {
    await pbp.create({ userId: USER, configId: CONFIG, profileId: 111, hasAccess: true });
    await assert.rejects(svc.resolveScope(req({ organizationId: OTHER_ORG }), 111, authDeps), { code: 'PROFILE_NOT_ALLOWED' });
    const admin = { _id: oid(), organizationId: OTHER_ORG };
    await assert.rejects(svc.resolveScope(req({ user: admin, role: { roleName: 'ADMIN' }, organizationId: null }), 111, authDeps), { code: 'PROFILE_NOT_ALLOWED' });
    const owner = { _id: oid(), organizationId: ORG };
    assert.equal((await svc.resolveScope(req({ user: owner, role: { roleName: 'ADMIN' } }), 111, authDeps)).profileId, 111);
  });

  test('saved results, preflight tokens and feedback never cross profiles or organizations', async () => {
    await generate();
    const latestOther = await svc.latest(scopeFor(222), { deps: deps(), now: NOW });
    assert.deepEqual([latestOther.run, latestOther.findings.length], [null, 0]);
    const otherOrg = { ...scopeFor(), organizationId: OTHER_ORG };
    assert.equal((await svc.latest(otherOrg, { deps: deps(), now: NOW })).run, null);
    // a token for profile 111 can't generate for 222
    const t = await token(scopeFor(111));
    await assert.rejects(svc.generate(fakeReq(), fakeRes(), scopeFor(222), { confirmed: true, preflightToken: t }, { now: NOW, deps: deps() }), { code: 'PREFLIGHT_MISMATCH' });
    // feedback on 111's finding from 222's scope
    const mine = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    await assert.rejects(svc.feedback(scopeFor(222), { runId: mine.run.runId, findingId: mine.findings[0].id, action: 'DISMISSED' }), { code: 'FINDING_NOT_FOUND' });
  });
});

describe('preflight (shown before generating)', () => {
  test('wallet billing: profile, marketplace, periods, maximum hold and wallet balance', async () => {
    const p = await svc.preflight(scopeFor(), { now: NOW, deps: deps() });
    assert.deepEqual([p.profile.name, p.profile.countryCode, p.periods.start, p.periods.end], ['Main', 'US', '2026-10-03', '2026-10-30']);
    assert.deepEqual([p.billing.source, p.billing.estimate.maxCredits, p.billing.walletAvailable], ['AI_CREDITS', 20, 640]);
    assert.ok(p.preflightToken);
  });

  test("own key billing: no credits; enforcement off: the estimate is reported as unavailable", async () => {
    ownKeys = true;
    const own = await svc.preflight(scopeFor(), { now: NOW, deps: deps() });
    assert.deepEqual([own.billing.source, own.billing.estimate.credits], ['OWN_KEY', 0]);
    ownKeys = false;
    enforcement = false;
    assert.equal((await svc.preflight(scopeFor(), { now: NOW, deps: deps() })).billing.estimate, null);
  });
});

describe('manual-only generation', () => {
  test('nothing runs without explicit confirmation and a valid, unexpired, untampered preflight', async () => {
    await assert.rejects(generate({ confirmed: false }), { code: 'CONFIRMATION_REQUIRED' });
    await assert.rejects(generate({ preflightToken: null }), { code: 'PREFLIGHT_EXPIRED' });
    const t = await token();
    const [body, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), p: 222 })).toString('base64url');
    await assert.rejects(generate({ preflightToken: `${forged}.${sig}` }), { code: 'PREFLIGHT_EXPIRED' });
    const old = (await svc.preflight(scopeFor(), { now: new Date(NOW.getTime() - 20 * 60 * 1000), deps: deps() })).preflightToken;
    await assert.rejects(generate({ preflightToken: old }), { code: 'PREFLIGHT_EXPIRED' });
    assert.deepEqual([aiCalls.length, reserveCalls, runs.docs.length], [0, 0, 0]);
  });

  test('never switches billing source silently: own keys turned on after the preview → review again', async () => {
    const t = await token();
    ownKeys = true;
    await assert.rejects(generate({ preflightToken: t }), { code: 'BILLING_CHANGED' });
    assert.equal(aiCalls.length, 0);
  });

  test('a generation: rules → one bounded AI call → validated findings saved with evidence, versions, usage and billing', async () => {
    const { out } = await generate();
    assert.equal(aiCalls.length, 1);
    assert.equal(reserveCalls, 1);
    assert.equal(aiCalls[0].opts.lang, 'de'); // user's language from Accept-Language
    const run = runs.docs[0];
    assert.deepEqual([run.status, run.billing.source, run.usage.inputTokens, run.versions.rules, run.versions.prompt], ['COMPLETED', 'AI_CREDITS', 3200, 'advisor-rules-1', AI.PROMPT_VERSION]);
    assert.ok(run.coverage.summary.A.total >= 2);
    assert.equal(run.latestDataDates.SP, '2026-10-30');
    const f = out.data.findings[0];
    assert.equal(f.narrativeSource, 'AI');
    assert.ok(f.items[0].location.campaignName && f.title.key && f.basis.key && f.nextStep.key);
    assert.equal(f.snapshot, undefined); // internal values stay on the server
  });

  test('the audit record is attached before the response is sent', async () => {
    const req = fakeReq();
    const res = fakeRes();
    let auditAtResponse = null;
    const json = res.json;
    res.json = (b) => { auditAtResponse = req.auditChange; return json(b); };
    await generate({}, { req, res });
    assert.equal(auditAtResponse.resourceType, 'ai advisor insights');
    assert.equal(auditAtResponse.resourceId, runs.docs[0]._id.toString());
    assert.equal(auditAtResponse.newValue.profileId, 111);
  });

  test('nothing worth interpreting → saved without any AI call or credit hold', async () => {
    const { out } = await generate({}, { d: deps({ loadContext: async () => F.ctx() }) });
    assert.deepEqual([aiCalls.length, reserveCalls, out.data.findings.length, out.data.run.usage], [0, 0, 0, null]);
  });

  test('duplicate requests: a second generation while one runs is refused and never reaches the AI', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = deps({ interpret: async (selected, opts) => { await gate; aiCalls.push({ selected, opts }); selected.forEach((c, i) => { c.ref = `F${i + 1}`; }); return goodReply(selected); } });
    const t1 = await token(scopeFor(), slow);
    const first = svc.generate(fakeReq(), fakeRes(), scopeFor(), { confirmed: true, preflightToken: t1 }, { now: NOW, deps: slow });
    await new Promise((r) => setTimeout(r, 20));
    // the same confirmation can't start a second generation
    await assert.rejects(svc.generate(fakeReq(), fakeRes(), scopeFor(), { confirmed: true, preflightToken: t1 }, { now: NOW, deps: slow }), { code: 'PREFLIGHT_USED' });
    // a fresh confirmation (other tab / user) is refused while one runs
    const t2 = await token(scopeFor(), slow);
    await assert.rejects(svc.generate(fakeReq(), fakeRes(), scopeFor(), { confirmed: true, preflightToken: t2 }, { now: NOW, deps: slow }), { code: 'ALREADY_RUNNING' });
    release();
    await first;
    assert.equal(aiCalls.length, 1);
    assert.equal(runs.docs.filter((r) => r.status === 'COMPLETED').length, 1);
    // finished → a new generation is allowed again
    await generate({}, { d: slow });
    assert.equal(aiCalls.length, 2);
  });

  test('one confirmation → one generation: replaying a used preview token is refused', async () => {
    const t = await token();
    await generate({ preflightToken: t });
    await assert.rejects(generate({ preflightToken: t }), { code: 'PREFLIGHT_USED' });
    assert.equal(aiCalls.length, 1);
  });

  test('if the lock index is missing, simultaneous runs still resolve to one (earliest wins)', async () => {
    const realCreate = runs.create;
    // simulate a database without the partial unique index: a RUNNING run created in between
    runs.create = async (doc) => {
      const other = await realCreate({ ...doc, lockKey: `${doc.lockKey}`, preflightNonce: 'other', startedAt: new Date(doc.startedAt.getTime() - 1000), status: 'RUNNING', _bypass: true });
      runs.docs.find((d) => d._id === other._id || String(d._id) === String(other._id)).lockKey = 'x';
      const mine = await realCreate(doc);
      runs.docs.find((d) => String(d._id) === String(other._id)).lockKey = doc.lockKey;
      return mine;
    };
    try {
      await assert.rejects(generate(), { code: 'ALREADY_RUNNING' });
    } finally {
      runs.create = realCreate;
    }
    assert.equal(aiCalls.length, 0);
  });

  test('the concurrency limit refuses extra generations up front', async () => {
    await assert.rejects(generate({}, { cfg: withOverrides({ maxConcurrentRuns: 0 }) }), { code: 'BUSY' });
    assert.equal(runs.docs.length, 0);
  });

  test('cancelling (the user leaves / aborts) stops the AI call, releases the hold and keeps nothing', async () => {
    const res = fakeRes();
    const req = fakeReq();
    const d = deps({ interpret: (selected, opts) => new Promise((_, reject) => { opts.signal.addEventListener('abort', () => reject(new Error('aborted'))); setTimeout(() => res.emit('close'), 5); }) });
    const out = await svc.generate(req, res, scopeFor(), { confirmed: true, preflightToken: await token(scopeFor(), d) }, { now: NOW, deps: d });
    assert.equal(out, null);
    assert.equal(runs.docs[0].status, 'CANCELLED');
    assert.equal(req.aiMeter.failedWith, 'Cancelled by the user');
    assert.equal(res.body, undefined);
  });

  test('a run that takes too long times out; the hold is released and earlier results stay', async () => {
    await generate();
    const d = deps({ interpret: (selected, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    const req = fakeReq();
    await assert.rejects(generate({}, { d, req, cfg: withOverrides({ maxRunMs: 30 }) }), { code: 'TIMED_OUT' });
    assert.equal(req.aiMeter.failedWith, 'TIMED_OUT');
    const latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    assert.ok(latest.findings.length > 0);
    assert.deepEqual([latest.lastFailure.status, latest.lastFailure.error.code], ['FAILED', 'TIMED_OUT']);
  });

  test('a provider error or an unusable AI reply fails the refresh but the previous insights stay visible', async () => {
    await generate();
    const before = (await svc.latest(scopeFor(), { deps: deps(), now: NOW })).run.runId;
    const broken = deps({ interpret: async () => { throw Object.assign(new Error('Anthropic API request failed'), { code: 'AI_PROVIDER_ERROR' }); } });
    await assert.rejects(generate({}, { d: broken }), { code: 'AI_PROVIDER_ERROR' });
    const invalid = deps({ interpret: async () => ({ ok: false, byRef: {}, issues: [{ code: 'INVALID_JSON' }] }) });
    await assert.rejects(generate({}, { d: invalid }), { code: 'AI_INVALID_OUTPUT' });
    const latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    assert.equal(latest.run.runId, before);
    assert.equal(latest.lastFailure.error.code, 'AI_INVALID_OUTPUT');
  });

  test('an own API key the provider rejects is reported as a key error (no silent switch to credits)', async () => {
    const { keyError } = require('../api-server/services/aiKeys/aiKeyRouting');
    const res = fakeRes();
    const d = deps({ interpret: async () => { throw keyError('anthropic', 'AUTH'); } });
    const out = await svc.generate(fakeReq(), res, scopeFor(), { confirmed: true, preflightToken: await token(scopeFor(), d) }, { now: NOW, deps: d });
    assert.equal(out, null);
    assert.equal(res.body.code, 'PERSONAL_KEY_INVALID');
    assert.equal(runs.docs[0].status, 'FAILED');
  });

  test('AI-excluded findings are dropped with the reason; rejected narrative falls back to the rules wording', async () => {
    const d = deps({ interpret: async (selected) => {
      selected.forEach((c, i) => { c.ref = `F${i + 1}`; });
      return { ok: true, provider: 'anthropic', model: 'm', usage: { inputTokens: 1, outputTokens: 1 }, issues: [],
        byRef: { F1: { include: false, excludeReason: 'Too small.', fieldsRejected: [] }, F2: { include: true, fieldsRejected: ['whyItMatters'], whatMayImprove: null } } };
    } });
    const { out } = await generate({}, { d });
    assert.equal(out.data.findings.length, 1);
    assert.equal(out.data.findings[0].narrativeSource, 'RULES');
    assert.ok(runs.docs[0].selection.dropped.some((x) => x.reason === 'AI_EXCLUDED' && x.note === 'Too small.'));
  });
});

describe('saved results (no AI on load)', () => {
  test('loading saved insights makes no AI call; changed bids/budgets/status mark findings outdated', async () => {
    await generate();
    aiCalls = [];
    const target = runs.docs[0].findings.find((f) => f.snapshot?.length);
    const s = target.snapshot[0];
    const changed = deps({ currentValues: async () => ({ [`${s.adType}|${s.entity}|${s.targetId}`]: { status: 'PAUSED' } }) });
    const latest = await svc.latest(scopeFor(), { deps: changed, now: NOW });
    const f = latest.findings.find((x) => x.id === target.id);
    assert.equal(f.outdated, true);
    assert.deepEqual(f.changes[0], { entity: 'TARGET', field: 'status', saved: 'ENABLED', current: 'PAUSED' });
    assert.equal(aiCalls.length, 0);
    const same = await svc.latest(scopeFor(), { deps: deps({ currentValues: async () => ({ [`${s.adType}|${s.entity}|${s.targetId}`]: { status: 'ENABLED' } }) }), now: NOW });
    assert.equal(same.findings.find((x) => x.id === target.id).outdated, false);
  });

  test('new report data after the analysis marks the results stale without regenerating', async () => {
    await generate();
    aiCalls = [];
    const latest = await svc.latest(scopeFor(), { deps: deps({ latestDataDates: async () => ({ SP: '2026-10-31' }) }), now: NOW });
    assert.deepEqual([latest.newDataAvailable, aiCalls.length], [true, 0]);
  });

  test('many failed or cancelled refreshes never hide the last completed insights', async () => {
    await generate();
    const kept = (await svc.latest(scopeFor(), { deps: deps(), now: NOW })).run.runId;
    for (let i = 0; i < 12; i += 1) await runs.create({ organizationId: ORG, configId: CONFIG, profileId: 111, status: i % 2 ? 'CANCELLED' : 'FAILED', lockKey: 'k', error: { code: 'CANCELLED' }, createdAt: new Date(Date.now() + (i + 1) * 1000) });
    const latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    assert.equal(latest.run.runId, kept);
    assert.ok(latest.findings.length > 0 && latest.lastFailure);
  });

  test('a run left RUNNING by a crash expires instead of blocking forever', async () => {
    await runs.create({ organizationId: ORG, configId: CONFIG, profileId: 111, status: 'RUNNING', lockKey: `${ORG}:${CONFIG}:111`, startedAt: new Date(NOW.getTime() - 60 * 60 * 1000) });
    const latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    assert.deepEqual([latest.running, latest.lastFailure.error.code], [null, 'TIMED_OUT']);
    await generate();
    assert.equal(aiCalls.length, 1);
  });
});

describe('feedback', () => {
  test('mark reviewed / dismiss with a reason / restore; the decision survives a refresh of the same finding', async () => {
    await generate();
    let latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    const f = latest.findings[0];
    const r1 = await svc.feedback(scopeFor(), { runId: latest.run.runId, findingId: f.id, action: 'DISMISSED', reason: 'INTENTIONAL_LAUNCH', note: 'Launch week' });
    assert.deepEqual(r1.after, { state: 'DISMISSED', reason: 'INTENTIONAL_LAUNCH' });
    await generate();
    latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    assert.deepEqual(latest.findings.find((x) => x.fingerprint === f.fingerprint).userState.state, 'DISMISSED');
    await svc.feedback(scopeFor(), { runId: latest.run.runId, findingId: f.id, action: 'RESTORE' });
    latest = await svc.latest(scopeFor(), { deps: deps(), now: NOW });
    assert.equal(latest.findings.find((x) => x.fingerprint === f.fingerprint).userState, null);
    const r2 = await svc.feedback(scopeFor(), { runId: latest.run.runId, findingId: f.id, action: 'REVIEWED' });
    assert.deepEqual(r2.after, { state: 'REVIEWED', reason: null });
    await assert.rejects(svc.feedback(scopeFor(), { runId: latest.run.runId, findingId: f.id, action: 'APPLY' }), { code: 'INVALID_ACTION' });
    await assert.rejects(svc.feedback(scopeFor(), { runId: latest.run.runId, findingId: 'nope', action: 'REVIEWED' }), { code: 'FINDING_NOT_FOUND' });
  });
});
