const { test } = require("node:test");
const assert = require("node:assert/strict");
const { suppressTargetingHistoryEchoes } = require("../../api-server/helper/targetingHistoryEchoes");

const base = Date.parse("2026-12-03T08:00:55Z");
const bid = (changeSource, seconds, extra = {}) => ({
    campaignId: 12, adGroupId: 13, targetId: "K-14", changeType: "Update Targeting Bid",
    previousValue: 5, updatedValue: 7, lastChangeDate: new Date(base + seconds * 1000), changeSource, ...extra,
});

test("a nearby Amazon API echo is hidden even across a minute boundary", () => {
    const recommendation = bid("Recommendation", 0);
    const echo = bid("Amazon API", 8, { targetId: "14" });
    assert.deepEqual(suppressTargetingHistoryEchoes([echo, recommendation]), [recommendation]);
});

test("different targets, distant events, and distinct source changes remain visible", () => {
    const rows = [bid("Recommendation", 0), bid("Amazon API", 3, { adGroupId: 99 }),
        bid("Amazon API", 70), bid("Recommendation", 95)];
    assert.deepEqual(suppressTargetingHistoryEchoes(rows), rows.slice(0, 2).concat(rows[3]));
    assert.deepEqual(suppressTargetingHistoryEchoes(rows.slice(0, 3)), rows.slice(0, 3));
});

test("one recommendation explains one echo and a reversal prevents suppression", () => {
    const local = bid("Recommendation", 0);
    const first = bid("Amazon API", 4);
    const second = bid("Amazon API", 7);
    assert.deepEqual(suppressTargetingHistoryEchoes([local, first, second]), [local, second]);
    const reverse = bid("Rule", 2, { previousValue: 7, updatedValue: 5 });
    assert.deepEqual(suppressTargetingHistoryEchoes([local, reverse, first]), [local, reverse, first]);
});
