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
 * `V1_FIELDS` / `V1_FLOW_FIELDS`: v3 column -> verified v1 query field. Both are empty because the v1 field
 * catalogue is not in the OpenAPI spec and its documentation pages could not be read. `V1_RESOLVED`: the
 * report-level questions v1 answers differently from v3 (account, ad product, grain, day boundary, currency,
 * v3 attribution of unsuffixed columns); also empty. No writer may switch while any consumed column or any
 * requirement is unresolved; `readyForV1()` enforces that. The per-flow mapping, candidates and gaps are in
 * docs/migrations/REPORTING_V1_MAPPING.md.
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

/**
 * Verified v1 field per v3 column: { field, source, attributionWindow? }. `V1_FIELDS` applies to every flow;
 * `V1_FLOW_FIELDS[flowId][column]` overrides it for one flow (a field whose meaning differs by ad product).
 * An entry counts only when:
 *   - `field` has the v1 field-name form `<entity>.<name>` (the pattern the spec gives filter and warning
 *     fields, components.schemas.CreateComparisonPredicate.field and ReportWarning.field);
 *   - `source` is Amazon's documentation (https://advertising.amazon.com/...) or the published spec
 *     ("spec:<file>#<JSON pointer>"). Field names seen only in Amazon's sample collections or stream sample
 *     schemas are candidates, not sources, and are listed in the mapping doc instead;
 *   - for an attributed column (purchases, sales, unitsSoldClicks), `attributionWindow` equals the window the v3
 *     column carries: its suffix (7d, 14d), or for SB/SD's unsuffixed columns the resolved `v3Attribution`.
 * Empty until the catalogue is read: nothing here is a claim about Amazon's fields.
 */
const V1_FIELDS = {};
const V1_FLOW_FIELDS = {};

/** Report-level questions with no answer in the v1 spec. Each must be resolved (with a source) per flow before v1. */
const V1_REQUIREMENTS = Object.freeze({
    account: "which accessRequestedAccounts entry (advertiserAccountId or managerAccountId) a profile-scoped report sends, and which stored profile field holds it",
    adProduct: "how a v1 report is limited to this flow's ad product (v1 has no adProduct or reportTypeId; only query.filter)",
    grain: "that the requested v1 fields give exactly one row per v3 groupBy key per day (v1 has no groupBy or timeUnit)",
    dayBoundary: "which time zone a v1 date uses (v3 reports use the profile's time zone)",
    currency: "which currency v1 money metrics use (v3 reports use the profile currency; v1 has an optional currencyOfView)",
    v3Attribution: "the attribution window behind the unsuffixed v3 purchases/sales/unitsSoldClicks columns this flow reads",
});

/**
 * Resolved requirements: V1_RESOLVED[requirement] (every flow) or V1_RESOLVED[`${flowId}:${requirement}`] (one
 * flow) = { value, source }. Value shapes:
 *   account       { accountType: "advertiserAccountId" | "managerAccountId", profileField: "<field of the stored profile>" }
 *   adProduct     { filter: <CreateFilter> }  (sent as query.filter)
 *   grain, dayBoundary   true
 *   currency      { currencyOfView: null | "profile" }  ("profile" sends the profile's currencyCode)
 *   v3Attribution "7d" | "14d"
 * Empty: none of these is answered by the spec or a readable documentation page.
 */
const V1_RESOLVED = {};

