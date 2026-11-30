import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronUp, MapPin, AlertTriangle, CheckCircle2, XCircle, RotateCcw, ExternalLink, Copy, Sparkles, ListChecks } from "lucide-react";
import {
  TYPE_LABELS, PRIORITY_LABELS, CONFIDENCE_LABELS, TARGET_TYPE_LABELS, MATCH_LABELS, BID_SOURCE_LABELS,
  AD_TYPE_LABELS, METRIC_LABELS, DISMISS_REASONS, msg, formatMetric, navigationFor, whereSummary,
} from "./aiAdvisorText";

const STATUS_LABELS = { ENABLED: "Enabled", PAUSED: "Paused", ARCHIVED: "Archived" };
const PRIORITY_DOT = { HIGH: "bg-rose-500", MEDIUM: "bg-amber-400", LOW: "bg-slate-300 dark:bg-slate-500" };
const chip = "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap";
const btnSm = "h-7 px-2 rounded-md text-[11.5px] font-semibold inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors disabled:opacity-50";
const btn = "h-8 px-2.5 rounded-lg text-[12px] font-semibold inline-flex items-center gap-1.5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/[0.04] transition-colors disabled:opacity-50";

function Field({ label, value }) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className="min-w-0">
      <dt className="text-[10.5px] uppercase tracking-wide text-slate-400 dark:text-slate-500">{label}</dt>
      <dd className="m-0 text-[12.5px] font-medium text-slate-800 dark:text-slate-100 break-words">{value}</dd>
    </div>
  );
}

/** "Where to make this change" for one affected entity. */
export function LocationFields({ item, finding, fmt }) {
  const { t } = useTranslation();
  const l = item.location || {};
  const role = item.role;
  const fields = [];
  const add = (label, value) => fields.push([label, value]);
  if (role === "DONOR" || role === "RECEIVER") {
    add(t("Ad type"), t(AD_TYPE_LABELS[l.adType] || l.adType));
    add(t("Campaign"), l.campaignName);
    add(t("Current daily budget"), fmt.money(item.current?.budget));
    if (item.proposed?.budget !== undefined) add(t("Proposed daily budget"), `${fmt.money(item.proposed.budget)} (${item.change?.amount > 0 ? "+" : ""}${fmt.money(item.change?.amount)})`);
    return <dl className="grid grid-cols-2 cq-sm:grid-cols-4 gap-x-4 gap-y-2 m-0">{fields.map(([a, b]) => <Field key={a} label={a} value={b} />)}</dl>;
  }
  add(t("Ad type"), t(AD_TYPE_LABELS[l.adType] || l.adType));
  add(t("Campaign"), l.campaignName);
  if (l.adGroupName || l.adGroupId) add(t("Ad group"), l.adGroupName || l.adGroupId);
  if (l.entity === "SEARCH_TERM") {
    add(t("Search term"), l.query);
    if (l.matchedText) add(t("Matched keyword/target"), `${l.matchedText}${l.matchedMatchType ? ` (${t(MATCH_LABELS[l.matchedMatchType] || l.matchedMatchType)})` : ""}`);
  } else if (l.entity === "KEYWORD") {
    add(t("Keyword"), l.keywordText);
    add(t("Match type"), t(MATCH_LABELS[l.matchType] || l.matchType));
  } else if (l.entity === "AUTO_TARGET") {
    add(t("Targeting expression"), l.expression);
  } else if (l.entity === "TARGET") {
    add(t("Target type"), t(TARGET_TYPE_LABELS[l.targetType] || l.targetType));
    add(t("Target"), l.expression);
  } else if (l.entity === "PRODUCT_AD") {
    add(t("Product (ASIN)"), l.asin);
  }
  if (item.current?.bidSource) add(t("Bid is set on"), t(BID_SOURCE_LABELS[item.current.bidSource]));
  if (item.current?.bid !== undefined && item.current?.bid !== null && item.proposed?.bid !== undefined) {
    add(t("Current bid"), fmt.money(item.current.bid));
    add(t("Proposed bid"), `${fmt.money(item.proposed.bid)} (${item.change?.pct > 0 ? "+" : ""}${fmt.pct(item.change?.pct)})`);
  } else if (role === "DESTINATION" && item.proposed?.bid) {
    add(t("Starting bid"), fmt.money(item.proposed.bid));
  }
  return <dl className="grid grid-cols-2 cq-sm:grid-cols-4 gap-x-4 gap-y-2 m-0">{fields.map(([a, b]) => <Field key={a} label={a} value={b} />)}</dl>;
}

