/**
 * Text helpers for the AI Advertising Advisor cards. The backend sends message keys with
 * parameters ({ key, params }); they are translated here. Parameter names decide formatting:
 *   …Money → currency, …Pct → percent, …Date / start / end → date, flags → list of labels,
 *   entityLabel / matchedLabel → translated entity names.
 */
export const TYPE_LABELS = {
  WASTED_SPEND: "Wasted ad spend",
  UNDERPERFORMING_CAMPAIGN: "Underperforming campaign",
  BUDGET_REALLOCATION: "Budget reallocation",
  BID_OPTIMIZATION: "Bid optimization",
  WINNING_KEYWORD: "Winning keyword",
};

export const PRIORITY_LABELS = { HIGH: "High priority", MEDIUM: "Medium priority", LOW: "Low priority" };
export const CONFIDENCE_LABELS = { HIGH: "High confidence", MEDIUM: "Medium confidence", LOW: "Low confidence" };

export const ENTITY_LABELS = {
  CAMPAIGN: "Campaign",
  AD_GROUP: "Ad group",
  KEYWORD: "keyword",
  AUTO_TARGET: "automatic target",
  TARGET: "target",
  SEARCH_TERM: "search term",
  BUDGET_TRANSFER: "Budget transfer",
  ACCOUNT: "Account",
  AD_GROUP_DEFAULT_BID: "Ad group default bid",
  PRODUCT_AD: "Product",
};

export const LEVEL_LABELS = {
  CAMPAIGN: "Campaign",
  AD_GROUP: "Ad group",
  KEYWORD: "Keyword",
  AUTO_TARGET: "Automatic target",
  TARGET: "Target",
  SEARCH_TERM: "Search term",
  BUDGET_TRANSFER: "Budget transfer",
  ACCOUNT: "Account",
};

export const FLAG_LABELS = {
  CPC_UP: "CPC up",
  CTR_DOWN: "CTR down",
  CVR_DOWN: "conversion down",
  DELIVERY_DOWN: "impressions down",
  ACOS_UP: "ACOS up",
};

export const TARGET_TYPE_LABELS = { PRODUCT: "Product (ASIN)", CATEGORY: "Category", KEYWORD_GROUP: "Keyword group", OTHER: "Other" };
export const MATCH_LABELS = { BROAD: "Broad", PHRASE: "Phrase", EXACT: "Exact", EXPANDED: "Expanded", NEGATIVE_EXACT: "Negative exact" };
export const BID_SOURCE_LABELS = { TARGET_BID: "Keyword/target bid", AD_GROUP_DEFAULT_BID: "Ad group default bid" };
export const AD_TYPE_LABELS = { SP: "Sponsored Products", SB: "Sponsored Brands", SD: "Sponsored Display" };

export const METRIC_LABELS = {
  spend: "Spend",
  sales: "Sales",
  orders: "Orders",
  clicks: "Clicks",
  impressions: "Impressions",
  acos: "ACOS",
  roas: "ROAS",
  cpc: "CPC",
  ctr: "CTR",
  cvr: "Ad conversion (orders ÷ clicks)",
  bid: "Current bid",
  budget: "Daily budget",
  transfer: "Budget moved",
  receiverAcos: "Receiver ACOS",
  donorAcos: "Donor ACOS",
  outOfBudgetDays: "Out-of-budget days",
  accountLimitDays: "Account limit days",
  entities: "Items",
  CPC_UP: "CPC",
  CTR_DOWN: "CTR",
  CVR_DOWN: "Ad conversion",
  DELIVERY_DOWN: "Impressions",
  ACOS_UP: "ACOS",
};

export const DISMISS_REASONS = {
  INTENTIONAL_LAUNCH: "Intentional launch spending",
  NOT_RELEVANT: "Advice not relevant",
  ALREADY_HANDLED: "Already handled",
  DISAGREE: "I disagree with the analysis",
  OTHER: "Other",
};

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