const DOCUMENTED_SOURCE = /^(https:\/\/advertising\.amazon\.com\/\S+|spec:\S+\.json#\/\S*)$/;
const V1_FIELD_NAME = /^[a-zA-Z0-9]+\.[a-zA-Z0-9]+$/;
const ATTRIBUTED_COLUMN = /^(purchases|sales|unitsSoldClicks)(1d|7d|14d|30d)?$/;
const hasDocumentedSource = (entry) => typeof entry?.source === "string" && DOCUMENTED_SOURCE.test(entry.source);

/** Amazon ID columns. The importer file carries them as JSON integer literals with their exact digits, as v3 does. */
const ID_COLUMNS = Object.freeze(["campaignId", "adGroupId", "adId", "keywordId", "targetingId"]);

function resolvedRequirement(flow, requirement) {
    const entry = V1_RESOLVED[`${flow.id}:${requirement}`] ?? V1_RESOLVED[requirement];
    return entry && entry.value !== undefined && entry.value !== null && hasDocumentedSource(entry) ? entry : null;
}

/** Requirements that apply to this flow: v3Attribution only where an unsuffixed attributed column is read. */
function requirementsFor(flow, accountType) {
    const unsuffixed = consumedColumns(flow, accountType).some((c) => ATTRIBUTED_COLUMN.test(c) && !/\d+d$/.test(c));
    return Object.keys(V1_REQUIREMENTS).filter((r) => r !== "v3Attribution" || unsuffixed);
}

/** The attribution window the v3 column carries, or null while unknown. */
function v3AttributionWindow(flow, column) {
    const suffix = column.match(/(\d+d)$/);
    if (suffix) return suffix[1];
    const resolved = resolvedRequirement(flow, "v3Attribution");
    return resolved ? String(resolved.value) : null;
}

/** The verified v1 field for a v3 column in this flow, or null. */
function verifiedV1Field(flow, column) {
    const entry = V1_FLOW_FIELDS[flow.id]?.[column] ?? V1_FIELDS[column];
    if (!entry || typeof entry.field !== "string" || !V1_FIELD_NAME.test(entry.field) || !hasDocumentedSource(entry)) return null;
    if (ATTRIBUTED_COLUMN.test(column)) {
        const window = v3AttributionWindow(flow, column);
        if (!window || entry.attributionWindow !== window) return null;
    }
    return entry.field;
}

/** Ready only when every consumed column has a verified field and every requirement is resolved. */
function readyForV1(flow, accountType) {
    const missing = consumedColumns(flow, accountType).filter((c) => !verifiedV1Field(flow, c));
    for (const requirement of requirementsFor(flow, accountType)) {
        if (!resolvedRequirement(flow, requirement)) missing.push(`requirement:${requirement}`);
    }
    return { ready: missing.length === 0, missing };
}

/**
 * Everything a v1 create and import need for one flow and account type. Throws while the flow is not ready, so a
 * caller can never build a v1 request from a partial mapping.
 */
function v1ReportPlan(flow, accountType) {
    const { ready, missing } = readyForV1(flow, accountType);
    if (!ready) throw new Error(`${flow.id} is not ready for reporting v1: ${missing.join(", ")}`);
    const columns = consumedColumns(flow, accountType);
    const fieldMap = Object.fromEntries(columns.map((c) => [c, verifiedV1Field(flow, c)]));
    const account = resolvedRequirement(flow, "account").value;
    if (!["advertiserAccountId", "managerAccountId"].includes(account?.accountType) || typeof account?.profileField !== "string") {
        throw new Error(`${flow.id}: the resolved account requirement has no accountType/profileField`);
    }
    const adProduct = resolvedRequirement(flow, "adProduct").value;
    if (!adProduct?.filter || typeof adProduct.filter !== "object") throw new Error(`${flow.id}: the resolved adProduct requirement has no filter`);
    return {
        flowId: flow.id,
        fieldMap,
        fields: [...new Set(Object.values(fieldMap))],
        filter: adProduct.filter,
        account,
        currencyOfView: resolvedRequirement(flow, "currency").value?.currencyOfView || null,
        idColumns: columns.filter((c) => ID_COLUMNS.includes(c)),
        // Metrics the importers need as numbers. Some importers turn a missing value into 0 (keyword.controller.js
        // sales7d), so a v1 row without one is refused rather than imported as zero.
        requiredMetrics: columns.filter((c) => isMetricColumn(c) && !OPTIONAL_COLUMNS.includes(c)),
    };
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

/** Status of every flow for the handoff/tracker: wired (selectable) only when fully mapped and resolved for both account types. */
function flowStatus(env = process.env) {
    const enabled = enabledV1Flows(env);
    return FLOWS.map((flow) => {
        const seller = readyForV1(flow, "seller");
        const vendor = readyForV1(flow, "vendor");
        const unresolved = [...new Set([...seller.missing, ...vendor.missing])];
        return { id: flow.id, controller: flow.controller, enabled: enabled.includes(flow.id),
            mapped: seller.ready && vendor.ready,
            unmapped: unresolved.filter((m) => !m.startsWith("requirement:")),
            requirements: unresolved.filter((m) => m.startsWith("requirement:")).map((m) => m.slice("requirement:".length)) };
    });
}

module.exports = { FLOWS, columnsFor, dropOnV1, consumedColumns, readyForV1, V1_FIELDS, isMetricColumn, metricColumns, OPTIONAL_COLUMNS, optionalColumns,
    enabledV1Flows, reportingProviderFor, flowStatus,
    V1_FLOW_FIELDS, V1_REQUIREMENTS, V1_RESOLVED, ID_COLUMNS, requirementsFor, verifiedV1Field, v3AttributionWindow, v1ReportPlan };
