const express = require("express");
const router = express.Router();
const { verifyToken } = require("../middleware/user.auth");
const { validateRoutePermission } = require("../middleware/routePermission");
const { SYSTEM_PAGES, PAGE_ACTIONS } = require("../constants/permissions");
const { withAiCredits } = require("../services/aiCredits/withAiCredits");
const { getLatest, getPreflight, generate, feedback } = require("../controllers/adAdvisor.controller");

// AI Advertising Advisor — Dashboard only (same page permission as the Dashboard)
const dashboard = validateRoutePermission(SYSTEM_PAGES.DASHBOARD, PAGE_ACTIONS.VIEW_ONLY);
router.post("/latest", verifyToken, dashboard, getLatest);
router.post("/preflight", verifyToken, dashboard, getPreflight);
router.post("/generate", verifyToken, dashboard, withAiCredits("AD_ADVISOR", generate));
router.post("/feedback", verifyToken, dashboard, feedback);

module.exports = router;
