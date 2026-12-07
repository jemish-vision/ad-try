const { test } = require("node:test");
const assert = require("node:assert/strict");
const { withLegacySummaries } = require("../../api-server/helper/catalogItems");

test("2022-04-01 summaries keep the 2020-12-01 field names the UI reads", () => {
    const item = { asin: "B0TEST", summaries: [{ marketplaceId: "A1", brand: "Acme", itemName: "Mug",
        browseClassification: { displayName: "Mugs", classificationId: "123" }, color: "Red", size: "L", style: "Plain" }] };
    const [summary] = withLegacySummaries(item).summaries;
    assert.equal(summary.brandName, "Acme");
    assert.equal(summary.browseNode, "123");
    assert.deepEqual([summary.colorName, summary.sizeName, summary.styleName], ["Red", "L", "Plain"]);
    assert.equal(summary.brand, "Acme");
    assert.equal(summary.itemName, "Mug");
    assert.equal(item.summaries[0].brandName, undefined, "input is not mutated");
});

test("missing values are not invented and existing legacy values win", () => {
    const [summary] = withLegacySummaries({ summaries: [{ itemName: "No brand", brandName: "Old" , brand: "New" }] }).summaries;
    assert.equal(summary.brandName, "Old");
    assert.equal("browseNode" in summary, false);
    assert.equal("colorName" in summary, false);
    assert.deepEqual(withLegacySummaries({ asin: "X" }), { asin: "X" });
    assert.equal(withLegacySummaries(undefined), undefined);
});
