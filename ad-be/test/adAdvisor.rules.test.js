/**
 * AI Advertising Advisor — rules coverage. One test per case in
 * api-server/services/adAdvisor/COVERAGE.md, plus metric edge cases. Controlled fixtures
 * (test/helpers/advisorFixture.js); no database, no AI.
 */
const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const F = require('./helpers/advisorFixture');
const R = require('../api-server/services/adAdvisor/advisorRules');
const M = require('../api-server/services/adAdvisor/advisorMetrics');
const { DEFAULTS } = require('../api-server/services/adAdvisor/advisorConfig');

const { m, both } = F;
const run = (c) => R.evaluate(c, F.cfg);
const cases = (out, caseId) => out.evaluations.filter((e) => e.caseId === caseId);
const cardsOf = (out, caseId) => out.candidates.filter((c) => c.caseId === caseId);
const one = (list, msg) => { assert.equal(list.length, 1, msg || `expected one, got ${list.length}`); return list[0]; };
const keyOf = (msg) => msg.key;

// ═════════════════════════════════ metrics ═════════════════════════════════
describe('metrics and periods', () => {
  test('ratios come from summed numerators/denominators; zero denominators give null', () => {
    const a = m(1000, 10, 20, 0, 0);
    const b = m(0, 0, 0, 100, 2);
    assert.deepEqual(M.ratios(M.sumMetrics(a, b)), { acos: 20, roas: 5, cpc: 2, ctr: 1, cvr: 20 });
    assert.deepEqual(M.ratios(a), { acos: null, roas: 0, cpc: 2, ctr: 1, cvr: 0 });
    assert.deepEqual(M.ratios(m()), { acos: null, roas: null, cpc: null, ctr: null, cvr: null });
    // averaging per-row ACOS would give 50%; the aggregate is 25%
    assert.equal(M.ratios(M.sumMetrics(m(0, 0, 10, 10, 1), m(0, 0, 10, 70, 1))).acos, 25);
    assert.equal(M.pctChange(5, 0), null);
    assert.equal(M.pctChange(null, 2), null);
    assert.equal(M.pctChange(1.5, 1), 50);
  });

  test('missing / non-numeric values count as 0, never NaN', () => {
    assert.deepEqual(M.sumMetrics({ clicks: '7', spend: undefined, sales: null, orders: 'x' }), { impressions: 0, clicks: 7, spend: 0, sales: 0, orders: 0, days: 0 });
  });

  test('periods: complete days only, weekday-aligned comparison, maturity per ad type and account type', () => {
    const p = F.periods();
    assert.deepEqual([p.start, p.end, p.compStart, p.compEnd], ['2026-10-03', '2026-10-30', '2026-09-05', '2026-10-02']);
    assert.equal(M.daysBetween(p.compStart, p.start) % 7, 0);
    assert.deepEqual(p.matureEnd, { SP: '2026-10-23', SB: '2026-10-16', SD: '2026-10-16' });
    const vendor = M.buildPeriods({ latestDataDate: '2026-10-30', timezone: 'UTC', now: F.NOW, cfg: DEFAULTS, vendor: true });
    assert.equal(vendor.matureEnd.SP, '2026-10-16');
    // data dated "today" (incomplete) is not analysed; the profile timezone decides what today is
    const tz = M.buildPeriods({ latestDataDate: '2026-10-31', timezone: 'Asia/Tokyo', now: new Date('2026-10-31T16:00:00Z'), cfg: DEFAULTS });
    assert.equal(tz.end, '2026-10-31'); // already Nov 1 in Tokyo
    const la = M.buildPeriods({ latestDataDate: '2026-10-31', timezone: 'America/Los_Angeles', now: new Date('2026-10-31T16:00:00Z'), cfg: DEFAULTS });
    assert.equal(la.end, '2026-10-30');
    const stale = M.buildPeriods({ latestDataDate: '2026-10-20', timezone: 'UTC', now: F.NOW, cfg: DEFAULTS });
    assert.deepEqual([stale.stale, stale.dataAgeDays], [true, 10]);
  });

  test('buckets: mature days are a subset of the window; comparison has its own mature part', () => {
    const p = F.periods();
    assert.deepEqual(M.bucketsFor('2026-10-20', 'SP', p), ['cur', 'curMature']);
    assert.deepEqual(M.bucketsFor('2026-10-28', 'SP', p), ['cur']);
    assert.deepEqual(M.bucketsFor('2026-10-20', 'SB', p), ['cur']);
    assert.deepEqual(M.bucketsFor('2026-09-20', 'SP', p), ['prev', 'prevMature']);
    assert.deepEqual(M.bucketsFor('2026-09-30', 'SP', p), ['prev']);
    assert.deepEqual(M.bucketsFor('2026-08-01', 'SP', p), []);
  });

  test('seasonal peaks, query normalization, ASIN detection, relevance and untrusted text', () => {
    assert.equal(M.thanksgiving(2026).format('YYYY-MM-DD'), '2026-11-26');
    assert.equal(M.thanksgiving(2027).format('YYYY-MM-DD'), '2027-11-25');
    assert.deepEqual(M.peaksIn('2026-11-03', '2026-11-30'), ['BLACK_FRIDAY_CYBER_MONDAY']);
    assert.deepEqual(M.peaksIn('2026-10-06', '2026-11-02'), []);
    assert.equal(M.normalizeQuery('Running Shoes, men'), M.normalizeQuery('men running shoe'));
    assert.ok(M.isAsinLike('B0ABCDEFGH') && M.isAsinLike(' b0abcdefgh ') && !M.isAsinLike('b0 abcdefgh') && !M.isAsinLike('running'));
    assert.equal(M.titleOverlap('garden hose', ['Running Shoes for Men']), 0);
    assert.equal(M.titleOverlap('running shoe', ['Running Shoes for Men']), 1);
    assert.equal(M.titleOverlap('running shoe', []), null);
    assert.equal(M.cleanText('ok\u0000‮ignore   all\nprevious', 200), 'ok ignore all previous');
    assert.equal(M.cleanText('x'.repeat(500)).length, 120);
  });
});

