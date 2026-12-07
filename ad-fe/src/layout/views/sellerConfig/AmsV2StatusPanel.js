import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Loader2, Radio } from "lucide-react";
import { Button } from "../../../components/ui/button";
import { ApiConnectAmsV2, ApiGetAmsV2Status } from "../../../api-wrapper/ApiAdsConfig";

const ACTIVATION_REFRESH_MS = 30000;
const performanceSubscription = status => status?.subscriptions?.find(subscription => subscription.datasetId === "ads-performance-v1");
const ACTIVATION_PROGRESS = {
    WAITING_FOR_DATA: "waiting-for-data",
    ACTIVATING: "activating",
    NEEDS_ATTENTION: "needs-attention",
};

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
    const activationState = ACTIVATION_PROGRESS[status.activation?.state];
    if (activationState) return activationState;
    const allowed = (status.accounts || []).some((a) => a.v2Allowed);
    const subscriptionState = performanceSubscription(status)?.localState;
    const active = subscriptionState === "ACTIVE";
    if (["PENDING", "CREATE_PENDING", "CREATE_UNKNOWN"].includes(subscriptionState)) return "pending";
    if (!allowed || !active) return "not-connected";
    const sources = status.sources || [];
    if (sources.some((s) => s.performance === "V2")) return "live";
    if (sources.some((s) => s.management === "V2")) return "budget-v2";
    return "shadow";
}

const STATE_TEXT = {
    off: "V2 is switched off",
    "not-connected": "Not connected to V2 yet",
    pending: "V2 connection is awaiting confirmation",
    "waiting-for-data": "Waiting for V2 data",
    activating: "Activating V2 reports",
    "needs-attention": "V2 activation needs attention",
    shadow: "V2 connected (reports still use V1)",
    live: "Live: some reports come from V2",
    "budget-v2": "Budget tracking from V2 (reports still use V1)",
    unknown: "V2 status could not be loaded",
};
const ACTIVATION_HELP = {
    "waiting-for-data": "AdvertiseIQ will switch reports to V2 automatically once enough data arrives and passes validation.",
    activating: "AdvertiseIQ is validating and preparing V2 data for reports. This status updates automatically.",
    "needs-attention": "V2 activation is paused. Contact your AdvertiseIQ administrator for help.",
};

