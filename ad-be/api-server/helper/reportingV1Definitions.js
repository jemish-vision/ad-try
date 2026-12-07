/**
 * The 16 Ads report create/retrieve flows (7 controllers) and what moving each to reporting v1 needs.
 *
 * `v3Columns` is what each writer requests today (copied from the controller). `{attr}` stands for the
 * attribution window the writer picks: 7d for sellers, 14d for vendors.
 *
 * `dropOnV1`: requested but read by no importer, so v1 need not ask for them.
 *   Evidence (2026-12-07): reportNormalization.helper.js and reportExtendedEntities.helper.js read only
 *   purchases/sales/unitsSoldClicks at 7d (seller) or 14d (vendor); nothing reads the 1d or 30d
 *   columns or `retailer` (targeting.controller.js only seeds purchases1d/sales1d with 0 on insert,
 *   and keywordSuggestion's sales30d is an aggregation alias, not a report column).
 *
 * `v1Fields`: v3 column -> v1 query field. Every value is null because the v1 field catalogue is not in
 * the OpenAPI spec and its documentation pages could not be read. No writer may switch while any
 * consumed column maps to null; `readyForV1()` enforces that.
 */
const ATTR = "{attr}";

const FLOWS = [
    { id: "sp-campaigns", controller: "campaign.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spCampaigns", groupBy: ["campaign"],
        v3Columns: ["campaignId", "campaignName", "campaignStatus", "campaignBudgetAmount", "impressions", "clicks", "cost", "spend", `purchases${ATTR}`, `sales${ATTR}`, "date"] },
    { id: "sb-campaigns", controller: "campaign.controller.js", adProduct: "SPONSORED_BRANDS", reportTypeId: "sbCampaigns", groupBy: ["campaign"],
        v3Columns: ["campaignId", "campaignName", "campaignStatus", "campaignBudgetAmount", "impressions", "clicks", "cost", "purchases", "sales", "date"] },
    { id: "sd-campaigns", controller: "campaign.controller.js", adProduct: "SPONSORED_DISPLAY", reportTypeId: "sdCampaigns", groupBy: ["campaign"],
        v3Columns: ["campaignId", "campaignName", "campaignStatus", "campaignBudgetAmount", "impressions", "clicks", "cost", "purchases", "sales", "date"] },
    { id: "sp-adgroups", controller: "adGroups.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spCampaigns", groupBy: ["campaign", "adGroup"],
        v3Columns: ["campaignId", "adGroupId", "adGroupName", "adStatus", "impressions", "clicks", "cost", "purchases1d", "purchases7d", "purchases14d", "purchases30d", "date", "sales1d", "sales7d", "sales14d"] },
    { id: "sb-adgroups", controller: "adGroups.controller.js", adProduct: "SPONSORED_BRANDS", reportTypeId: "sbAdGroup", groupBy: ["adGroup"],
        v3Columns: ["campaignId", "adGroupId", "adGroupName", "adStatus", "impressions", "clicks", "cost", "sales", "purchases", "date"] },
    { id: "sd-adgroups", controller: "adGroups.controller.js", adProduct: "SPONSORED_DISPLAY", reportTypeId: "sdAdGroup", groupBy: ["adGroup"],
        v3Columns: ["campaignId", "adGroupId", "adGroupName", "impressions", "clicks", "cost", "sales", "purchases", "date"] },
    { id: "sp-placement", controller: "placement.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spCampaigns", groupBy: ["campaign", "campaignPlacement"],
        v3Columns: ["campaignId", "campaignName", "campaignStatus", "campaignBudgetAmount", "campaignBudgetType", "impressions", "clicks", "cost", `purchases${ATTR}`, `unitsSoldClicks${ATTR}`, `sales${ATTR}`, "campaignBiddingStrategy", "costPerClick", "clickThroughRate", "spend", "placementClassification", "date"] },
    { id: "sb-placement", controller: "placement.controller.js", adProduct: "SPONSORED_BRANDS", reportTypeId: "sbCampaignPlacement", groupBy: ["campaignPlacement"],
        v3Columns: ["campaignId", "campaignName", "campaignStatus", "campaignBudgetAmount", "campaignBudgetType", "impressions", "clicks", "cost", "purchases", "unitsSoldClicks", "sales", "placementClassification", "date"] },
    { id: "sp-targeting", controller: "targeting.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spTargeting", groupBy: ["targeting"],
        v3Columns: ["date", "campaignName", "campaignId", "adGroupName", "adGroupId", "campaignStatus", "targeting", "keywordType", "adKeywordStatus", "matchType", "impressions", "clicks", "cost", `purchases${ATTR}`, `sales${ATTR}`, "sales1d", "campaignBudgetType", "campaignBudgetAmount", "keywordBid", "topOfSearchImpressionShare", "retailer"] },
    { id: "sb-targeting", controller: "targeting.controller.js", adProduct: "SPONSORED_BRANDS", reportTypeId: "sbTargeting", groupBy: ["targeting"],
        v3Columns: ["date", "campaignName", "campaignId", "adGroupName", "adGroupId", "campaignStatus", "targetingText", "targetingId", "keywordType", "adKeywordStatus", "matchType", "impressions", "clicks", "cost", "sales", "purchases", "campaignBudgetType", "campaignBudgetAmount", "keywordBid", "topOfSearchImpressionShare"] },
    { id: "sd-targeting", controller: "targeting.controller.js", adProduct: "SPONSORED_DISPLAY", reportTypeId: "sdTargeting", groupBy: ["targeting"],
        v3Columns: ["date", "campaignName", "campaignId", "adGroupName", "adGroupId", "targetingText", "targetingId", "adKeywordStatus", "impressions", "clicks", "cost", "sales", "purchases"] },
    { id: "sp-advertised-product", controller: "productAds.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spAdvertisedProduct", groupBy: ["advertiser"],
        v3Columns: ["campaignName", "campaignId", "adGroupName", "adGroupId", "adId", "impressions", `purchases${ATTR}`, "clicks", "cost", "advertisedAsin", "costPerClick", "spend", `sales${ATTR}`, "date"] },
    { id: "sd-advertised-product", controller: "productAds.controller.js", adProduct: "SPONSORED_DISPLAY", reportTypeId: "sdAdvertisedProduct", groupBy: ["advertiser"],
        v3Columns: ["campaignName", "campaignId", "adGroupName", "adGroupId", "adId", "impressions", "purchases", "clicks", "cost", "sales", "date"] },
    { id: "sp-keyword", controller: "keyword.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spTargeting", groupBy: ["targeting"],
        v3Columns: ["campaignId", "adGroupId", "keywordId", "keyword", "adKeywordStatus", "keywordBid", "targeting", "keywordType", "matchType", "impressions", "clicks", "cost", "purchases1d", "purchases7d", "purchases14d", "purchases30d", "date", "sales1d", "sales7d"],
        note: "Requests sales7d but not sales14d, so a vendor account has no 14-day sales column in this report (existing behaviour, unchanged)." },
    { id: "sp-search-term", controller: "searchTerm.controller.js", adProduct: "SPONSORED_PRODUCTS", reportTypeId: "spSearchTerm", groupBy: ["searchTerm"],
        v3Columns: ["impressions", "clicks", "cost", "campaignId", "adGroupId", "date", "targeting", "searchTerm", "keywordType", "keywordId", "costPerClick", "clickThroughRate", "sales1d", `sales${ATTR}`, "campaignName", "campaignStatus", "adGroupName", "keywordBid", `purchases${ATTR}`, "purchases1d"] },
    { id: "sb-search-term", controller: "searchTerm.controller.js", adProduct: "SPONSORED_BRANDS", reportTypeId: "sbSearchTerm", groupBy: ["searchTerm"],
        v3Columns: ["impressions", "clicks", "cost", "campaignId", "adGroupId", "date", "searchTerm", "keywordType", "keywordId", "sales", "campaignName", "campaignStatus", "adGroupName"] },
];

