'use strict';

/**
 * AI Advertising Advisor — detection rules (pure; no database, no AI).
 *
 * evaluate(ctx, cfg) looks at every campaign, keyword/target and search term in the loaded
 * context and records exactly one outcome per evaluated case (see COVERAGE.md). Findings
 * worth showing become candidates: structured, with exact locations, current and proposed
 * values, evidence and message keys (translated by the frontend). The AI never sees anything
 * that isn't in a candidate.
 */
const crypto = require('crypto');
const M = require('./advisorMetrics');

const TYPES = Object.freeze({
  A: 'WASTED_SPEND',
  B: 'UNDERPERFORMING_CAMPAIGN',
  C: 'BUDGET_REALLOCATION',
  D: 'BID_OPTIMIZATION',
  E: 'WINNING_KEYWORD',
});
const LETTER = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));
const OUTCOMES = Object.freeze(['SUPPORTED', 'NEEDS_INVESTIGATION', 'INSUFFICIENT_DATA', 'NO_ACTION', 'UNSUPPORTED']);
const AD_TYPE_LABEL = { SP: 'Sponsored Products', SB: 'Sponsored Brands', SD: 'Sponsored Display' };

const isEnabled = (s) => String(s || '').toUpperCase() === 'ENABLED';
const r2 = (v) => M.round(v, 2);
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
const T = (key, params = {}) => ({ key, params });

/** keywordType / matchType → targeting kind and the match type shown to the user. */
function targetKind(t) {
  const kt = String(t.keywordType || '').toUpperCase();
  const mt = String(t.matchType || '');
  if (['BROAD', 'PHRASE', 'EXACT'].includes(kt)) return { kind: 'KEYWORD', matchType: kt };
  if (/^keyword - (broad|phrase|exact)$/i.test(mt)) return { kind: 'KEYWORD', matchType: mt.split('-')[1].trim().toUpperCase() };
  if (kt === 'TARGETING_EXPRESSION_PREDEFINED' || /^automatic/i.test(mt)) return { kind: 'AUTO', matchType: null };
  if (/category/i.test(mt) || /^category:/i.test(String(t.text || ''))) return { kind: 'CATEGORY', matchType: null };
  if (/keyword - group/i.test(mt)) return { kind: 'KEYWORD_GROUP', matchType: null };
  if (/product target/i.test(mt) || /^asin(-expanded)?=/i.test(String(t.text || ''))) return { kind: 'PRODUCT', matchType: /expanded/i.test(mt) ? 'EXPANDED' : 'EXACT' };
  return { kind: 'OTHER', matchType: null };
}

