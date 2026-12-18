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

module.exports = { notificationIndexes, nullableSearchTermIndex, pendingRecommendationIndex };
