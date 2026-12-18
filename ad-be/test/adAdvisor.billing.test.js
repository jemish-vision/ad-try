/**
 * AI Advertising Advisor — billing through the real AI credit wallet and own-key routing:
 * one hold per generation, charged for the actual tokens, released on failure, nothing when
 * no AI call is needed, a repeated request id never charged twice, own keys cost no credits.
 * Only the model client is faked (no paid calls); MongoDB is replaced by in-memory models.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test, describe, beforeEach } = require('node:test');
const mongoose = require('mongoose');
const { createFakeModel } = require('./helpers/fakeMongoModel');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-secret-for-ai-keys';
process.env.ANTHROPIC_API_KEY = 'sk-ant-platform-0000000000000000';
delete process.env.AI_PROVIDER;

const root = path.join(__dirname, '..');
const stub = (rel, exp) => {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exp };
};
const wallets = createFakeModel('aicreditwallets', { unique: [['organizationId']], defaults: { monthlyLimitOverride: null, reserved: 0, used: 0, lifetimeUsed: 0 } });
const transactions = createFakeModel('aicredittransactions', { unique: [['dedupeKey']] });
const usageLogs = createFakeModel('aiusagelogs', { unique: [['requestId']], defaults: { keySource: 'PLATFORM' } });
const summaries = createFakeModel('aiusagedailysummaries');
const settings = createFakeModel('aicreditsettings', { unique: [['key']] });
const organizations = createFakeModel('organizations');
const plans = createFakeModel('packages');
const keyDocs = createFakeModel('aiproviderkeys', { unique: [['organizationId', 'provider']], defaults: { status: 'UNVERIFIED', lastUsedAt: null } });
const keySettings = createFakeModel('aikeysettings', { unique: [['organizationId']] });
const runs = createFakeModel('adadvisorruns', { unique: [{ keys: ['lockKey'], partial: { status: 'RUNNING' } }] });
const feedbacks = createFakeModel('adadvisorfeedbacks');
stub('api-server/models/aiCreditWallet.model.js', wallets);
stub('api-server/models/aiCreditTransaction.model.js', transactions);
stub('api-server/models/aiUsageLog.model.js', usageLogs);
stub('api-server/models/aiUsageDailySummary.model.js', summaries);
stub('api-server/models/aiCreditSetting.model.js', settings);
stub('api-server/models/organization.model.js', organizations);
stub('api-server/models/packages.model.js', plans);
stub('api-server/models/aiProviderKey.model.js', keyDocs);
stub('api-server/models/aiKeySetting.model.js', keySettings);
stub('api-server/models/adAdvisorRun.model.js', runs);
stub('api-server/models/adAdvisorFeedback.model.js', feedbacks);
stub('winston/utility/logger.js', { write_logs: () => {} });

const credits = require('../api-server/services/aiCredits/aiCredit.service');
const keys = require('../api-server/services/aiKeys/aiKey.service');
const { withAiCredits } = require('../api-server/services/aiCredits/withAiCredits');
const AI = require('../api-server/services/adAdvisor/advisorAi');
const svc = require('../api-server/services/adAdvisor/adAdvisor.service');
const F = require('./helpers/advisorFixture');

const { both } = F;
let orgId;
const USER = new mongoose.Types.ObjectId();
const CONFIG = new mongoose.Types.ObjectId();
let modelCalls;
let modelBehaviour; // 'ok' | 'fail'

class FakeAnthropic {
  constructor(opts) { this.apiKey = opts.apiKey; this.messages = { create: async (payload) => {
    modelCalls.push({ apiKey: this.apiKey, payload });
    if (modelBehaviour === 'fail') throw Object.assign(new Error('overloaded'), { status: 529 });
    const refs = [...payload.messages[0].content.matchAll(/"ref":"(F\d+)"/g)].map((x) => x[1]);
    return { model: 'claude-haiku-5-5', stop_reason: 'end_turn', usage: { input_tokens: 10000, output_tokens: 2000 },
      content: [{ type: 'text', text: JSON.stringify({ findings: refs.map((ref) => ({ ref, include: true, priority: 'MEDIUM', confidence: 'MEDIUM', whyItMatters: 'It spent without orders.', whatMayImprove: 'Spend stops going forward.' })) }) }] };
  } }; }
}

const scope = () => ({ organizationId: orgId, configId: CONFIG, profileId: 111, profile: { name: 'Main', countryCode: 'US', currencyCode: 'USD', timezone: 'UTC' }, userId: USER });
const withFindings = () => F.ctx({ targets: [F.target({ ...both(2000, 40, 40, 0, 0) })] });
const deps = (ctxFn = withFindings) => ({
  latestDataDates: async () => ({ SP: '2026-10-30' }),
  loadContext: async () => ctxFn(),
  currentValues: async () => ({}),
  interpret: (selected, opts) => AI.interpret(selected, { ...opts, clientFactory: FakeAnthropic }),
});

function fakeRes() {
  const r = new EventEmitter();
  r.statusCode = 200;
  r.writableEnded = false;
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; r.headersSent = true; r.writableEnded = true; return r; };
  return r;
}

/** One HTTP-like generation through withAiCredits("AD_ADVISOR"). */
async function request({ requestId = `adv-${Math.random().toString(36).slice(2, 12)}`, d = deps() } = {}) {
  const pf = await svc.preflight(scope(), { now: F.NOW, deps: d });
  const req = { organizationId: String(orgId), user: { _id: USER }, headers: { 'x-ai-request-id': requestId }, body: { confirmed: true, preflightToken: pf.preflightToken } };
  const res = fakeRes();
  const handler = async (rq, rs) => {
    try { await svc.generate(rq, rs, scope(), rq.body, { now: F.NOW, deps: d }); } catch (err) { if (!rs.headersSent) rs.status(200).json({ isSuccess: false, code: err.code }); }
  };
  await withAiCredits('AD_ADVISOR', handler)(req, res, () => {});
  return { res, requestId, pf, log: usageLogs.docs.find((l) => l.requestId.endsWith(requestId)) };
}

