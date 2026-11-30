'use strict';

/**
 * Controlled fixtures for the AI Advertising Advisor rules: a small SP/SB/SD account whose
 * entities can be tuned per test. Periods are fixed (analysis 2026-10-03 – 2026-10-30,
 * comparison 2026-09-05 – 2026-10-02, SP mature until 2026-10-23, SB/SD until 2026-10-16).
 */
const { DEFAULTS } = require('../../api-server/services/adAdvisor/advisorConfig');
const M = require('../../api-server/services/adAdvisor/advisorMetrics');

const NOW = new Date('2026-10-31T12:00:00Z');
const periods = () => M.buildPeriods({ latestDataDate: '2026-10-30', timezone: 'UTC', now: NOW, cfg: DEFAULTS });

/** Metric bucket helper: m(impressions, clicks, spend, sales, orders). */
const m = (impressions = 0, clicks = 0, spend = 0, sales = 0, orders = 0) => ({ impressions, clicks, spend, sales, orders, days: 0 });
/** Same metrics for the whole window and its mature part (most tests don't need the split). */
const both = (...a) => ({ cur: m(...a), curMature: m(...a) });

function campaign(over = {}) {
  return {
    adType: 'SP', campaignId: 1001, name: 'SP Main Exact', status: 'ENABLED', budget: 50, budgetType: 'DAILY', targetingType: 'MANUAL',
    startDate: '2025-01-01', timeInBudget: null, bidOptimization: false, latestRowDate: '2026-10-31', curDays: 28, prevDays: 28, oobDays: [],
    // account baseline: 1,000 clicks, 100 orders (10% conversion), ACOS 25%
    cur: m(100000, 1000, 1000, 4000, 100), curMature: m(80000, 800, 800, 3200, 80),
    prev: m(100000, 1000, 1000, 4000, 100), prevMature: m(80000, 800, 800, 3200, 80),
    ...over,
  };
}
const adGroup = (over = {}) => ({ adType: 'SP', adGroupId: 2001, campaignId: 1001, name: 'AG Main', status: 'ENABLED', defaultBid: 0.75, ...over });
function target(over = {}) {
  return {
    adType: 'SP', campaignId: 1001, adGroupId: 2001, targetId: 'K-3001', text: 'running shoes', matchType: 'Keyword - broad', keywordType: 'BROAD',
    status: 'ENABLED', bid: 1.0, cur: m(), curMature: m(), prev: m(), prevMature: m(), ...over,
  };
}
function searchTerm(over = {}) {
  return {
    adType: 'SP', campaignId: 1001, adGroupId: 2001, query: 'running shoes men', sourceTargetId: 'K-3001', sourceText: 'running shoes', sourceKeywordType: 'BROAD',
    lastSpendDate: '2026-10-29', cur: m(), curMature: m(), prev: m(), prevMature: m(), ...over,
  };
}
const productAd = (over = {}) => ({ adType: 'SP', campaignId: 1001, adGroupId: 2001, adId: 4001, asin: 'B0TESTASIN', sku: 'SKU-1', status: 'ENABLED', cur: m(), curMature: m(), prev: m(), prevMature: m(), ...over });

function ctx(over = {}) {
  return {
    profile: { profileId: 111, configId: 'cfg', name: 'Test profile', countryCode: 'US', currencyCode: 'USD', timezone: 'UTC', type: 'seller' },
    periods: periods(),
    latestDataDates: { SP: '2026-10-30' },
    adTypes: ['SP'],
    campaigns: [campaign()],
    adGroups: [adGroup()],
    targets: [],
    searchTerms: [],
    productAds: [productAd()],
    placements: {},
    changes: [],
    negatives: [],
    blockedTerms: [],
    appliedTerms: [],
    budgetEvidence: {},
    accountOutOfBudget: [],
    portfolioCapped: [],
    goals: { profile: { SP: 30 }, campaign: {} },
    bidBounds: { marketplaceMinBid: 0.02, minBid: 0, maxBid: null, campaign: {}, budget: { minBudget: 0, maxBudget: 0 } },
    products: { B0TESTASIN: { title: 'Lightweight Running Shoes for Men, Breathable Mesh', eligibilityStatus: 'ELIGIBLE' } },
    inventory: { B0TESTASIN: { status: 'HEALTHY', daysLeft: 60, totalStock: 300 } },
    truncated: {},
    ...over,
  };
}

module.exports = { NOW, periods, m, both, campaign, adGroup, target, searchTerm, productAd, ctx, cfg: DEFAULTS };
