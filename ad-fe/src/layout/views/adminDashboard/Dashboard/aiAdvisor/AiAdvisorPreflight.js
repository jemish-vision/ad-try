import React from "react";
import { useTranslation } from "react-i18next";
import { Loader2, KeyRound, Wallet, Info } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../../../../../components/ui/dialog";
import { Button } from "../../../../../components/ui/button";
import { AD_TYPE_LABELS } from "./aiAdvisorText";

const PROVIDER_LABELS = { anthropic: "Anthropic (Claude)", openai: "OpenAI", gemini: "Google Gemini" };

/**
 * Shown before every generation: what will be analysed and how it is billed. Nothing is
 * generated until the user presses "Continue". Cancel during generation aborts the request.
 */
export default function AiAdvisorPreflight({ open, preflight, loading, generating, error, fmt, onContinue, onCancel, isRefresh }) {
  const { t } = useTranslation();
  const p = preflight;
  const b = p?.billing;
  const row = (label, value) => (
    <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-white/[0.06] last:border-0">
      <span className="text-slate-500 dark:text-slate-400">{label}</span>
      <span className="text-right font-medium text-slate-800 dark:text-slate-100">{value}</span>
    </div>
  );
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="max-w-[540px] w-[95vw] premium-modal modal-content p-0 overflow-hidden bg-white dark:bg-slate-900 border-none gap-0" onInteractOutside={(e) => e.preventDefault()} id="ai-advisor-preflight">
        <DialogHeader className="modal-header border-b border-gray-200 dark:border-slate-800 p-4">
          <DialogTitle className="modal-title font-bold text-lg text-slate-900 dark:text-slate-50">
            {isRefresh ? t("Refresh AI insights") : t("Generate AI insights")}
          </DialogTitle>
        </DialogHeader>
        <div className="p-4 text-[13px] space-y-3">
          {loading || !p ? (
            <div className="flex items-center gap-2 text-slate-500" role="status"><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />{t("Loading the details...")}</div>
          ) : (
            <>
              <div>
                {row(t("Profile"), p.profile?.name || p.profile?.profileId)}
                {row(t("Marketplace"), [p.profile?.countryCode, p.profile?.currencyCode].filter(Boolean).join(" · ") || "—")}
                {row(t("Analysis period"), `${fmt.date(p.periods?.start)} – ${fmt.date(p.periods?.end)}`)}
                {row(t("Compared with"), `${fmt.date(p.periods?.compStart)} – ${fmt.date(p.periods?.compEnd)}`)}
                {row(t("Ad types with data"), Object.entries(p.latestDataDates || {}).filter(([, d]) => d).map(([k]) => t(AD_TYPE_LABELS[k] || k)).join(", ") || t("None"))}
              </div>
              {p.periods?.stale && <p className="m-0 text-amber-700 dark:text-amber-300 text-[12px]">{t("The newest report data is {{days}} days old; results will be marked as based on stale data.", { days: p.periods.dataAgeDays })}</p>}
              {!p.hasData && <p className="m-0 text-amber-700 dark:text-amber-300 text-[12px]">{t("No advertising report data was found for this profile yet, so there is nothing to analyse.")}</p>}
              <div className="rounded-lg border border-slate-200 dark:border-white/10 px-3 py-2.5 space-y-1.5" id="ai-advisor-billing">
                <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                  {b?.source === "OWN_KEY" ? <KeyRound className="w-4 h-4" aria-hidden="true" /> : <Wallet className="w-4 h-4" aria-hidden="true" />}
                  {b?.source === "OWN_KEY" ? t("Billed to your organization's own API key") : t("Billed to your AI credits")}
                </div>
                <div className="text-slate-600 dark:text-slate-300 text-[12.5px]">
                  {t("AI provider: {{provider}}", { provider: PROVIDER_LABELS[b?.provider] || b?.provider || "—" })}{b?.model ? ` · ${b.model}` : ""}
                </div>
                {b?.source === "OWN_KEY" ? (
                  <div className="text-[12.5px] text-slate-600 dark:text-slate-300">{t("No AI credits are used; your provider bills your organization for about {{input}} input and up to {{output}} output tokens at most.", { input: fmt.num(b.estimate?.maxInputTokens), output: fmt.num(b.estimate?.maxOutputTokens) })}</div>
                ) : b?.estimate ? (
                  <div className="text-[12.5px] text-slate-600 dark:text-slate-300">
                    {t("Up to {{credits}} credits are held while it runs; you are charged only for the tokens actually used (at most {{input}} input and {{output}} output tokens).", { credits: fmt.num(b.estimate.maxCredits), input: fmt.num(b.estimate.maxInputTokens), output: fmt.num(b.estimate.maxOutputTokens) })}
                    {b.walletAvailable !== null && b.walletAvailable !== undefined && <> {t("Available now: {{credits}} credits.", { credits: fmt.num(b.walletAvailable) })}</>}
                  </div>
                ) : (
                  <div className="text-[12.5px] text-slate-600 dark:text-slate-300">{t("A usage estimate is not available right now; usage is recorded in AI Credits after the run.")}</div>
                )}
                <div className="text-[11.5px] text-slate-500 dark:text-slate-400">{t("If the run fails or is cancelled, nothing is charged and your previous insights stay.")}</div>
              </div>
              <p className="m-0 flex items-start gap-1.5 text-[11.5px] text-slate-500 dark:text-slate-400"><Info className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />{t("Only a small, rule-selected summary of your data is sent to the AI. Nothing is changed in Amazon Ads.")}</p>
              {p.running && <p className="m-0 text-amber-700 dark:text-amber-300 text-[12px]">{t("Insights are already being generated for this profile. Please wait for them to finish.")}</p>}
              {error && <p className="m-0 text-rose-700 dark:text-rose-300 text-[12.5px]" role="alert">{error}</p>}
              {generating && <p className="m-0 flex items-center gap-2 text-slate-600 dark:text-slate-300" role="status"><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />{t("Analysing your campaigns... this can take up to a minute.")}</p>}
            </>
          )}
        </div>
        <div className="flex justify-end gap-2 border-t border-gray-200 dark:border-slate-800 p-3">
          <Button type="button" variant="outline" onClick={onCancel} id="ai-advisor-cancel">{generating ? t("Cancel generation") : t("Cancel")}</Button>
          <Button type="button" onClick={onContinue} disabled={loading || generating || !p || !p.hasData || Boolean(p.running) || !p.preflightToken} id="ai-advisor-continue" data-demo-block>
            {generating ? <Loader2 className="w-4 h-4 animate-spin mr-1.5" aria-hidden="true" /> : null}
            {t("Continue and generate")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