export function makeFormatters(language = "en", currencyCode = "USD") {
  const lang = language || "en";
  let money;
  try {
    money = new Intl.NumberFormat(lang, { style: "currency", currency: currencyCode || "USD", maximumFractionDigits: 2 });
  } catch (_) {
    money = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
  }
  const num = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 });
  return {
    money: (v) => (isNum(v) ? money.format(v) : "—"),
    pct: (v) => (isNum(v) ? `${num.format(v)}%` : "—"),
    num: (v) => (isNum(v) ? num.format(v) : "—"),
    date: (v) => {
      if (!v) return "—";
      const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T00:00:00Z`) : new Date(v);
      if (Number.isNaN(d.getTime())) return String(v);
      return d.toLocaleDateString(lang, { day: "2-digit", month: "short", year: "numeric", timeZone: /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? "UTC" : undefined });
    },
    dateTime: (v) => (v ? new Date(v).toLocaleString(lang, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—"),
  };
}

/** Formats a metric value by its unit (money / pct / count). */
export function formatMetric(fmt, value, unit) {
  if (unit === "money") return fmt.money(value);
  if (unit === "pct") return fmt.pct(value);
  return fmt.num(value);
}

/** Translates one { key, params } message from the advisor. */
export function msg(t, m, fmt) {
  if (!m || !m.key) return "";
  const params = {};
  for (const [k, v] of Object.entries(m.params || {})) {
    if (v === null || v === undefined) params[k] = "—";
    else if (/Money$/.test(k)) params[k] = fmt.money(Number(v));
    else if (/Pct$/.test(k)) params[k] = fmt.pct(Number(v));
    else if (/(Date|^start|^end|^compStart|^compEnd|^matureEnd|^date|^lastDate|^startDate)$/.test(k)) params[k] = fmt.date(v);
    else if (k === "flags" && Array.isArray(v)) params[k] = v.map((f) => t(FLAG_LABELS[f] || f)).join(", ");
    else if (k === "entityLabel" || k === "matchedLabel") params[k] = t(ENTITY_LABELS[v] || String(v).toLowerCase());
    else if (k === "peaks") params[k] = String(v).split(", ").map((p) => t(p === "BLACK_FRIDAY_CYBER_MONDAY" ? "Black Friday – Cyber Monday" : p === "PRE_CHRISTMAS" ? "pre-Christmas" : p)).join(", ");
    else if (isNum(v)) params[k] = fmt.num(v);
    else params[k] = String(v);
  }
  const out = t(m.key, params);
  // messages that start with an inserted lower-case label ("keyword: …") still start with a capital
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : out;
}

/** Supported navigation for one location (never changes anything). */
export function navigationFor(loc = {}, finding = {}) {
  const links = [];
  if (loc.campaignId) {
    const p = new URLSearchParams({ campaignId: String(loc.campaignId), campaignName: loc.campaignName || "", type: loc.adType || "SP", view: "true" });
    links.push({ kind: "VIEW_CAMPAIGN", label: "View campaign", to: `/campaigns?${p.toString()}` });
  }
  const targetId = loc.targetId || loc.matchedTargetId;
  if (targetId && finding.type !== "BUDGET_REALLOCATION") {
    const p = new URLSearchParams({ campaignId: String(loc.campaignId || ""), targeting: loc.keywordText || loc.expression || loc.matchedText || "", matchType: "", campaignName: loc.campaignName || "" });
    links.push({ kind: "VIEW_TARGET", label: "View target", to: `/targeting/detail/${encodeURIComponent(targetId)}?${p.toString()}` });
  }
  if (loc.entity === "SEARCH_TERM") links.push({ kind: "VIEW_SEARCH_TERMS", label: "View search terms", to: "/search-term" });
  return links;
}

const AD_TYPE_SHORT = { SP: "SP", SB: "SB", SD: "SD" };

/**
 * One line naming exactly where to act (the full grid is in the card details), e.g.
 * "SP › Campaign › Ad group › "keyword" (Exact)" or, for a budget move,
 * "Donor: Campaign A $60 → $57 · Receiver: Campaign B $15 → $18".
 */
export function whereSummary(t, f, fmt) {
  const items = f.items || [];
  const donor = items.find((i) => i.role === "DONOR");
  const receiver = items.find((i) => i.role === "RECEIVER");
  if (donor && receiver) {
    const part = (label, i) => `${t(label)}: ${i.location?.campaignName} ${fmt.money(i.current?.budget)} → ${fmt.money(i.proposed?.budget)}`;
    return `${part("Donor", donor)} · ${part("Receiver", receiver)}`;
  }
  const main = items.find((i) => !["CONTRIBUTOR", "SEARCH_TERM", "VARIANT", "DESTINATION"].includes(i.role)) || items[0];
  if (!main) return t(f.entityLevel === "ACCOUNT" ? "Account" : "Campaign");
  const l = main.location || {};
  const path = [AD_TYPE_SHORT[l.adType] || l.adType, l.campaignName, l.adGroupName].filter(Boolean);
  let leaf = null;
  if (l.entity === "SEARCH_TERM") leaf = `"${l.query}"`;
  else if (l.entity === "KEYWORD") leaf = `"${l.keywordText}" (${t(MATCH_LABELS[l.matchType] || l.matchType)})`;
  else if (l.entity === "AUTO_TARGET" || l.entity === "TARGET") leaf = l.expression;
  else if (l.entity === "AD_GROUP_DEFAULT_BID") leaf = t("Ad group default bid");
  let out = [...path, leaf].filter(Boolean).join(" › ");
  const dest = items.find((i) => i.role === "DESTINATION")?.location;
  if (dest) out += ` → ${[dest.campaignName, dest.adGroupName].filter(Boolean).join(" › ")}`;
  const count = items.filter((i) => i.role === main.role).length + (f.hiddenItems || 0);
  if (f.grouped && count > 1) out += ` · ${t("{{count}} items", { count })}`;
  return out;
}
