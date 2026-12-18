const { validateRoutePermission } = require("../middleware/routePermission");
const { SYSTEM_PAGES, PAGE_ACTIONS } = require("../constants/permissions");
const express = require("express");
const router = express.Router();
const { verifyToken } = require("../middleware/user.auth");
const { runRecommendationSnapshot, getRules, getRuleById, updateRules, addRules, statusChange, deleteRule, getRecommendation, getRecommendationData, deleteRecommendation, applyRuleRecommendation, cronRecommendationSnapshot, getTotalRecommendationCount, exportRecommandationRule, importRecommandationRule, bulkUpdateRuleDateFilter, copyRulesToProfiles, reorderRecommendations } = require("../controllers/recommendation.controller");
const { AdTypeModels } = require("../middleware/adTypeModel.middleware");
const { withAllAdTypesItemList } = require("../helper/allAdTypeHandler");
const { uploadExcelFile } = require("../helper/excelFileUpload");
const { verifyCronAuth } = require("../middleware/cron.auth");

// Per-rule recommendation items. A rule's grid (Campaign/Targeting/Search Term/
// Placement) is partitioned by ad type, so under "All" fetch every type's items,
// combine them (new rows first), paginate, and sum the count fields. Search-term
// and placement rules naturally yield SP+SB only.
const allRecommendationData = withAllAdTypesItemList(getRecommendationData, {
  dataKey: "data",
  countFields: ["count", "totalRecords", "validCount", "lessThanOneCount", "totalAllRecords"],
  totalKey: "totalRecords",
  pageNoKey: "currentPage",
  perPageKey: "perPage",
  totalPagesKey: "totalPages",
  boundedPage: req => req.body?.targetingModal === true,
});

router.post("/runRecommendationSnapshot", verifyToken, verifyCronAuth, runRecommendationSnapshot);
router.post("/cronRecommendationSnapshot", verifyToken, verifyCronAuth, cronRecommendationSnapshot);

// Organization-wide tags for recommendation configurations, managed in Recommendation → Tag Management.
// List: View Only · Create: Create · Rename: Update · Delete (also removes it from every configuration): Remove.
const { getTags, createTag, renameTag, deleteTag } = require("../controllers/recommendationTag.controller");
router.post("/tags", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.VIEW_ONLY), getTags);
router.post("/tags/create", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.CREATE), createTag);
router.post("/tags/rename", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), renameTag);
router.post("/tags/delete", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.REMOVE), deleteTag);

router.post("/getRules", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.VIEW_ONLY), getRules);
router.post("/getRuleById/:id", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.VIEW_ONLY), getRuleById);
router.post("/updateRules/:id", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), updateRules);
router.post("/bulkUpdateRuleDateFilter", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), bulkUpdateRuleDateFilter);
router.post("/copyRulesToProfiles", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), copyRulesToProfiles);
router.post("/addRules", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.CREATE), addRules);
router.post("/statusChange", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), statusChange);
router.post("/deleteRule/:id", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.REMOVE), deleteRule);

router.post("/exportRecommandationRule", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), exportRecommandationRule);
router.post("/importRecommandationRule", uploadExcelFile, verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.CREATE), importRecommandationRule);

router.post("/getRecommendation", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.VIEW_ONLY), AdTypeModels, getRecommendation);
router.post("/reorderRecommendations", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), reorderRecommendations);
router.post("/getTotalRecommendationCount", verifyToken, AdTypeModels, getTotalRecommendationCount);
router.post("/getRecommendationData/:ruleId", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.VIEW_ONLY), AdTypeModels, allRecommendationData);
router.post("/deleteRecommendation/:ruleId", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.REMOVE), AdTypeModels, deleteRecommendation);

router.post("/applyRuleRecommendation/:ruleId", verifyToken, validateRoutePermission(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE), AdTypeModels, applyRuleRecommendation);

module.exports = router;
