/**
 * Synthetic Finance fixtures (no real orders, SKUs, claims or amounts): one India window described twice,
 * as Finance v0 FinancialEvents and as Finances 2024-06-19 transactions, plus the reviewed-style mapping the
 * adapter needs to turn the second into the first. The v2024 breakdown names are made up for the test: Amazon
 * does not document them, so a real mapping must come from a reviewed live sample.
 */
const ORDER = "111-0000001-0000001";
const DEFERRED_ORDER = "111-0000002-0000002";
const inr = (amount) => ({ CurrencyAmount: amount, CurrencyCode: "INR" });
const cur = (amount) => ({ currencyAmount: amount, currencyCode: "INR" });
const leaf = (type, amount) => ({ breakdownType: type, breakdownAmount: cur(amount), breakdowns: [] });
const group = (type, children) => ({ breakdownType: type, breakdownAmount: cur(Math.round(children.reduce((s, c) => s + c.breakdownAmount.currencyAmount, 0) * 100) / 100), breakdowns: children });

const v0Window = {
    ShipmentEventList: [{ AmazonOrderId: ORDER, SellerOrderId: "S-TEST-1", MarketplaceName: "Amazon.in", PostedDate: "2026-11-01T05:00:00Z",
        ShipmentItemList: [{ OrderItemId: "OI-00001", SellerSKU: "SKU-TEST-A", QuantityShipped: 2,
            ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: inr(500) }, { ChargeType: "Tax", ChargeAmount: inr(90) },
                { ChargeType: "ShippingCharge", ChargeAmount: inr(40) }, { ChargeType: "TCS-IGST", ChargeAmount: inr(-5) }],
            ItemFeeList: [{ FeeType: "Commission", FeeAmount: inr(-50) }, { FeeType: "FixedClosingFee", FeeAmount: inr(-10) },
                { FeeType: "TechnologyFee", FeeAmount: inr(-2) }, { FeeType: "FBAPerUnitFulfillmentFee", FeeAmount: inr(-30) }],
            PromotionList: [{ PromotionType: "ShippingPromotion", PromotionAmount: inr(-40) }, { PromotionType: "ShippingTaxPromotion", PromotionAmount: inr(-7.2) }],
            ItemTaxWithheldList: [{ TaxesWithheld: [{ ChargeType: "ItemTDS", ChargeAmount: inr(-5) }] }] }] }],
    RefundEventList: [{ AmazonOrderId: ORDER, SellerOrderId: "S-TEST-1", MarketplaceName: "Amazon.in", PostedDate: "2026-11-01T08:00:00Z",
        ShipmentItemAdjustmentList: [{ OrderAdjustmentItemId: "OA-00001", SellerSKU: "SKU-TEST-A", QuantityShipped: 1,
            ItemChargeAdjustmentList: [{ ChargeType: "Principal", ChargeAmount: inr(-500) }, { ChargeType: "Tax", ChargeAmount: inr(-90) }],
            ItemFeeAdjustmentList: [{ FeeType: "Commission", FeeAmount: inr(40) }] }] }],
    ServiceFeeEventList: [{ AmazonOrderId: ORDER, FeeList: [{ FeeType: "MFNPostageFee", FeeAmount: inr(-60) }] }],
    ProductAdsPaymentEventList: [{ postedDate: "2026-11-01T06:00:00Z", invoiceId: "INV-TEST-1", baseValue: inr(-100), taxValue: inr(-18), transactionValue: inr(-118) }],
    AdjustmentEventList: [],
    SAFETReimbursementEventList: [{ PostedDate: "2026-11-01T07:00:00Z", SAFETClaimId: "CLAIM-TEST-1", ReasonCode: "TEST-REASON", ReimbursedAmount: inr(300),
        SAFETReimbursementItemList: [{ itemChargeList: [{ ChargeType: "ProductCharges", ChargeAmount: inr(300) }], productDescription: "Test mug", quantity: "1" }] }],
};