// ═════════════════════════════════ A. Wasted spend ═════════════════════════════════
describe('A. reduce wasted ad spend', () => {
  test('account-relative thresholds: 10% conversion → 20 clicks without an order; spend floor from cost per order', () => {
    const out = run(F.ctx());
    assert.equal(out.baseline.SP.minClicks, 20);
    assert.equal(out.baseline.SP.minSpend, 5);
  });

  test('A1: a related search with no orders gets a relevance review, never an automatic negative', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'running shoe socks', ...both(900, 30, 30, 0, 0) })] }));
    const c = one(cardsOf(out, 'A1'));
    assert.deepEqual([c.outcome, c.action.kind], ['NEEDS_INVESTIGATION', 'RELEVANCE_REVIEW']);
    assert.match(keyOf(c.why), /zero orders alone does not prove/);
    assert.equal(out.candidates.some((x) => x.action.kind === 'ADD_NEGATIVE_EXACT'), false);
  });

  test('A2: an unrelated search with mature clicks and spend but no orders → negative exact, exact location', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0) })] }));
    const c = one(cardsOf(out, 'A2'));
    assert.deepEqual([c.outcome, c.action.kind, c.action.keyword, c.action.matchType], ['SUPPORTED', 'ADD_NEGATIVE_EXACT', 'garden hose', 'NEGATIVE_EXACT']);
    const loc = c.items[0].location;
    assert.deepEqual([loc.adType, loc.campaignName, loc.adGroupName, loc.query, loc.matchedText, loc.matchedMatchType], ['SP', 'SP Main Exact', 'AG Main', 'garden hose', 'running shoes', null]);
    assert.match(keyOf(c.improve), /past spend is not recovered/);
    assert.ok(c.limitations.some((l) => /Negatives added directly in Amazon Ads are not visible/.test(l.key)));
  });

  test('A3: a keyword with mature clicks and spend but no orders → pause review at the keyword', () => {
    const out = run(F.ctx({ targets: [F.target({ ...both(2000, 40, 40, 0, 0) })] }));
    const c = one(cardsOf(out, 'A3'));
    assert.deepEqual([c.action.kind, c.items[0].location.entity, c.items[0].location.keywordText, c.items[0].location.matchType], ['PAUSE_REVIEW', 'KEYWORD', 'running shoes', 'BROAD']);
    assert.deepEqual(c.snapshot, [{ adType: 'SP', entity: 'TARGET', targetId: 'K-3001', field: 'status', value: 'ENABLED' }]);
  });

  test('A4: orders but ACOS ≥ 1.5 × goal in both periods → bid review on the matched keyword (search terms have no bid)', () => {
    const st = F.searchTerm({ query: 'running shoes men', ...both(300, 40, 60, 100, 2), prev: m(300, 40, 60, 100, 2), prevMature: m(300, 40, 60, 100, 2) });
    const out = run(F.ctx({ targets: [F.target()], searchTerms: [st] }));
    const c = one(cardsOf(out, 'A4'));
    assert.deepEqual([c.outcome, c.action.kind, c.related], ['NEEDS_INVESTIGATION', 'BID_REVIEW', ['SP:K-3001']]);
    assert.match(keyOf(c.nextStep), /search terms have no bid of their own/);
    // not persistent: efficient in the previous period → no card
    const ok = run(F.ctx({ searchTerms: [{ ...st, prevMature: m(300, 40, 20, 100, 3) }] }));
    assert.equal(one(cases(ok, 'A4')).reason, 'NOT_PERSISTENT');
    // previous period too small to tell
    const thin = run(F.ctx({ searchTerms: [{ ...st, prevMature: m(10, 2, 3, 0, 0) }] }));
    assert.deepEqual([one(cases(thin, 'A4')).outcome, one(cases(thin, 'A4')).reason], ['INSUFFICIENT_DATA', 'PERSISTENCE_UNKNOWN']);
  });

  test('A5: too few clicks or too little spend → insufficient data', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'garden hose', ...both(200, 10, 10, 0, 0) })] }));
    assert.equal(one(cases(out, 'A5')).outcome, 'INSUFFICIENT_DATA');
    assert.equal(out.candidates.length, 0);
  });

  test('A6: enough clicks overall but not in mature days (attribution pending) → insufficient data', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'garden hose', cur: m(900, 30, 30, 0, 0), curMature: m(100, 5, 5, 0, 0) })] }));
    assert.deepEqual([one(cases(out, 'A6')).outcome, one(cases(out, 'A6')).reason], ['INSUFFICIENT_DATA', 'ATTRIBUTION_PENDING']);
  });

  test('A6: orders in the recent (not yet settled) days → never a negative or pause proposal', () => {
    const st = F.searchTerm({ query: 'garden hose reel', cur: m(1200, 46, 46, 90, 3), curMature: m(1000, 40, 40, 0, 0) });
    const t = F.target({ cur: m(2400, 46, 46, 90, 3), curMature: m(2000, 40, 40, 0, 0) });
    const out = run(F.ctx({ searchTerms: [st], targets: [t] }));
    assert.equal(cases(out, 'A6').filter((e) => e.reason === 'RECENT_ORDERS').length, 2);
    assert.equal(out.candidates.some((c) => ['ADD_NEGATIVE_EXACT', 'PAUSE_REVIEW', 'RELEVANCE_REVIEW'].includes(c.action.kind)), false);
  });

  test('A7: a search that converted at goal before and stopped → investigate, do not negate', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0), prevMature: m(500, 30, 20, 100, 3) })] }));
    const c = one(cardsOf(out, 'A7'));
    assert.deepEqual([c.outcome, c.action.kind], ['NEEDS_INVESTIGATION', 'INVESTIGATE_DETERIORATION']);
    assert.match(keyOf(c.nextStep), /Do not add it as a negative yet/);
  });

  test('A8: negative already recorded → no action; still spending after it → check the negative scope', () => {
    const st = F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0), lastSpendDate: '2026-10-10' });
    const neg = { adType: 'SP', campaignId: 1001, adGroupId: 2001, text: 'Garden Hose', matchType: 'NEGATIVE_EXACT', at: '2026-10-20' };
    const out = run(F.ctx({ searchTerms: [st], negatives: [neg] }));
    assert.equal(one(cases(out, 'A8')).reason, 'ALREADY_NEGATED');
    const leak = run(F.ctx({ searchTerms: [{ ...st, lastSpendDate: '2026-10-29' }], negatives: [neg] }));
    assert.deepEqual([one(cardsOf(leak, 'A8')).outcome, one(cardsOf(leak, 'A8')).action.kind], ['NEEDS_INVESTIGATION', 'CHECK_NEGATIVE_SCOPE']);
  });

  test('A9: the user chose "never recommend" for this search → no action', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0) })], blockedTerms: [{ campaignId: 1001, adGroupId: 2001, searchTerm: 'garden hose' }] }));
    assert.equal(one(cases(out, 'A9')).reason, 'USER_SUPPRESSED');
    assert.equal(out.candidates.length, 0);
  });

  test('A10: a campaign started within 30 days → confirm launch intent instead of cutting', () => {
    const out = run(F.ctx({ campaigns: [F.campaign({ startDate: '2026-10-15' })], searchTerms: [F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0) })], targets: [F.target({ ...both(2000, 40, 40, 0, 0) })] }));
    const list = cardsOf(out, 'A10');
    assert.equal(list.length, 2);
    assert.ok(list.every((c) => c.action.kind === 'CONFIRM_LAUNCH' && c.outcome === 'NEEDS_INVESTIGATION'));
    assert.equal(out.candidates.some((c) => c.action.kind === 'ADD_NEGATIVE_EXACT' || c.action.kind === 'PAUSE_REVIEW'), false);
  });

  test('A11: paused or archived campaign / keyword → no action', () => {
    const out = run(F.ctx({ campaigns: [F.campaign({ status: 'PAUSED' })], searchTerms: [F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0) })], targets: [F.target({ ...both(2000, 40, 40, 0, 0) })] }));
    assert.ok(cases(out, 'A11').length >= 2 && cases(out, 'A11').every((e) => e.reason === 'INACTIVE'));
    const archived = run(F.ctx({ targets: [F.target({ status: 'ARCHIVED', ...both(2000, 40, 40, 0, 0) })] }));
    assert.equal(one(cases(archived, 'A11')).outcome, 'NO_ACTION');
  });

  test('A12: Sponsored Display has no search-term report → unsupported, SD search rows ignored', () => {
    const sd = F.campaign({ adType: 'SD', campaignId: 5001, name: 'SD Retarget' });
    const out = run(F.ctx({ campaigns: [F.campaign(), sd], searchTerms: [F.searchTerm({ adType: 'SD', campaignId: 5001, query: 'garden hose', ...both(900, 30, 30, 0, 0) })] }));
    assert.equal(one(cases(out, 'A12')).outcome, 'UNSUPPORTED');
    assert.equal(out.candidates.length, 0);
  });

  test('A13: an ASIN-like search with no orders → SP negative product target; SB → investigation', () => {
    const out = run(F.ctx({ searchTerms: [F.searchTerm({ query: 'b0abcdefgh', ...both(900, 30, 30, 0, 0) })] }));
    const c = one(cardsOf(out, 'A13'));
    assert.deepEqual([c.outcome, c.action.kind, c.action.asin], ['SUPPORTED', 'ADD_NEGATIVE_PRODUCT_TARGET', 'B0ABCDEFGH']);
    const sb = run(F.ctx({
      campaigns: [F.campaign(), F.campaign({ adType: 'SB', campaignId: 6001, name: 'SB Headline' })],
      adGroups: [F.adGroup(), F.adGroup({ adType: 'SB', adGroupId: 6101, campaignId: 6001, defaultBid: null })],
      searchTerms: [F.searchTerm({ adType: 'SB', campaignId: 6001, adGroupId: 6101, query: 'b0abcdefgh', ...both(900, 30, 30, 0, 0) })],
    }));
    assert.deepEqual([one(cardsOf(sb, 'A13')).outcome, one(cardsOf(sb, 'A13')).action.kind], ['NEEDS_INVESTIGATION', 'RELEVANCE_REVIEW']);
  });
});

