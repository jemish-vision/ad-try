import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronUp, AlertTriangle, Check, X, RotateCcw, ExternalLink, Copy, ArrowRight } from "lucide-react";
import {
  TYPE_LABELS, PRIORITY_LABELS, CONFIDENCE_LABELS, MATCH_LABELS,
  METRIC_LABELS, DISMISS_REASONS, msg, formatMetric, navigationFor,
} from "./aiAdvisorText";

const STATUS_LABELS = { ENABLED: "Enabled", PAUSED: "Paused", ARCHIVED: "Archived" };
const PRIORITY_CLS = {
  HIGH: "text-rose-700 bg-rose-50 dark:text-rose-300 dark:bg-rose-950/40",
  MEDIUM: "text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950/40",
  LOW: "text-slate-600 bg-slate-100 dark:text-slate-300 dark:bg-white/[0.06]",
};
const TYPE_ACCENT = {
  WASTED_SPEND: "border-l-rose-400",
  UNDERPERFORMING_CAMPAIGN: "border-l-amber-400",
  BUDGET_REALLOCATION: "border-l-violet-400",
  BID_OPTIMIZATION: "border-l-sky-400",
  WINNING_KEYWORD: "border-l-emerald-400",
};
const chip = "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap";
const iconBtn = "h-7 w-7 rounded-md inline-flex items-center justify-center text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-white/[0.06] hover:text-slate-800 dark:hover:text-slate-100 transition-colors disabled:opacity-50";
const textBtn = "h-7 px-2 rounded-md text-[12px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors disabled:opacity-50";
const btn = "h-8 px-2.5 rounded-lg text-[12px] font-semibold inline-flex items-center gap-1.5 border border-slate-200 dark:border-white/10 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/[0.04] transition-colors disabled:opacity-50";

const ROLE_LABELS = {
  TARGET: "This item",
  CAMPAIGN: "Campaign",
  SOURCE: "Search term (source)",
  DESTINATION: "Add it here",
  DONOR: "Donor: lower this budget",
  RECEIVER: "Receiver: raise this budget",
  SEARCH_TERM: "Search term behind it",
  VARIANT: "Similar search (variant)",
  CONTRIBUTOR: "Largest contributor",
};

const nameOf = (l = {}) => l.query || l.keywordText || l.expression || l.asin || l.adGroupName || l.campaignName || "—";

