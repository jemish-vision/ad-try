'use strict';

/**
 * Demo-mode data for the AI Advertising Advisor (isMockUser / isMockTestingUser).
 * The findings are produced by the real rules on a fixed sample account and shaped exactly
 * like saved findings, with sample narratives. Demo users can read, expand and navigate
 * cards; generating new insights is blocked (no AI call, no credits).
 */
const moment = require('moment-timezone');
const rules = require('./advisorRules');
const { select } = require('./advisorSelect');
const ai = require('./advisorAi');
const M = require('./advisorMetrics');
const { DEFAULTS } = require('./advisorConfig');
const svc = require('./adAdvisor.service');

const m = (impressions = 0, clicks = 0, spend = 0, sales = 0, orders = 0) => ({ impressions, clicks, spend, sales, orders, days: 0 });
const both = (...a) => ({ cur: m(...a), curMature: m(...a) });

function sampleContext(now = new Date()) {
  const end = moment.utc(now).subtract(2, 'days').format('YYYY-MM-DD');
  const periods = M.buildPeriods({ latestDataDate: end, timezone: 'America/Los_Angeles', now, cfg: DEFAULTS });
  const camp = (o) => ({ adType: 'SP', status: 'ENABLED', budgetType: 'DAILY', targetingType: 'MANUAL', startDate: '2025-03-01', latestRowDate: periods.today, curDays: 28, prevDays: 28, oobDays: [], timeInBudget: null, ...o });
  const tgt = (o) => ({ adType: 'SP', status: 'ENABLED', prev: m(), prevMature: m(), ...o });
  return {
    profile: { profileId: 99999901, countryCode: 'US', currencyCode: 'USD', timezone: 'America/Los_Angeles' },
    periods,
    latestDataDates: { SP: end },
    adTypes: ['SP'],
    campaigns: [
      camp({ campaignId: 800001, name: 'Demo | Yoga Mats | Exact', budget: 40, cur: m(42000, 820, 610, 3050, 92), curMature: m(33000, 650, 480, 2400, 74), prev: m(40000, 790, 590, 2950, 88), prevMature: m(32000, 630, 470, 2350, 70) }),
      camp({ campaignId: 800002, name: 'Demo | Yoga Mats | Auto', targetingType: 'AUTO', budget: 60, cur: m(61000, 1100, 980, 2100, 41), curMature: m(50000, 900, 800, 1650, 33), prev: m(52000, 900, 700, 2300, 46), prevMature: m(42000, 720, 560, 1850, 37) }),
      camp({ campaignId: 800003, name: 'Demo | Yoga Blocks | Exact', budget: 15, cur: m(9000, 240, 330, 1900, 38), curMature: m(7200, 190, 260, 1520, 30), prev: m(9500, 250, 320, 1850, 37), prevMature: m(7600, 200, 255, 1480, 29), timeInBudget: 52 }),
    ],
    adGroups: [
      { adType: 'SP', adGroupId: 900001, campaignId: 800001, name: 'Mats exact', status: 'ENABLED', defaultBid: 1.1 },
      { adType: 'SP', adGroupId: 900002, campaignId: 800002, name: 'Auto all', status: 'ENABLED', defaultBid: 0.9 },
      { adType: 'SP', adGroupId: 900003, campaignId: 800003, name: 'Blocks exact', status: 'ENABLED', defaultBid: 0.8 },
    ],
    targets: [
      tgt({ campaignId: 800001, adGroupId: 900001, targetId: 'K-700001', text: 'yoga mat thick', keywordType: 'EXACT', matchType: 'Keyword - exact', bid: 1.25, ...both(12000, 260, 300, 600, 12), prev: m(11000, 240, 290, 700, 14), prevMature: m(9000, 200, 240, 600, 12) }),
      tgt({ campaignId: 800002, adGroupId: 900002, targetId: 'T-700002', text: 'loose-match', keywordType: 'TARGETING_EXPRESSION_PREDEFINED', matchType: 'Automatic - loose-match', bid: 0.95, ...both(15000, 180, 160, 0, 0) }),
      tgt({ campaignId: 800002, adGroupId: 900002, targetId: 'T-700003', text: 'close-match', keywordType: 'TARGETING_EXPRESSION_PREDEFINED', matchType: 'Automatic - close-match', bid: 1.0, ...both(30000, 600, 560, 2000, 39) }),
    ],
    searchTerms: [
      { adType: 'SP', campaignId: 800002, adGroupId: 900002, query: 'non slip yoga mat for hot yoga', sourceTargetId: 'T-700003', sourceText: 'close-match', lastSpendDate: end, ...both(2100, 64, 58, 410, 9), prev: m(), prevMature: m() },
      { adType: 'SP', campaignId: 800002, adGroupId: 900002, query: 'garden kneeling pad', sourceTargetId: 'T-700003', sourceText: 'close-match', lastSpendDate: end, ...both(1800, 52, 47, 0, 0), prev: m(), prevMature: m() },
    ],
    productAds: [
      { adType: 'SP', campaignId: 800001, adGroupId: 900001, asin: 'B0DEMO0001', status: 'ENABLED', ...both(), prev: m(), prevMature: m() },
      { adType: 'SP', campaignId: 800002, adGroupId: 900002, asin: 'B0DEMO0001', status: 'ENABLED', ...both(), prev: m(), prevMature: m() },
      { adType: 'SP', campaignId: 800003, adGroupId: 900003, asin: 'B0DEMO0002', status: 'ENABLED', ...both(), prev: m(), prevMature: m() },
    ],
    placements: { 'SP:800001': { biddingStrategy: 'Dynamic bids - down only', modifiers: { 'Top of Search': 30 } } },
    changes: [
      { adType: 'SP', campaignId: 800002, adGroupId: 900002, targetId: 'T-700003', entity: 'TARGET', kind: 'BID', changeType: 'Update Targeting Bid', oldValue: '0.8', newValue: '1', source: 'Targeting', at: moment.utc(end).subtract(3, 'days').format('YYYY-MM-DD') },
    ],
    negatives: [],
    blockedTerms: [],
    appliedTerms: [],
    budgetEvidence: { 'SP:800003': { days: [1, 2, 3, 5, 6].map((d) => moment.utc(end).subtract(d, 'days').format('YYYY-MM-DD')), sources: ['STATUS_HISTORY'] } },
    accountOutOfBudget: [],
    portfolioCapped: [],
    goals: { profile: { SP: 30 }, campaign: {} },
    bidBounds: { marketplaceMinBid: 0.02, minBid: 0, maxBid: null, campaign: {}, budget: { minBudget: 0, maxBudget: 0 } },
    products: { B0DEMO0001: { title: 'Demo Extra Thick Non Slip Yoga Mat for Hot Yoga', eligibilityStatus: 'ELIGIBLE' }, B0DEMO0002: { title: 'Demo Cork Yoga Blocks, Set of 2', eligibilityStatus: 'ELIGIBLE' } },
    inventory: { B0DEMO0001: { status: 'HEALTHY', daysLeft: 80, totalStock: 900 }, B0DEMO0002: { status: 'HEALTHY', daysLeft: 45, totalStock: 300 } },
    truncated: {},
  };
}

