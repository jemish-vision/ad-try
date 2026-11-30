'use strict';

/**
 * Turns rule candidates into a bounded, conflict-free set of findings for the AI:
 *  1. reconcile  — one practical action per issue (no repeated campaign / bid / waste cards)
 *  2. group      — findings that share one action (same ad group, same action) become one card
 *  3. rank       — spending exposure, evidence, urgency
 *  4. bound      — per-type cap, overall cap and an input-token budget (no per-type quota)
 */
const crypto = require('crypto');
const M = require('./advisorMetrics');

const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
const T = (key, params = {}) => ({ key, params });
const PRI = { HIGH: 1.5, MEDIUM: 1, LOW: 0.5 };
const OUT = { SUPPORTED: 1, NEEDS_INVESTIGATION: 0.6 };
const CONF = { HIGH: 1, MEDIUM: 0.9, LOW: 0.7 };

/** Removes findings that repeat or contradict another one; records why. */
function reconcile(cands) {
  const dropped = [];
  const byEntity = new Map(cands.map((c) => [c.entityKey, c]));
  const keep = [];
  const pauseTargets = new Map(cands.filter((c) => c.action.kind === 'PAUSE_REVIEW').map((c) => [c.entityKey, c]));
  // only a bid *decrease* can absorb a high-ACOS search-term warning; a raise on the same keyword/target conflicts
  const bidCards = new Map(cands.filter((c) => c.action.kind === 'DECREASE_BID').map((c) => [c.entityKey, c]));
  const contested = new Set(cands.filter((c) => c.action.kind === 'BID_REVIEW').flatMap((c) => c.related || []));
  const underperf = new Map(cands.filter((c) => c.type === 'UNDERPERFORMING_CAMPAIGN').map((c) => [c.entityKey, c]));
  for (const c of cands) {
    // never raise a bid whose keyword/target also matches a search term far above the ACOS goal
    if (c.action.kind === 'INCREASE_BID' && contested.has(c.entityKey)) {
      dropped.push({ id: c.id, reason: 'CONFLICT_HIGH_ACOS_SEARCH_TERM' });
      continue;
    }
    // a zero-order search term under a keyword/target that is itself up for a pause review:
    // one card (the target), with the search term listed as evidence
    if (c.type === 'WASTED_SPEND' && c.entityLevel === 'SEARCH_TERM' && (c.related || []).some((r) => pauseTargets.has(r))) {
      const host = pauseTargets.get(c.related.find((r) => pauseTargets.has(r)));
      host.items.push({ ...c.items[0], role: 'SEARCH_TERM' });
      dropped.push({ id: c.id, reason: 'MERGED_INTO_TARGET', into: host.id });
      continue;
    }
    // a high-ACOS search term whose matched keyword/target already has a bid card
    if (c.action.kind === 'BID_REVIEW' && (c.related || []).some((r) => bidCards.has(r))) {
      const host = bidCards.get(c.related.find((r) => bidCards.has(r)));
      host.items.push({ ...c.items[0], role: 'SEARCH_TERM' });
      dropped.push({ id: c.id, reason: 'MERGED_INTO_BID', into: host.id });
      continue;
    }
    // never send more budget to a campaign whose efficiency is getting worse
    if (c.action.kind === 'TRANSFER_BUDGET') {
      const recv = c.items.find((i) => i.role === 'RECEIVER');
      const b = underperf.get(`${recv.location.adType}:${recv.location.campaignId}`);
      if (b && (b.action.flags || []).some((f) => f === 'ACOS_UP' || f === 'CVR_DOWN')) {
        dropped.push({ id: c.id, reason: 'CONFLICT_RECEIVER_DETERIORATING', with: b.id });
        continue;
      }
    }
    keep.push(c);
  }
  void byEntity;
  return { keep, dropped };
}

// Actions that can share one card when they happen in the same ad group
const GROUPABLE = {
  ADD_NEGATIVE_EXACT: { title: 'Add {{count}} negative exact keywords for unrelated search terms', next: 'Add each search term listed below as a negative exact keyword in this ad group.' },
  PAUSE_REVIEW: { title: 'Review pausing {{count}} keywords/targets that spent without orders', next: 'Check the search terms behind each one; pause them or lower their bids if they are not relevant.' },
  RELEVANCE_REVIEW: { title: 'Check whether {{count}} search terms with no orders are relevant', next: 'Review each search: add the unrelated ones as negative exact keywords; for related ones, check the bid on the matched keyword/target.' },
  DECREASE_BID: { title: 'Lower {{count}} bids running above your ACOS goal', next: 'Change each bid to the proposed value shown below.' },
  INCREASE_BID: { title: 'Test higher bids on {{count}} efficient keywords/targets', next: 'Change each bid to the proposed value shown below.' },
  ADD_EXACT_KEYWORD: { title: 'Add {{count}} converting search terms as exact keywords', next: 'Add each keyword below as an exact keyword in the destination ad group, at the starting bid shown.' },
};

function groupKey(c) {
  if (!GROUPABLE[c.action.kind] || (c.outcome === 'NEEDS_INVESTIGATION' && c.action.kind !== 'RELEVANCE_REVIEW')) return null;
  if (c.action.bidSource === 'AD_GROUP_DEFAULT_BID') return null; // one ad group default per card already
  const main = c.items.find((i) => i.role === 'DESTINATION') || c.items[0];
  const loc = main?.location || {};
  return `${c.type}|${c.action.kind}|${loc.adType}|${loc.adGroupId}`;
}

