const normalizeDealAccountType = (profile) =>
    String(profile?.type || profile?.accountType || "").toUpperCase() === "VENDOR"
        ? "VENDOR"
        : "SELLER";

const buildDealScopeFilter = ({ configId, profileId, accountType, vendorId }) => ({
    ...(configId ? { configId } : {}),
    profileId: Number(profileId),
    ...(accountType === "VENDOR"
        ? {
            accountType: "VENDOR",
            ...(vendorId ? { vendorId } : {}),
        }
        : {
            $or: [
                { accountType: "SELLER" },
                { accountType: { $exists: false } },
                { accountType: null },
            ],
        }),
});

const normalizeDealPerformance = (
    promotion,
    { configId, profileId, accountType = "SELLER", vendorId, allowedAsins = null }
) => {
    const promotionId = String(promotion?.promotionId || "").trim();
    if (!promotionId) {
        throw new Error("Deals performance row is missing promotionId.");
    }

    const products = (Array.isArray(promotion.includedProducts) ? promotion.includedProducts : [])
        .map((product) => ({
            asin: product.asin,
            productName: product.productName,
            productGlanceViews: Number(product.productGlanceViews) || 0,
            productUnitsSold: Number(product.productUnitsSold) || 0,
            productRevenue: Number(product.productRevenue) || 0,
            productRevenueCurrencyCode: product.productRevenueCurrencyCode,
        }));

    let includedProducts = products;
    if (Array.isArray(allowedAsins)) {
        const allowedSet = new Set(allowedAsins.map((asin) => String(asin || "").trim()).filter(Boolean));
        includedProducts = products.filter((product) => allowedSet.has(String(product.asin || "").trim()));
        if (includedProducts.length === 0) return null;
    }

    const scopedTotals = Array.isArray(allowedAsins)
        ? {
            glanceViews: includedProducts.reduce((total, product) => total + product.productGlanceViews, 0),
            unitsSold: includedProducts.reduce((total, product) => total + product.productUnitsSold, 0),
            revenue: includedProducts.reduce((total, product) => total + product.productRevenue, 0),
        }
        : {
            glanceViews: Number(promotion.glanceViews) || 0,
            unitsSold: Number(promotion.unitsSold) || 0,
            revenue: Number(promotion.revenue) || 0,
        };

    return {
        configId,
        profileId: Number(profileId),
        accountType,
        vendorId: accountType === "VENDOR" ? vendorId || null : null,
        promotionId,
        marketplaceId: promotion.marketplaceId,
        merchantId: promotion.merchantId,
        promotionName: promotion.promotionName,
        type: promotion.type,
        status: promotion.status,
        ...scopedTotals,
        revenueCurrencyCode: promotion.revenueCurrencyCode,
        startDateTime: promotion.startDateTime ? new Date(promotion.startDateTime) : null,
        endDateTime: promotion.endDateTime ? new Date(promotion.endDateTime) : null,
        createdDateTime: promotion.createdDateTime ? new Date(promotion.createdDateTime) : null,
        lastUpdatedDateTime: promotion.lastUpdatedDateTime ? new Date(promotion.lastUpdatedDateTime) : null,
        includedProducts,
    };
};

module.exports = {
    normalizeDealAccountType,
    buildDealScopeFilter,
    normalizeDealPerformance,
};