// ═════════════════════════════════ B. Underperforming campaigns ═════════════════════════════════
describe('B. identify underperforming campaigns', () => {
  const base = () => F.campaign({ campaignId: 1002, name: 'SP Trend' });
  const flagged = (over) => {
    const out = run(F.ctx({ campaigns: [F.campaign(), { ...base(), ...over }] }));
    return { out, card: out.candidates.find((c) => c.type === 'UNDERPERFORMING_CAMPAIGN') };
  };

  test('B1: CPC up ≥ 25% without more clicks', () => {
    const { card } = flagged({ cur: m(100000, 1000, 1500, 6000, 100) });
    assert.ok(card.action.flags.includes('CPC_UP'));
    assert.equal(card.outcome, 'NEEDS_INVESTIGATION');
    assert.match(keyOf(card.nextStep), /CPC rose/);
  });

  test('B2: CTR down ≥ 30% on enough impressions', () => {
    const { card } = flagged({ cur: m(100000, 600, 600, 2400, 60) });
    assert.ok(card.action.flags.includes('CTR_DOWN'));
  });

  test('B3: mature conversion down ≥ 35% on enough clicks', () => {
    const { card } = flagged({ curMature: m(80000, 800, 800, 1600, 40) });
    assert.ok(card.action.flags.includes('CVR_DOWN'));
    const f = card.evidence.flags.find((x) => x.code === 'CVR_DOWN');
    assert.deepEqual([f.from, f.to], [10, 5]);
  });

  test('B4: delivery down — with verified budget limits it links to the budget finding; without, never suggests more budget', () => {
    const cur = m(50000, 500, 500, 2000, 50);
    const limited = run(F.ctx({ campaigns: [F.campaign(), { ...base(), cur }], budgetEvidence: { 'SP:1002': { days: ['2026-10-25', '2026-10-26', '2026-10-27'], sources: ['STATUS_HISTORY'] } } }));
    const c1 = limited.candidates.find((c) => c.type === 'UNDERPERFORMING_CAMPAIGN');
    assert.ok(c1.action.flags.includes('DELIVERY_DOWN'));
    assert.match(keyOf(c1.nextStep), /ran out of budget/);
    assert.ok(c1.related.includes('BUDGET:SP:1002'));
    const { card } = flagged({ cur });
    assert.match(keyOf(card.nextStep), /without a recorded budget limit/);
    assert.doesNotMatch(keyOf(card.nextStep), /raise|increase/i);
  });

  test('B5: mature ACOS up ≥ 20% and above goal', () => {
    const { card } = flagged({ curMature: m(80000, 800, 1200, 3200, 80) });
    assert.ok(card.action.flags.includes('ACOS_UP'));
  });

  test('B6/B7: contributors by excess spend and recorded changes are listed as observations', () => {
    const t1 = F.target({ campaignId: 1002, targetId: 'K-9001', text: 'worse kw', curMature: m(1000, 100, 300, 400, 4), prevMature: m(1000, 100, 100, 400, 4) });
    const t2 = F.target({ campaignId: 1002, targetId: 'K-9002', text: 'steady kw', curMature: m(1000, 100, 100, 400, 4), prevMature: m(1000, 100, 100, 400, 4) });
    const pa = F.productAd({ campaignId: 1002, adId: 4002, asin: 'B0OTHER001', curMature: m(1000, 100, 250, 300, 3), prevMature: m(1000, 100, 100, 400, 4) });
    const ch = { adType: 'SP', campaignId: 1002, entity: 'TARGET', targetId: 'K-9001', kind: 'BID', changeType: 'Update Targeting Bid', oldValue: '0.8', newValue: '1.2', source: 'Targeting', at: '2026-10-05' };
    const out = run(F.ctx({ campaigns: [F.campaign(), { ...base(), curMature: m(80000, 800, 1200, 3200, 80) }], targets: [t1, t2], productAds: [F.productAd(), pa], changes: [ch] }));
    const card = out.candidates.find((c) => c.type === 'UNDERPERFORMING_CAMPAIGN');
    const contributors = card.items.filter((i) => i.role === 'CONTRIBUTOR');
    assert.deepEqual(contributors.map((i) => i.location.keywordText || i.location.asin), ['worse kw', 'B0OTHER001']);
    assert.equal(card.evidence.observedChanges[0].changeType, 'Update Targeting Bid');
    assert.ok(card.limitations.some((l) => /do not prove the cause/.test(l.key)));
  });

  test('B8: too little history (or a campaign newer than the comparison window) → insufficient data', () => {
    const out = run(F.ctx({ campaigns: [F.campaign(), { ...base(), prev: m(1000, 10, 10, 0, 0) }] }));
    assert.equal(cases(out, 'B8').length, 1);
    const young = run(F.ctx({ campaigns: [F.campaign(), { ...base(), startDate: '2026-09-20' }] }));
    assert.equal(cases(young, 'B8').length, 1);
  });

  test('B9: only one window in a seasonal peak → low confidence and a seasonal limitation', () => {
    const p = M.buildPeriods({ latestDataDate: '2026-11-30', timezone: 'UTC', now: new Date('2026-12-01T12:00:00Z'), cfg: DEFAULTS });
    const out = run(F.ctx({ periods: p, campaigns: [F.campaign(), { ...base(), curMature: m(80000, 800, 1200, 3200, 80) }] }));
    const card = out.candidates.find((c) => c.type === 'UNDERPERFORMING_CAMPAIGN');
    assert.equal(card.confidence, 'LOW');
    assert.ok(card.limitations.some((l) => /seasonal peak/.test(l.key)));
    assert.deepEqual(card.evidence.peaks.current, ['BLACK_FRIDAY_CYBER_MONDAY']);
  });

  test('B10: no deterioration → no action', () => {
    const out = run(F.ctx());
    assert.equal(one(cases(out, 'B10')).outcome, 'NO_ACTION');
  });

  test('B11: paused campaign → no action', () => {
    const out = run(F.ctx({ campaigns: [F.campaign(), { ...base(), status: 'PAUSED', curMature: m(80000, 800, 1200, 3200, 80) }] }));
    assert.equal(one(cases(out, 'B11')).reason, 'INACTIVE');
  });

  test('B12: fewer than 90% of days with data → insufficient (incomplete period)', () => {
    const out = run(F.ctx({ campaigns: [F.campaign(), { ...base(), curDays: 20, curMature: m(80000, 800, 1200, 3200, 80) }] }));
    assert.equal(one(cases(out, 'B12')).reason, 'INCOMPLETE_PERIOD');
  });

  test('B13: SB/SD with only ACOS worse → low confidence, awareness-goal limitation', () => {
    const sb = { ...base(), adType: 'SB', campaignId: 6002, curMature: m(80000, 800, 1200, 3200, 80) };
    const out = run(F.ctx({ campaigns: [F.campaign(), sb], goals: { profile: { SP: 30, SB: 30 }, campaign: {} } }));
    const card = out.candidates.find((c) => c.type === 'UNDERPERFORMING_CAMPAIGN');
    assert.deepEqual([card.confidence, card.items[0].location.adType], ['LOW', 'SB']);
    assert.ok(card.limitations.some((l) => /awareness/.test(l.key)));
  });
});