/** Merges variants of the same converting search (E2): best variant becomes the keyword. */
function mergeVariants(cands) {
  const out = [];
  const byNorm = new Map();
  for (const c of cands) {
    if (c.action.kind !== 'ADD_EXACT_KEYWORD') { out.push(c); continue; }
    const dest = c.items.find((i) => i.role === 'DESTINATION')?.location?.adGroupId;
    const k = `${c.variant?.normalized}|${dest}`;
    const prev = byNorm.get(k);
    if (!prev) { byNorm.set(k, c); out.push(c); continue; }
    const better = (c.items[0].metrics.orders || 0) > (prev.items[0].metrics.orders || 0) ? c : prev;
    const other = better === c ? prev : c;
    better.items.push({ ...other.items[0], role: 'VARIANT' });
    better.caseId = 'E2';
    better.exposure = M.round((better.exposure || 0) + (other.exposure || 0));
    if (better !== prev) out[out.indexOf(prev)] = better;
    byNorm.set(k, better);
  }
  return out;
}

function group(cands, cfg) {
  const groups = new Map();
  const singles = [];
  for (const c of cands) {
    const k = groupKey(c);
    if (!k) { singles.push(c); continue; }
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const merged = [...singles];
  for (const [k, list] of groups) {
    if (list.length === 1) { merged.push(list[0]); continue; }
    list.sort((a, b) => (b.exposure || 0) - (a.exposure || 0));
    const head = list[0];
    const g = GROUPABLE[head.action.kind];
    const items = [];
    for (const c of list) for (const it of c.items) if (it.role !== 'DESTINATION' || !items.some((x) => x.role === 'DESTINATION')) items.push(it);
    const shown = items.slice(0, cfg.maxEntitiesPerFinding + 1);
    const sumOf = (field) => M.round(list.reduce((s, c) => s + (c.items[0].metrics?.[field] || 0), 0));
    merged.push({
      ...head,
      id: `${head.type}-g${hash(k)}`,
      fingerprint: hash(list.map((c) => c.fingerprint).sort().join('|')),
      caseId: [...new Set(list.map((c) => c.caseId))].join('+'),
      grouped: true,
      groupSize: list.length,
      hiddenItems: Math.max(0, items.length - shown.length),
      members: list.map((c) => c.id),
      items: shown,
      exposure: M.round(list.reduce((s, c) => s + (c.exposure || 0), 0)),
      priority: list.some((c) => c.priority === 'HIGH') ? 'HIGH' : head.priority,
      title: T(g.title, { count: list.length }),
      nextStep: T(g.next),
      keyMetrics: [
        { key: 'entities', value: list.length },
        { key: 'spend', value: sumOf('spend'), unit: 'money' },
        ...(head.type === 'WINNING_KEYWORD' ? [{ key: 'orders', value: sumOf('orders') }, { key: 'sales', value: sumOf('sales'), unit: 'money' }] : [{ key: 'orders', value: sumOf('orders') }]),
      ],
      snapshot: list.flatMap((c) => c.snapshot || []),
      related: [...new Set(list.flatMap((c) => c.related || []))],
      entityKeys: list.map((c) => c.entityKey),
    });
  }
  return merged;
}

/** Score: share of account spend at stake × evidence × urgency × confidence. */
function score(c, accountSpend) {
  const share = accountSpend > 0 ? Math.min(1, (Number(c.exposure) || 0) / accountSpend) : 0;
  return M.round((0.05 + share) * (OUT[c.outcome] || 0.5) * (PRI[c.priority] || 1) * (CONF[c.confidence || 'MEDIUM'] || 0.9), 6);
}

/** Rough token estimate (JSON characters / 4) — used only for the input budget. */
const estimateTokens = (obj) => Math.ceil(JSON.stringify(obj).length / 4);

function select(candidates, { cfg, accountSpend, compact, promptOverheadTokens = 1500 }) {
  const cards = candidates.filter((c) => c.card);
  const { keep, dropped } = reconcile(cards);
  const grouped = group(mergeVariants(keep), cfg);
  for (const c of grouped) c.score = score(c, accountSpend);
  grouped.sort((a, b) => b.score - a.score);

  // per-type cap, then overall cap; all five types compete on score (no quota)
  const perType = {};
  const picked = [];
  for (const c of grouped) {
    perType[c.type] = (perType[c.type] || 0) + 1;
    if (perType[c.type] > cfg.maxCandidatesPerType) { dropped.push({ id: c.id, reason: 'TYPE_CAP' }); continue; }
    if (picked.length >= cfg.maxCandidatesToAi) { dropped.push({ id: c.id, reason: 'OVERALL_CAP' }); continue; }
    picked.push(c);
  }
  // input-token budget: drop the lowest-ranked until it fits
  let tokens = promptOverheadTokens + picked.reduce((s, c) => s + estimateTokens(compact(c)), 0);
  while (picked.length && tokens > cfg.maxInputTokens) {
    const c = picked.pop();
    tokens -= estimateTokens(compact(c));
    dropped.push({ id: c.id, reason: 'TOKEN_BUDGET' });
  }
  // link related findings to the card ids that survived
  const byEntity = new Map();
  for (const c of picked) for (const ek of c.entityKeys || [c.entityKey]) byEntity.set(ek, c.id);
  for (const c of picked) {
    c.relatedFindingIds = [...new Set((c.related || []).map((r) => byEntity.get(r)).filter((id) => id && id !== c.id))];
  }
  return { selected: picked, dropped, estimatedInputTokens: tokens, totalCandidates: grouped.length };
}

module.exports = { select, reconcile, group, mergeVariants, score, estimateTokens };