const ROLE_LABELS = {
  TARGET: "Where to make this change",
  CAMPAIGN: "Where to make this change",
  SOURCE: "Search term (source)",
  DESTINATION: "Add it here",
  DONOR: "Donor: lower this budget",
  RECEIVER: "Receiver: raise this budget",
  SEARCH_TERM: "Search term behind it",
  VARIANT: "Similar search (variant)",
  CONTRIBUTOR: "Largest contributor",
};

function MetricsRow({ m, prev, fmt }) {
  const { t } = useTranslation();
  if (!m) return null;
  const cols = [
    ["spend", m.spend, "money"], ["sales", m.sales, "money"], ["orders", m.orders], ["clicks", m.clicks],
    ["acos", m.acos, "pct"], ["cpc", m.cpc, "money"], ["cvr", m.cvr, "pct"],
  ];
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-slate-600 dark:text-slate-300">
      {cols.map(([k, v, unit]) => (
        <span key={k}>
          <span className="text-slate-400">{t(METRIC_LABELS[k])}:</span> {formatMetric(fmt, v, unit)}
          {prev && prev[k] !== undefined && prev[k] !== null ? <span className="text-slate-400"> ({t("before")} {formatMetric(fmt, prev[k], unit)})</span> : null}
        </span>
      ))}
    </div>
  );
}

