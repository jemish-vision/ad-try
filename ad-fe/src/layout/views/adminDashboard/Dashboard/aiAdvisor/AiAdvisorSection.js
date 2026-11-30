import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sparkles, RefreshCw, AlertTriangle, Lock, CheckCircle2, Info, Loader2, Clock } from "lucide-react";
import Toast from "../../../../../common/helper/toast/Toast";
import { ApiAdvisorLatest, ApiAdvisorPreflight, ApiAdvisorGenerate, ApiAdvisorFeedback } from "../../../../../api-wrapper/dashboard/ApiAdAdvisor";
import { isAiKeyError, aiKeyErrorMessage, isCreditsExhausted, notifyAiCreditsChanged } from "../../../../../helper/aiCredits/aiCredits";
import AiAdvisorCard from "./AiAdvisorCard";
import AiAdvisorPreflight from "./AiAdvisorPreflight";
import { makeFormatters, TYPE_LABELS, AD_TYPE_LABELS } from "./aiAdvisorText";

const INITIAL_CARDS = 5;
const PRI = { HIGH: 3, MEDIUM: 2, LOW: 1 };
const ERRORS = {
  PROFILE_NOT_ALLOWED: "You don't have access to AI insights for this profile.",
  PROFILE_REQUIRED: "Select an advertising profile to see AI insights.",
  ALREADY_RUNNING: "Insights are already being generated for this profile. Please wait for them to finish.",
  BILLING_CHANGED: "How this request is billed changed since you opened this window. Review the details below and continue again.",
  PREFLIGHT_EXPIRED: "These details expired. Review them again and continue.",
  PREFLIGHT_MISMATCH: "These details were for a different profile. Review them again and continue.",
  PREFLIGHT_USED: "These details were already used for a generation. Review them again to generate once more.",
  BUSY: "Too many insight generations are running right now. Please try again in a minute.",
  TIMED_OUT: "Generating insights took too long. Your previous insights are still shown; please try again.",
  AI_INVALID_OUTPUT: "The AI returned an unusable response. Nothing was saved or charged; please try again.",
  DEMO_READ_ONLY: "Generating insights is not available in demo mode.",
  CONFIRMATION_REQUIRED: "Review the usage details and continue to generate insights.",
  NETWORK_ERROR: "The server could not be reached. Please try again.",
};
const PARTIAL_REASONS = {
  DATA_STALE: "the newest report data is more than 3 days old",
  TARGETS_TRUNCATED: "only the 5,000 keywords/targets with the most spend were checked",
  SEARCH_TERMS_TRUNCATED: "only the 6,000 search terms with the most spend were checked",
  NO_DATA: "no advertising report data was found",
};
const LETTER_TYPES = { A: "WASTED_SPEND", B: "UNDERPERFORMING_CAMPAIGN", C: "BUDGET_REALLOCATION", D: "BID_OPTIMIZATION", E: "WINNING_KEYWORD" };

