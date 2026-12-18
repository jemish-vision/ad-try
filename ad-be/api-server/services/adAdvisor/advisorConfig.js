'use strict';

/**
 * AI Advertising Advisor settings. Every rule threshold and every limit lives here so it can
 * be reviewed in one place and changed without touching the rules. Environment variables
 * override the limits that operations may need to tune (prefix AD_ADVISOR_).
 */
const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const DEFAULTS = Object.freeze({
  version: 'advisor-rules-1',

  // ── Periods ────────────────────────────────────────────────────────────────
  analysisDays: 28, // multiple of 7 so the comparison window is weekday-aligned
  maturityDays: { SP: 7, SP_VENDOR: 14, SB: 14, SD: 14 }, // Amazon attribution windows
  staleDataDays: 3, // latest data older than this → run is partial
  staleValueDays: 3, // budget/bid row older than this → current value unknown
  minDayCoverage: 0.9, // B12: share of days that must have data in each window
  newCampaignDays: 30, // A10: campaigns started more recently may be in launch

  // ── Shared evidence floors ────────────────────────────────────────────────
  minSpendFloor: 5, // absolute floor in profile currency
  minClicksNoOrderFloor: 10,
  minClicksNoOrderCap: 60,
  ordersExpectedForZeroOrders: 2, // clicks needed = this / account conversion rate

  // ── A. Wasted spend ───────────────────────────────────────────────────────
  wasteHighAcosFactor: 1.5,
  wasteHighAcosMinOrders: 2,
  historicallyProductiveOrders: 2,

  // ── B. Underperforming campaigns ──────────────────────────────────────────
  minPriorClicks: 20, // same floors as Performance Decline (performanceDecline.service.js)
  minPriorSpend: 30,
  cpcRisePct: 25,
  clicksGrowthMaxPct: 10,
  ctrDropPct: -30,
  ctrMinImpressions: 1000,
  cvrDropPct: -35,
  cvrMinClicks: 50,
  impressionsDropPct: -40,
  acosRisePct: 20,
  maxContributors: 3,
  changeLookbackDays: 3, // changes made shortly before the window still count

  // ── C. Budget reallocation ────────────────────────────────────────────────
  receiverMinOrders: 5,
  receiverMinOutOfBudgetDays: 3,
  budgetEvidenceDays: 14,
  starvationTimeInBudget: 65, // Amazon "percent time in budget" (same as Performance Decline)
  donorAcosFactor: 1.3,
  receiverMaxIncreasePct: 20,
  donorMaxCutPct: 25,
  underspendShare: 0.5,
  recentBudgetChangeDays: 7,
  lowStockDays: 14,

  // ── D. Bids ───────────────────────────────────────────────────────────────
  bidDownAcosFactor: 1.3,
  bidUpAcosFactor: 0.7,
  bidMinOrders: 3,
  bidMinImpressions: 100,
  bidMinClicks: 10,
  bidMaxDecreasePct: 30,
  bidMinDecreasePct: 5,
  bidIncreasePct: 10,
  bidMaxIncreasePct: 15,
  bidBindingCpcShare: 0.9, // CPC ≥ 90% of bid: the bid limits what we win
  highCpcFactor: 1.5,
  recentBidChangeDays: 7,

  // ── E. Winning keywords ───────────────────────────────────────────────────
  winnerMinOrders: 2,
  winnerMinClicks: 8,

  // ── Selection and AI limits ───────────────────────────────────────────────
  maxTargetsScanned: num('AD_ADVISOR_MAX_TARGETS', 5000),
  maxSearchTermsScanned: num('AD_ADVISOR_MAX_SEARCH_TERMS', 6000),
  maxCampaigns: num('AD_ADVISOR_MAX_CAMPAIGNS', 2000),
  maxCandidatesPerType: 8,
  maxCandidatesToAi: num('AD_ADVISOR_MAX_CANDIDATES', 24),
  maxEntitiesPerFinding: 8,
  maxInputTokens: num('AD_ADVISOR_MAX_INPUT_TOKENS', 14000),
  maxOutputTokens: num('AD_ADVISOR_MAX_OUTPUT_TOKENS', 4000),
  aiTimeoutMs: num('AD_ADVISOR_AI_TIMEOUT_MS', 60000),
  dataTimeoutMs: num('AD_ADVISOR_DATA_TIMEOUT_MS', 60000),
  maxRunMs: num('AD_ADVISOR_MAX_RUN_MS', 150000),
  maxConcurrentRuns: num('AD_ADVISOR_MAX_CONCURRENT_RUNS', 3),
  initialCards: 5,
  preflightTtlMs: 15 * 60 * 1000,
  runRetentionDays: 180,
});

module.exports = { DEFAULTS, withOverrides: (o = {}) => Object.freeze({ ...DEFAULTS, ...o }) };