const NO_CONSUMER = /^(purchases|sales)(1d|30d)$|^retailer$/;

// Numeric metric columns: the only ones a report comparison may compare with a tolerance. Everything else (IDs,
// names, statuses, dates, match types, placements) is compared as an exact string.
const METRIC_COLUMN = /^(impressions|clicks|cost|spend|costPerClick|clickThroughRate|topOfSearchImpressionShare|campaignBudgetAmount|keywordBid|purchases|sales|unitsSoldClicks)(1d|7d|14d|30d)?$/;
const isMetricColumn = (column) => METRIC_COLUMN.test(column);

/**
 * Columns a row may leave blank, because the importer accepts a blank there (evidence, 2026-12-07):
 *   keywordBid                  reportExtendedEntities.helper.js sets it only when not null/undefined
 *   topOfSearchImpressionShare  reportExtendedEntities.helper.js sets it only when defined
 *   campaignBudgetAmount        reportNormalization.helper.js keeps undefined; reportExtendedEntities sets it only when defined
 *   advertisedAsin              reportNormalization.helper.js writes `|| ""`
 *   costPerClick, clickThroughRate  not read by the importers; derived metrics are recomputed (calcMetrics)
 * Everything else the importer reads strictly: date (YYYY-MM-DD), impressions, clicks, cost/spend,
 * purchases{7d|14d}, sales{7d|14d} go through parseStrictMetric, which throws on a missing value.
 * Whether Amazon's v1 report can legitimately leave these blank is part of the pending field mapping.
 */
