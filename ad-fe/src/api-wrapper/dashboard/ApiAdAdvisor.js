import axios from "axios";
import { aiRequestHeaders, handleAiCreditResponse } from "../../helper/aiCredits/aiCredits";

/**
 * AI Advertising Advisor (Dashboard). Only ApiAdvisorGenerate calls the AI — and only after the
 * user confirmed the usage details returned by ApiAdvisorPreflight. Loading saved insights,
 * preflight and feedback never use AI credits.
 */
const api = `${process.env.REACT_APP_API_BASE}/api/ad-advisor/`;
const headers = () => ({
  Authorization: `Bearer ${localStorage.getItem("sellerToken")}`,
  "Content-Type": "application/json",
  "x-skip-loader": true,
});
const post = (path, data, extra = {}) =>
  axios
    .post(`${api}${path}`, data, { headers: { ...headers(), ...(extra.headers || {}) }, skipLoader: true, signal: extra.signal })
    .then((res) => res.data)
    .catch((err) => {
      if (axios.isCancel?.(err) || err?.name === "CanceledError") return { isSuccess: false, code: "CANCELLED" };
      return err?.response?.data || { isSuccess: false, code: "NETWORK_ERROR" };
    });

/** Saved insights for the profile (no AI usage). */
export const ApiAdvisorLatest = (data) => post("latest", data);

/** Profile, marketplace, periods, billing source and estimate to show before generating (no AI usage). */
export const ApiAdvisorPreflight = (data) => post("preflight", data);

/** Generates insights: requires { profileId, preflightToken, confirmed: true }. Pass an AbortSignal to cancel. */
export const ApiAdvisorGenerate = (data, { signal } = {}) =>
  post("generate", { ...data, confirmed: true }, { signal, headers: aiRequestHeaders() }).then(handleAiCreditResponse);

/** Mark reviewed / dismiss (with reason) / restore. */
export const ApiAdvisorFeedback = (data) => post("feedback", data);