export default function AiAdvisorSection({ profileId, currencyCode }) {
  const { t, i18n } = useTranslation();
  const fmt = useMemo(() => makeFormatters(i18n.language, currencyCode), [i18n.language, currencyCode]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [highlight, setHighlight] = useState(null);
  const [dialog, setDialog] = useState({ open: false, preflight: null, loading: false, generating: false, error: null });
  const abortRef = useRef(null);
  const demo = Boolean(data?.demo) || localStorage.getItem("isMockUser") === "true";

  const errorText = (res) => {
    if (isAiKeyError(res)) return aiKeyErrorMessage(res);
    if (isCreditsExhausted(res)) return t("You've run out of AI credits for this month.");
    return t(ERRORS[res?.code] || "Insights could not be generated. Your previous insights are still shown.");
  };

  // Saved insights only — never generates anything.
  const load = useCallback(async () => {
    if (!profileId) { setLoading(false); setData(null); return; }
    setLoading(true);
    setLoadError(null);
    const res = await ApiAdvisorLatest({ profileId });
    if (res?.isSuccess) setData(res.data);
    else { setData(null); setLoadError(res?.code || "LOAD_FAILED"); }
    setLoading(false);
  }, [profileId]);
  useEffect(() => { load(); }, [load]);

  // while another tab/user's generation runs, re-read the saved state (read-only)
  useEffect(() => {
    if (!data?.running || dialog.generating) return undefined;
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, [data?.running, dialog.generating, load]);

  const openDialog = async () => {
    setDialog({ open: true, preflight: null, loading: true, generating: false, error: null });
    const res = await ApiAdvisorPreflight({ profileId });
    setDialog((d) => ({ ...d, loading: false, preflight: res?.isSuccess ? res.data : null, error: res?.isSuccess ? null : errorText(res) }));
  };
  const cancel = () => {
    if (abortRef.current) abortRef.current.abort();
    abortRef.current = null;
    setDialog({ open: false, preflight: null, loading: false, generating: false, error: null });
  };
  const generate = async () => {
    const token = dialog.preflight?.preflightToken;
    if (!token) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setDialog((d) => ({ ...d, generating: true, error: null }));
    const res = await ApiAdvisorGenerate({ profileId, preflightToken: token, lang: (i18n.language || "en").slice(0, 2) }, { signal: controller.signal });
    abortRef.current = null;
    if (res?.code === "CANCELLED") return; // closed by the user
    if (res?.isSuccess) {
      setData(res.data);
      setShowAll(false);
      setDialog({ open: false, preflight: null, loading: false, generating: false, error: null });
      notifyAiCreditsChanged();
      Toast.success(t("AI insights updated"));
      return;
    }
    if (["BILLING_CHANGED", "PREFLIGHT_EXPIRED", "PREFLIGHT_USED", "PREFLIGHT_MISMATCH"].includes(res?.code)) {
      const pf = await ApiAdvisorPreflight({ profileId });
      setDialog((d) => ({ ...d, generating: false, preflight: pf?.isSuccess ? pf.data : d.preflight, error: errorText(res) }));
      return;
    }
    setDialog((d) => ({ ...d, generating: false, error: errorText(res) }));
    load(); // show the latest saved state (e.g. "last refresh failed")
  };

  const feedback = async (finding, action, extra = {}) => {
    setBusy(true);
    const res = await ApiAdvisorFeedback({ profileId, runId: data?.run?.runId, findingId: finding.id, action, ...extra });
    setBusy(false);
    if (!res?.isSuccess) { Toast.error(t(ERRORS[res?.code] || "This change could not be saved.")); return; }
    const state = action === "RESTORE" ? null : { state: action, reason: extra.reason || null, note: extra.note || null };
    setData((d) => ({ ...d, findings: d.findings.map((f) => (f.fingerprint === finding.fingerprint ? { ...f, userState: state } : f)) }));
  };
  const jumpTo = (id) => {
    setShowAll(true);
    setHighlight(id);
    setTimeout(() => document.getElementById(`ai-advisor-finding-${id}`)?.scrollIntoView?.({ behavior: "smooth", block: "center" }), 50);
    setTimeout(() => setHighlight(null), 2500);
  };

  const findings = data?.findings || [];
  const active = findings.filter((f) => f.userState?.state !== "DISMISSED").sort((a, b) => (PRI[b.priority] || 0) - (PRI[a.priority] || 0));
  const dismissed = findings.filter((f) => f.userState?.state === "DISMISSED");
  const shown = showAll ? active : active.slice(0, INITIAL_CARDS);
  const run = data?.run;
  const hasRun = Boolean(run);
  const byId = new Map(findings.map((f) => [f.id, f]));
  const coverage = run?.coverage?.summary || null;
  const coverageLine = coverage ? Object.entries(coverage).map(([letter, s]) => ({
    type: LETTER_TYPES[letter],
    total: s.total,
    insufficient: s.outcomes?.INSUFFICIENT_DATA || 0,
    unsupported: s.outcomes?.UNSUPPORTED || 0,
  })) : [];

  const header = (
    <div className="flex items-start justify-between gap-3 flex-wrap px-4 py-3.5 border-b border-slate-100 dark:border-white/5">
      <div className="min-w-0">
        <h3 className="m-0 flex items-center gap-2 text-[15px] font-bold text-slate-900 dark:text-white tracking-tight">
          <Sparkles className="w-4 h-4 text-[#2374F2]" aria-hidden="true" />{t("AI Advertising Advisor")}
          {demo && <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">{t("Demo data")}</span>}
        </h3>
        <p className="m-0 mt-0.5 text-[12px] text-slate-500 dark:text-slate-400">{t("Specific next steps for wasted spend, underperforming campaigns, budgets, bids and winning keywords. Suggestions only: nothing is changed in Amazon Ads.")}</p>
      </div>
      <button type="button" id="ai-advisor-generate" onClick={openDialog} disabled={!profileId || loading || Boolean(data?.running) || loadError === "PROFILE_NOT_ALLOWED"} data-demo-block
        className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12.5px] font-semibold text-white bg-[#2374F2] hover:bg-[#1b63d6] disabled:opacity-50">
        {hasRun ? <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> : <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />}
        {hasRun ? t("Refresh AI insights") : t("Generate AI insights")}
      </button>
    </div>
  );

  let body;
  if (loading) {
    body = <div className="p-4 space-y-3" role="status" aria-label={t("Loading...")}>{[0, 1, 2].map((i) => <div key={i} className="h-24 rounded-xl bg-slate-100 dark:bg-white/[0.04] animate-pulse" />)}</div>;
  } else if (loadError) {
    body = (
      <div className="p-6 text-center text-[13px] text-slate-600 dark:text-slate-300" id="ai-advisor-error">
        {loadError === "PROFILE_NOT_ALLOWED" || loadError === "PROFILE_REQUIRED" ? <Lock className="w-6 h-6 mx-auto mb-2 text-slate-400" aria-hidden="true" /> : <AlertTriangle className="w-6 h-6 mx-auto mb-2 text-amber-500" aria-hidden="true" />}
        <p className="m-0">{t(ERRORS[loadError] || "Saved insights could not be loaded.")}</p>
        {!["PROFILE_NOT_ALLOWED", "PROFILE_REQUIRED"].includes(loadError) && <button type="button" onClick={load} className="mt-2 text-[12.5px] font-semibold text-[#2374F2]" data-demo-allow>{t("Try again")}</button>}
      </div>
    );
  } else if (!hasRun) {
    body = (
      <div className="p-6 text-center max-w-[620px] mx-auto" id="ai-advisor-first-use">
        {data?.running ? (
          <p className="m-0 flex items-center justify-center gap-2 text-[13px] text-slate-600 dark:text-slate-300" role="status"><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />{t("Insights are being generated for this profile...")}</p>
        ) : (
          <>
            <Sparkles className="w-7 h-7 mx-auto mb-2 text-[#2374F2]" aria-hidden="true" />
            <p className="m-0 text-[14px] font-semibold text-slate-800 dark:text-slate-100">{t("No AI insights yet for this profile")}</p>
            <p className="m-0 mt-1 text-[12.5px] text-slate-500 dark:text-slate-400">{t("Generate them when you want: you'll see the period, the profile and how it is billed before anything runs. Saved insights are shown on your next visits without new AI usage.")}</p>
          </>
        )}
        {data?.lastFailure && <p className="m-0 mt-2 text-[12px] text-rose-600 dark:text-rose-300">{t("The last generation did not finish ({{code}}).", { code: data.lastFailure.error?.code || data.lastFailure.status })}</p>}
      </div>
    );
  } else {
    body = (
      <div className="p-4 space-y-3">
        <div id="ai-advisor-meta" data-testid="ai-advisor-meta" className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-slate-500 dark:text-slate-400">
          <span>{t("Profile")}: <b className="text-slate-700 dark:text-slate-200">{run.profile?.name || run.profile?.profileId || "—"}</b>{run.profile?.countryCode ? ` · ${run.profile.countryCode}` : ""}</span>
          <span>{t("Analysis period")}: <b className="text-slate-700 dark:text-slate-200">{fmt.date(run.periods?.start)} – {fmt.date(run.periods?.end)}</b></span>
          <span>{t("Compared with")}: {fmt.date(run.periods?.compStart)} – {fmt.date(run.periods?.compEnd)}</span>
          <span className="inline-flex items-center gap-1"><Clock className="w-3 h-3" aria-hidden="true" />{t("Last analyzed")}: {fmt.dateTime(run.completedAt)}</span>
          {run.billing && <span>{run.billing.source === "OWN_KEY" ? t("Billed to your own API key") : t("Billed to AI credits")}</span>}
        </div>
        {data.newDataAvailable && <div className="flex items-start gap-2 rounded-lg border border-sky-200 dark:border-sky-800/40 bg-sky-50/70 dark:bg-sky-950/30 px-3 py-2 text-[12px] text-sky-800 dark:text-sky-200" id="ai-advisor-stale"><Info className="w-4 h-4 shrink-0" aria-hidden="true" />{t("New report data has arrived since this analysis. These insights may be out of date; refresh them when you're ready.")}</div>}
        {run.partial && <div className="flex items-start gap-2 rounded-lg border border-amber-200 dark:border-amber-800/40 bg-amber-50/70 dark:bg-amber-950/30 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-200"><AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />{t("Partial analysis: {{reasons}}.", { reasons: (run.partialReasons || []).map((r) => t(PARTIAL_REASONS[r] || r)).join("; ") })}</div>}
        {data.lastFailure && <div className="flex items-start gap-2 rounded-lg border border-rose-200 dark:border-rose-800/40 bg-rose-50/70 dark:bg-rose-950/30 px-3 py-2 text-[12px] text-rose-800 dark:text-rose-200" role="status"><AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />{t("The last refresh did not finish ({{code}}); the previous insights below are still valid for their period.", { code: data.lastFailure.error?.code || data.lastFailure.status })}</div>}
        {data.running && <p className="m-0 flex items-center gap-2 text-[12px] text-slate-600 dark:text-slate-300" role="status"><Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />{t("A refresh is running for this profile...")}</p>}

        {active.length === 0 ? (
          <div className="py-6 text-center" id="ai-advisor-no-findings">
            <CheckCircle2 className="w-7 h-7 mx-auto mb-2 text-emerald-500" aria-hidden="true" />
            <p className="m-0 text-[14px] font-semibold text-slate-800 dark:text-slate-100">{findings.length ? t("All findings are dismissed") : t("No findings that need action")}</p>
            <p className="m-0 mt-1 text-[12.5px] text-slate-500 dark:text-slate-400">{t("The checks below found nothing specific enough to act on for this period.")}</p>
          </div>
        ) : (
          <div id="ai-advisor-cards" className="cq space-y-3">
            {shown.map((f) => (
              <div key={f.id}>
                <AiAdvisorCard finding={f} fmt={fmt} onFeedback={feedback} busy={busy} demo={demo} highlight={highlight === f.id} />
                {(f.relatedFindingIds || []).filter((id) => byId.has(id)).length > 0 && (
                  <div className="mt-1 ml-2 text-[11.5px] text-slate-500 dark:text-slate-400">
                    {t("Related:")}{" "}
                    {f.relatedFindingIds.filter((id) => byId.has(id)).map((id) => (
                      <button key={id} type="button" className="mr-2 font-semibold text-[#2374F2] hover:underline" onClick={() => jumpTo(id)} data-demo-allow>{t(TYPE_LABELS[byId.get(id).type])}</button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {active.length > INITIAL_CARDS && (
            <button type="button" id="ai-advisor-view-all" className="text-[12.5px] font-semibold text-[#2374F2]" onClick={() => setShowAll((v) => !v)} data-demo-allow aria-expanded={showAll}>
              {showAll ? t("Show fewer") : t("View all ({{count}})", { count: active.length })}
            </button>
          )}
          {dismissed.length > 0 && (
            <button type="button" className="text-[12.5px] font-semibold text-slate-500" onClick={() => setShowDismissed((v) => !v)} data-demo-allow aria-expanded={showDismissed}>
              {showDismissed ? t("Hide dismissed") : t("Show dismissed ({{count}})", { count: dismissed.length })}
            </button>
          )}
        </div>
        {showDismissed && <div className="space-y-3 cq">{dismissed.map((f) => <AiAdvisorCard key={f.id} finding={f} fmt={fmt} onFeedback={feedback} busy={busy} demo={demo} />)}</div>}

        {coverageLine.length > 0 && (
          <details id="ai-advisor-coverage" data-testid="ai-advisor-coverage" className="text-[12px] text-slate-500 dark:text-slate-400">
            <summary className="cursor-pointer font-semibold">{t("What was checked")}</summary>
            <ul className="m-0 mt-1.5 pl-4 list-disc space-y-0.5">
              {coverageLine.map((c) => (
                <li key={c.type}>{t(TYPE_LABELS[c.type])}: {t("{{total}} cases checked; {{insufficient}} had too little data; {{unsupported}} not supported for their ad type.", { total: c.total, insufficient: c.insufficient, unsupported: c.unsupported })}</li>
              ))}
              <li>{t("Ad types analysed: {{types}}.", { types: (run.coverage?.adTypes || []).map((x) => t(AD_TYPE_LABELS[x] || x)).join(", ") || "—" })}</li>
              {run.selection && <li>{t("{{shown}} of {{candidates}} possible findings are shown; the rest were lower priority, merged into another card or left out by the AI.", { shown: run.selection.shown ?? findings.length, candidates: run.selection.candidates })}</li>}
            </ul>
          </details>
        )}
      </div>
    );
  }

  return (
    <section id="dashboard-ai-advisor" aria-label={t("AI Advertising Advisor")} className="w-full">
      <div className="dg-root rounded-2xl overflow-hidden flex flex-col">
        {header}
        {body}
      </div>
      <AiAdvisorPreflight
        open={dialog.open}
        preflight={dialog.preflight}
        loading={dialog.loading}
        generating={dialog.generating}
        error={dialog.error}
        fmt={fmt}
        isRefresh={hasRun}
        onContinue={generate}
        onCancel={cancel}
      />
    </section>
  );
}