const OPTIONAL_COLUMNS = Object.freeze(["keywordBid", "topOfSearchImpressionShare", "campaignBudgetAmount", "advertisedAsin", "costPerClick", "clickThroughRate"]);
const optionalColumns = (columns) => columns.filter((c) => OPTIONAL_COLUMNS.includes(c));
const metricColumns = (columns) => columns.filter(isMetricColumn);

function columnsFor(flow, accountType) {
    const attr = String(accountType || "").toLowerCase() === "vendor" ? "14d" : "7d";
    return flow.v3Columns.map((c) => c.replace(ATTR, attr));
}

function dropOnV1(flow) {
    return flow.v3Columns.filter((c) => NO_CONSUMER.test(c));
}

/** Columns a v1 report must supply for this flow: everything requested minus the unread ones. */
function consumedColumns(flow, accountType) {
    return columnsFor(flow, accountType).filter((c) => !NO_CONSUMER.test(c));
}

/** v3 column -> v1 field. Null = not verified. Fill only from the published v1 field catalogue. */
const V1_FIELDS = {};

function readyForV1(flow, accountType) {
    const missing = consumedColumns(flow, accountType).filter((c) => !V1_FIELDS[c]);
    return { ready: missing.length === 0, missing };
}

/**
 * Setting: ADS_REPORTING_V1_FLOWS, a comma-separated list of flow ids (e.g. "sp-campaigns,sb-campaigns").
 * Unset or empty means every flow uses v3. A listed flow uses v1 only when readyForV1() is true for the account
 * type; otherwise it stays on v3 and the reason says which columns are still unmapped. Unknown ids are reported,
 * never guessed at.
 */
function enabledV1Flows(env = process.env) {
    return String(env.ADS_REPORTING_V1_FLOWS || "").split(",").map((x) => x.trim()).filter(Boolean);
}

function reportingProviderFor(flowId, accountType, env = process.env) {
    const flow = FLOWS.find((f) => f.id === flowId);
    if (!flow) return { provider: "v3", reason: `unknown flow ${flowId}` };
    if (!enabledV1Flows(env).includes(flowId)) return { provider: "v3", reason: "not enabled (ADS_REPORTING_V1_FLOWS)" };
    const { ready, missing } = readyForV1(flow, accountType);
    if (!ready) return { provider: "v3", reason: `enabled but not fully mapped: ${missing.join(", ")}` };
    return { provider: "v1", reason: "enabled and fully mapped" };
}

/** Status of every flow for the handoff/tracker: wired (selectable) only when fully mapped for both account types. */
function flowStatus(env = process.env) {
    const enabled = enabledV1Flows(env);
    return FLOWS.map((flow) => {
        const seller = readyForV1(flow, "seller");
        const vendor = readyForV1(flow, "vendor");
        return { id: flow.id, controller: flow.controller, enabled: enabled.includes(flow.id),
            mapped: seller.ready && vendor.ready,
            unmapped: [...new Set([...seller.missing, ...vendor.missing])] };
    });
}

module.exports = { FLOWS, columnsFor, dropOnV1, consumedColumns, readyForV1, V1_FIELDS, isMetricColumn, metricColumns, OPTIONAL_COLUMNS, optionalColumns,
    enabledV1Flows, reportingProviderFor, flowStatus };
