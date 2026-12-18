const notificationIndexes = [
  [{ configId: 1, profileId: 1, createdAt: -1, _id: -1 }, { name: "notification_profile_page" }],
  [{ configId: 1, profileId: 1, seen: 1 }, { name: "notification_profile_seen" }],
];

const nullableSearchTermIndex = [{ configId: 1, profileId: 1, reportDate: -1 }, {
  name: "search_terms_nullable_identity_by_date",
  partialFilterExpression: { $or: ["campaignId", "adGroupId", "keywordId", "searchTerm"].map(field => ({ [field]: null })) },
}];

const pendingRecommendationIndex = [
  { configId: 1, profileId: 1, userId: 1, ruleSchema: 1, ruleId: 1, type: 1, updatedAt: -1, _id: -1 },
  { name: "pending_recommendation_receipts", partialFilterExpression: { pendingSyncOperationId: { $exists: true } } },
];

// Phase 0: lets the "already applied by a rule" search-term lookup in recommendation.controller.js use an index
// instead of scanning recommandationcampaignbyrules once per search-term row.
const appliedSearchTermByRuleIndex = [
  { profileId: 1, campaignId: 1, adGroupId: 1, searchTerm: 1 },
  { name: "applied_search_term_by_rule" },
];

// Phase 0: reportBatchWriter.service.js reconcileStagedRuns queries reports by status only.
const reportStatusReconcileIndex = [{ status: 1, createdAt: -1 }, { name: "report_status_reconcile" }];

// Phase 0: the rule-engine campaign pipelines read the latest copy of each campaign
// (campaignId match, newest updatedAt first). Without this the server sorts every daily copy.
const campaignLatestStatusIndex = [{ campaignId: 1, updatedAt: -1 }, { name: "campaign_latest_status" }];

module.exports = {
  notificationIndexes,
  nullableSearchTermIndex,
  pendingRecommendationIndex,
  appliedSearchTermByRuleIndex,
  reportStatusReconcileIndex,
  campaignLatestStatusIndex,
};