beforeEach(async () => {
  for (const mdl of [wallets, transactions, usageLogs, summaries, settings, organizations, plans, keyDocs, keySettings, runs, feedbacks]) mdl.reset();
  credits._resetSettingsCache();
  keys._resetForTests();
  keys.setKeyVerifier(async () => ({ status: 'VALID', message: null }));
  modelCalls = [];
  modelBehaviour = 'ok';
  const plan = await plans.create({ name: 'Pro', aiMonthlyCredits: 1000 });
  orgId = (await organizations.create({ organizationName: 'Acme', planId: plan._id }))._id;
});

describe('billing', () => {
  test('wallet: the preview shows the hold; the generation is charged once, for the tokens actually used', async () => {
    const { res, pf, log } = await request();
    assert.equal(res.body.isSuccess, true);
    assert.equal(pf.billing.source, 'AI_CREDITS');
    assert.ok(pf.billing.estimate.maxCredits > 0);
    assert.equal(modelCalls.length, 1);
    assert.equal(modelCalls[0].apiKey, process.env.ANTHROPIC_API_KEY);
    // default rates: 1 credit / 1K input, 4 / 1K output → 10 + 8 = 18 credits
    assert.deepEqual([log.feature, log.status, log.inputTokens, log.outputTokens, log.credits, log.keySource], ['AD_ADVISOR', 'SETTLED', 10000, 2000, 18, 'PLATFORM']);
    const w = wallets.docs[0];
    assert.deepEqual([w.used, w.reserved], [18, 0]);
    assert.equal(runs.docs[0].usage.inputTokens, 10000);
  });

  test('the same request id twice is never charged twice', async () => {
    const first = await request({ requestId: 'advisor-same-id' });
    assert.equal(first.res.body.isSuccess, true);
    const again = await request({ requestId: 'advisor-same-id' });
    assert.equal(again.res.body.isSuccess, false);
    assert.equal(modelCalls.length, 1);
    assert.equal(transactions.docs.filter((t) => t.type === 'DEDUCTION').length, 1);
  });

  test('a provider failure releases the hold: nothing is charged and the run is FAILED', async () => {
    modelBehaviour = 'fail';
    const { res, log } = await request();
    assert.equal(res.body.isSuccess, false);
    assert.deepEqual([log.status, log.credits], ['RELEASED', 0]);
    assert.deepEqual([wallets.docs[0].used, wallets.docs[0].reserved], [0, 0]);
    assert.equal(runs.docs[0].status, 'FAILED');
  });

  test('no finding to interpret: no AI call, no hold, no usage log', async () => {
    const { res, log } = await request({ d: deps(() => F.ctx()) });
    assert.equal(res.body.isSuccess, true);
    assert.deepEqual([modelCalls.length, log, wallets.docs[0]?.reserved || 0], [0, undefined, 0]);
  });

  test('an empty wallet stops before the AI call with the standard out-of-credits answer', async () => {
    await credits.adjustCredits({ organizationId: orgId, credits: -1000, note: 'empty' });
    const { res } = await request();
    assert.deepEqual([res.body.isSuccess, res.body.code, modelCalls.length], [false, 'AI_CREDITS_EXHAUSTED', 0]);
    assert.equal(runs.docs[0].status, 'FAILED');
  });

  test("own API keys: the organization's key is used, 0 credits, still logged with tokens", async () => {
    await keys.saveKey({ organizationId: orgId, provider: 'anthropic', apiKey: 'sk-ant-OWNanthropicKEY1234567890ab' });
    await keys.updateSettings({ organizationId: orgId, usePersonalKeys: true });
    await credits.adjustCredits({ organizationId: orgId, credits: -1000, note: 'empty wallet does not matter' });
    const { res, pf, log } = await request();
    assert.equal(pf.billing.source, 'OWN_KEY');
    assert.equal(res.body.isSuccess, true);
    assert.equal(modelCalls[0].apiKey, 'sk-ant-OWNanthropicKEY1234567890ab');
    assert.deepEqual([log.keySource, log.credits, log.inputTokens], ['PERSONAL', 0, 10000]);
    // the key never reaches the prompt, the saved run or the response
    const everything = JSON.stringify([modelCalls[0].payload, runs.docs, res.body]);
    assert.ok(!everything.includes('OWNanthropicKEY'));
  });
});