/** Indexes the loaded context once, so each rule is a cheap lookup. */
function prepare(ctx, cfg) {
  const p = ctx.periods;
  const campaigns = new Map((ctx.campaigns || []).map((c) => [`${c.adType}:${c.campaignId}`, c]));
  const adGroups = new Map((ctx.adGroups || []).map((g) => [`${g.adType}:${g.adGroupId}`, g]));
  const targets = new Map();
  const targetsByAdGroup = new Map();
  const exactIndex = new Map(); // adType|normalized → [target]
  for (const t of ctx.targets || []) {
    Object.assign(t, targetKind(t));
    targets.set(`${t.adType}:${t.targetId}`, t);
    const gk = `${t.adType}:${t.adGroupId}`;
    if (!targetsByAdGroup.has(gk)) targetsByAdGroup.set(gk, []);
    targetsByAdGroup.get(gk).push(t);
    if (t.kind === 'KEYWORD' && t.matchType === 'EXACT') {
      const k = `${t.adType}|${M.normalizeQuery(t.text)}`;
      if (!exactIndex.has(k)) exactIndex.set(k, []);
      exactIndex.get(k).push(t);
    }
  }
  // advertised products per ad group, and their titles / stock
  const asinsByAdGroup = new Map();
  const adGroupsByAsin = new Map();
  for (const pa of ctx.productAds || []) {
    const gk = `${pa.adType}:${pa.adGroupId}`;
    if (!pa.asin) continue;
    if (!asinsByAdGroup.has(gk)) asinsByAdGroup.set(gk, new Set());
    asinsByAdGroup.get(gk).add(pa.asin);
    if (isEnabled(pa.status) || !pa.status) {
      if (!adGroupsByAsin.has(pa.asin)) adGroupsByAsin.set(pa.asin, new Set());
      adGroupsByAsin.get(pa.asin).add(gk);
    }
  }
  const products = ctx.products || {};
  const stock = ctx.inventory || {};
  const titlesFor = (gk) => [...(asinsByAdGroup.get(gk) || [])].map((a) => products[a]?.title).filter(Boolean);
  /** Stock problem for an ad group's products: OUT (all out/ineligible), LOW (any low), OK, or UNKNOWN. */
  const stockFor = (gk) => {
    const asins = [...(asinsByAdGroup.get(gk) || [])];
    if (!asins.length) return { state: 'UNKNOWN', asins: [] };
    const states = asins.map((a) => {
      const inv = stock[a];
      const prod = products[a];
      if (prod && prod.eligibilityStatus && !/^ELIGIBLE$/i.test(prod.eligibilityStatus)) return 'OUT';
      if (!inv) return 'UNKNOWN';
      if (inv.status === 'OUT_OF_STOCK' || Number(inv.totalStock) <= 0) return 'OUT';
      if (inv.status === 'LOW' || (Number.isFinite(inv.daysLeft) && inv.daysLeft < cfg.lowStockDays)) return 'LOW';
      return 'OK';
    });
    if (states.every((s) => s === 'OUT')) return { state: 'OUT', asins };
    if (states.filter((s) => s === 'OUT' || s === 'LOW').length / states.length >= 0.5) return { state: 'LOW', asins };
    if (states.every((s) => s === 'UNKNOWN')) return { state: 'UNKNOWN', asins };
    return { state: 'OK', asins };
  };
  const stockForCampaign = (c) => {
    const gks = (ctx.adGroups || []).filter((g) => g.adType === c.adType && String(g.campaignId) === String(c.campaignId)).map((g) => `${g.adType}:${g.adGroupId}`);
    const all = gks.map(stockFor);
    if (!all.length || all.every((s) => s.state === 'UNKNOWN')) return 'UNKNOWN';
    if (all.every((s) => s.state === 'OUT')) return 'OUT';
    if (all.filter((s) => s.state === 'OUT' || s.state === 'LOW').length / all.length >= 0.5) return 'LOW';
    return 'OK';
  };

  // changes, negatives, suppression
  const changes = ctx.changes || [];
  const changesFor = (pred) => changes.filter(pred);
  const negatives = new Map(); // campaignKey|normalized → [{at, matchType, adGroupId}]
  for (const ng of ctx.negatives || []) {
    const k = `${ng.adType}:${ng.campaignId}|${M.normalizeQuery(ng.text)}`;
    if (!negatives.has(k)) negatives.set(k, []);
    negatives.get(k).push(ng);
  }
  const blocked = new Set((ctx.blockedTerms || []).map((b) => `${b.campaignId}|${b.adGroupId}|${String(b.searchTerm || '').toLowerCase().trim()}`));
  const applied = new Set((ctx.appliedTerms || []).map((b) => `${b.campaignId}|${b.adGroupId}|${String(b.searchTerm || '').toLowerCase().trim()}`));

  // account baselines per ad type (mature conversion, cost per order; all-day CPC)
  const baseline = {};
  for (const adType of ['SP', 'SB', 'SD']) {
    const cs = (ctx.campaigns || []).filter((c) => c.adType === adType);
    const mature = M.sumMetrics(...cs.map((c) => c.curMature));
    const all = M.sumMetrics(...cs.map((c) => c.cur));
    const rm = M.ratios(mature);
    const cvr = rm.cvr === null ? null : rm.cvr / 100;
    const cpo = mature.orders > 0 ? mature.spend / mature.orders : null;
    const minClicks = cvr && cvr > 0
      ? Math.min(cfg.minClicksNoOrderCap, Math.max(cfg.minClicksNoOrderFloor, Math.ceil(cfg.ordersExpectedForZeroOrders / cvr)))
      : 25;
    const minSpend = cpo ? Math.max(cfg.minSpendFloor, r2(cpo * 0.5)) : cfg.minSpendFloor * 2;
    baseline[adType] = { cvr: rm.cvr, acos: rm.acos, cpc: M.ratios(all).cpc, costPerOrder: r2(cpo), minClicks, minSpend, clicksAssumed: !(cvr > 0) };
  }

  // goal per campaign: campaign target → profile target → account average (labelled)
  const goalFor = (c) => {
    const cid = String(c.campaignId);
    const ct = Number(ctx.goals?.campaign?.[`${c.adType}:${cid}`]);
    if (ct > 0) return { acos: ct, source: 'CAMPAIGN_TARGET' };
    const pt = Number(ctx.goals?.profile?.[c.adType]);
    if (pt > 0) return { acos: pt, source: 'PROFILE_TARGET' };
    const avg = baseline[c.adType]?.acos;
    if (avg > 0) return { acos: avg, source: 'ACCOUNT_AVERAGE' };
    return { acos: null, source: 'NONE' };
  };

  // verified budget limits per campaign in the last `budgetEvidenceDays`
  const evidenceStart = (() => {
    const d = new Date(`${p.end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - (cfg.budgetEvidenceDays - 1));
    return d.toISOString().slice(0, 10);
  })();
  const budgetLimit = (c) => {
    const ev = ctx.budgetEvidence?.[`${c.adType}:${c.campaignId}`] || {};
    const days = [...new Set((ev.days || []).filter((d) => d >= evidenceStart && d <= p.today))].sort();
    const tib = Number.isFinite(Number(c.timeInBudget)) && c.timeInBudget !== null ? Number(c.timeInBudget) : null;
    const verified = days.length >= cfg.receiverMinOutOfBudgetDays || (tib !== null && tib > 0 && tib < cfg.starvationTimeInBudget);
    return { days, timeInBudget: tib, verified, sources: ev.sources || [] };
  };

  const bounds = (c) => {
    const ct = ctx.bidBounds?.campaign?.[`${c.adType}:${c.campaignId}`] || {};
    const minBid = Math.max(Number(ctx.bidBounds?.marketplaceMinBid) || 0.02, Number(ctx.bidBounds?.minBid) || 0);
    const maxCands = [Number(ct.maxBid), Number(ctx.bidBounds?.maxBid)].filter((v) => v > 0);
    return { minBid, maxBid: maxCands.length ? Math.min(...maxCands) : null };
  };

  const peaksCur = M.peaksIn(p.start, p.end);
  const peaksPrev = M.peaksIn(p.compStart, p.compEnd);
  const seasonalMismatch = peaksCur.join() !== peaksPrev.join();

  return { p, campaigns, adGroups, targets, targetsByAdGroup, exactIndex, asinsByAdGroup, adGroupsByAsin, titlesFor, stockFor, stockForCampaign, changesFor, negatives, blocked, applied, baseline, goalFor, budgetLimit, bounds, peaksCur, peaksPrev, seasonalMismatch };
}

// ── Location builders ("Where to make this change") ───────────────────────────
function campaignLoc(c) {
  return { adType: c.adType, adTypeLabel: AD_TYPE_LABEL[c.adType], campaignId: String(c.campaignId), campaignName: M.cleanText(c.name) };
}
function adGroupLoc(c, g) {
  return { ...campaignLoc(c), adGroupId: String(g?.adGroupId ?? ''), adGroupName: M.cleanText(g?.name) };
}
function targetLoc(c, g, t) {
  const base = adGroupLoc(c, g);
  if (t.kind === 'KEYWORD') return { ...base, entity: 'KEYWORD', targetId: t.targetId, keywordText: M.cleanText(t.text), matchType: t.matchType };
  if (t.kind === 'AUTO') return { ...base, entity: 'AUTO_TARGET', targetId: t.targetId, expression: M.cleanText(t.text) };
  return { ...base, entity: 'TARGET', targetId: t.targetId, targetType: t.kind, expression: M.cleanText(t.text) };
}
function metricsOf(m) {
  const r = M.ratios(m);
  return { impressions: m.impressions, clicks: m.clicks, spend: r2(m.spend), sales: r2(m.sales), orders: m.orders, ...r };
}

/**
 * A run of the rules. `record` keeps one outcome per evaluated case; `cand` creates a finding.
 */
function evaluate(ctx, cfg) {
  const X = prepare(ctx, cfg);
  const evaluations = [];
  const candidates = [];
  const record = (type, caseId, outcome, entityKey, reason = null) => {
    evaluations.push({ type, caseId, outcome, entityKey, reason });
  };
  const cand = (c) => {
    c.id = `${c.type}-${hash(c.fingerprintSource)}`;
    c.fingerprint = hash(`${c.type}|${c.action.kind}|${c.fingerprintSource}`);
    delete c.fingerprintSource;
    c.limitations = c.limitations || [];
    if (X.seasonalMismatch && !c.limitations.some((l) => l.key.includes('seasonal'))) c.limitations.push(T('One of the compared periods includes a seasonal peak ({{peaks}}); trends may be distorted.', { peaks: [...X.peaksCur, ...X.peaksPrev].join(', ') }));
    candidates.push(c);
    record(LETTER[c.type], c.caseId, c.outcome, c.entityKey);
    return c;
  };
  const p = X.p;
  const evidenceBase = (c, goal) => ({
    periods: { start: p.start, end: p.end, compStart: p.compStart, compEnd: p.compEnd, matureEnd: p.matureEnd[c.adType], compMatureEnd: p.compMatureEnd[c.adType] },
    goal,
  });
  const goalLimitation = (goal) => (goal.source === 'ACCOUNT_AVERAGE'
    ? [T('No target ACOS is set; the account average ACOS ({{acosPct}}) is used as the reference.', { acosPct: goal.acos })]
    : []);
  const isNewCampaign = (c) => c.startDate && M.daysBetween(String(c.startDate).slice(0, 10), p.end) < cfg.newCampaignDays;
  const recent = (date, days) => date && M.daysBetween(String(date).slice(0, 10), p.today) <= days;
  const ACTIVE = (c, g, t) => isEnabled(c?.status) && (!g || isEnabled(g.status)) && (!t || isEnabled(t.status));

  // ═════════════════════════════════ A. Wasted spend ═════════════════════════════════
  const zeroOrderTargets = new Set();
  for (const t of ctx.targets || []) {
    const c = X.campaigns.get(`${t.adType}:${t.campaignId}`);
    const g = X.adGroups.get(`${t.adType}:${t.adGroupId}`);
    const key = `${t.adType}:${t.targetId}`;
    if (!c) continue;
    const bl = X.baseline[t.adType];
    const full = t.cur || M.EMPTY;
    const mat = t.curMature || M.EMPTY;
    if (full.spend <= 0) continue; // no spend: nothing to waste
    if (!ACTIVE(c, g, t)) { record('A', 'A11', 'NO_ACTION', key, 'INACTIVE'); continue; }
    if (mat.orders > 0) {
      record('A', 'A4', 'NO_ACTION', key, 'HANDLED_BY_BID'); // targets with orders: bid rules (D)
      continue;
    }
    // orders in the recent, not yet settled days: never propose cutting it
    if (full.orders > 0) { record('A', 'A6', 'INSUFFICIENT_DATA', key, 'RECENT_ORDERS'); continue; }
    if (full.clicks < bl.minClicks || full.spend < bl.minSpend) { record('A', 'A5', 'INSUFFICIENT_DATA', key); continue; }
    if (mat.clicks < bl.minClicks || mat.spend < bl.minSpend) { record('A', 'A6', 'INSUFFICIENT_DATA', key, 'ATTRIBUTION_PENDING'); continue; }
    const goal = X.goalFor(c);
    const loc = targetLoc(c, g, t);
    const prev = t.prevMature || M.EMPTY;
    const prevR = M.ratios(prev);
    const base = {
      type: TYPES.A, entityKey: key, entityLevel: loc.entity, exposure: r2(mat.spend),
      items: [{ role: 'TARGET', location: loc, current: { bid: t.bid ?? null, status: t.status }, metrics: metricsOf(mat), comparison: metricsOf(prev) }],
      keyMetrics: [{ key: 'spend', value: r2(mat.spend), unit: 'money' }, { key: 'clicks', value: mat.clicks }, { key: 'orders', value: 0 }],
      evidence: { ...evidenceBase(c, goal), minClicks: bl.minClicks, minSpend: bl.minSpend, accountCvrPct: bl.cvr, clicksAssumed: bl.clicksAssumed },
      snapshot: [{ adType: t.adType, entity: 'TARGET', targetId: t.targetId, field: 'status', value: t.status }],
      fingerprintSource: `${key}|pause`,
      limitations: goalLimitation(goal),
    };
    if (prev.orders >= cfg.historicallyProductiveOrders && goal.acos && prevR.acos !== null && prevR.acos <= goal.acos) {
      cand({ ...base, caseId: 'A7', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM',
        action: { kind: 'INVESTIGATE_DETERIORATION' },
        title: T('Find out why this {{entityLabel}} stopped converting', { entityLabel: loc.entity }),
        basis: T('{{clicks}} clicks and {{spendMoney}} spend with 0 orders in mature days, after {{prevOrders}} orders at {{prevAcosPct}} ACOS in the previous period.', { clicks: mat.clicks, spendMoney: r2(mat.spend), prevOrders: prev.orders, prevAcosPct: prevR.acos }),
        nextStep: T('Check the product page, price, stock and competition for this keyword/target before pausing it.'),
        why: T('It converted before, so the drop is more likely a change in the listing or the market than an irrelevant target.'),
        improve: T('Fixing the cause can restore orders; pausing it now could lose a proven source of sales.'),
      });
      zeroOrderTargets.add(key);
      continue;
    }
    if (isNewCampaign(c)) {
      cand({ ...base, caseId: 'A10', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'LOW',
        action: { kind: 'CONFIRM_LAUNCH' },
        title: T('Confirm launch spending on this {{entityLabel}}, which has no orders yet', { entityLabel: loc.entity }),
        basis: T('{{clicks}} clicks and {{spendMoney}} spend with 0 orders in mature days; the campaign started on {{startDate}}.', { clicks: mat.clicks, spendMoney: r2(mat.spend), startDate: String(c.startDate).slice(0, 10) }),
        nextStep: T('If this spend is intentional launch spending, dismiss this card; otherwise review the bid or pause it.'),
        why: T('New campaigns often spend before they convert, so this may be expected.'),
        improve: T('Confirming the intent avoids cutting a launch too early or paying for clicks that will not convert.'),
      });
      zeroOrderTargets.add(key);
      continue;
    }
    cand({ ...base, caseId: 'A3', outcome: 'SUPPORTED', card: true,
      priority: mat.spend >= bl.minSpend * 3 ? 'HIGH' : 'MEDIUM',
      action: { kind: 'PAUSE_REVIEW' },
      title: T('Review pausing this {{entityLabel}}, which spent without orders', { entityLabel: loc.entity }),
      basis: T('{{clicks}} clicks and {{spendMoney}} spend with 0 orders in mature days ({{start}} – {{matureEnd}}); the account converts about {{accountCvrPct}} of clicks.', { clicks: mat.clicks, spendMoney: r2(mat.spend), start: p.start, matureEnd: p.matureEnd[t.adType], accountCvrPct: bl.cvr }),
      nextStep: T('Check the search terms behind it; pause it or lower its bid if they are not relevant.'),
      why: T('At the account conversion rate this many clicks would normally have produced orders.'),
      improve: T('Pausing stops this spend going forward (past spend is not recovered); it may also remove some impressions that help other targets.'),
    });
    zeroOrderTargets.add(key);
  }

  const sdHasData = (ctx.campaigns || []).some((c) => c.adType === 'SD');
  if (sdHasData) {
    record('A', 'A12', 'UNSUPPORTED', 'SD', 'NO_SEARCH_TERM_REPORT');
    record('E', 'E10', 'UNSUPPORTED', 'SD', 'NO_SEARCH_TERM_REPORT');
  }

  for (const st of ctx.searchTerms || []) {
    if (st.adType === 'SD') continue;
    const c = X.campaigns.get(`${st.adType}:${st.campaignId}`);
    if (!c) continue;
    const g = X.adGroups.get(`${st.adType}:${st.adGroupId}`);
    const src = X.targets.get(`${st.adType}:${st.sourceTargetId}`) || null;
    const q = String(st.query || '').toLowerCase().trim();
    const key = `${st.adType}:ST:${st.campaignId}:${st.adGroupId}:${q}`;
    const full = st.cur || M.EMPTY;
    const mat = st.curMature || M.EMPTY;
    const prev = st.prevMature || M.EMPTY;
    const bl = X.baseline[st.adType];
    const goal = X.goalFor(c);
    const gk = `${st.adType}:${st.adGroupId}`;
    const stLoc = {
      ...adGroupLoc(c, g), entity: 'SEARCH_TERM', query: M.cleanText(st.query),
      matchedTargetId: src?.targetId || st.sourceTargetId || null,
      matchedText: M.cleanText(src?.text || st.sourceText), matchedKind: src?.kind || null, matchedMatchType: src?.matchType || null,
    };
    const blockedKey = `${st.campaignId}|${st.adGroupId}|${q}`;

    // ── A: zero orders / high ACOS ──
    if (full.spend > 0 && mat.orders === 0) {
      const negs = X.negatives.get(`${st.adType}:${st.campaignId}|${M.normalizeQuery(q)}`);
      if (!ACTIVE(c, g, null)) record('A', 'A11', 'NO_ACTION', key, 'INACTIVE');
      else if (X.blocked.has(blockedKey)) record('A', 'A9', 'NO_ACTION', key, 'USER_SUPPRESSED');
      else if (negs?.length) {
        const negAt = negs.map((x) => String(x.at).slice(0, 10)).sort()[0];
        if (st.lastSpendDate && st.lastSpendDate > negAt) {
          cand({ type: TYPES.A, caseId: 'A8', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM', entityKey: key, entityLevel: 'SEARCH_TERM',
            action: { kind: 'CHECK_NEGATIVE_SCOPE' }, exposure: r2(full.spend),
            items: [{ role: 'SOURCE', location: stLoc, metrics: metricsOf(full) }],
            keyMetrics: [{ key: 'spend', value: r2(full.spend), unit: 'money' }, { key: 'clicks', value: full.clicks }],
            title: T('A negated search term is still spending'),
            basis: T('A negative ({{matchType}}) was added on {{date}} through AdvertiseIQ, but the term still had spend on {{lastDate}}.', { matchType: negs[0].matchType || 'EXACT', date: negAt, lastDate: st.lastSpendDate }),
            nextStep: T('Check that the negative covers this exact wording and the ad group or campaign where it is matching.'),
            why: T('A negative that does not match the query form or scope lets the spend continue.'),
            improve: T('Fixing the negative scope stops further spend on this term.'),
            evidence: { ...evidenceBase(c, goal), negative: { at: negAt, matchType: negs[0].matchType || null } },
            snapshot: [], fingerprintSource: `${key}|negscope`, limitations: [] });
        } else record('A', 'A8', 'NO_ACTION', key, 'ALREADY_NEGATED');
      } else if (full.orders > 0) record('A', 'A6', 'INSUFFICIENT_DATA', key, 'RECENT_ORDERS'); // converted in the recent days
      else if (full.clicks < bl.minClicks || full.spend < bl.minSpend) record('A', 'A5', 'INSUFFICIENT_DATA', key);
      else if (mat.clicks < bl.minClicks || mat.spend < bl.minSpend) record('A', 'A6', 'INSUFFICIENT_DATA', key, 'ATTRIBUTION_PENDING');
      else {
        const prevR = M.ratios(prev);
        const overlap = X.titlesFor(gk).length ? M.titleOverlap(q, X.titlesFor(gk)) : null;
        const base = {
          type: TYPES.A, entityKey: key, entityLevel: 'SEARCH_TERM', exposure: r2(mat.spend),
          items: [{ role: 'SOURCE', location: stLoc, metrics: metricsOf(mat), comparison: metricsOf(prev) }],
          keyMetrics: [{ key: 'spend', value: r2(mat.spend), unit: 'money' }, { key: 'clicks', value: mat.clicks }, { key: 'orders', value: 0 }],
          evidence: { ...evidenceBase(c, goal), minClicks: bl.minClicks, minSpend: bl.minSpend, accountCvrPct: bl.cvr, titleOverlapPct: overlap === null ? null : Math.round(overlap * 100), sourceTargetId: stLoc.matchedTargetId },
          snapshot: [], fingerprintSource: `${key}`,
          limitations: [...goalLimitation(goal), T('Negatives added directly in Amazon Ads are not visible here; check the existing negatives before adding one.')],
          related: src ? [`${st.adType}:${src.targetId}`] : [],
        };
        const basisZero = T('{{clicks}} clicks and {{spendMoney}} spend with 0 orders in mature days ({{start}} – {{matureEnd}}).', { clicks: mat.clicks, spendMoney: r2(mat.spend), start: p.start, matureEnd: p.matureEnd[st.adType] });
        if (prev.orders >= cfg.historicallyProductiveOrders && goal.acos && prevR.acos !== null && prevR.acos <= goal.acos) {
          cand({ ...base, caseId: 'A7', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM', action: { kind: 'INVESTIGATE_DETERIORATION' },
            title: T('A search term that used to convert has stopped converting'),
            basis: T('{{clicks}} clicks and {{spendMoney}} spend with 0 orders in mature days, after {{prevOrders}} orders at {{prevAcosPct}} ACOS in the previous period.', { clicks: mat.clicks, spendMoney: r2(mat.spend), prevOrders: prev.orders, prevAcosPct: prevR.acos }),
            nextStep: T('Do not add it as a negative yet: check price, stock, the product page and competing offers for this search.'),
            why: T('It converted before, so the drop is more likely a change in the listing or the market than an irrelevant search.'),
            improve: T('Fixing the cause can restore orders; negating it would block a proven search.'),
            fingerprintSource: `${key}|deterioration` });
        } else if (isNewCampaign(c)) {
          cand({ ...base, caseId: 'A10', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'LOW', action: { kind: 'CONFIRM_LAUNCH' },
            title: T('Confirm launch spending on a search term with no orders yet'), basis: basisZero,
            nextStep: T('If this spend is intentional launch spending, dismiss this card; otherwise review whether the search is relevant.'),
            why: T('New campaigns often spend before they convert, so this may be expected.'),
            improve: T('Confirming the intent avoids cutting a launch too early or paying for clicks that will not convert.'),
            fingerprintSource: `${key}|launch` });
        } else if (M.isAsinLike(q)) {
          if (st.adType === 'SP') {
            cand({ ...base, caseId: 'A13', outcome: 'SUPPORTED', card: true, priority: 'MEDIUM', action: { kind: 'ADD_NEGATIVE_PRODUCT_TARGET', asin: q.toUpperCase() },
              title: T('Exclude a product page that brought clicks but no orders'), basis: basisZero,
              nextStep: T('Add {{asin}} as a negative product target in this ad group.', { asin: q.toUpperCase() }),
              why: T('This is a product page (ASIN), not a keyword; shoppers there did not buy.'),
              improve: T('Stops future spend on that product page; it also removes any later sales from it.'),
              fingerprintSource: `${key}|negasin` });
          } else {
            cand({ ...base, caseId: 'A13', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'LOW', action: { kind: 'RELEVANCE_REVIEW' },
              title: T('Review a product page that brought clicks but no orders'), basis: basisZero,
              nextStep: T('Review whether to exclude this product page from the campaign in Amazon Ads.'),
              why: T('This is a product page (ASIN), not a keyword; shoppers there did not buy.'),
              improve: T('Excluding it would stop this spend going forward.'),
              fingerprintSource: `${key}|asinreview` });
          }
        } else if (overlap === 0) {
          cand({ ...base, caseId: 'A2', outcome: 'SUPPORTED', card: true, priority: mat.spend >= bl.minSpend * 3 ? 'HIGH' : 'MEDIUM',
            action: { kind: 'ADD_NEGATIVE_EXACT', keyword: M.cleanText(q), matchType: 'NEGATIVE_EXACT' },
            title: T('Add a negative exact keyword for an unrelated search term'), basis: basisZero,
            nextStep: T('Add "{{query}}" as a negative exact keyword in this ad group.', { query: M.cleanText(q) }),
            why: T('The search shares no words with the advertised products and did not convert.'),
            improve: T('Stops future spend on this exact search (past spend is not recovered). A negative exact only blocks this exact wording.'),
            fingerprintSource: `${key}|negexact` });
        } else {
          cand({ ...base, caseId: 'A1', outcome: 'NEEDS_INVESTIGATION', card: true, priority: mat.spend >= bl.minSpend * 3 ? 'MEDIUM' : 'LOW', action: { kind: 'RELEVANCE_REVIEW' },
            title: T('Check whether a search term with no orders is relevant'), basis: basisZero,
            nextStep: T('Review the search: if it does not describe your product, add it as a negative exact; if it does, check the bid on the matched keyword/target.'),
            why: overlap === null ? T('Product titles are not available, so relevance can\'t be judged from the data.') : T('The search shares words with the advertised products, so zero orders alone does not prove it is irrelevant.'),
            improve: T('Either stops spend on an irrelevant search or keeps a relevant one at a cost you choose.'),
            fingerprintSource: `${key}|relevance` });
        }
      }
    } else if (mat.orders > 0 && st.adType !== 'SD') {
      // A4: orders but persistently unacceptable ACOS (query → bid review on the matched entity)
      const r = M.ratios(mat);
      const pr = M.ratios(prev);
      if (goal.acos && mat.orders >= cfg.wasteHighAcosMinOrders && r.acos !== null && r.acos >= goal.acos * cfg.wasteHighAcosFactor && ACTIVE(c, g, null)) {
        if (prev.clicks < bl.minClicks || pr.acos === null) record('A', 'A4', 'INSUFFICIENT_DATA', key, 'PERSISTENCE_UNKNOWN');
        else if (pr.acos >= goal.acos * cfg.wasteHighAcosFactor) {
          cand({ type: TYPES.A, caseId: 'A4', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM', entityKey: key, entityLevel: 'SEARCH_TERM', exposure: r2(mat.spend - (mat.sales * goal.acos) / 100),
            action: { kind: 'BID_REVIEW' },
            items: [{ role: 'SOURCE', location: stLoc, metrics: metricsOf(mat), comparison: metricsOf(prev) }],
            keyMetrics: [{ key: 'acos', value: r.acos, unit: 'pct' }, { key: 'spend', value: r2(mat.spend), unit: 'money' }, { key: 'orders', value: mat.orders }],
            title: T('A converting search term costs far more than your ACOS goal'),
            basis: T('ACOS {{acosPct}} on {{orders}} orders, against a goal of {{goalPct}}; it was {{prevAcosPct}} in the previous period.', { acosPct: r.acos, orders: mat.orders, goalPct: goal.acos, prevAcosPct: pr.acos }),
            nextStep: src ? T('Review the bid on the matched {{matchedLabel}}; search terms have no bid of their own.', { matchedLabel: src.kind === 'KEYWORD' ? 'KEYWORD' : 'TARGET' }) : T('Review the bid on the keyword or target that matched this search; search terms have no bid of their own.'),
            why: T('It sells, but every sale costs much more than your goal, in both periods.'),
            improve: T('A lower bid on the matched keyword/target can bring the cost per sale toward your goal; it may also reduce sales from this search.'),
            evidence: { ...evidenceBase(c, goal), factor: cfg.wasteHighAcosFactor },
            snapshot: [], related: src ? [`${st.adType}:${src.targetId}`] : [], fingerprintSource: `${key}|highacos`, limitations: goalLimitation(goal) });
        } else record('A', 'A4', 'NO_ACTION', key, 'NOT_PERSISTENT');
      }
    }

    // ── E: winning keywords ──
    if (mat.orders > 0 || full.orders > 0) {
      const eKey = `${key}|E`;
      if (X.blocked.has(blockedKey) || X.applied.has(blockedKey)) { record('E', 'E11', 'NO_ACTION', eKey, 'SUPPRESSED_OR_APPLIED'); continue; }
      if (mat.orders < cfg.winnerMinOrders || mat.clicks < cfg.winnerMinClicks) { record('E', 'E6', 'INSUFFICIENT_DATA', eKey); continue; }
      const r = M.ratios(mat);
      if (!goal.acos || r.acos === null || r.acos > goal.acos) { record('E', 'E1', 'NO_ACTION', eKey, 'ABOVE_GOAL'); continue; }
      const norm = M.normalizeQuery(q);
      if (src && src.kind === 'KEYWORD' && src.matchType === 'EXACT' && M.normalizeQuery(src.text) === norm) { record('E', 'E9', 'NO_ACTION', eKey, 'SOURCE_IS_EXACT'); continue; }
      const covered = (X.exactIndex.get(`${st.adType}|${norm}`) || []).some((t) => isEnabled(t.status));
      if (covered) { record('E', 'E3', 'NO_ACTION', eKey, 'EXACT_EXISTS'); continue; }
      const asin = M.isAsinLike(q);
      const srcStock = X.stockFor(gk);
      const overlap = X.titlesFor(gk).length ? M.titleOverlap(q, X.titlesFor(gk)) : null;
      // destination
      let dest = null;
      const srcIsManualKeyword = src && (src.kind === 'KEYWORD' || src.kind === 'KEYWORD_GROUP') && String(c.targetingType || '').toUpperCase() !== 'AUTO';
      const wantKind = asin ? 'PRODUCT' : 'KEYWORD';
      if (!asin && srcIsManualKeyword && g && isEnabled(g.status) && isEnabled(c.status)) dest = { c, g };
      else {
        let best = null;
        for (const a of X.asinsByAdGroup.get(gk) || []) {
          for (const dk of X.adGroupsByAsin.get(a) || []) {
            if (!dk.startsWith(`${st.adType}:`)) continue;
            const dg = X.adGroups.get(dk);
            const dc = dg && X.campaigns.get(`${st.adType}:${dg.campaignId}`);
            if (!dg || !dc || !isEnabled(dg.status) || !isEnabled(dc.status)) continue;
            if (String(dc.targetingType || '').toUpperCase() === 'AUTO') continue;
            const hasKind = (X.targetsByAdGroup.get(dk) || []).some((t) => t.kind === wantKind);
            if (!hasKind) continue;
            const sales = (X.targetsByAdGroup.get(dk) || []).reduce((s, t) => s + (t.cur?.sales || 0), 0);
            if (!best || sales > best.sales) best = { c: dc, g: dg, sales };
          }
        }
        if (best) dest = best;
      }
      const startBid = (() => {
        const cpc = r.cpc;
        const breakEven = mat.clicks > 0 ? (mat.sales / mat.clicks) * (goal.acos / 100) : null;
        const b = Math.min(...[cpc, breakEven].filter((v) => v !== null && v > 0));
        const bnd = X.bounds(dest?.c || c);
        return Number.isFinite(b) ? { value: r2(Math.max(b, bnd.minBid)), cpc, breakEven: r2(breakEven) } : null;
      })();
      const eBase = {
        type: TYPES.E, entityKey: eKey, entityLevel: 'SEARCH_TERM', exposure: r2(mat.sales),
        items: [{ role: 'SOURCE', location: stLoc, metrics: metricsOf(mat), comparison: metricsOf(prev) }],
        keyMetrics: [{ key: 'orders', value: mat.orders }, { key: 'acos', value: r.acos, unit: 'pct' }, { key: 'sales', value: r2(mat.sales), unit: 'money' }],
        evidence: { ...evidenceBase(c, goal), normalized: norm, titleOverlapPct: overlap === null ? null : Math.round(overlap * 100), startBid, stock: srcStock.state },
        snapshot: [], fingerprintSource: `${st.adType}|${norm}|${dest ? dest.g.adGroupId : 'none'}`,
        limitations: [...goalLimitation(goal), T('Negatives added directly in Amazon Ads are not visible here; check the destination for conflicting negatives.'), T('{{orders}} orders in {{days}} days is promising, not proof; review after two weeks.', { orders: mat.orders, days: cfg.analysisDays })],
        variant: { normalized: norm, query: M.cleanText(q) },
      };
      const basisWin = T('{{orders}} orders from {{clicks}} clicks at {{acosPct}} ACOS (goal {{goalPct}}) in mature days.', { orders: mat.orders, clicks: mat.clicks, acosPct: r.acos, goalPct: goal.acos });
      if (srcStock.state === 'OUT' || srcStock.state === 'LOW') {
        cand({ ...eBase, caseId: 'E12', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'LOW', action: { kind: 'CHECK_STOCK' },
          title: T('A converting search term is held back by low stock'), basis: basisWin,
          nextStep: T('Restock the advertised product before adding this search as a keyword.'),
          why: T('More traffic would not turn into orders while the product is out of stock or running low.'),
          improve: T('Once stock is healthy, adding it as a keyword can capture more of this demand.'),
          fingerprintSource: `${eBase.fingerprintSource}|stock` });
        continue;
      }
      if (overlap === 0 && !asin) { // an ASIN has no words to compare with product titles
        cand({ ...eBase, caseId: 'E5', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'LOW', action: { kind: 'CHECK_RELEVANCE' },
          title: T('Check a converting search term that does not match your product titles'), basis: basisWin,
          nextStep: T('Confirm the search describes your product before targeting it directly.'),
          why: T('It converts, but shares no words with the advertised product titles, so the match may be accidental.'),
          improve: T('If relevant, targeting it directly can bring more of these orders.'),
          fingerprintSource: `${eBase.fingerprintSource}|relevance` });
        continue;
      }
      if (!dest) {
        cand({ ...eBase, caseId: asin ? 'E8' : 'E7', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM', action: { kind: 'CHOOSE_DESTINATION' },
          title: asin ? T('A converting product page has no product-targeting ad group to go to') : T('A converting search term has no manual keyword ad group to go to'), basis: basisWin,
          nextStep: asin ? T('Create or choose a manual product-targeting ad group that advertises the same product, then target {{asin}}.', { asin: q.toUpperCase() }) : T('Create or choose a manual keyword ad group that advertises the same product, then add "{{query}}" as an exact keyword.', { query: M.cleanText(q) }),
          why: T('No enabled manual ad group advertises the same product, so there is no clear place to add it.'),
          improve: T('Targeting it directly lets you set its own bid instead of relying on broad or automatic matching.'),
          fingerprintSource: `${eBase.fingerprintSource}|nodest` });
        continue;
      }
      const conflict = X.negatives.get(`${st.adType}:${dest.c.campaignId}|${norm}`);
      if (conflict?.length) {
        cand({ ...eBase, caseId: 'E4', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM', action: { kind: 'CHECK_NEGATIVE_CONFLICT' },
          items: [...eBase.items, { role: 'DESTINATION', location: adGroupLoc(dest.c, dest.g) }],
          title: T('A converting search term is blocked by a negative in the destination'), basis: basisWin,
          nextStep: T('Remove or narrow the negative recorded on {{date}} before adding this keyword.', { date: String(conflict[0].at).slice(0, 10) }),
          why: T('A negative in the destination campaign would block the new keyword.'),
          improve: T('Resolving the conflict lets the keyword serve.'),
          fingerprintSource: `${eBase.fingerprintSource}|negconflict` });
        continue;
      }
      const destLoc = adGroupLoc(dest.c, dest.g);
      cand({ ...eBase, caseId: asin ? 'E8' : 'E1', outcome: 'SUPPORTED', card: true, priority: mat.orders >= cfg.winnerMinOrders * 2 ? 'HIGH' : 'MEDIUM',
        action: asin ? { kind: 'ADD_PRODUCT_TARGET', asin: q.toUpperCase(), startBid: startBid?.value ?? null } : { kind: 'ADD_EXACT_KEYWORD', keyword: M.cleanText(q), matchType: 'EXACT', startBid: startBid?.value ?? null },
        items: [...eBase.items, { role: 'DESTINATION', location: { ...destLoc, entity: asin ? 'TARGET' : 'KEYWORD', ...(asin ? { targetType: 'PRODUCT', expression: `asin="${q.toUpperCase()}"` } : { keywordText: M.cleanText(q), matchType: 'EXACT' }) }, proposed: { bid: startBid?.value ?? null } }],
        title: asin ? T('Target a converting product page directly') : T('Add a converting search term as an exact keyword'), basis: basisWin,
        nextStep: asin
          ? T('Add {{asin}} as a product target in the destination ad group, starting at {{bidMoney}}.', { asin: q.toUpperCase(), bidMoney: startBid?.value })
          : T('Add "{{query}}" as an exact keyword in the destination ad group, starting at {{bidMoney}}.', { query: M.cleanText(q), bidMoney: startBid?.value }),
        why: T('It already converts below your ACOS goal through broader matching; its own bid gives you direct control.'),
        improve: T('More control over a proven search; it may take some traffic from the source keyword/target, so watch both for two weeks.'),
        evidence: { ...eBase.evidence, startBidBasis: startBid ? (startBid.breakEven !== null && startBid.breakEven < (startBid.cpc ?? Infinity) ? 'BREAK_EVEN_AT_GOAL' : 'OBSERVED_CPC') : null } });
    }
  }

  // ═════════════════════════════════ D. Bids ═════════════════════════════════
  const defaultBidGroups = new Map(); // adGroupKey → candidate (inherited bids grouped)
  // SP keywords/targets without their own bid use the ad group default bid: that one bid is decided once,
  // on the combined metrics of the enabled keywords/targets that use it (never a raise and a cut together).
  const inheritors = new Map();
  const bidTargets = [];
  for (const t of ctx.targets || []) {
    const g = X.adGroups.get(`${t.adType}:${t.adGroupId}`);
    if (t.adType === 'SP' && !(Number(t.bid) > 0) && Number(g?.defaultBid) > 0) {
      record('D', 'D9', 'NO_ACTION', `${t.adType}:${t.targetId}`, 'EVALUATED_AT_AD_GROUP');
      if (!isEnabled(t.status)) continue;
      const gk = `${t.adType}:${t.adGroupId}`;
      if (!inheritors.has(gk)) inheritors.set(gk, []);
      inheritors.get(gk).push(t);
    } else bidTargets.push(t);
  }
  for (const [, members] of inheritors) {
    const f = members[0];
    bidTargets.push({
      adType: f.adType, campaignId: f.campaignId, adGroupId: f.adGroupId, targetId: `AG-${f.adGroupId}`, text: null, kind: 'OTHER',
      status: 'ENABLED', bid: null, synthetic: true, members,
      cur: M.sumMetrics(...members.map((x) => x.cur)), curMature: M.sumMetrics(...members.map((x) => x.curMature)),
      prev: M.sumMetrics(...members.map((x) => x.prev)), prevMature: M.sumMetrics(...members.map((x) => x.prevMature)),
    });
  }
  for (const t of bidTargets) {
    const c = X.campaigns.get(`${t.adType}:${t.campaignId}`);
    const g = X.adGroups.get(`${t.adType}:${t.adGroupId}`);
    if (!c) continue;
    const key = `${t.adType}:${t.targetId}`;
    const full = t.cur || M.EMPTY;
    if (full.spend <= 0 && full.impressions <= 0) continue;
    if (!ACTIVE(c, g, t)) { record('D', 'D12', 'NO_ACTION', key, 'INACTIVE'); continue; }
    let bid = Number(t.bid) > 0 ? Number(t.bid) : null;
    let bidSource = 'TARGET_BID';
    if (bid === null) {
      if (t.adType === 'SP' && Number(g?.defaultBid) > 0) { bid = Number(g.defaultBid); bidSource = 'AD_GROUP_DEFAULT_BID'; }
      else { record('D', 'D10', 'UNSUPPORTED', key, 'NO_BID_FIELD'); continue; }
    }
    if (full.impressions < cfg.bidMinImpressions || full.clicks < cfg.bidMinClicks) { record('D', 'D5', 'INSUFFICIENT_DATA', key); continue; }
    const mat = t.curMature || M.EMPTY;
    if (mat.orders === 0) { record('D', 'D14', 'NO_ACTION', key, 'HANDLED_BY_WASTE'); continue; }
    if (mat.orders < cfg.bidMinOrders) { record('D', 'D6', 'INSUFFICIENT_DATA', key); continue; }
    const goal = X.goalFor(c);
    if (!goal.acos) { record('D', 'D1', 'INSUFFICIENT_DATA', key, 'NO_GOAL'); continue; }
    const bidChanges = X.changesFor((ch) => ch.kind === 'BID' && ch.adType === t.adType && (
      (bidSource === 'TARGET_BID' && String(ch.targetId || '').replace(/^[TK]-/, '') === String(t.targetId).replace(/^[TK]-/, ''))
      || (bidSource === 'AD_GROUP_DEFAULT_BID' && ch.entity === 'AD_GROUP' && String(ch.adGroupId) === String(t.adGroupId))));
    const lastBidChange = bidChanges.map((ch) => String(ch.at).slice(0, 10)).sort().pop();
    if (lastBidChange && recent(lastBidChange, cfg.recentBidChangeDays)) { record('D', 'D7', 'NEEDS_INVESTIGATION', key, `RECENT_BID_CHANGE:${lastBidChange}`); continue; }
    const r = M.ratios(mat);
    const rAll = M.ratios(full);
    const prev = t.prevMature || M.EMPTY;
    const pr = M.ratios(prev);
    const bnd = X.bounds(c);
    const placement = ctx.placements?.[`${c.adType}:${c.campaignId}`] || null;
    const loc = bidSource === 'TARGET_BID' ? targetLoc(c, g, t) : { ...adGroupLoc(c, g), entity: 'AD_GROUP_DEFAULT_BID' };
    const limitations = [...goalLimitation(goal)];
    if (placement?.biddingStrategy && /up and down/i.test(placement.biddingStrategy)) limitations.push(T('The campaign uses "Dynamic bids - up and down": Amazon may raise the bid by up to 100% on top-of-search, so the actual CPC can exceed the bid.'));
    if (c.adType === 'SB' && c.bidOptimization) limitations.push(T('Automatic bid optimization is on for this Sponsored Brands campaign; Amazon may adjust bids.'));
    const make = (dir, proposed, caseId, extra) => {
      const change = r2(proposed - bid);
      const pct = M.round(((proposed - bid) / bid) * 100, 1);
      const inherited = bidSource === 'AD_GROUP_DEFAULT_BID' ? (t.members || []) : [];
      const item = {
        role: 'TARGET', location: loc,
        current: { bid, bidSource, status: t.status },
        proposed: { bid: r2(proposed) },
        change: { amount: change, pct },
        metrics: metricsOf(mat), comparison: metricsOf(prev),
        ...(bidSource === 'AD_GROUP_DEFAULT_BID' ? { inheritedBy: inherited.slice(0, cfg.maxEntitiesPerFinding).map((o) => ({ ...targetLoc(c, g, o) })), inheritedCount: inherited.length } : {}),
      };
      return {
        type: TYPES.D, caseId, outcome: 'SUPPORTED', card: true, entityKey: bidSource === 'AD_GROUP_DEFAULT_BID' ? `${t.adType}:AG:${t.adGroupId}` : key,
        entityLevel: bidSource === 'AD_GROUP_DEFAULT_BID' ? 'AD_GROUP' : loc.entity,
        action: { kind: dir < 0 ? 'DECREASE_BID' : 'INCREASE_BID', bidSource, current: bid, proposed: r2(proposed), amount: change, pct },
        items: [item],
        keyMetrics: [{ key: 'acos', value: r.acos, unit: 'pct' }, { key: 'cpc', value: rAll.cpc, unit: 'money' }, { key: 'orders', value: mat.orders }, { key: 'bid', value: bid, unit: 'money' }],
        evidence: { ...evidenceBase(c, goal), bidSource, bounds: bnd, biddingStrategy: placement?.biddingStrategy || null, placementModifiers: placement?.modifiers || null, lastBidChange: lastBidChange || null },
        snapshot: bidSource === 'TARGET_BID'
          ? [{ adType: t.adType, entity: 'TARGET', targetId: t.targetId, field: 'bid', value: bid }]
          : [{ adType: t.adType, entity: 'AD_GROUP', adGroupId: String(t.adGroupId), field: 'defaultBid', value: bid }],
        reviewAfter: (() => { const d = new Date(`${p.today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 14); return d.toISOString().slice(0, 10); })(),
        limitations,
        fingerprintSource: bidSource === 'AD_GROUP_DEFAULT_BID' ? `${t.adType}:AG:${t.adGroupId}|${dir}` : `${key}|${dir}`,
        exposure: r2(mat.spend),
        ...extra,
      };
    };
    let candidate = null;
    if (r.acos !== null && r.acos >= goal.acos * cfg.bidDownAcosFactor) {
      if (prev.orders >= cfg.bidMinOrders && pr.acos !== null && pr.acos <= goal.acos) { record('D', 'D1', 'NO_ACTION', key, 'NOT_SUSTAINED'); continue; }
      const factor = Math.min(1 - cfg.bidMinDecreasePct / 100, Math.max(1 - cfg.bidMaxDecreasePct / 100, goal.acos / r.acos));
      const proposed = Math.max(bnd.minBid, bid * factor);
      if (r2(proposed) >= bid) { record('D', 'D13', 'NO_ACTION', key, 'AT_MIN_BID'); continue; }
      candidate = make(-1, proposed, 'D1', {
        priority: mat.spend >= X.baseline[t.adType].minSpend * 4 ? 'HIGH' : 'MEDIUM',
        title: bidSource === 'AD_GROUP_DEFAULT_BID' ? T('Lower an ad group default bid that is running above your ACOS goal') : T('Lower a bid that is running above your ACOS goal'),
        basis: T('ACOS {{acosPct}} on {{orders}} orders against a goal of {{goalPct}} (mature days); previous period {{prevAcosPct}}.', { acosPct: r.acos, orders: mat.orders, goalPct: goal.acos, prevAcosPct: pr.acos }),
        nextStep: T('Change the bid from {{currentMoney}} to {{proposedMoney}} ({{changePct}}).', { currentMoney: bid, proposedMoney: r2(proposed), changePct: M.round(((proposed - bid) / bid) * 100, 1) }),
        why: T('Each sale costs more than your goal; a lower bid usually lowers the cost per click and the cost per sale.'),
        improve: T('The cost per sale should move toward your goal. Trade-off: fewer impressions and possibly fewer orders; this is a bounded test, not a guaranteed optimum.'),
      });
    } else if (r.acos !== null && r.acos <= goal.acos * cfg.bidUpAcosFactor) {
      const limited = X.budgetLimit(c);
      const stockState = X.stockFor(`${t.adType}:${t.adGroupId}`).state;
      const binding = rAll.cpc !== null && rAll.cpc >= bid * cfg.bidBindingCpcShare;
      const budgetLimited = limited.days.length >= cfg.receiverMinOutOfBudgetDays || (limited.timeInBudget !== null && limited.timeInBudget > 0 && limited.timeInBudget < cfg.starvationTimeInBudget);
      if (binding && !budgetLimited && stockState !== 'OUT' && stockState !== 'LOW') {
        let proposed = bid * (1 + cfg.bidIncreasePct / 100);
        proposed = Math.min(proposed, bid * (1 + cfg.bidMaxIncreasePct / 100));
        if (bnd.maxBid) proposed = Math.min(proposed, bnd.maxBid);
        if (r2(proposed) <= bid) { record('D', 'D13', 'NO_ACTION', key, 'AT_MAX_BID'); continue; }
        candidate = make(1, proposed, 'D2', {
          priority: 'MEDIUM',
          title: bidSource === 'AD_GROUP_DEFAULT_BID' ? T('Test a higher ad group default bid on efficient targets') : T('Test a higher bid on an efficient keyword/target'),
          basis: T('ACOS {{acosPct}} on {{orders}} orders, well under the goal of {{goalPct}}; the average CPC ({{cpcMoney}}) is at {{cpcSharePct}} of the bid, so the bid is limiting traffic.', { acosPct: r.acos, orders: mat.orders, goalPct: goal.acos, cpcMoney: rAll.cpc, cpcSharePct: M.round((rAll.cpc / bid) * 100, 0) }),
          nextStep: T('Change the bid from {{currentMoney}} to {{proposedMoney}} ({{changePct}}).', { currentMoney: bid, proposedMoney: r2(proposed), changePct: M.round(((proposed - bid) / bid) * 100, 1) }),
          why: T('It converts well under your goal, the bid is what limits how often it wins, and the campaign has budget left.'),
          improve: T('May win more impressions and orders. Trade-off: higher CPC and ACOS on the extra traffic; this is a bounded test, not a guaranteed optimum.'),
        });
      } else if (rAll.cpc !== null && X.baseline[t.adType].cpc && rAll.cpc >= X.baseline[t.adType].cpc * cfg.highCpcFactor) { record('D', 'D4', 'NO_ACTION', key, 'HIGH_CPC_JUSTIFIED'); continue; }
      else { record('D', 'D3', 'NO_ACTION', key, binding ? (budgetLimited ? 'BUDGET_LIMITED' : 'STOCK') : 'LOW_ACOS_ALONE'); continue; }
    } else { record('D', 'D1', 'NO_ACTION', key, 'WITHIN_GOAL'); continue; }

    if (candidate.items[0].current.bidSource === 'AD_GROUP_DEFAULT_BID') {
      const gk = `${t.adType}:${t.adGroupId}:${candidate.action.kind}`;
      if (defaultBidGroups.has(gk)) { record('D', 'D9', candidate.outcome, key, 'GROUPED_DEFAULT_BID'); continue; }
      candidate.caseId = 'D9';
      defaultBidGroups.set(gk, candidate);
    }
    cand(candidate);
  }

  // ═════════════════════════════════ B. Underperforming campaigns ═════════════════════════════════
  for (const c of ctx.campaigns || []) {
    const key = `${c.adType}:${c.campaignId}`;
    if (!isEnabled(c.status)) { if ((c.cur?.spend || 0) > 0) record('B', 'B11', 'NO_ACTION', key, 'INACTIVE'); continue; }
    const cur = c.cur || M.EMPTY;
    const prev = c.prev || M.EMPTY;
    if (prev.clicks < cfg.minPriorClicks || prev.spend < cfg.minPriorSpend || (c.startDate && String(c.startDate).slice(0, 10) > p.compStart)) { record('B', 'B8', 'INSUFFICIENT_DATA', key); continue; }
    if ((c.curDays ?? cfg.analysisDays) < cfg.analysisDays * cfg.minDayCoverage || (c.prevDays ?? cfg.analysisDays) < cfg.analysisDays * cfg.minDayCoverage) { record('B', 'B12', 'INSUFFICIENT_DATA', key, 'INCOMPLETE_PERIOD'); continue; }
    const curM = c.curMature || M.EMPTY;
    const prevM = c.prevMature || M.EMPTY;
    const rc = M.ratios(cur); const rp = M.ratios(prev);
    const rcm = M.ratios(curM); const rpm = M.ratios(prevM);
    const goal = X.goalFor(c);
    const flags = [];
    const d = {
      cpc: M.pctChange(rc.cpc, rp.cpc), clicks: M.pctChange(cur.clicks, prev.clicks), ctr: M.pctChange(rc.ctr, rp.ctr),
      cvr: M.pctChange(rcm.cvr, rpm.cvr), impressions: M.pctChange(cur.impressions, prev.impressions), acos: M.pctChange(rcm.acos, rpm.acos), roas: M.pctChange(rcm.roas, rpm.roas),
    };
    if (d.cpc !== null && d.cpc >= cfg.cpcRisePct && (d.clicks === null || d.clicks <= cfg.clicksGrowthMaxPct)) flags.push({ code: 'CPC_UP', caseId: 'B1', pct: d.cpc, from: rp.cpc, to: rc.cpc, unit: 'money' });
    if (d.ctr !== null && d.ctr <= cfg.ctrDropPct && cur.impressions >= cfg.ctrMinImpressions && prev.impressions >= cfg.ctrMinImpressions) flags.push({ code: 'CTR_DOWN', caseId: 'B2', pct: d.ctr, from: rp.ctr, to: rc.ctr, unit: 'pct' });
    if (d.cvr !== null && d.cvr <= cfg.cvrDropPct && curM.clicks >= cfg.cvrMinClicks && prevM.clicks >= cfg.cvrMinClicks) flags.push({ code: 'CVR_DOWN', caseId: 'B3', pct: d.cvr, from: rpm.cvr, to: rcm.cvr, unit: 'pct' });
    if (d.impressions !== null && d.impressions <= cfg.impressionsDropPct) flags.push({ code: 'DELIVERY_DOWN', caseId: 'B4', pct: d.impressions, from: prev.impressions, to: cur.impressions, unit: 'count' });
    if (d.acos !== null && d.acos >= cfg.acosRisePct && goal.acos && rcm.acos > goal.acos) flags.push({ code: 'ACOS_UP', caseId: 'B5', pct: d.acos, from: rpm.acos, to: rcm.acos, unit: 'pct' });
    if (!flags.length) { record('B', 'B10', 'NO_ACTION', key); continue; }

    // contributors (B6): keywords/targets and products by excess spend vs the earlier efficiency
    const refAcos = rpm.acos !== null ? rpm.acos / 100 : (goal.acos ? goal.acos / 100 : null);
    const excess = (m) => (refAcos === null ? m.spend : m.spend - m.sales * refAcos);
    const contribTargets = (ctx.targets || [])
      .filter((t) => t.adType === c.adType && String(t.campaignId) === String(c.campaignId))
      .map((t) => ({ t, ex: excess(t.curMature || M.EMPTY) - excess(t.prevMature || M.EMPTY) }))
      .filter((x) => x.ex > 0).sort((a, b) => b.ex - a.ex).slice(0, cfg.maxContributors)
      .map(({ t, ex }) => ({ role: 'CONTRIBUTOR', location: targetLoc(c, X.adGroups.get(`${t.adType}:${t.adGroupId}`), t), metrics: metricsOf(t.curMature || M.EMPTY), comparison: metricsOf(t.prevMature || M.EMPTY), excessSpend: r2(ex) }));
    const contribProducts = (ctx.productAds || [])
      .filter((pa) => pa.adType === c.adType && String(pa.campaignId) === String(c.campaignId))
      .map((pa) => ({ pa, ex: excess(pa.curMature || M.EMPTY) - excess(pa.prevMature || M.EMPTY) }))
      .filter((x) => x.ex > 0).sort((a, b) => b.ex - a.ex).slice(0, cfg.maxContributors)
      .map(({ pa, ex }) => ({ role: 'CONTRIBUTOR', location: { ...adGroupLoc(c, X.adGroups.get(`${pa.adType}:${pa.adGroupId}`)), entity: 'PRODUCT_AD', asin: pa.asin, sku: M.cleanText(pa.sku, 60) }, metrics: metricsOf(pa.curMature || M.EMPTY), comparison: metricsOf(pa.prevMature || M.EMPTY), excessSpend: r2(ex) }));

    // B7: recorded changes (observed, not causes)
    const lookStart = (() => { const x = new Date(`${p.start}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - cfg.changeLookbackDays); return x.toISOString().slice(0, 10); })();
    const observed = X.changesFor((ch) => ch.adType === c.adType && String(ch.campaignId) === String(c.campaignId) && String(ch.at).slice(0, 10) >= lookStart)
      .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 6)
      .map((ch) => ({ date: String(ch.at).slice(0, 10), kind: ch.kind, changeType: M.cleanText(ch.changeType, 60), oldValue: M.cleanText(ch.oldValue, 40), newValue: M.cleanText(ch.newValue, 40), source: M.cleanText(ch.source, 40) }));

    const limited = X.budgetLimit(c);
    const delivery = flags.some((f) => f.code === 'DELIVERY_DOWN');
    const limitations = [...goalLimitation(goal), T('Recorded changes and contributors are shown as observations; they do not prove the cause.')];
    let confidence = flags.length >= 2 ? 'MEDIUM' : 'LOW';
    if (X.seasonalMismatch) confidence = 'LOW';
    const onlyAcos = flags.every((f) => f.code === 'ACOS_UP');
    if (c.adType !== 'SP' && onlyAcos) { confidence = 'LOW'; limitations.push(T('Sponsored Brands/Display campaigns are often run for awareness; no campaign goal is recorded, so judge ACOS against its purpose.')); }
    let nextStep;
    if (delivery && limited.verified) nextStep = T('Delivery fell while the campaign ran out of budget on {{days}} days: see the budget finding for this campaign.', { days: limited.days.length });
    else if (delivery) nextStep = T('Delivery fell without a recorded budget limit: check bids, the status of ad groups and targets, and product eligibility before changing the budget.');
    else if (flags.some((f) => f.code === 'CVR_DOWN')) nextStep = T('Conversion fell: check price, stock, reviews and the product page of the advertised products, starting with the largest contributors listed in Details.');
    else if (flags.some((f) => f.code === 'CPC_UP')) nextStep = T('CPC rose without more clicks: review the bids on the largest contributors and any recent bid or placement changes.');
    else nextStep = T('Review the largest contributors listed in Details; their bid and search-term findings are linked where they exist.');
    const headline = flags.slice().sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))[0];
    cand({
      type: TYPES.B, caseId: headline.caseId, outcome: 'NEEDS_INVESTIGATION', card: true, entityKey: key, entityLevel: 'CAMPAIGN',
      priority: (flags.some((f) => f.code === 'ACOS_UP') || delivery) && cur.spend >= cfg.minPriorSpend * 3 ? 'HIGH' : 'MEDIUM',
      action: { kind: 'INVESTIGATE_CAMPAIGN', flags: flags.map((f) => f.code) },
      items: [{ role: 'CAMPAIGN', location: campaignLoc(c), current: { budget: c.budget ?? null, status: c.status }, metrics: { ...metricsOf(cur), matureAcos: rcm.acos, matureCvr: rcm.cvr }, comparison: { ...metricsOf(prev), matureAcos: rpm.acos, matureCvr: rpm.cvr } }, ...contribTargets, ...contribProducts],
      keyMetrics: flags.slice(0, 3).map((f) => ({ key: f.code, value: f.to, from: f.from, changePct: f.pct, unit: f.unit })),
      title: T('Campaign performance worsened: {{flags}}', { flags: flags.map((f) => f.code) }),
      basis: T('Compared {{start}} – {{end}} with {{compStart}} – {{compEnd}} (same weekdays); conversion and ACOS use mature days only.', { start: p.start, end: p.end, compStart: p.compStart, compEnd: p.compEnd }),
      nextStep,
      why: T('The campaign is getting less for its spend than in the previous period.'),
      improve: T('Finding the cause can restore the earlier efficiency; the observed changes below are where to start.'),
      evidence: { ...evidenceBase(c, goal), flags, deltas: d, observedChanges: observed, budgetLimit: limited, peaks: { current: X.peaksCur, previous: X.peaksPrev } },
      limitations, confidence,
      snapshot: [{ adType: c.adType, entity: 'CAMPAIGN', campaignId: String(c.campaignId), field: 'status', value: c.status }],
      related: [...contribTargets.map((x) => `${c.adType}:${x.location.targetId}`), ...(delivery && limited.verified ? [`BUDGET:${key}`] : [])],
      fingerprintSource: `${key}|${flags.map((f) => f.code).sort().join(',')}`,
      exposure: r2(cur.spend),
    });
  }

  // ═════════════════════════════════ C. Budget reallocation ═════════════════════════════════
  const accountOob = (ctx.accountOutOfBudget || []).filter((a) => String(a.date) >= p.compStart);
  const receivers = [];
  const donors = [];
  const staleDate = (() => { const x = new Date(`${p.today}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - cfg.staleValueDays); return x.toISOString().slice(0, 10); })();
  for (const c of ctx.campaigns || []) {
    const key = `${c.adType}:${c.campaignId}`;
    if (!isEnabled(c.status)) continue;
    const mat = c.curMature || M.EMPTY;
    const r = M.ratios(mat);
    const goal = X.goalFor(c);
    const budgetKnown = Number(c.budget) > 0 && c.latestRowDate && c.latestRowDate >= staleDate;
    const daily = !c.budgetType || /daily/i.test(String(c.budgetType));
    const limited = X.budgetLimit(c);
    const recentBudget = X.changesFor((ch) => ch.kind === 'BUDGET' && ch.adType === c.adType && String(ch.campaignId) === String(c.campaignId)).map((ch) => String(ch.at).slice(0, 10)).sort().pop();
    const avgSpend = (c.cur?.spend || 0) / Math.max(1, c.curDays || cfg.analysisDays);
    const efficient = goal.acos && r.acos !== null && r.acos <= goal.acos && mat.orders >= cfg.receiverMinOrders;
    if (efficient) {
      if (!budgetKnown) { record('C', 'C9', 'INSUFFICIENT_DATA', key, 'STALE_BUDGET'); continue; }
      if (!daily) { record('C', 'C6', 'UNSUPPORTED', key, 'NON_DAILY_BUDGET'); continue; }
      if (!limited.verified) {
        record('C', avgSpend >= Number(c.budget) * 0.9 ? 'C12' : 'C5', avgSpend >= Number(c.budget) * 0.9 ? 'INSUFFICIENT_DATA' : 'NO_ACTION', key, avgSpend >= Number(c.budget) * 0.9 ? 'NO_VERIFIED_EXHAUSTION' : 'NOT_LIMITED');
        continue;
      }
      if ((ctx.portfolioCapped || []).includes(key)) { record('C', 'C11', 'NO_ACTION', key, 'PORTFOLIO_CAP'); continue; }
      const stockState = X.stockForCampaign(c);
      if (stockState === 'OUT' || stockState === 'LOW') { record('C', 'C7', 'NO_ACTION', key, `STOCK_${stockState}`); continue; }
      if (recentBudget && recent(recentBudget, cfg.recentBudgetChangeDays)) { record('C', 'C8', 'NEEDS_INVESTIGATION', key, `RECENT_BUDGET_CHANGE:${recentBudget}`); continue; }
      receivers.push({ c, goal, r, mat, limited, avgSpend });
      continue;
    }
    const bl = X.baseline[c.adType];
    const inefficient = (goal.acos && r.acos !== null && r.acos >= goal.acos * cfg.donorAcosFactor && mat.spend >= bl.minSpend)
      || (mat.orders === 0 && mat.clicks >= bl.minClicks && mat.spend >= bl.minSpend);
    if (inefficient && budgetKnown && daily && !(recentBudget && recent(recentBudget, cfg.recentBudgetChangeDays))) donors.push({ c, goal, r, mat, avgSpend });
  }

  if (accountOob.length && (receivers.length || donors.length)) {
    const last = accountOob.map((a) => a.date).sort().pop();
    cand({ type: TYPES.C, caseId: 'C10', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'HIGH', entityKey: 'ACCOUNT_BUDGET', entityLevel: 'ACCOUNT',
      action: { kind: 'ACCOUNT_BUDGET_LIMIT' }, exposure: 0,
      items: [], keyMetrics: [{ key: 'accountLimitDays', value: accountOob.length }],
      title: T('Budget transfers are on hold: the account reached its spending limit'),
      basis: T('Amazon reported the account out of budget on {{days}} day(s), most recently {{date}}.', { days: accountOob.length, date: last }),
      nextStep: T('Review the account spending limit or payment method in Amazon Ads; moving budget between campaigns will not help while the account limit is reached.'),
      why: T('When the account limit is reached, every campaign stops regardless of its own budget.'),
      improve: T('Restoring account-level delivery resumes all campaigns.'),
      evidence: { periods: { start: p.start, end: p.end }, accountOutOfBudget: accountOob.slice(0, 10) },
      snapshot: [], fingerprintSource: `account|${last}`, limitations: [] });
    for (const rc of receivers) record('C', 'C10', 'NEEDS_INVESTIGATION', `${rc.c.adType}:${rc.c.campaignId}`, 'ACCOUNT_LIMIT');
  } else {
    receivers.sort((a, b) => b.limited.days.length - a.limited.days.length || b.mat.orders - a.mat.orders);
    donors.sort((a, b) => (b.mat.spend - (b.mat.sales * (b.goal.acos || 0)) / 100) - (a.mat.spend - (a.mat.sales * (a.goal.acos || 0)) / 100));
    const usedDonors = new Set();
    const bb = ctx.bidBounds?.budget || {};
    for (const rc of receivers) {
      const key = `${rc.c.adType}:${rc.c.campaignId}`;
      const donor = donors.find((d) => d.c.adType === rc.c.adType && !usedDonors.has(`${d.c.adType}:${d.c.campaignId}`));
      const receiverItem = { role: 'RECEIVER', location: campaignLoc(rc.c), current: { budget: Number(rc.c.budget), status: rc.c.status }, metrics: metricsOf(rc.mat), budgetLimit: rc.limited };
      if (!donor) {
        const otherType = donors.some((d) => d.c.adType !== rc.c.adType);
        cand({ type: TYPES.C, caseId: 'C4', outcome: 'NEEDS_INVESTIGATION', card: true, priority: 'MEDIUM', entityKey: `BUDGET:${key}`, entityLevel: 'CAMPAIGN',
          action: { kind: 'REVIEW_BUDGET_LIMIT' }, exposure: r2(rc.mat.sales),
          items: [receiverItem],
          keyMetrics: [{ key: 'acos', value: rc.r.acos, unit: 'pct' }, { key: 'orders', value: rc.mat.orders }, { key: 'outOfBudgetDays', value: rc.limited.days.length }, { key: 'budget', value: Number(rc.c.budget), unit: 'money' }],
          title: T('An efficient campaign keeps running out of budget'),
          basis: rc.limited.days.length >= cfg.receiverMinOutOfBudgetDays
            ? T('Out of budget on {{days}} of the last {{window}} days (verified), at {{acosPct}} ACOS on {{orders}} orders (goal {{goalPct}}).', { days: rc.limited.days.length, window: cfg.budgetEvidenceDays, acosPct: rc.r.acos, orders: rc.mat.orders, goalPct: rc.goal.acos })
            : T('Amazon reports it was in budget only {{tibPct}} of the time, at {{acosPct}} ACOS on {{orders}} orders (goal {{goalPct}}).', { tibPct: rc.limited.timeInBudget, acosPct: rc.r.acos, orders: rc.mat.orders, goalPct: rc.goal.acos }),
          nextStep: T('No inefficient campaign of the same ad type can give budget; decide whether to raise this campaign\'s daily budget.'),
          why: T('It converts within your goal but stops showing when the budget runs out.'),
          improve: T('More budget may add orders at a similar cost, but extra spend is not guaranteed to convert at the same ACOS.'),
          evidence: { ...evidenceBase(rc.c, rc.goal), budgetLimit: rc.limited },
          limitations: [...goalLimitation(rc.goal), ...(otherType ? [T('Campaigns of other ad types could give budget, but they may serve different goals, so they are not paired automatically.')] : [])],
          snapshot: [{ adType: rc.c.adType, entity: 'CAMPAIGN', campaignId: String(rc.c.campaignId), field: 'budget', value: Number(rc.c.budget) }],
          fingerprintSource: `BUDGET:${key}|nodonor` });
        continue;
      }
      const recvBudget = Number(rc.c.budget);
      const donorBudget = Number(donor.c.budget);
      let amount = Math.min(recvBudget * (cfg.receiverMaxIncreasePct / 100), donorBudget * (cfg.donorMaxCutPct / 100));
      const minBudget = Math.max(1, Number(bb.minBudget) || 0);
      amount = Math.min(amount, donorBudget - minBudget);
      if (Number(bb.maxBudget) > 0) amount = Math.min(amount, Number(bb.maxBudget) - recvBudget);
      amount = Math.floor(amount * 100) / 100;
      if (!(amount >= 1)) { record('C', 'C13', 'NO_ACTION', key, 'TRANSFER_TOO_SMALL'); continue; }
      usedDonors.add(`${donor.c.adType}:${donor.c.campaignId}`);
      const underspends = donor.avgSpend < donorBudget * cfg.underspendShare;
      cand({ type: TYPES.C, caseId: underspends ? 'C3' : 'C1', outcome: 'SUPPORTED', card: true, priority: 'HIGH', entityKey: `BUDGET:${key}`, entityLevel: 'BUDGET_TRANSFER',
        action: { kind: 'TRANSFER_BUDGET', amount, donorCampaignId: String(donor.c.campaignId), receiverCampaignId: String(rc.c.campaignId) },
        exposure: r2(donor.mat.spend),
        items: [
          { role: 'DONOR', location: campaignLoc(donor.c), current: { budget: donorBudget, status: donor.c.status }, proposed: { budget: r2(donorBudget - amount) }, change: { amount: -amount, pct: M.round((-amount / donorBudget) * 100, 1) }, metrics: metricsOf(donor.mat), avgDailySpend: r2(donor.avgSpend) },
          { ...receiverItem, proposed: { budget: r2(recvBudget + amount) }, change: { amount, pct: M.round((amount / recvBudget) * 100, 1) }, avgDailySpend: r2(rc.avgSpend) },
        ],
        keyMetrics: [{ key: 'transfer', value: amount, unit: 'money' }, { key: 'receiverAcos', value: rc.r.acos, unit: 'pct' }, { key: 'donorAcos', value: donor.r.acos, unit: 'pct' }, { key: 'outOfBudgetDays', value: rc.limited.days.length }],
        title: T('Move daily budget from an inefficient campaign to an efficient one that runs out'),
        basis: T('Receiver: out of budget on {{days}} days, ACOS {{receiverAcosPct}} on {{receiverOrders}} orders. Donor: ACOS {{donorAcosPct}} on {{donorSpendMoney}} spend (goal {{goalPct}}).', { days: rc.limited.days.length, receiverAcosPct: rc.r.acos, receiverOrders: rc.mat.orders, donorAcosPct: donor.r.acos, donorSpendMoney: r2(donor.mat.spend), goalPct: rc.goal.acos }),
        nextStep: T('Lower the donor budget from {{donorBudgetMoney}} to {{donorNewMoney}} and raise the receiver budget from {{receiverBudgetMoney}} to {{receiverNewMoney}}; total configured budget stays the same.', { donorBudgetMoney: donorBudget, donorNewMoney: r2(donorBudget - amount), receiverBudgetMoney: recvBudget, receiverNewMoney: r2(recvBudget + amount) }),
        why: T('Budget currently sits with a campaign that converts above your goal while a campaign within your goal stops early.'),
        improve: T('Spend can shift toward the more efficient campaign. More budget does not guarantee more demand, and the extra spend may convert at a higher ACOS than today.'),
        evidence: { ...evidenceBase(rc.c, rc.goal), budgetLimit: rc.limited, totalConfiguredBudgetChange: 0, donorUnderspends: underspends },
        limitations: [...goalLimitation(rc.goal), ...(underspends ? [T('The donor spends well below its budget, so this cut frees configured budget but will not reduce its current spend.')] : [])],
        snapshot: [
          { adType: donor.c.adType, entity: 'CAMPAIGN', campaignId: String(donor.c.campaignId), field: 'budget', value: donorBudget },
          { adType: rc.c.adType, entity: 'CAMPAIGN', campaignId: String(rc.c.campaignId), field: 'budget', value: recvBudget },
        ],
        reviewAfter: (() => { const x = new Date(`${p.today}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 7); return x.toISOString().slice(0, 10); })(),
        fingerprintSource: `BUDGET:${key}|${donor.c.adType}:${donor.c.campaignId}` });
    }
    if (!receivers.length) record('C', 'C5', 'NO_ACTION', 'ACCOUNT', 'NO_RECEIVER');
  }

  return { evaluations, candidates, baseline: X.baseline, peaks: { current: X.peaksCur, previous: X.peaksPrev } };
}

/** Outcome counts per type and case (saved with the run). */
function summarize(evaluations) {
  const out = {};
  for (const e of evaluations) {
    const t = out[e.type] || (out[e.type] = { total: 0, outcomes: {}, cases: {} });
    t.total += 1;
    t.outcomes[e.outcome] = (t.outcomes[e.outcome] || 0) + 1;
    const k = `${e.caseId}:${e.outcome}`;
    t.cases[k] = (t.cases[k] || 0) + 1;
  }
  return out;
}

module.exports = { evaluate, summarize, targetKind, TYPES, LETTER, OUTCOMES, AD_TYPE_LABEL };