const NARRATIVE = {
  WASTED_SPEND: { why: 'This spend has not produced orders in the mature days of the window, while the account converts regularly.', improve: 'Stopping it frees budget for targets that convert; past spend is not recovered.' },
  BID_OPTIMIZATION: { why: 'Each order here costs more than the ACOS goal in both periods.', improve: 'A lower bid should bring the cost per order toward the goal, with some loss of traffic.' },
  BUDGET_REALLOCATION: { why: 'Budget sits with a campaign above goal while one within goal stops early.', improve: 'Spend can shift toward the more efficient campaign; extra demand is not guaranteed.' },
  WINNING_KEYWORD: { why: 'The search already converts below goal through automatic matching.', improve: 'Its own exact keyword gives direct bid control; watch both for two weeks.' },
  UNDERPERFORMING_CAMPAIGN: { why: 'The campaign gets less for its spend than in the previous period.', improve: 'Finding the cause can restore the earlier efficiency.' },
};

let cached = null;
function latestPayload(now = new Date()) {
  const day = moment.utc(now).format('YYYY-MM-DD');
  if (cached && cached.day === day) return cached.payload;
  const ctx = sampleContext(now);
  const out = rules.evaluate(ctx, DEFAULTS);
  const accountSpend = ctx.campaigns.reduce((s, c) => s + c.cur.spend, 0);
  const sel = select(out.candidates, { cfg: DEFAULTS, accountSpend, compact: (c) => ai.compact(c) });
  const findings = sel.selected.map((c) => {
    const f = svc.toFinding(c, { include: true, whyItMatters: NARRATIVE[c.type]?.why, whatMayImprove: NARRATIVE[c.type]?.improve, confidenceRationale: 'Sample data for demo mode.' });
    const { snapshot, score, ...rest } = f;
    return { ...rest, outdated: false, changes: [], userState: null };
  });
  const completedAt = moment.utc(now).subtract(3, 'hours').toDate();
  const payload = {
    run: {
      runId: '000000000000000000000abc', createdAt: completedAt, completedAt,
      profile: { profileId: 99999901, name: 'Demo Store (US)', countryCode: 'US', currencyCode: 'USD', timezone: 'America/Los_Angeles' },
      periods: { start: ctx.periods.start, end: ctx.periods.end, compStart: ctx.periods.compStart, compEnd: ctx.periods.compEnd, matureEnd: ctx.periods.matureEnd },
      billing: { source: 'AI_CREDITS', provider: 'anthropic', model: 'claude-haiku-5-5' },
      usage: { inputTokens: 6120, outputTokens: 1480 },
      coverage: { summary: rules.summarize(out.evaluations), evaluated: out.evaluations.length, adTypes: ['SP'], goals: { SP: 30 }, peaks: out.peaks },
      partial: false, partialReasons: [], lang: 'en',
      selection: { candidates: sel.totalCandidates, selected: sel.selected.length, shown: findings.length },
    },
    findings,
    running: null,
    lastFailure: null,
    newDataAvailable: false,
    demo: true,
  };
  cached = { day, payload };
  return payload;
}

function preflightPayload(now = new Date()) {
  const p = latestPayload(now);
  return {
    profile: { profileId: 99999901, name: 'Demo Store (US)', countryCode: 'US', marketplaceId: 'ATVPDKIKX0DER', currencyCode: 'USD', timezone: 'America/Los_Angeles', type: 'seller' },
    periods: { ...p.run.periods, stale: false, dataAgeDays: 1 },
    latestDataDates: { SP: p.run.periods.end },
    hasData: true,
    billing: { source: 'AI_CREDITS', provider: 'anthropic', model: 'claude-haiku-5-5', enforcementEnabled: true, estimate: { maxCredits: 20, maxInputTokens: DEFAULTS.maxInputTokens, maxOutputTokens: DEFAULTS.maxOutputTokens, note: 'HOLD_THEN_ACTUAL' }, walletAvailable: 2064.5 },
    running: null,
    preflightToken: null,
    demo: true,
  };
}

module.exports = { latestPayload, preflightPayload, sampleContext };