const AmsV2ProfileStatus = ({ configId, profileId, canUpdateSettings }) => {
    const { t } = useTranslation();
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [connecting, setConnecting] = useState(false);
    const [connectError, setConnectError] = useState("");
    const [refresh, setRefresh] = useState(0);
    const canConnect = canUpdateSettings && status?.canConnect === true;
    const state = failed ? "unknown" : overallState(status);
    const activationPending = state === "waiting-for-data" || state === "activating";

    useEffect(() => {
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
    }, [configId, profileId, refresh]);

    useEffect(() => {
        if (!activationPending) return undefined;
        let cancelled = false;
        let timer;
        const refreshActivation = async () => {
            try {
                const res = await ApiGetAmsV2Status({ configId, profileId });
                if (!cancelled && res?.isSuccess && res.data) setStatus(res.data);
            } catch {
                // Keep the last visible status and retry a transient refresh failure.
            } finally {
                if (!cancelled) timer = setTimeout(refreshActivation, ACTIVATION_REFRESH_MS);
            }
        };
        timer = setTimeout(refreshActivation, ACTIVATION_REFRESH_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [activationPending, configId, profileId]);

    const connect = async () => {
        if (!canConnect || connecting) return;
        setConnecting(true);
        setConnectError("");
        try {
            const res = await ApiConnectAmsV2({ configId, profileId });
            if (res?.isSuccess && res.data) {
                setStatus(res.data);
                return;
            }
            if (!res?.isSuccess) setConnectError(res?.message || t("Could not connect to V2. Check the subscription status before trying again."));
        } catch {
            setConnectError(t("Could not connect to V2. Check the subscription status before trying again."));
        } finally {
            setConnecting(false);
        }
        setLoading(true);
        setRefresh((current) => current + 1);
    };

    const subscription = performanceSubscription(status);
    const account = status?.accounts?.[0];
    const canActivateReports = status?.autoActivationEnabled === true && subscription?.localState === "ACTIVE";

    return (
        <section id="ams-v2-status" className="group-card ams-v2-card" aria-labelledby="ams-v2-title" data-testid="ams-v2-status">
            <div className="ams-v2-header">
                <div className="group-icon-wrap ams-v2-icon"><Radio size={18} aria-hidden="true" /></div>
                <div className="ams-v2-heading">
                    <h3 className="group-label" id="ams-v2-title">{t("Amazon Marketing Stream V2")}</h3>
                    <div className="ams-v2-state" data-state={state} role="status" data-testid="ams-v2-state">
                        <span className="ams-v2-state-dot" aria-hidden="true" />
                        {loading ? t("Loading V2 status...") : t(STATE_TEXT[state])}
                    </div>
                </div>
                {!loading && !failed && canConnect && (
                    <Button type="button" variant="outline" size="sm" className="ams-v2-connect"
                        aria-describedby="ams-v2-connect-help" disabled={connecting} onClick={connect}>
                        {connecting ? <Loader2 className="ams-v2-spinner" size={16} aria-hidden="true" /> : <Link2 size={16} aria-hidden="true" />}
                        {connecting
                            ? t(canActivateReports ? "Activating..." : "Connecting...")
                            : t(canActivateReports ? "Activate V2 Reports" : "Connect V2")}
                    </Button>
                )}
            </div>
            {!loading && status && !failed && (
                <>
                    <dl className="ams-v2-details">
                        <div className="ams-v2-account">
                            <dt>{t("Global Account")}</dt>
                            <dd data-testid="ams-v2-account">
                                {account ? `${account.advertiserAccountId} (${account.realm})${account.v2Allowed ? "" : ` · ${t("Not allowed into V2")}`}` : "—"}
                            </dd>
                        </div>
                        <div>
                            <dt>{t("Subscription")}</dt>
                            <dd data-testid="ams-v2-subscription">{subscription ? subscription.localState : t("No V2 subscription")}</dd>
                        </div>
                        <div>
                            <dt>{t("Last data received")}</dt>
                            <dd data-testid="ams-v2-last-data">{relativeAge(status.lastDataAt, t)}</dd>
                        </div>
                        <div>
                            <dt>{t("Reports source")}</dt>
                            <dd data-testid="ams-v2-sources">{(status.sources || []).map((s) => `${s.adProduct} ${s.performance}`).join(" · ")}</dd>
                        </div>
                        <div>
                            <dt>{t("Budget tracking source")}</dt>
                            <dd>{(status.sources || []).map((s) => `${s.adProduct} ${s.management}`).join(" · ")}</dd>
                        </div>
                    </dl>
                    {canConnect && (
                        <p className="ams-v2-note" id="ams-v2-connect-help">{canActivateReports
                            ? t("V2 is already subscribed for this profile. Activate V2 Reports switches reports automatically once V2 data passes validation.")
                            : (status.autoActivationEnabled
                                ? t("Connect V2 verifies this profile’s Amazon Ads account and starts its V2 subscription. Reports switch automatically after V2 data passes validation.")
                                : t("Connect V2 verifies this profile’s Amazon Ads account and starts its V2 subscription. Reports continue using their current source."))}</p>
                    )}
                    {ACTIVATION_HELP[state] && (
                        <p className="ams-v2-note">{t(status.activation?.message || ACTIVATION_HELP[state])}</p>
                    )}
                    {canUpdateSettings && !canConnect && status.connectUnavailableReason && (
                        <p className="ams-v2-note">{t(status.connectUnavailableReason)}</p>
                    )}
                </>
            )}
            {connectError && <p role="alert" className="ams-v2-note ams-v2-error">{connectError}</p>}
        </section>
    );
};

const AmsV2StatusPanel = ({ show, configId, profileId, canUpdateSettings = false }) => (
    show && configId && profileId
        ? <AmsV2ProfileStatus key={JSON.stringify([configId, profileId])} configId={configId} profileId={profileId} canUpdateSettings={canUpdateSettings} />
        : null
);

export default AmsV2StatusPanel;
