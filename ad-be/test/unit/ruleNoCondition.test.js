const test = require("node:test");
const assert = require("node:assert/strict");
const {
  NO_CONDITION_VALUE,
  MAX_NO_CONDITION_SEARCH_TERM_CAMPAIGNS,
  isNoConditionRule,
  validateNoConditionSearchTermCampaigns,
  chunkArray,
  aggregateNoConditionCampaignChunks,
  checkLowStockInChunks,
} = require("../../api-server/helper/ruleNoCondition.helper");

test("isNoConditionRule detects empty conditions and NO_CONDITION marker", () => {
  assert.equal(isNoConditionRule({ conditions: [], query: { SP: "", SB: "", SD: "" } }), true);
  assert.equal(
    isNoConditionRule({ conditions: [{ conditionType: NO_CONDITION_VALUE }], query: {} }),
    true
  );
  assert.equal(
    isNoConditionRule({
      conditions: [{ conditionType: "Spend", conditionOperator: "GREATER_THAN", conditionValue: 10 }],
      query: { SP: '{"spend":{"$gt":10}}' },
    }),
    false
  );
  assert.equal(
    isNoConditionRule({ conditions: [], query: { SP: '{"spend":{"$gt":10}}' } }),
    false
  );
});

test("validateNoConditionSearchTermCampaigns requires at least 1 campaign with no upper cap", () => {
  assert.match(
    validateNoConditionSearchTermCampaigns({
      conditions: [],
      query: {},
      campaignIds: { SP: [], SB: [], SD: [] },
    }),
    /at least one campaign/i
  );

  const manyCampaigns = Array.from({ length: MAX_NO_CONDITION_SEARCH_TERM_CAMPAIGNS + 25 }, (_, i) => i + 1);
  assert.equal(
    validateNoConditionSearchTermCampaigns({
      conditions: [],
      query: {},
      campaignIds: { SP: manyCampaigns, SB: [], SD: [] },
    }),
    null
  );
});

test("No Condition aggregation runs the caller's full pipeline in bounded campaign chunks", async () => {
  const ids = Array.from({ length: 1200 }, (_, i) => i + 1);
  ids.push(1200);
  assert.equal(chunkArray(ids, 500).length, 3);

  const chunkSizesSeen = [];
  const dateRangesSeen = [];
  const mockModel = {
    aggregate(pipeline) {
      const inList = pipeline[0].$match.campaignId.$in;
      chunkSizesSeen.push(inList.length);
      dateRangesSeen.push(pipeline[0].$match.reportDate);
      return {
        allowDiskUse: async () => inList.map((id) => ({ campaignId: id, status: "ENABLED" })),
      };
    },
  };

  const rows = await aggregateNoConditionCampaignChunks({
    model: mockModel,
    campaignIds: ids,
    chunkSize: 500,
    buildPipeline: (campaignIds) => [
      { $match: { campaignId: { $in: campaignIds }, reportDate: { $gte: "2026-12-01", $lte: "2026-12-10" } } },
      { $group: { _id: "$campaignId", spend: { $sum: "$spend" } } },
    ],
  });

  assert.deepEqual(chunkSizesSeen, [500, 500, 200]);
  assert.deepEqual(dateRangesSeen, Array(3).fill({ $gte: "2026-12-01", $lte: "2026-12-10" }));
  assert.equal(rows.length, 1200);
});

test("checkLowStockInChunks aggregates low stock ids across chunks", async () => {
  const calls = [];
  const lowStock = await checkLowStockInChunks({
    checkFn: async (_cfg, _pid, chunk) => {
      calls.push(chunk.length);
      return { lowStockCampaigns: [{ campaignId: chunk[0] }] };
    },
    configId: "cfg",
    profileId: 123,
    campaignIds: [1, 2, 3, 4, 5],
    currentDate: "2026-12-10",
    type: "SP",
    chunkSize: 2,
  });

  assert.deepEqual(calls, [2, 2, 1]);
  assert.deepEqual([...lowStock], [1, 3, 5]);
});
