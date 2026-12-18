const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  normalizeDealAccountType,
  buildDealScopeFilter,
  normalizeDealPerformance,
} = require("../../api-server/helper/dealPerformance.helper");

test("deal account type normalizes Seller and Vendor profiles", () => {
  assert.equal(normalizeDealAccountType({ type: "vendor" }), "VENDOR");
  assert.equal(normalizeDealAccountType({ type: "sp" }), "SELLER");
});

test("deal scope keeps legacy Seller rows while isolating Vendor rows", () => {
  assert.deepEqual(buildDealScopeFilter({
    configId: "config-1",
    profileId: "123",
    accountType: "SELLER",
  }), {
    configId: "config-1",
    profileId: 123,
    $or: [
      { accountType: "SELLER" },
      { accountType: { $exists: false } },
      { accountType: null },
    ],
  });
  assert.deepEqual(buildDealScopeFilter({
    configId: "config-1",
    profileId: "123",
    accountType: "VENDOR",
    vendorId: "vendor-1",
  }), {
    configId: "config-1",
    profileId: 123,
    accountType: "VENDOR",
    vendorId: "vendor-1",
  });
});

test("Vendor deal normalization filters products and recomputes scoped totals", () => {
  const deal = normalizeDealPerformance({
    promotionId: " promo-1 ",
    glanceViews: 500,
    unitsSold: 50,
    revenue: 1000,
    includedProducts: [
      { asin: "A1", productGlanceViews: 10, productUnitsSold: 2, productRevenue: 30 },
      { asin: "B2", productGlanceViews: 90, productUnitsSold: 8, productRevenue: 70 },
    ],
  }, {
    configId: "config-1",
    profileId: 123,
    accountType: "VENDOR",
    vendorId: "vendor-1",
    allowedAsins: ["A1"],
  });

  assert.equal(deal.promotionId, "promo-1");
  assert.equal(deal.accountType, "VENDOR");
  assert.equal(deal.vendorId, "vendor-1");
  assert.deepEqual(deal.includedProducts.map(({ asin }) => asin), ["A1"]);
  assert.deepEqual(
    { glanceViews: deal.glanceViews, unitsSold: deal.unitsSold, revenue: deal.revenue },
    { glanceViews: 10, unitsSold: 2, revenue: 30 }
  );
});

test("Vendor deal normalization omits promotions outside the profile ASIN scope", () => {
  const deal = normalizeDealPerformance({
    promotionId: "promo-2",
    includedProducts: [{ asin: "B2" }],
  }, {
    configId: "config-1",
    profileId: 123,
    accountType: "VENDOR",
    allowedAsins: ["A1"],
  });

  assert.equal(deal, null);
});