// ═════════════════════════════════ C. Budget reallocation ═════════════════════════════════
describe('C. reallocate campaign budgets', () => {
  const receiver = (over = {}) => F.campaign({ campaignId: 1002, name: 'SP Winner', budget: 50, cur: m(20000, 300, 1350, 6750, 38), curMature: m(16000, 240, 300, 1500, 30), ...over });
  const donor = (over = {}) => F.campaign({ campaignId: 1003, name: 'SP Loser', budget: 100, cur: m(30000, 700, 2600, 4300, 25), curMature: m(25000, 600, 600, 1000, 20), ...over });
  const limitedEv = { 'SP:1002': { days: ['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28'], sources: ['STATUS_HISTORY'] } };
  const withData = (over = {}) => run(F.ctx({ campaigns: [F.campaign(), receiver(), donor()], budgetEvidence: limitedEv, ...over }));

  test('C1: efficient campaign out of budget on verified days + inefficient donor → bounded transfer, total unchanged', () => {
    const c = one(cardsOf(withData(), 'C1'));
    const [d, r] = c.items;
    assert.deepEqual([d.role, d.location.campaignName, d.current.budget, d.proposed.budget], ['DONOR', 'SP Loser', 100, 90]);
    assert.deepEqual([r.role, r.location.campaignName, r.current.budget, r.proposed.budget], ['RECEIVER', 'SP Winner', 50, 60]);
    assert.equal(c.evidence.totalConfiguredBudgetChange, 0);
    assert.equal(c.action.amount, 10); // ≤ 20% of the receiver and ≤ 25% of the donor
    assert.match(keyOf(c.improve), /does not guarantee more demand/);
    assert.deepEqual(c.snapshot.map((s) => [s.campaignId, s.field, s.value]), [['1003', 'budget', 100], ['1002', 'budget', 50]]);
  });

  test('C1 (Amazon time-in-budget): < 65% counts as verified', () => {
    const out = run(F.ctx({ campaigns: [F.campaign(), receiver({ timeInBudget: 50 }), donor()] }));
    assert.equal(one(cardsOf(out, 'C1')).items[1].budgetLimit.timeInBudget, 50);
  });

  test('C2: a donor with zero orders on enough clicks also qualifies', () => {
    const out = withData({ campaigns: [F.campaign(), receiver(), donor({ curMature: m(25000, 60, 60, 0, 0) })] });
    assert.equal(cardsOf(out, 'C1').length, 1);
  });

  test('C3: an underspending donor is allowed, with the "frees configured budget only" limitation', () => {
    const c = one(cardsOf(withData({ campaigns: [F.campaign(), receiver(), donor({ cur: m(30000, 700, 300, 400, 5) })] }), 'C3'));
    assert.ok(c.limitations.some((l) => /will not reduce its current spend/.test(l.key)));
    assert.equal(c.evidence.donorUnderspends, true);
  });

  test('C4: receiver without a donor → investigation card (budget decision), never an automatic transfer', () => {
    const c = one(cardsOf(withData({ campaigns: [F.campaign(), receiver()] }), 'C4'));
    assert.deepEqual([c.outcome, c.action.kind], ['NEEDS_INVESTIGATION', 'REVIEW_BUDGET_LIMIT']);
  });

  test('C5: no receiver → no action', () => {
    const out = run(F.ctx({ campaigns: [F.campaign(), donor()] }));
    assert.ok(cases(out, 'C5').some((e) => e.reason === 'NO_RECEIVER'));
    assert.equal(cardsOf(out, 'C1').length, 0);
  });

  test('C6: different ad types are not paired; non-daily budgets unsupported', () => {
    const sbDonor = donor({ adType: 'SB', campaignId: 7003 });
    const c = one(cardsOf(withData({ campaigns: [F.campaign(), receiver(), sbDonor], goals: { profile: { SP: 30, SB: 30 }, campaign: {} } }), 'C4'));
    assert.ok(c.limitations.some((l) => /other ad types/.test(l.key)));
    const lifetime = withData({ campaigns: [F.campaign(), receiver({ budgetType: 'LIFETIME' }), donor()] });
    assert.equal(one(cases(lifetime, 'C6')).outcome, 'UNSUPPORTED');
  });

  test('C7: receiver products out of stock / low → withheld', () => {
    const out = withData({ productAds: [F.productAd({ campaignId: 1002, adGroupId: 2002, asin: 'B0LOWSTOCK' })], adGroups: [F.adGroup(), F.adGroup({ adGroupId: 2002, campaignId: 1002 })], inventory: { B0TESTASIN: { status: 'HEALTHY', daysLeft: 60, totalStock: 300 }, B0LOWSTOCK: { status: 'LOW', daysLeft: 5, totalStock: 10 } } });
    assert.equal(one(cases(out, 'C7')).reason, 'STOCK_LOW');
    assert.equal(cardsOf(out, 'C1').length, 0);
  });

  test('C8: budget changed in the last 7 days → wait (investigation, no transfer)', () => {
    const out = withData({ changes: [{ adType: 'SP', campaignId: 1002, kind: 'BUDGET', entity: 'CAMPAIGN', changeType: 'Update Budget', at: '2026-10-28' }] });
    assert.equal(one(cases(out, 'C8')).outcome, 'NEEDS_INVESTIGATION');
    assert.equal(cardsOf(out, 'C1').length, 0);
  });

  test('C9: budget value older than 3 days → insufficient data', () => {
    const out = withData({ campaigns: [F.campaign(), receiver({ latestRowDate: '2026-10-20' }), donor()] });
    assert.equal(one(cases(out, 'C9')).reason, 'STALE_BUDGET');
  });

  test('C10: account out of budget → one investigation card, no transfers', () => {
    const out = withData({ accountOutOfBudget: [{ date: '2026-10-27' }] });
    const c = one(cardsOf(out, 'C10'));
    assert.equal(c.action.kind, 'ACCOUNT_BUDGET_LIMIT');
    assert.equal(cardsOf(out, 'C1').length, 0);
  });

  test('C11: portfolio cap hit on the receiver → withheld', () => {
    const out = withData({ portfolioCapped: ['SP:1002'] });
    assert.equal(one(cases(out, 'C11')).reason, 'PORTFOLIO_CAP');
  });

  test('C12: spend near the budget but no verified out-of-budget signal → insufficient (never inferred from spend)', () => {
    const out = run(F.ctx({ campaigns: [F.campaign(), receiver(), donor()] }));
    assert.equal(one(cases(out, 'C12')).reason, 'NO_VERIFIED_EXHAUSTION');
    assert.equal(cardsOf(out, 'C1').length, 0);
  });

  test('C13: transfer stays within the profile budget limits', () => {
    const out = withData({ bidBounds: { marketplaceMinBid: 0.02, minBid: 0, maxBid: null, campaign: {}, budget: { minBudget: 0, maxBudget: 55 } } });
    assert.equal(one(cardsOf(out, 'C1')).action.amount, 5);
    const none = withData({ bidBounds: { marketplaceMinBid: 0.02, minBid: 0, maxBid: null, campaign: {}, budget: { minBudget: 0, maxBudget: 50 } } });
    assert.equal(one(cases(none, 'C13')).reason, 'TRANSFER_TOO_SMALL');
  });
});

