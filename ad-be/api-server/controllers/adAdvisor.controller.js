/**
 * AI Advertising Advisor (Dashboard). Read endpoints never call the AI; only /generate does,
 * after the user confirmed the usage details from /preflight. Nothing is changed on Amazon.
 */
const svc = require("../services/adAdvisor/adAdvisor.service");
const mock = require("../services/adAdvisor/adAdvisor.mock");
const { write_logs } = require("../../winston/utility/logger");

const isDemo = (req) => Boolean(req.user?.isMockUser || req.isMockTestingUser);

function fail(res, err, where) {
  if (err instanceof svc.AdvisorError) {
    const { code, message, runId, billing } = err;
    return res.status(200).json({ isSuccess: false, code, message, ...(runId ? { runId } : {}), ...(billing ? { billing } : {}) });
  }
  write_logs({ message: `[adAdvisor] ${where}: ${err?.message}`, log_type: "error" });
  return res.status(200).json({ isSuccess: false, code: "ADVISOR_ERROR", message: "Something went wrong. Please try again." });
}

/** Saved insights (no AI usage). */
exports.getLatest = async (req, res) => {
  try {
    if (isDemo(req)) return res.status(200).json({ isSuccess: true, data: mock.latestPayload() });
    const scope = await svc.resolveScope(req, req.body?.profileId);
    return res.status(200).json({ isSuccess: true, data: await svc.latest(scope) });
  } catch (err) {
    return fail(res, err, "getLatest");
  }
};

/** Profile, marketplace, periods, billing source and estimate shown before generating (no AI usage). */
exports.getPreflight = async (req, res) => {
  try {
    if (isDemo(req)) return res.status(200).json({ isSuccess: true, data: mock.preflightPayload() });
    const scope = await svc.resolveScope(req, req.body?.profileId);
    return res.status(200).json({ isSuccess: true, data: await svc.preflight(scope) });
  } catch (err) {
    return fail(res, err, "getPreflight");
  }
};

/** Generate / refresh insights: requires { confirmed: true, preflightToken }. Metered by withAiCredits("AD_ADVISOR"). */
exports.generate = async (req, res) => {
  try {
    if (isDemo(req)) return res.status(200).json({ isSuccess: false, code: "DEMO_READ_ONLY", message: "Generating insights is not available in demo mode." });
    const scope = await svc.resolveScope(req, req.body?.profileId);
    await svc.generate(req, res, scope, req.body || {}); // responds itself (and sets the audit details first)
    return undefined;
  } catch (err) {
    if (res.headersSent) return undefined;
    return fail(res, err, "generate");
  }
};

/** Mark reviewed / dismiss (with reason) / restore a saved finding. */
exports.feedback = async (req, res) => {
  try {
    if (isDemo(req)) return res.status(200).json({ isSuccess: true, data: { findingId: req.body?.findingId, after: req.body?.action === "RESTORE" ? null : { state: req.body?.action, reason: req.body?.reason || null } } });
    const scope = await svc.resolveScope(req, req.body?.profileId);
    const out = await svc.feedback(scope, req.body || {});
    req.auditChange = { resourceType: "ai advisor finding", resourceId: out.findingId, organizationId: scope.organizationId, previousValue: out.before, newValue: out.after };
    return res.status(200).json({ isSuccess: true, data: out });
  } catch (err) {
    return fail(res, err, "feedback");
  }
};