export default function AiAdvisorCard({ finding, fmt, onFeedback, busy, demo, highlight }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState("NOT_RELEVANT");
  const [note, setNote] = useState("");
  const f = finding;
  const state = f.userState?.state || null;
  const primary = f.items?.find((i) => i.role !== "CONTRIBUTOR" && i.role !== "SEARCH_TERM" && i.role !== "VARIANT") || f.items?.[0];
  const mainItems = (f.items || []).filter((i) => !["CONTRIBUTOR", "SEARCH_TERM", "VARIANT"].includes(i.role));
  const why = f.narrative?.why || msg(t, f.defaultNarrative?.why, fmt);
  const improve = f.narrative?.improve || msg(t, f.defaultNarrative?.improve, fmt);
  const links = primary ? navigationFor(primary.location, f) : [];
  const copyQuery = primary?.location?.query;
  const id = `ai-advisor-finding-${f.id}`;
  const changeValue = (v) => (typeof v === "number" ? fmt.money(v) : t(STATUS_LABELS[String(v || "").toUpperCase()] || String(v || "—")));

  const metricLine = (f.keyMetrics || []).slice(0, 3);
  const firstLink = links[0];

  return (
    <article id={id} data-testid="ai-advisor-card" aria-labelledby={`${id}-title`}
      className={`rounded-xl border px-3.5 py-3 bg-white/60 dark:bg-white/[0.02] transition-shadow ${highlight ? "ring-2 ring-sky-400" : ""} ${state === "DISMISSED" ? "opacity-60 border-slate-200 dark:border-white/[0.06]" : "border-slate-200/80 dark:border-white/[0.08]"}`}>
      {/* compact view: title, where, a few metrics, the next step */}
      <div className="flex items-start gap-2">
        <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${PRIORITY_DOT[f.priority] || PRIORITY_DOT.MEDIUM}`} title={t(PRIORITY_LABELS[f.priority] || f.priority)} aria-label={t(PRIORITY_LABELS[f.priority] || f.priority)} role="img" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h4 id={`${id}-title`} className="m-0 text-[13.5px] font-bold text-slate-900 dark:text-white">{msg(t, f.title, fmt)}</h4>
            <span className="text-[11px] text-slate-400 dark:text-slate-500">{t(TYPE_LABELS[f.type] || f.type)}</span>
            {f.outcome === "NEEDS_INVESTIGATION" && <span className={`${chip} text-violet-700 bg-violet-50 dark:text-violet-300 dark:bg-violet-950/40`}>{t("Investigate")}</span>}
            {f.outdated && <span className={`${chip} text-amber-800 bg-amber-100 dark:text-amber-200 dark:bg-amber-900/40`} data-testid="ai-advisor-outdated"><AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />{t("Values changed since analysis")}</span>}
            {state === "REVIEWED" && <span className={`${chip} text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-950/40`}>{t("Reviewed")}</span>}
            {state === "DISMISSED" && <span className={`${chip} text-slate-600 bg-slate-100 dark:text-slate-300 dark:bg-white/[0.06]`}>{t("Dismissed")}{f.userState?.reason ? `: ${t(DISMISS_REASONS[f.userState.reason] || f.userState.reason)}` : ""}</span>}
          </div>
          <p className="m-0 mt-1 flex items-start gap-1 text-[12px] text-slate-600 dark:text-slate-300 min-w-0" data-testid="ai-advisor-where" aria-label={t("Where to make this change")}>
            <MapPin className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" aria-hidden="true" />
            <span className="min-w-0 break-words">{whereSummary(t, f, fmt)}</span>
          </p>
          {metricLine.length > 0 && (
            <p className="m-0 mt-1 text-[12px] text-slate-500 dark:text-slate-400 tabular-nums">
              {metricLine.map((k, i) => (
                <span key={k.key}>{i > 0 ? " · " : ""}{t(METRIC_LABELS[k.key] || k.key)} <b className="font-semibold text-slate-800 dark:text-slate-100">{formatMetric(fmt, k.value, k.unit)}</b>{k.from !== undefined && k.from !== null ? <span> ({t("was")} {formatMetric(fmt, k.from, k.unit)})</span> : null}</span>
              ))}
            </p>
          )}
          <p className="m-0 mt-1.5 text-[12.5px] text-slate-800 dark:text-slate-100"><span className="font-semibold">{t("Next step:")}</span> {msg(t, f.nextStep, fmt)}</p>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-4">
        <button type="button" className={btnSm} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={`${id}-evidence`} data-demo-allow>
          {open ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}{open ? t("Hide details") : t("Details")}
        </button>
        {firstLink && (
          <Link to={firstLink.to} className={btnSm} data-demo-allow>
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />{t(firstLink.label)}
          </Link>
        )}
        <span className="flex-1" />
        {state !== "REVIEWED" && state !== "DISMISSED" && (
          <button type="button" className={btnSm} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => onFeedback(f, "REVIEWED")}>
            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />{t("Mark reviewed")}
          </button>
        )}
        {state === "REVIEWED" && (
          <button type="button" className={btnSm} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => onFeedback(f, "RESTORE")}>
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />{t("Undo review")}
          </button>
        )}
        {state !== "DISMISSED" ? (
          <button type="button" className={btnSm} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => setDismissing((v) => !v)} aria-expanded={dismissing}>
            <XCircle className="w-3.5 h-3.5" aria-hidden="true" />{t("Dismiss")}
          </button>
        ) : (
          <button type="button" className={btnSm} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => onFeedback(f, "RESTORE")}>
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />{t("Restore")}
          </button>
        )}
      </div>

      {dismissing && (
        <div className="mt-2.5 rounded-lg border border-slate-200 dark:border-white/10 px-3 py-2.5 space-y-2" role="group" aria-label={t("Dismiss this finding")}>
          <label className="block text-[12px] font-semibold text-slate-700 dark:text-slate-200" htmlFor={`${id}-reason`}>{t("Why are you dismissing it?")}</label>
          <select id={`${id}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} className="w-full h-8 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 text-[12.5px] px-2">
            {Object.entries(DISMISS_REASONS).map(([k, v]) => <option key={k} value={k}>{t(v)}</option>)}
          </select>
          <input aria-label={t("Note (optional)")} placeholder={t("Note (optional)")} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} className="w-full h-8 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-slate-900 text-[12.5px] px-2" />
          <div className="flex gap-2 justify-end">
            <button type="button" className={btn} onClick={() => setDismissing(false)}>{t("Cancel")}</button>
            <button type="button" className={`${btn} !border-rose-300 !text-rose-700 dark:!text-rose-300`} disabled={busy} data-demo-block={demo ? true : undefined} onClick={async () => { await onFeedback(f, "DISMISSED", { reason, note }); setDismissing(false); }}>{t("Dismiss")}</button>
          </div>
        </div>
      )}

      {open && (
        <div id={`${id}-evidence`} className="mt-3 border-t border-slate-100 dark:border-white/[0.06] pt-3 space-y-3 text-[12px] text-slate-700 dark:text-slate-200">
          {f.outdated && (f.changes || []).length > 0 && (
            <p className="m-0 text-[11.5px] text-amber-800 dark:text-amber-200">
              {t("Changed since the analysis:")} {(f.changes || []).map((c) => `${t(c.field === "bid" || c.field === "defaultBid" ? "bid" : c.field === "budget" ? "budget" : "status")} ${changeValue(c.saved)} → ${c.current === null ? t("not found") : changeValue(c.current)}`).join("; ")}. {t("Refresh AI insights before acting on this card.")}
            </p>
          )}
          <section className="rounded-lg bg-slate-50 dark:bg-white/[0.03] border border-slate-100 dark:border-white/[0.05] px-3 py-2.5" aria-label={t("Where to make this change")}>
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-slate-700 dark:text-slate-200 mb-2"><MapPin className="w-3.5 h-3.5" aria-hidden="true" />{t("Where to make this change")}</div>
            <div className="space-y-3">
              {mainItems.slice(0, 4).map((item, i) => (
                <div key={i}>
                  {(mainItems.length > 1 || ["DESTINATION", "DONOR", "RECEIVER", "SOURCE"].includes(item.role)) && <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">{t(ROLE_LABELS[item.role] || item.role)}</div>}
                  <LocationFields item={item} finding={f} fmt={fmt} />
                </div>
              ))}
              {mainItems.length > 4 && <div className="text-[11.5px] text-slate-500">{t("+{{count}} more in the details below", { count: mainItems.length - 4 + (f.hiddenItems || 0) })}</div>}
              {f.type === "BUDGET_REALLOCATION" && f.action?.kind === "TRANSFER_BUDGET" && <div className="text-[11.5px] text-slate-500 dark:text-slate-400">{t("Total configured daily budget: unchanged.")}</div>}
              {primary?.inheritedCount > 1 && <div className="text-[11.5px] text-slate-500 dark:text-slate-400">{t("This default bid is used by {{count}} keywords/targets in the ad group without their own bid.", { count: primary.inheritedCount })}</div>}
            </div>
          </section>
          <dl className="space-y-1.5 m-0 text-[12.5px]">
            <div><dt className="inline font-semibold">{t("Based on:")}</dt> <dd className="inline m-0">{msg(t, f.basis, fmt)}</dd></div>
            <div><dt className="inline font-semibold">{t("Why it matters:")}</dt> <dd className="inline m-0">{why}</dd></div>
            <div><dt className="inline font-semibold">{t("What to do next:")}</dt> <dd className="inline m-0">{msg(t, f.nextStep, fmt)}</dd></div>
            <div><dt className="inline font-semibold">{t("What may improve:")}</dt> <dd className="inline m-0">{improve}</dd></div>
          </dl>
          {(links.length > 1 || copyQuery) && (
            <div className="flex flex-wrap gap-1.5">
              {links.slice(1).map((l) => (
                <Link key={l.kind} to={l.to} className={btnSm} data-demo-allow><ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />{t(l.label)}</Link>
              ))}
              {copyQuery && (
                <button type="button" className={btnSm} data-demo-allow onClick={() => navigator.clipboard?.writeText(copyQuery)} title={t("The search terms page can't be opened filtered; copy the term and search for it there.")}>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />{t("Copy search term")}
                </button>
              )}
            </div>
          )}
          <div className="grid grid-cols-1 cq-sm:grid-cols-2 gap-2">
            <Field label={t("Analysis period")} value={f.evidence?.periods ? `${fmt.date(f.evidence.periods.start)} – ${fmt.date(f.evidence.periods.end)}` : null} />
            <Field label={t("Compared with")} value={f.evidence?.periods?.compStart ? `${fmt.date(f.evidence.periods.compStart)} – ${fmt.date(f.evidence.periods.compEnd)}` : null} />
            <Field label={t("Orders and ACOS counted until (attribution settled)")} value={f.evidence?.periods?.matureEnd ? fmt.date(f.evidence.periods.matureEnd) : null} />
            <Field label={t("ACOS goal")} value={f.evidence?.goal?.acos ? `${fmt.pct(f.evidence.goal.acos)} · ${t(f.evidence.goal.source === "CAMPAIGN_TARGET" ? "campaign target" : f.evidence.goal.source === "PROFILE_TARGET" ? "profile target" : "account average (no target set)")}` : null} />
            <Field label={t("Confidence")} value={`${t(CONFIDENCE_LABELS[f.confidence] || f.confidence)}${f.narrative?.confidenceRationale ? ` — ${f.narrative.confidenceRationale}` : ""}`} />
            <Field label={t("Review again after")} value={f.reviewAfter ? fmt.date(f.reviewAfter) : null} />
          </div>
          {(f.items || []).length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 font-semibold"><ListChecks className="w-3.5 h-3.5" aria-hidden="true" />{t("Affected items and their metrics")}</div>
              {(f.items || []).map((item, i) => (
                <div key={i} className="rounded-lg border border-slate-100 dark:border-white/[0.06] px-2.5 py-2">
                  <div className="text-[11px] font-semibold text-slate-500 mb-1">{t(ROLE_LABELS[item.role] || item.role)}</div>
                  <LocationFields item={item} finding={f} fmt={fmt} />
                  <div className="mt-1.5"><MetricsRow m={item.metrics} prev={item.comparison} fmt={fmt} /></div>
                </div>
              ))}
              {f.hiddenItems > 0 && <div className="text-[11.5px] text-slate-500">{t("{{count}} more items not shown.", { count: f.hiddenItems })}</div>}
            </div>
          )}
          {(f.evidence?.observedChanges || []).length > 0 && (
            <div>
              <div className="font-semibold mb-1">{t("Recorded changes (observations, not proven causes)")}</div>
              <ul className="m-0 pl-4 list-disc">
                {f.evidence.observedChanges.map((c, i) => <li key={i}>{fmt.date(c.date)} · {c.changeType}{c.oldValue || c.newValue ? `: ${c.oldValue || "—"} → ${c.newValue || "—"}` : ""}{c.source ? ` (${c.source})` : ""}</li>)}
              </ul>
            </div>
          )}
          {(f.limitations || []).length > 0 && (
            <div>
              <div className="font-semibold mb-1">{t("Limitations")}</div>
              <ul className="m-0 pl-4 list-disc">{f.limitations.map((l, i) => <li key={i}>{msg(t, l, fmt)}</li>)}</ul>
            </div>
          )}
          <p className="m-0 flex items-center gap-1.5 text-[11.5px] text-slate-500 dark:text-slate-400">
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            {f.narrativeSource === "AI" ? t("Metrics, locations and proposed values come from the rules; the explanation was written by AI and checked against this evidence.") : t("Metrics, locations, proposed values and explanation all come from the rules.")}
            {" "}{t("This is not a forecast: no savings or revenue are guaranteed.")}
          </p>
        </div>
      )}
    </article>
  );
}