// ═════════════════════════════════ D. Bids ═════════════════════════════════
describe('D. optimize bids', () => {
  const inefficient = { ...both(5000, 100, 90, 180, 4), prev: m(5000, 100, 90, 180, 4), prevMature: m(5000, 100, 90, 180, 4) };
  const efficient = { ...both(5000, 100, 92, 600, 10) };

  test('D1: sustained ACOS ≥ 1.3 × goal → bounded decrease (max −30%) on the keyword bid', () => {
    const out = run(F.ctx({ targets: [F.target(inefficient)] }));
    const c = one(cardsOf(out, 'D1'));
    assert.deepEqual([c.action.kind, c.action.current, c.action.proposed, c.action.pct, c.action.bidSource], ['DECREASE_BID', 1, 0.7, -30, 'TARGET_BID']);
    assert.ok(c.reviewAfter);
    assert.match(keyOf(c.improve), /bounded test, not a guaranteed optimum/);
    // efficient in the previous period → not sustained, no card
    const ok = run(F.ctx({ targets: [F.target({ ...inefficient, prevMature: m(5000, 100, 30, 180, 4) })] }));
    assert.equal(one(cases(ok, 'D1')).reason, 'NOT_SUSTAINED');
  });

  test('D2: efficient + bid-limited (CPC ≥ 90% of bid) + budget left + stock → bounded increase (+10%)', () => {
    const c = one(cardsOf(run(F.ctx({ targets: [F.target(efficient)] })), 'D2'));
    assert.deepEqual([c.action.kind, c.action.proposed, c.action.pct], ['INCREASE_BID', 1.1, 10]);
    // budget-limited campaign → no raise
    const lim = run(F.ctx({ targets: [F.target(efficient)], budgetEvidence: { 'SP:1001': { days: ['2026-10-25', '2026-10-26', '2026-10-27'] } } }));
    assert.equal(one(cases(lim, 'D3')).reason, 'BUDGET_LIMITED');
    // low stock → no raise
    const low = run(F.ctx({ targets: [F.target(efficient)], inventory: { B0TESTASIN: { status: 'LOW', daysLeft: 4, totalStock: 8 } } }));
    assert.equal(one(cases(low, 'D3')).reason, 'STOCK');
  });

  test('D3: low ACOS alone (bid not limiting) → no action', () => {
    const out = run(F.ctx({ targets: [F.target({ ...both(5000, 100, 50, 600, 10) })] }));
    assert.equal(one(cases(out, 'D3')).reason, 'LOW_ACOS_ALONE');
  });

  test('D4: high CPC with strong conversion → no action', () => {
    const out = run(F.ctx({ targets: [F.target({ bid: 3, ...both(5000, 100, 160, 1200, 20) })] }));
    assert.equal(one(cases(out, 'D4')).reason, 'HIGH_CPC_JUSTIFIED');
  });

  test('D5: low impressions or clicks → insufficient', () => {
    const out = run(F.ctx({ targets: [F.target({ ...both(50, 5, 5, 20, 1) })] }));
    assert.equal(one(cases(out, 'D5')).outcome, 'INSUFFICIENT_DATA');
  });

  test('D6: fewer than 3 mature orders → insufficient (immature or sparse)', () => {
    const out = run(F.ctx({ targets: [F.target({ cur: m(5000, 100, 90, 300, 6), curMature: m(4000, 80, 70, 100, 2) })] }));
    assert.equal(one(cases(out, 'D6')).outcome, 'INSUFFICIENT_DATA');
  });

  test('D7: bid changed in the last 7 days (AdvertiseIQ or Amazon stream) → wait, no card', () => {
    const ch = { adType: 'SP', campaignId: 1001, targetId: '3001', entity: 'TARGET', kind: 'BID', changeType: 'Bid changed (Amazon stream)', at: '2026-10-29' };
    const out = run(F.ctx({ targets: [F.target(inefficient)], changes: [ch] }));
    const e = one(cases(out, 'D7'));
    assert.deepEqual([e.outcome, e.reason], ['NEEDS_INVESTIGATION', 'RECENT_BID_CHANGE:2026-10-29']);
    assert.equal(out.candidates.filter((c) => c.type === 'BID_OPTIMIZATION').length, 0);
  });

  test('D8: auto, product and category targets with their own bid are supported, with the right location fields', () => {
    const out = run(F.ctx({ targets: [
      F.target({ targetId: 'T-1', text: 'close-match', keywordType: 'TARGETING_EXPRESSION_PREDEFINED', matchType: 'Automatic - close-match', ...inefficient }),
      F.target({ targetId: 'T-2', text: 'asin="B0COMPET01"', keywordType: 'TARGETING_EXPRESSION', matchType: 'Product target - Exact', ...inefficient }),
      F.target({ targetId: 'T-3', text: 'Category: Running Shoes, Price: 20-60', keywordType: 'TARGETING_EXPRESSION', matchType: 'Product target - Category', ...inefficient }),
    ] }));
    const locs = cardsOf(out, 'D1').map((c) => c.items[0].location);
    assert.deepEqual(locs.map((l) => [l.entity, l.targetType || null, l.expression]), [
      ['AUTO_TARGET', null, 'close-match'],
      ['TARGET', 'PRODUCT', 'asin="B0COMPET01"'],
      ['TARGET', 'CATEGORY', 'Category: Running Shoes, Price: 20-60'],
    ]);
  });

  test('D9: SP target without its own bid → the ad group default bid is the entity, inheriting targets listed', () => {
    const out = run(F.ctx({ targets: [F.target({ bid: null, ...inefficient }), F.target({ targetId: 'K-3009', text: 'other kw', bid: null })] }));
    const c = one(cardsOf(out, 'D9'));
    assert.deepEqual([c.entityLevel, c.action.bidSource, c.action.current, c.items[0].location.entity], ['AD_GROUP', 'AD_GROUP_DEFAULT_BID', 0.75, 'AD_GROUP_DEFAULT_BID']);
    assert.equal(c.items[0].inheritedCount, 2);
    assert.deepEqual(c.snapshot, [{ adType: 'SP', entity: 'AD_GROUP', adGroupId: '2001', field: 'defaultBid', value: 0.75 }]);
  });

  test('D9: one ad group default bid gets one decision from its combined metrics — never a raise and a cut together', () => {
    const bad = F.target({ targetId: 'T-81', text: 'asin="B0AAAAAAA1"', keywordType: 'TARGETING_EXPRESSION', matchType: 'Product target - Exact', bid: null, ...both(5000, 100, 90, 180, 4), prevMature: m(5000, 100, 90, 180, 4) });
    const good = F.target({ targetId: 'T-82', text: 'asin="B0AAAAAAA2"', keywordType: 'TARGETING_EXPRESSION', matchType: 'Product target - Exact', bid: null, ...both(5000, 100, 70, 700, 12) });
    const out = run(F.ctx({ targets: [bad, good] }));
    const d9 = out.candidates.filter((c) => c.entityKey === 'SP:AG:2001');
    assert.ok(d9.length <= 1, `got ${d9.map((c) => c.action.kind).join(', ')}`);
    assert.ok(cases(out, 'D9').filter((e) => e.reason === 'EVALUATED_AT_AD_GROUP').length === 2);
    // combined: 160 spend on 880 sales = 18.2% ACOS (efficient) → no cut; a raise only with the expansion evidence
    assert.equal(out.candidates.some((c) => c.action.kind === 'DECREASE_BID'), false);
  });

  test('D10: SB/SD targets without a bid (no default-bid field) → unsupported', () => {
    const out = run(F.ctx({
      campaigns: [F.campaign(), F.campaign({ adType: 'SB', campaignId: 6001 })],
      adGroups: [F.adGroup(), F.adGroup({ adType: 'SB', adGroupId: 6101, campaignId: 6001, defaultBid: null })],
      targets: [F.target({ adType: 'SB', campaignId: 6001, adGroupId: 6101, bid: null, ...inefficient })],
    }));
    assert.equal(one(cases(out, 'D10')).outcome, 'UNSUPPORTED');
  });

  test('D11: "Dynamic bids - up and down" is noted as a trade-off; SB automatic bidding noted', () => {
    const out = run(F.ctx({ targets: [F.target(inefficient)], placements: { 'SP:1001': { biddingStrategy: 'Dynamic bids - up and down', modifiers: { 'Top of Search': 50 } } } }));
    const c = one(cardsOf(out, 'D1'));
    assert.ok(c.limitations.some((l) => /up and down/.test(l.key)));
    assert.deepEqual(c.evidence.placementModifiers, { 'Top of Search': 50 });
  });

  test('D12: paused keyword or ad group → no action', () => {
    const out = run(F.ctx({ targets: [F.target({ status: 'PAUSED', ...inefficient })] }));
    assert.ok(cases(out, 'D12').length === 1);
    const ag = run(F.ctx({ adGroups: [F.adGroup({ status: 'PAUSED' })], targets: [F.target(inefficient)] }));
    assert.ok(cases(ag, 'D12').length === 1);
  });

  test('D13: proposals respect marketplace/profile minimums and campaign/profile maximums', () => {
    const atMin = run(F.ctx({ targets: [F.target({ bid: 0.02, ...inefficient })] }));
    assert.equal(one(cases(atMin, 'D13')).reason, 'AT_MIN_BID');
    const floor = run(F.ctx({ targets: [F.target(inefficient)], bidBounds: { marketplaceMinBid: 0.02, minBid: 0.85, maxBid: null, campaign: {}, budget: {} } }));
    assert.equal(one(cardsOf(floor, 'D1')).action.proposed, 0.85);
    const capped = run(F.ctx({ targets: [F.target(efficient)], bidBounds: { marketplaceMinBid: 0.02, minBid: 0, maxBid: null, campaign: { 'SP:1001': { maxBid: 1.05 } }, budget: {} } }));
    assert.equal(one(cardsOf(capped, 'D2')).action.proposed, 1.05);
    const atMax = run(F.ctx({ targets: [F.target(efficient)], bidBounds: { marketplaceMinBid: 0.02, minBid: 0, maxBid: 1, campaign: {}, budget: {} } }));
    assert.equal(one(cases(atMax, 'D13')).reason, 'AT_MAX_BID');
  });

  test('D14: zero-order keywords are left to the wasted-spend rule', () => {
    const out = run(F.ctx({ targets: [F.target({ ...both(5000, 100, 90, 0, 0) })] }));
    assert.equal(one(cases(out, 'D14')).reason, 'HANDLED_BY_WASTE');
    assert.equal(cardsOf(out, 'A3').length, 1);
  });
});