/** Small table: one row per item; each cell shows the current value with the previous one under it. */
function ItemsTable({ items, fmt }) {
  const { t } = useTranslation();
  const cols = [["spend", "money"], ["sales", "money"], ["orders"], ["acos", "pct"], ["cvr", "pct"]];
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] text-[12px] tabular-nums" data-testid="ai-advisor-item-table">
        <thead>
          <tr className="text-[10.5px] uppercase tracking-wide text-slate-400 dark:text-slate-500">
            <th className="text-left font-semibold py-1 pr-3">{t("Item")}</th>
            {cols.map(([k]) => <th key={k} className="text-right font-semibold py-1 px-2">{t(k === "cvr" ? "Conversion" : METRIC_LABELS[k])}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-white/[0.05]">
          {items.map((item, i) => (
            <tr key={i} className="align-top">
              <td className="py-1.5 pr-3 max-w-[260px]">
                <div className="text-[10.5px] text-slate-400">{t(ROLE_LABELS[item.role] || item.role)}</div>
                <div className="text-slate-800 dark:text-slate-100 break-words">{nameOf(item.location)}</div>
              </td>
              {cols.map(([k, unit]) => (
                <td key={k} className="py-1.5 px-2 text-right">
                  <div className="font-semibold text-slate-800 dark:text-slate-100">{formatMetric(fmt, item.metrics?.[k], unit)}</div>
                  {item.comparison && item.comparison[k] !== undefined && item.comparison[k] !== null && <div className="text-[10.5px] text-slate-400">{t("was")} {formatMetric(fmt, item.comparison[k], unit)}</div>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Campaign › Ad group › keyword as small chips: the exact place to act. */
function Crumbs({ location: l = {}, t, extra }) {
  const leaf = l.entity === "SEARCH_TERM" ? `"${l.query}"`
    : l.entity === "KEYWORD" ? `"${l.keywordText}" · ${t(MATCH_LABELS[l.matchType] || l.matchType)}`
      : l.entity === "AUTO_TARGET" || l.entity === "TARGET" ? l.expression
        : l.entity === "AD_GROUP_DEFAULT_BID" ? t("Ad group default bid") : null;
  const parts = [l.campaignName, l.adGroupName, leaf].filter(Boolean);
  return (
    <span className="inline-flex flex-wrap items-center gap-1 min-w-0">
      {l.adType && <span className="px-1.5 rounded text-[10px] font-bold text-slate-500 bg-slate-100 dark:bg-white/[0.06] dark:text-slate-400">{l.adType}</span>}
      {parts.map((p, i) => (
        <React.Fragment key={i}>
          {i > 0 && <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">›</span>}
          <span className={`px-1.5 py-0.5 rounded-md text-[12px] break-words [overflow-wrap:anywhere] ${i === parts.length - 1 ? "font-semibold text-slate-900 dark:text-white bg-slate-100 dark:bg-white/[0.08]" : "text-slate-600 dark:text-slate-300"}`}>{p}</span>
        </React.Fragment>
      ))}
      {extra}
    </span>
  );
}

function Step({ n, label, children }) {
  return (
    <li className="flex gap-2.5 min-w-0">
      <span className="mt-0.5 w-5 h-5 shrink-0 rounded-full bg-slate-100 dark:bg-white/[0.08] text-[11px] font-bold text-slate-500 dark:text-slate-300 inline-flex items-center justify-center" aria-hidden="true">{n}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500 mb-0.5">{label}</div>
        {children}
      </div>
    </li>
  );
}

function Section({ title, children }) {
  return (
    <section className="space-y-1">
      <h5 className="m-0 text-[12px] font-bold text-slate-800 dark:text-slate-100">{title}</h5>
      <div className="text-[12.5px] text-slate-600 dark:text-slate-300">{children}</div>
    </section>
  );
}

export default function AiAdvisorCard({ finding, fmt, onFeedback, busy, demo, highlight, related = [], onJump }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState("NOT_RELEVANT");
  const [note, setNote] = useState("");
  const f = finding;
  const state = f.userState?.state || null;
  const items = f.items || [];
  const mainItems = items.filter((i) => !["CONTRIBUTOR", "SEARCH_TERM", "VARIANT"].includes(i.role));
  const supporting = items.filter((i) => ["CONTRIBUTOR", "SEARCH_TERM", "VARIANT"].includes(i.role));
  const primary = mainItems.find((i) => i.role !== "DESTINATION") || items[0];
  const why = f.narrative?.why || msg(t, f.defaultNarrative?.why, fmt);
  const improve = f.narrative?.improve || msg(t, f.defaultNarrative?.improve, fmt);
  const links = primary ? navigationFor(primary.location, f) : [];
  const copyQuery = primary?.location?.query;
  const id = `ai-advisor-finding-${f.id}`;
  const changeValue = (v) => (typeof v === "number" ? fmt.money(v) : t(STATUS_LABELS[String(v || "").toUpperCase()] || String(v || "—")));
  const goal = f.evidence?.goal?.acos;
  const donor = items.find((i) => i.role === "DONOR");
  const receiver = items.find((i) => i.role === "RECEIVER");
  const destination = items.find((i) => i.role === "DESTINATION");
  const groupCount = f.grouped ? (f.groupSize || mainItems.length) : 0;

  // ① where
  let where;
  if (donor && receiver) {
    const budgetRow = (label, i) => (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
        <span className="w-10 shrink-0 text-[11.5px] text-slate-400">{t(label)}</span>
        <Crumbs location={{ ...i.location, adGroupName: null }} t={t} />
        <span className="text-[12px] tabular-nums text-slate-700 dark:text-slate-200">{fmt.money(i.current?.budget)} <ArrowRight className="inline w-3 h-3 -mt-0.5" aria-hidden="true" /> <b>{fmt.money(i.proposed?.budget)}</b></span>
      </div>
    );
    where = <div className="space-y-1">{budgetRow("From", donor)}{budgetRow("To", receiver)}</div>;
  } else if (destination && primary) {
    where = (
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2 min-w-0"><span className="w-10 shrink-0 text-[11.5px] text-slate-400">{t("From")}</span><Crumbs location={primary.location} t={t} /></div>
        <div className="flex flex-wrap items-center gap-2 min-w-0"><span className="w-10 shrink-0 text-[11.5px] text-slate-400">{t("To")}</span><Crumbs location={destination.location} t={t} /></div>
      </div>
    );
  } else {
    where = <Crumbs location={primary?.location} t={t} extra={groupCount > 1 ? <span className={`${chip} text-slate-600 bg-slate-100 dark:text-slate-300 dark:bg-white/[0.06]`}>{t("{{count}} items", { count: groupCount + (f.hiddenItems || 0) })}</span> : null} />;
  }

  // campaign findings: name the keywords/targets to look at first
  const contributors = items.filter((i) => i.role === "CONTRIBUTOR" && i.location?.entity !== "PRODUCT_AD").slice(0, 2);
  // ② what we found
  const found = (f.keyMetrics || []).filter((k) => k.key !== "bid" && k.key !== "entities").slice(0, 3);
  const recentChange = (f.evidence?.observedChanges || [])[0] || null;

  return (
    <article id={id} data-testid="ai-advisor-card" aria-labelledby={`${id}-title`}
      className={`rounded-xl border border-l-4 ${TYPE_ACCENT[f.type] || "border-l-slate-300"} px-4 py-3 bg-white/70 dark:bg-white/[0.02] transition-shadow ${highlight ? "ring-2 ring-sky-400" : ""} ${state === "DISMISSED" ? "opacity-60 border-slate-200 dark:border-white/[0.06]" : "border-slate-200/80 dark:border-white/[0.08]"}`}>
      {/* header: type · priority · state */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t(TYPE_LABELS[f.type] || f.type)}</span>
        <span className={`${chip} ${PRIORITY_CLS[f.priority] || PRIORITY_CLS.MEDIUM}`}>{t(PRIORITY_LABELS[f.priority] || f.priority)}</span>
        {f.outdated && <span className={`${chip} text-amber-800 bg-amber-100 dark:text-amber-200 dark:bg-amber-900/40`} data-testid="ai-advisor-outdated"><AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />{t("Values changed since analysis")}</span>}
        {state === "REVIEWED" && <span className={`${chip} text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-950/40`}>{t("Reviewed")}</span>}
        {state === "DISMISSED" && <span className={`${chip} text-slate-600 bg-slate-100 dark:text-slate-300 dark:bg-white/[0.06]`}>{t("Dismissed")}{f.userState?.reason ? `: ${t(DISMISS_REASONS[f.userState.reason] || f.userState.reason)}` : ""}</span>}
      </div>
      <h4 id={`${id}-title`} className="m-0 mt-1 text-[14px] font-bold text-slate-900 dark:text-white">{msg(t, f.title, fmt)}</h4>

      {/* the flow: where → what we found → what to do */}
      <ol className="m-0 mt-2.5 p-0 list-none space-y-2.5">
        <Step n={1} label={t("Where to change")}>
          <div data-testid="ai-advisor-where" aria-label={t("Where to make this change")}>{where}</div>
          {contributors.length > 0 && (
            <div className="mt-1 flex flex-wrap items-center gap-1 text-[12px]" data-testid="ai-advisor-start-with">
              <span className="text-slate-500 dark:text-slate-400">{t("Start with:")}</span>
              {contributors.map((c, i) => <span key={i} className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-white/[0.08] font-semibold text-slate-800 dark:text-slate-100 break-words [overflow-wrap:anywhere]">{nameOf(c.location)}</span>)}
            </div>
          )}
        </Step>
        {found.length > 0 && (
          <Step n={2} label={t("What we found")}>
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 items-baseline tabular-nums" data-testid="ai-advisor-found">
              {found.map((k) => (
                <React.Fragment key={k.key}>
                  <span className="text-[12px] text-slate-500 dark:text-slate-400">{t(METRIC_LABELS[k.key] || k.key)}</span>
                  <span className="text-[12.5px] text-slate-700 dark:text-slate-200">
                    {k.from !== undefined && k.from !== null ? (
                      <>
                        {formatMetric(fmt, k.from, k.unit)} <ArrowRight className="inline w-3 h-3 -mt-0.5 text-slate-400" aria-hidden="true" /> <b className="text-[13.5px] text-slate-900 dark:text-white">{formatMetric(fmt, k.value, k.unit)}</b>
                        {Number.isFinite(k.changePct) && <span className="ml-1.5 text-[11.5px] font-semibold text-rose-600 dark:text-rose-400">{k.changePct < 0 ? "▼" : "▲"} {fmt.pct(Math.abs(k.changePct))}</span>}
                      </>
                    ) : (
                      <>
                        <b className="text-[13.5px] text-slate-900 dark:text-white">{formatMetric(fmt, k.value, k.unit)}</b>
                        {/acos/i.test(k.key) && goal ? <span className="text-[11.5px] text-slate-400"> · {t("goal {{value}}", { value: fmt.pct(goal) })}</span> : null}
                      </>
                    )}
                  </span>
                </React.Fragment>
              ))}
            </div>
            {recentChange && (
              <p className="m-0 mt-1 text-[11.5px] text-slate-500 dark:text-slate-400" data-testid="ai-advisor-recent-change">
                {t("Recent change (may be related):")} {fmt.date(recentChange.date)} · {recentChange.changeType}{recentChange.oldValue || recentChange.newValue ? ` ${recentChange.oldValue || "—"} → ${recentChange.newValue || "—"}` : ""}
              </p>
            )}
          </Step>
        )}
        <Step n={found.length > 0 ? 3 : 2} label={t("What to do")}>
          <p className="m-0 text-[13px] text-slate-900 dark:text-slate-100">{msg(t, f.nextStep, fmt)}</p>
        </Step>
      </ol>

      {/* footer */}
      <div className="mt-2.5 pt-2 border-t border-slate-100 dark:border-white/[0.05] flex items-center gap-1">
        <button type="button" className={textBtn} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={`${id}-evidence`} data-demo-allow>
          {open ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}{open ? t("Hide analysis") : t("Full analysis")}
        </button>
        <span className="flex-1" />
        {links[0] && (
          <Link to={links[0].to} className={textBtn} data-demo-allow>
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />{t(links[0].label)}
          </Link>
        )}
        {state !== "REVIEWED" && state !== "DISMISSED" && (
          <button type="button" className={iconBtn} title={t("Mark reviewed")} aria-label={t("Mark reviewed")} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => onFeedback(f, "REVIEWED")}>
            <Check className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        {state === "REVIEWED" && (
          <button type="button" className={iconBtn} title={t("Undo review")} aria-label={t("Undo review")} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => onFeedback(f, "RESTORE")}>
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        {state !== "DISMISSED" ? (
          <button type="button" className={iconBtn} title={t("Dismiss")} aria-label={t("Dismiss")} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => setDismissing((v) => !v)} aria-expanded={dismissing}>
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        ) : (
          <button type="button" className={iconBtn} title={t("Restore")} aria-label={t("Restore")} disabled={busy} data-demo-block={demo ? true : undefined} onClick={() => onFeedback(f, "RESTORE")}>
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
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

      {/* full analysis, in reading order */}
      {open && (
        <div id={`${id}-evidence`} className="mt-3 space-y-3.5">
          {f.outdated && (f.changes || []).length > 0 && (
            <p className="m-0 text-[12px] text-amber-800 dark:text-amber-200">
              {t("Changed since the analysis:")} {(f.changes || []).map((c) => `${t(c.field === "bid" || c.field === "defaultBid" ? "bid" : c.field === "budget" ? "budget" : "status")} ${changeValue(c.saved)} → ${c.current === null ? t("not found") : changeValue(c.current)}`).join("; ")}. {t("Refresh AI insights before acting on this card.")}
            </p>
          )}
          <Section title={t("Why it matters")}>{why}</Section>
          <Section title={t("Expected effect and trade-offs")}>
            {improve}
            {f.reviewAfter && <span className="block mt-0.5 text-[11.5px] text-slate-400">{t("Review again after")} {fmt.date(f.reviewAfter)}</span>}
          </Section>
          <Section title={t("Evidence")}>
            {f.type !== "UNDERPERFORMING_CAMPAIGN" && <p className="m-0">{msg(t, f.basis, fmt)}</p>}
            <p className="m-0 mt-1 text-[11.5px] text-slate-400">
              {f.evidence?.periods ? `${fmt.date(f.evidence.periods.start)} – ${fmt.date(f.evidence.periods.end)}` : ""}
              {f.evidence?.periods?.compStart ? ` · ${t("Compared with")} ${fmt.date(f.evidence.periods.compStart)} – ${fmt.date(f.evidence.periods.compEnd)}` : ""}
              {goal ? ` · ${t("ACOS goal")} ${fmt.pct(goal)} (${t(f.evidence.goal.source === "CAMPAIGN_TARGET" ? "campaign target" : f.evidence.goal.source === "PROFILE_TARGET" ? "profile target" : "account average (no target set)")})` : ""}
              {` · ${t(CONFIDENCE_LABELS[f.confidence] || f.confidence)}`}
            </p>
            <div className="mt-2 space-y-1.5" data-testid="ai-advisor-item-data">
              {f.type === "UNDERPERFORMING_CAMPAIGN" && f.evidence?.periods?.matureEnd && f.evidence.periods.matureEnd < f.evidence.periods.end && (
                <div className="text-[11.5px] text-slate-500 dark:text-slate-400" data-testid="ai-advisor-mature-note">{t("Figures up to {{date}}: orders for the latest days are still being attributed.", { date: fmt.date(f.evidence.periods.matureEnd) })}</div>
              )}
              <ItemsTable items={[...mainItems, ...supporting].filter((item) => item.metrics)} fmt={fmt} />
              {f.type === "BUDGET_REALLOCATION" && f.action?.kind === "TRANSFER_BUDGET" && <div className="text-[11.5px] text-slate-500 dark:text-slate-400">{t("Total configured daily budget: unchanged.")}</div>}
              {primary?.inheritedCount > 1 && <div className="text-[11.5px] text-slate-500 dark:text-slate-400">{t("This default bid is used by {{count}} keywords/targets in the ad group without their own bid.", { count: primary.inheritedCount })}</div>}
            </div>
            {(f.evidence?.observedChanges || []).length > 0 && (
              <div className="mt-2">
                <div className="text-[11.5px] font-semibold">{t("Recorded changes (observations, not proven causes)")}</div>
                <ul className="m-0 pl-4 list-disc text-[12px]">
                  {f.evidence.observedChanges.map((c, i) => <li key={i}>{fmt.date(c.date)} · {c.changeType}{c.oldValue || c.newValue ? `: ${c.oldValue || "—"} → ${c.newValue || "—"}` : ""}</li>)}
                </ul>
              </div>
            )}
          </Section>
          {(f.limitations || []).length > 0 && (
            <Section title={t("Limitations")}>
              <ul className="m-0 pl-4 list-disc space-y-0.5 text-[12px]">
                {f.limitations.map((l, i) => <li key={i}>{msg(t, l, fmt)}</li>)}
              </ul>
              <p className="m-0 mt-1 text-[11.5px] text-slate-400">{t("This is not a forecast: no savings or revenue are guaranteed.")}</p>
            </Section>
          )}
          {(links.length > 1 || copyQuery || related.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {links.slice(1).map((l) => (
                <Link key={l.kind} to={l.to} className={btn} data-demo-allow><ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />{t(l.label)}</Link>
              ))}
              {copyQuery && (
                <button type="button" className={btn} data-demo-allow onClick={() => navigator.clipboard?.writeText(copyQuery)} title={t("The search terms page can't be opened filtered; copy the term and search for it there.")}>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />{t("Copy search term")}
                </button>
              )}
              {related.map((r) => (
                <button key={r.id} type="button" className={btn} onClick={() => onJump?.(r.id)} data-demo-allow>{t("Related findings")}: {t(TYPE_LABELS[r.type])}</button>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
