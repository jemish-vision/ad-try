import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiGetAmsV2Status } from "../../../api-wrapper/ApiAdsConfig";

/**
 * Read-only AMS V2 status for one Ads profile, shown in the subscription screen below the V1
 * datasets: connection, subscription state, last data received, and whether reports and budget
 * tracking come from V1 or V2. V2 is managed with the backend scripts (see the AMS V2 runbook).
 */

export function relativeAge(value, t, now = Date.now()) {
    if (!value) return t("Never");
    const minutes = Math.max(0, Math.round((now - new Date(value).getTime()) / 60000));
    if (minutes < 60) return t("{{minutes}} min ago", { minutes });
    const hours = Math.round(minutes / 60);
    if (hours < 48) return t("{{hours}} h ago", { hours });
    return t("{{days}} d ago", { days: Math.round(hours / 24) });
}

export function overallState(status) {
    if (!status) return "unknown";
    if (!status.enabled) return "off";
    const allowed = (status.accounts || []).some((a) => a.v2Allowed);
    const active = (status.subscriptions || []).some((s) => s.localState === "ACTIVE");
    if (!allowed || !active) return "not-connected";
    const sources = status.sources || [];
    if (sources.some((s) => s.performance === "V2")) return "live";
    if (sources.some((s) => s.management === "V2")) return "budget-v2";
    return "shadow";
}

const STATE_TEXT = {
    off: "V2 is switched off",
    "not-connected": "Not connected to V2 yet",
    shadow: "Collecting in shadow mode (reports still use V1)",
    live: "Live: some reports come from V2",
    "budget-v2": "Budget tracking from V2 (reports still use V1)",
    unknown: "V2 status could not be loaded",
};
const STATE_COLOR = { off: "#64748b", "not-connected": "#64748b", shadow: "#2374F2", "budget-v2": "#0ea5e9", live: "#10b981", unknown: "#ef4444" };

const AmsV2StatusPanel = ({ show, configId, profileId }) => {
    const { t } = useTranslation();
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!show || !configId || !profileId) return undefined;
        let cancelled = false;
        setLoading(true);
        setFailed(false);
        ApiGetAmsV2Status({ configId, profileId })
            .then((res) => {
                if (cancelled) return;
                if (res?.isSuccess) setStatus(res.data);
                else setFailed(true);
            })
            .catch(() => { if (!cancelled) setFailed(true); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [show, configId, profileId]);

    const state = failed ? "unknown" : overallState(status);
    const subscription = status?.subscriptions?.[0];
    const account = status?.accounts?.[0];

    return (
        <div id="ams-v2-status" className="group-card" style={{ marginTop: 12 }} data-testid="ams-v2-status">
            <div className="group-header" style={{ cursor: "default" }}>
                <div className="group-icon-wrap" style={{ background: "rgba(35, 116, 242, 0.12)" }}>🛰️</div>
                <div className="group-label-wrap">
                    <div className="group-label">{t("Amazon Marketing Stream V2")}</div>
                    <div className="group-count" style={{ color: STATE_COLOR[state] }} data-testid="ams-v2-state">
                        {loading ? t("Loading V2 status...") : t(STATE_TEXT[state])}
                    </div>
                </div>
            </div>
            {!loading && status && !failed && (
                <div style={{ padding: "0 14px 12px", fontSize: "0.78rem", display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px" }}>
                    <span className="text-slate-500">{t("Global Account")}</span>
                    <span data-testid="ams-v2-account">
                        {account ? `${account.advertiserAccountId} (${account.realm})${account.v2Allowed ? "" : ` · ${t("Not allowed into V2")}`}` : "-"}
                    </span>
                    <span className="text-slate-500">{t("Subscription")}</span>
                    <span data-testid="ams-v2-subscription">{subscription ? subscription.localState : t("No V2 subscription")}</span>
                    <span className="text-slate-500">{t("Last data received")}</span>
                    <span data-testid="ams-v2-last-data">{relativeAge(status.lastDataAt, t)}</span>
                    <span className="text-slate-500">{t("Reports source")}</span>
                    <span data-testid="ams-v2-sources">{(status.sources || []).map((s) => `${s.adProduct} ${s.performance}`).join(" · ")}</span>
                    <span className="text-slate-500">{t("Budget tracking source")}</span>
                    <span>{(status.sources || []).map((s) => `${s.adProduct} ${s.management}`).join(" · ")}</span>
                </div>
            )}
        </div>
    );
};

export default AmsV2StatusPanel;