const orderIds = (orderId) => [{ relatedIdentifierName: "ORDER_ID", relatedIdentifierValue: orderId }];
const v2024Window = [
    { transactionId: "TX-SHIP-1", transactionType: "Shipment", transactionStatus: "RELEASED", description: "Order Payment", postedDate: "2026-11-01T05:00:00Z",
        relatedIdentifiers: orderIds(ORDER), marketplaceDetails: { marketplaceId: "A21TJRUUN4KGV", marketplaceName: "Amazon.in" }, totalAmount: cur(480.8),
        items: [{ description: "Test mug", totalAmount: cur(480.8),
            relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "OI-00001" }],
            contexts: [{ contextType: "ProductContext", sku: "SKU-TEST-A", asin: "B0TEST0001", quantityShipped: 2, fulfillmentNetwork: "MFN" }],
            breakdowns: [
                group("ProductCharges", [leaf("Principal", 500), leaf("Tax", 90), leaf("ShippingCharge", 40)]),
                group("AmazonFees", [leaf("Commission", -50), leaf("FixedClosingFee", -10), leaf("TechnologyFee", -2), leaf("FBAPerUnitFulfillmentFee", -30)]),
                group("Promotions", [leaf("ShippingPromotion", -40), leaf("ShippingTaxPromotion", -7.2)]),
                group("Taxes", [leaf("TCS-IGST", -5), leaf("TDS", -5)]),
            ] }] },
    { transactionId: "TX-REFUND-1", transactionType: "Refund", transactionStatus: "RELEASED", description: "Refund Order", postedDate: "2026-11-01T08:00:00Z",
        relatedIdentifiers: orderIds(ORDER), marketplaceDetails: { marketplaceId: "A21TJRUUN4KGV", marketplaceName: "Amazon.in" }, totalAmount: cur(-550),
        items: [{ totalAmount: cur(-550),
            relatedIdentifiers: [{ itemRelatedIdentifierName: "ORDER_ADJUSTMENT_ITEM_ID", itemRelatedIdentifierValue: "OA-00001" }],
            contexts: [{ contextType: "ProductContext", sku: "SKU-TEST-A", quantityShipped: 1 }],
            breakdowns: [group("ProductCharges", [leaf("Principal", -500), leaf("Tax", -90)]), group("AmazonFees", [leaf("Commission", 40)])] }] },
    { transactionId: "TX-FEE-1", transactionType: "ServiceFee", transactionStatus: "RELEASED", postedDate: "2026-11-01T09:00:00Z",
        relatedIdentifiers: orderIds(ORDER), totalAmount: cur(-60), breakdowns: [group("AmazonFees", [leaf("MFNPostageFee", -60)])] },
    { transactionId: "TX-ADS-1", transactionType: "ProductAdsPayment", transactionStatus: "RELEASED", postedDate: "2026-11-01T06:00:00Z",
        relatedIdentifiers: [{ relatedIdentifierName: "INVOICE_ID", relatedIdentifierValue: "INV-TEST-1" }], totalAmount: cur(-118),
        breakdowns: [group("Advertising", [leaf("Base", -100), leaf("Tax", -18)])] },
    { transactionId: "TX-DEFERRED-1", transactionType: "Shipment", transactionStatus: "DEFERRED", postedDate: "2026-11-01T10:00:00Z",
        relatedIdentifiers: orderIds(DEFERRED_ORDER), totalAmount: cur(99), contexts: [{ contextType: "DeferredContext", deferralReason: "DD7", maturityDate: "2026-11-08T00:00:00Z" }],
        items: [{ totalAmount: cur(99), breakdowns: [group("ProductCharges", [leaf("Principal", 99)])] }] },
];

const SAMPLE = "Synthetic test mapping (not evidence for production)";
const reviewedMapping = {
    orderTypes: { Shipment: "shipment", Refund: "refund", ServiceFee: "serviceFee" },
    nonOrderTypes: { ProductAdsPayment: "advertising" },
    itemIdentity: { shipment: "ORDER_ADJUSTMENT_ITEM_ID", refund: "ORDER_ADJUSTMENT_ITEM_ID" },
    breakdowns: {
        "ProductCharges/Principal": { list: "charge", type: "Principal" },
        "ProductCharges/Tax": { list: "charge", type: "Tax" },
        "ProductCharges/ShippingCharge": { list: "charge", type: "ShippingCharge" },
        "Taxes/TCS-IGST": { list: "charge", type: "TCS-IGST" },
        "Taxes/TDS": { list: "withheld", type: "ItemTDS" },
        "AmazonFees/Commission": { list: "fee", type: "Commission" },
        "AmazonFees/FixedClosingFee": { list: "fee", type: "FixedClosingFee" },
        "AmazonFees/TechnologyFee": { list: "fee", type: "TechnologyFee" },
        "AmazonFees/FBAPerUnitFulfillmentFee": { list: "fee", type: "FBAPerUnitFulfillmentFee" },
        "AmazonFees/MFNPostageFee": { list: "fee", type: "MFNPostageFee" },
        "Promotions/ShippingPromotion": { list: "promotion", type: "ShippingPromotion" },
        "Promotions/ShippingTaxPromotion": { list: "promotion", type: "ShippingTaxPromotion" },
    },
    adsBreakdowns: { base: "Advertising/Base", tax: "Advertising/Tax" },
    evidence: { Refund: SAMPLE, ServiceFee: SAMPLE, ProductAdsPayment: SAMPLE, breakdowns: SAMPLE, shipmentItemIdentity: SAMPLE, adsBreakdowns: SAMPLE },
};

// From the second source (Returns pipeline / Seller Central export), with the currency and posting date given.
const safetClaims = [{ claimId: "CLAIM-TEST-1", amount: 300, currencyCode: "INR", postedDate: "2026-11-01T07:00:00Z", reasonCode: "TEST-REASON",
    items: [{ productDescription: "Test mug", quantity: "1", charges: [{ chargeType: "ProductCharges", amount: 300, currencyCode: "INR" }] }] }];

module.exports = { ORDER, DEFERRED_ORDER, v0Window, v2024Window, reviewedMapping, safetClaims };