// ═════════════════════════════════ E. Winning keywords ═════════════════════════════════
describe('E. discover winning keywords', () => {
  const winner = (over = {}) => F.searchTerm({ query: 'trail running shoes', ...both(500, 20, 15, 120, 3), ...over });

  test('E1: converting relevant search from a broad keyword → exact keyword in the same ad group, start bid from observed CPC', () => {
    const c = one(cardsOf(run(F.ctx({ targets: [F.target()], searchTerms: [winner()] })), 'E1'));
    assert.deepEqual([c.outcome, c.action.kind, c.action.keyword, c.action.matchType, c.action.startBid], ['SUPPORTED', 'ADD_EXACT_KEYWORD', 'trail running shoes', 'EXACT', 0.75]);
    const dest = c.items.find((i) => i.role === 'DESTINATION').location;
    assert.deepEqual([dest.adType, dest.campaignName, dest.adGroupName, dest.keywordText, dest.matchType], ['SP', 'SP Main Exact', 'AG Main', 'trail running shoes', 'EXACT']);
    assert.equal(c.evidence.startBidBasis, 'OBSERVED_CPC');
    assert.ok(c.limitations.some((l) => /promising, not proof/.test(l.key)));
  });

  test('E1: start bid = observed CPC; the break-even CPC at the goal is kept as its ceiling', () => {
    // a winner has ACOS ≤ goal, so its break-even CPC (sales ÷ clicks × goal) is never below its CPC
    const c = one(cardsOf(run(F.ctx({ targets: [F.target()], searchTerms: [winner({ ...both(500, 20, 40, 160, 4) })] })), 'E1'));
    assert.deepEqual([c.action.startBid, c.evidence.startBid.cpc, c.evidence.startBid.breakEven, c.evidence.startBidBasis], [2, 2, 2.4, 'OBSERVED_CPC']);
    assert.ok(c.evidence.startBid.breakEven >= c.evidence.startBid.cpc);
  });

  test('E3: an enabled exact keyword with the same normalized text already exists → no action', () => {
    const exact = F.target({ targetId: 'K-3100', text: 'Trail Running Shoe', keywordType: 'EXACT', matchType: 'Keyword - exact' });
    const out = run(F.ctx({ targets: [F.target(), exact], searchTerms: [winner()] }));
    assert.equal(one(cases(out, 'E3')).reason, 'EXACT_EXISTS');
  });

  test('E4: a negative for it in the destination campaign → investigation', () => {
    const out = run(F.ctx({ targets: [F.target()], searchTerms: [winner()], negatives: [{ adType: 'SP', campaignId: 1001, text: 'trail running shoes', matchType: 'NEGATIVE_PHRASE', at: '2026-09-01' }] }));
    assert.equal(one(cardsOf(out, 'E4')).action.kind, 'CHECK_NEGATIVE_CONFLICT');
  });

  test('E5: no word overlap with the advertised titles → relevance check', () => {
    const out = run(F.ctx({ targets: [F.target()], searchTerms: [winner({ query: 'garden hose' })] }));
    assert.equal(one(cardsOf(out, 'E5')).action.kind, 'CHECK_RELEVANCE');
  });

  test('E6: fewer than 2 mature orders → insufficient', () => {
    const out = run(F.ctx({ targets: [F.target()], searchTerms: [winner({ ...both(500, 20, 15, 40, 1) })] }));
    assert.equal(one(cases(out, 'E6')).outcome, 'INSUFFICIENT_DATA');
  });

  test('E7: auto source → a manual keyword ad group advertising the same product; none → choose a destination', () => {
    const auto = F.campaign({ campaignId: 1004, name: 'SP Auto', targetingType: 'AUTO' });
    const autoAg = F.adGroup({ adGroupId: 2004, campaignId: 1004, name: 'Auto AG' });
    const autoTgt = F.target({ campaignId: 1004, adGroupId: 2004, targetId: 'T-4001', text: 'close-match', keywordType: 'TARGETING_EXPRESSION_PREDEFINED', matchType: 'Automatic - close-match' });
    const st = winner({ campaignId: 1004, adGroupId: 2004, sourceTargetId: 'T-4001' });
    const pa = F.productAd({ campaignId: 1004, adGroupId: 2004, adId: 4004 });
    const out = run(F.ctx({ campaigns: [F.campaign(), auto], adGroups: [F.adGroup(), autoAg], targets: [F.target(), autoTgt], searchTerms: [st], productAds: [F.productAd(), pa] }));
    const c = one(cardsOf(out, 'E1'));
    assert.equal(c.items.find((i) => i.role === 'DESTINATION').location.adGroupName, 'AG Main');
    // without a manual keyword ad group for that product
    const none = run(F.ctx({ campaigns: [auto], adGroups: [autoAg], targets: [autoTgt], searchTerms: [st], productAds: [pa] }));
    assert.equal(one(cardsOf(none, 'E7')).action.kind, 'CHOOSE_DESTINATION');
  });

  test('E8: a converting ASIN → product target in a product-targeting ad group; else choose a destination', () => {
    const pt = F.target({ adGroupId: 2001, targetId: 'T-5001', text: 'asin="B0OTHER999"', keywordType: 'TARGETING_EXPRESSION', matchType: 'Product target - Exact' });
    const auto = F.campaign({ campaignId: 1004, targetingType: 'AUTO' });
    const st = winner({ query: 'b0compet01', campaignId: 1004, adGroupId: 2004, sourceTargetId: null });
    const out = run(F.ctx({ campaigns: [F.campaign(), auto], adGroups: [F.adGroup(), F.adGroup({ adGroupId: 2004, campaignId: 1004 })], targets: [pt], searchTerms: [st], productAds: [F.productAd(), F.productAd({ campaignId: 1004, adGroupId: 2004, adId: 4004 })] }));
    const c = one(cardsOf(out, 'E8'));
    assert.deepEqual([c.action.kind, c.action.asin], ['ADD_PRODUCT_TARGET', 'B0COMPET01']);
    assert.equal(c.items.find((i) => i.role === 'DESTINATION').location.expression, 'asin="B0COMPET01"');
    const none = run(F.ctx({ campaigns: [auto], adGroups: [F.adGroup({ adGroupId: 2004, campaignId: 1004 })], searchTerms: [st], productAds: [F.productAd({ campaignId: 1004, adGroupId: 2004, adId: 4004 })] }));
    assert.equal(one(cardsOf(none, 'E8')).action.kind, 'CHOOSE_DESTINATION');
  });

  test('E9: the source is already the same exact keyword → no action', () => {
    const exactSrc = F.target({ text: 'trail running shoes', keywordType: 'EXACT', matchType: 'Keyword - exact', status: 'PAUSED' });
    const out = run(F.ctx({ targets: [exactSrc], searchTerms: [winner()] }));
    assert.equal(one(cases(out, 'E9')).reason, 'SOURCE_IS_EXACT');
  });

  test('E10: SD unsupported; SB search terms go to the SB keyword ad group', () => {
    const sbC = F.campaign({ adType: 'SB', campaignId: 6001, name: 'SB Headline' });
    const sbG = F.adGroup({ adType: 'SB', adGroupId: 6101, campaignId: 6001, name: 'SB AG', defaultBid: null });
    const sbT = F.target({ adType: 'SB', campaignId: 6001, adGroupId: 6101, targetId: 'K-6201', text: 'running shoes', keywordType: 'BROAD' });
    const sbSt = winner({ adType: 'SB', campaignId: 6001, adGroupId: 6101, sourceTargetId: 'K-6201' });
    const out = run(F.ctx({ campaigns: [F.campaign(), sbC, F.campaign({ adType: 'SD', campaignId: 5001 })], adGroups: [F.adGroup(), sbG], targets: [sbT], searchTerms: [sbSt], goals: { profile: { SP: 30, SB: 30 }, campaign: {} } }));
    assert.equal(one(cases(out, 'E10')).outcome, 'UNSUPPORTED');
    const c = one(cardsOf(out, 'E1'));
    assert.deepEqual([c.items.find((i) => i.role === 'DESTINATION').location.adType, c.items.find((i) => i.role === 'DESTINATION').location.adGroupName], ['SB', 'SB AG']);
  });

  test('E11: "never recommend" or already added through AdvertiseIQ → no action', () => {
    const blocked = run(F.ctx({ targets: [F.target()], searchTerms: [winner()], blockedTerms: [{ campaignId: 1001, adGroupId: 2001, searchTerm: 'trail running shoes' }] }));
    assert.equal(one(cases(blocked, 'E11')).outcome, 'NO_ACTION');
    const applied = run(F.ctx({ targets: [F.target()], searchTerms: [winner()], appliedTerms: [{ campaignId: 1001, adGroupId: 2001, searchTerm: 'Trail Running Shoes' }] }));
    assert.equal(one(cases(applied, 'E11')).outcome, 'NO_ACTION');
  });

  test('E12: advertised product out of stock → expansion withheld (investigation)', () => {
    const out = run(F.ctx({ targets: [F.target()], searchTerms: [winner()], inventory: { B0TESTASIN: { status: 'OUT_OF_STOCK', daysLeft: 0, totalStock: 0 } } }));
    assert.equal(one(cardsOf(out, 'E12')).action.kind, 'CHECK_STOCK');
    const ineligible = run(F.ctx({ targets: [F.target()], searchTerms: [winner()], products: { B0TESTASIN: { title: 'Lightweight Running Shoes for Men', eligibilityStatus: 'INELIGIBLE' } } }));
    assert.equal(cardsOf(ineligible, 'E12').length, 1);
  });
});

