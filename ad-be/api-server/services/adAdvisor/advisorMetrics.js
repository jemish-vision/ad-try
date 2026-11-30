'use strict';

/**
 * Pure metric helpers for the advisor (no database access).
 * Ratios are always computed from summed numerators and denominators; a zero or missing
 * denominator gives null ("—"), never 0 or Infinity.
 */
const moment = require('moment-timezone');

const EMPTY = Object.freeze({ impressions: 0, clicks: 0, spend: 0, sales: 0, orders: 0, days: 0 });
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (v, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

function sumMetrics(...ms) {
  const out = { ...EMPTY };
  for (const m of ms) {
    if (!m) continue;
    for (const k of Object.keys(EMPTY)) out[k] += n(m[k]);
  }
  return out;
}

const div = (a, b) => (n(b) > 0 ? n(a) / n(b) : null);

/** ACOS, ROAS, CPC, CTR and ad conversion (orders ÷ clicks) from one metric bucket. */
function ratios(m = EMPTY) {
  const acos = div(m.spend, m.sales);
  const ctr = div(m.clicks, m.impressions);
  const cvr = div(m.orders, m.clicks);
  return {
    acos: acos === null ? null : round(acos * 100),
    roas: round(div(m.sales, m.spend)),
    cpc: round(div(m.spend, m.clicks)),
    ctr: ctr === null ? null : round(ctr * 100),
    cvr: cvr === null ? null : round(cvr * 100),
  };
}

/** Relative change in % (null when the earlier value is 0 / missing). */
function pctChange(current, prior) {
  if (current === null || prior === null || current === undefined || prior === undefined) return null;
  if (!(Math.abs(prior) > 0)) return null;
  return round(((current - prior) / Math.abs(prior)) * 100, 1);
}

// ── Periods ───────────────────────────────────────────────────────────────────
const fmt = (m) => m.format('YYYY-MM-DD');

/**
 * Analysis and comparison windows. `latestDataDate` is the newest imported campaign
 * reportDate; the window never ends after yesterday in the profile timezone (today is
 * incomplete). Maturity cut-offs per ad type mark which days have settled attribution.
 */
function buildPeriods({ latestDataDate, timezone = 'UTC', now = new Date(), cfg, vendor = false }) {
  const yesterday = moment.tz(now, timezone || 'UTC').startOf('day').subtract(1, 'day');
  let end = latestDataDate ? moment.tz(latestDataDate, 'YYYY-MM-DD', timezone || 'UTC') : yesterday.clone();
  if (!end.isValid() || end.isAfter(yesterday)) end = yesterday.clone();
  const start = end.clone().subtract(cfg.analysisDays - 1, 'days');
  const compEnd = start.clone().subtract(1, 'day');
  const compStart = compEnd.clone().subtract(cfg.analysisDays - 1, 'days');
  const md = cfg.maturityDays;
  const matureEnd = {
    SP: fmt(end.clone().subtract(vendor ? md.SP_VENDOR : md.SP, 'days')),
    SB: fmt(end.clone().subtract(md.SB, 'days')),
    SD: fmt(end.clone().subtract(md.SD, 'days')),
  };
  const dataAgeDays = Math.max(0, yesterday.diff(end, 'days'));
  return {
    start: fmt(start),
    end: fmt(end),
    compStart: fmt(compStart),
    compEnd: fmt(compEnd),
    // the comparison window's mature part is aligned with the current one (same offset)
    compMatureEnd: {
      SP: fmt(moment.tz(matureEnd.SP, 'YYYY-MM-DD', timezone || 'UTC').subtract(cfg.analysisDays, 'days')),
      SB: fmt(moment.tz(matureEnd.SB, 'YYYY-MM-DD', timezone || 'UTC').subtract(cfg.analysisDays, 'days')),
      SD: fmt(moment.tz(matureEnd.SD, 'YYYY-MM-DD', timezone || 'UTC').subtract(cfg.analysisDays, 'days')),
    },
    matureEnd,
    today: fmt(yesterday.clone().add(1, 'day')),
    dataAgeDays,
    stale: dataAgeDays > cfg.staleDataDays,
    timezone: timezone || 'UTC',
  };
}

/** Which bucket a reportDate belongs to for an ad type: cur / curMature / prev / prevMature flags. */
function bucketsFor(date, adType, p) {
  const out = [];
  if (date >= p.start && date <= p.end) {
    out.push('cur');
    if (date <= p.matureEnd[adType]) out.push('curMature');
  } else if (date >= p.compStart && date <= p.compEnd) {
    out.push('prev');
    if (date <= p.compMatureEnd[adType]) out.push('prevMature');
  }
  return out;
}

const daysBetween = (a, b) => moment.utc(b, 'YYYY-MM-DD').diff(moment.utc(a, 'YYYY-MM-DD'), 'days');

// ── Seasonal peaks (fixed calendar rules; Prime Day and local events are not detected) ──
function thanksgiving(year) {
  const nov1 = moment.utc({ year, month: 10, day: 1 });
  const firstThu = nov1.clone().add((4 - nov1.day() + 7) % 7, 'days');
  return firstThu.add(21, 'days');
}
function peakRanges(year) {
  const tg = thanksgiving(year);
  return [
    { name: 'BLACK_FRIDAY_CYBER_MONDAY', start: fmt(tg), end: fmt(tg.clone().add(4, 'days')) },
    { name: 'PRE_CHRISTMAS', start: `${year}-12-10`, end: `${year}-12-24` },
  ];
}
/** Seasonal peaks overlapping [start, end]. */
function peaksIn(start, end) {
  const years = new Set([Number(start.slice(0, 4)), Number(end.slice(0, 4))]);
  const hits = [];
  for (const y of years) for (const r of peakRanges(y)) if (r.start <= end && r.end >= start) hits.push(r.name);
  return [...new Set(hits)];
}

// ── Text ──────────────────────────────────────────────────────────────────────
const ASIN_RE = /^b0[0-9a-z]{8}$/i;
const isAsinLike = (q) => ASIN_RE.test(String(q || '').trim());

/** Lower-case words without punctuation; trailing plural "s" removed for matching only. */
function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}
/** Same query regardless of word order, plural or punctuation (E2 variants, E3 coverage). */
const normalizeQuery = (text) => [...new Set(tokens(text))].sort().join(' ');

const STOP = new Set(['for', 'and', 'the', 'with', 'of', 'to', 'in', 'on', 'a', 'an', 'by', 'pack', 'set', 'new', 'best']);
/** Share of the query's meaningful words found in any advertised product title; null when titles are unknown. */
function titleOverlap(query, titles = []) {
  const usable = titles.filter(Boolean);
  if (!usable.length) return null;
  const q = tokens(query).filter((w) => !STOP.has(w));
  if (!q.length) return null;
  const words = new Set(usable.flatMap((t) => tokens(t)));
  return q.filter((w) => words.has(w)).length / q.length;
}

/** Removes control characters and limits length: imported names and queries are untrusted. */
function cleanText(v, max = 120) {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

module.exports = {
  EMPTY,
  sumMetrics,
  ratios,
  pctChange,
  round,
  div,
  buildPeriods,
  bucketsFor,
  daysBetween,
  peaksIn,
  thanksgiving,
  isAsinLike,
  tokens,
  normalizeQuery,
  titleOverlap,
  cleanText,
};