describe('outcomes and goals', () => {
  test('every evaluation has exactly one of the five outcomes; summary counts them', () => {
    const out = run(F.ctx({ targets: [F.target({ ...both(2000, 40, 40, 0, 0) })], searchTerms: [F.searchTerm({ query: 'garden hose', ...both(900, 30, 30, 0, 0) })] }));
    assert.ok(out.evaluations.length > 0);
    assert.ok(out.evaluations.every((e) => R.OUTCOMES.includes(e.outcome) && /^[A-E]$/.test(e.type)));
    const s = R.summarize(out.evaluations);
    assert.equal(Object.values(s).reduce((n, t) => n + t.total, 0), out.evaluations.length);
  });

  test('goal: campaign target → profile target → labelled account average', () => {
    const t = F.target({ ...both(5000, 100, 80, 180, 4), prevMature: m(5000, 100, 80, 180, 4) }); // ACOS 44.4%
    const camp = run(F.ctx({ targets: [t], goals: { profile: { SP: 50 }, campaign: { 'SP:1001': 30 } } }));
    assert.deepEqual(one(cardsOf(camp, 'D1')).evidence.goal, { acos: 30, source: 'CAMPAIGN_TARGET' });
    const prof = run(F.ctx({ targets: [t], goals: { profile: { SP: 25 }, campaign: {} } }));
    assert.equal(one(cardsOf(prof, 'D1')).evidence.goal.source, 'PROFILE_TARGET');
    const fallback = run(F.ctx({ targets: [t], goals: { profile: {}, campaign: {} } }));
    const c = one(cardsOf(fallback, 'D1'));
    assert.deepEqual(c.evidence.goal, { acos: 25, source: 'ACCOUNT_AVERAGE' });
    assert.ok(c.limitations.some((l) => /No target ACOS is set/.test(l.key)));
  });

  test('imported names are cleaned (control characters removed, length limited) before they reach a card', () => {
    const out = run(F.ctx({ campaigns: [F.campaign({ name: 'Evil\u0000 name‮' + 'x'.repeat(300) })], targets: [F.target({ ...both(2000, 40, 40, 0, 0) })] }));
    const name = one(cardsOf(out, 'A3')).items[0].location.campaignName;
    assert.ok(!/[\u0000‮]/.test(name) && name.length <= 120);
  });
});
