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
 * `V1_FIELDS` / `V1_FLOW_FIELDS`: v3 column -> verified v1 query field, each with its Amazon documentation source.
 * Filled only for the Sponsored Products columns that sp-campaigns reads, from Amazon's reporting v1 field library
 * and its "Migrating from: spCampaigns" page (read 2026-12-07). `V1_RESOLVED`: the report-level questions v1
 * answers differently from v3 (account, ad product, grain, day boundary, currency, v3 attribution of unsuffixed
 * columns); resolved for sp-campaigns where the documentation answers them. No writer may switch while any
 * consumed column or any requirement is unresolved; `readyForV1()` enforces that, and sp-campaigns is still not
 * ready (campaignStatus, account, dayBoundary). The per-flow mapping, sources and gaps are in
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
/**
 * Optional columns an importer still overwrites when the value is null (evidence, 2026-12-07): campaignBudgetAmount
 * is written as Number(null) = 0 by reportNormalization.helper.js and as null by reportExtendedEntities.helper.js
 * (it skips only undefined). v1 rows carry null for "no value" (helpful-concepts, "Empty and null values"), so a v1
 * row with a null here is refused rather than replacing the stored budget.
 */
const NULL_OVERWRITES_COLUMNS = Object.freeze(["campaignBudgetAmount"]);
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
 * Verified v1 field per v3 column: { field, source, adProducts, attributionWindow?, requires? }. `V1_FIELDS`
 * applies to every flow of a listed ad product; `V1_FLOW_FIELDS[flowId][column]` overrides it for one flow.
 * An entry counts only when:
 *   - `field` has the v1 field-name form `<entity>.<name>` (the pattern the spec gives filter and warning
 *     fields, components.schemas.CreateComparisonPredicate.field and ReportWarning.field);
 *   - `source` (one string or a list, every one checked) is Amazon's documentation
 *     (https://advertising.amazon.com/...) or the published spec ("spec:<file>#<JSON pointer>"). Field names seen
 *     only in Amazon's sample collections or stream sample schemas are candidates, not sources;
 *   - `adProducts` lists the flow's ad product: an entry is claimed only for the products it was checked for;
 *   - for an attributed column (purchases, sales, unitsSoldClicks), `attributionWindow[seller|vendor]` equals the
 *     window the v3 column carries for that account type: its suffix (7d, 14d), or for SB/SD's unsuffixed columns
 *     the resolved `v3Attribution`. v1 metrics carry no suffix; their window depends on the account type;
 *   - every field in `requires` (the documentation's "Required fields") has the v1 field-name form. They are sent
 *     with the report, because v1 refuses a field without them (error 400006).
 */
const DOCS = "https://advertising.amazon.com/API/docs/en-us/guides/reporting";
const V1_DOCS = `${DOCS}/ads-v1`;
// "Migrating from: spCampaigns": Amazon's v3 spCampaigns request and the equivalent v1 request, column by column.
const SP_CAMPAIGNS_MIGRATION = `${V1_DOCS}/report-types/sp-campaigns`;
// SP base conversion metrics: "7-day look-back for sellers and 14-day look-back for vendors" (overview, "Removal of
// interval suffixes"); the field library names the v3 columns "[SP: 7d sellers / 14d vendors]".
const SP_WINDOW = Object.freeze({ seller: "7d", vendor: "14d" });
const SP = ["SPONSORED_PRODUCTS"];
const BUDGET_CURRENCY = "budgetCurrency.value";
const V1_FIELDS = {
    campaignId: { field: "campaign.id", adProducts: SP, source: [SP_CAMPAIGNS_MIGRATION, `${V1_DOCS}/dimensions/level-of-detail/campaign#campaign-id-primary-key`] },
    campaignName: { field: "campaign.name", adProducts: SP, requires: ["campaign.id"],
        source: [SP_CAMPAIGNS_MIGRATION, `${V1_DOCS}/dimensions/level-of-detail/campaign#campaign-name`] },
    // v1 types it STRING; the importer reads it with Number() and it is optional there, so the router refuses a
    // non-numeric value instead of importing NaN.
    campaignBudgetAmount: { field: "campaign.budgetAmount", adProducts: SP, requires: ["campaign.id", BUDGET_CURRENCY],
        source: [SP_CAMPAIGNS_MIGRATION, `${V1_DOCS}/dimensions/level-of-detail/campaign#campaign-budget-amount`] },
    impressions: { field: "metric.impressions", adProducts: SP, source: [SP_CAMPAIGNS_MIGRATION, `${V1_DOCS}/metrics/delivery/impressions#impressions`] },
    clicks: { field: "metric.clicks", adProducts: SP, source: `${V1_DOCS}/metrics/delivery/clicks#clicks` },
    // The library names v3 `spend` for metric.totalCost; v3 defines `cost` and `spend` identically ("Total cost of
    // ad clicks"), and sp-campaigns reads both.
    spend: { field: "metric.totalCost", adProducts: SP, requires: [BUDGET_CURRENCY], source: `${V1_DOCS}/metrics/costs-and-fees/costs#total-cost` },
    cost: { field: "metric.totalCost", adProducts: SP, requires: [BUDGET_CURRENCY],
        source: [`${V1_DOCS}/metrics/costs-and-fees/costs#total-cost`, `${DOCS}/v3/columns#cost`, `${DOCS}/v3/columns#spend`] },
    purchases7d: { field: "metric.purchases", adProducts: SP, attributionWindow: SP_WINDOW,
        source: [`${V1_DOCS}/metrics/amazon-retail-conversions/purchases#purchases`, `${V1_DOCS}/overview`] },
    purchases14d: { field: "metric.purchases", adProducts: SP, attributionWindow: SP_WINDOW,
        source: [`${V1_DOCS}/metrics/amazon-retail-conversions/purchases#purchases`, `${V1_DOCS}/overview`] },
    sales7d: { field: "metric.sales", adProducts: SP, attributionWindow: SP_WINDOW, requires: [BUDGET_CURRENCY],
        source: [`${V1_DOCS}/metrics/amazon-retail-conversions/purchases#sales`, `${V1_DOCS}/overview`] },
    sales14d: { field: "metric.sales", adProducts: SP, attributionWindow: SP_WINDOW, requires: [BUDGET_CURRENCY],
        source: [`${V1_DOCS}/metrics/amazon-retail-conversions/purchases#sales`, `${V1_DOCS}/overview`] },
    date: { field: "date.value", adProducts: SP, source: [`${V1_DOCS}/helpful-concepts#time-dimensions`, `${V1_DOCS}/dimensions/time/date#date-primary-key`] },
};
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
 *   adProduct     { filter: <CreateFilter>, rowField? }  (sent as query.filter; it must select exactly the flow's ad
 *                 product. With rowField, that field is requested too and every row must carry the flow's ad product.)
 *   grain, dayBoundary   true
 *   currency      { currencyOfView: null | "profile", rowField?, profileField? }  ("profile" sends the profile's
 *                 currencyCode. With rowField/profileField, every row's rowField must equal that profile field.)
 *   v3Attribution "7d" | "14d"
 * Resolved here: sp-campaigns' ad product, grain and currency. Unresolved for sp-campaigns: account (a v1 report
 * is requested for a global ads account, which spans every country of the advertiser, and no documented field
 * limits it to one profile's marketplace; the stored profile holds no global account ID) and dayBoundary (v1 days
 * follow each campaign's time zone; v3's day boundary for SP is not documented).
 */
const V1_RESOLVED = {
    // building-queries "Ad Product Filtered Report": "By default, the new reporting API will include data from all ad
    // products", with the example filter { on: { field: "adProduct.value", comparisonOperator: "EQUALS", ... } }.
    // The example's value is printed inside backticks (`SPONSORED_BRANDS`); the value sent is the plain enum name,
    // and rowField makes every row prove it, so a wrong literal can never import another product's rows.
    "sp-campaigns:adProduct": { source: `${V1_DOCS}/building-queries#ad-product-filtered-report`,
        value: { rowField: "adProduct.value",
            filter: { on: { field: "adProduct.value", comparisonOperator: "EQUALS", not: false, values: ["SPONSORED_PRODUCTS"] } } } },
    // helpful-concepts: "When you request a report with a specific dimension, each row will represent a unique value
    // for that dimension", and `date.value` replaces timeUnit DAILY. The fields requested are campaign, date and two
    // single-valued companions (ad product, budget currency); the router also refuses any repeated (campaignId, date).
    "sp-campaigns:grain": { value: true, source: [`${V1_DOCS}/helpful-concepts#dimensions`, `${V1_DOCS}/helpful-concepts#time-dimensions`] },
    // metric.sales, metric.totalCost and campaign.budgetAmount require budgetCurrency.value, "the currency in which the
    // advertising spend was made"; converted values exist only with currencyOfView and *Converted fields. Nothing is
    // converted, and every row's budget currency must equal the profile's currencyCode or the report is refused.
    "sp-campaigns:currency": { source: [`${V1_DOCS}/dimensions/currency/budget-currency#budget-currency-primary-key`, `${V1_DOCS}/new-features#metric-currency-conversion`],
        value: { currencyOfView: null, rowField: BUDGET_CURRENCY, profileField: "currencyCode" } },
};

const DOCUMENTED_SOURCE = /^(https:\/\/advertising\.amazon\.com\/\S+|spec:\S+\.json#\/\S*)$/;
const V1_FIELD_NAME = /^[a-zA-Z0-9]+\.[a-zA-Z0-9]+$/;
const ATTRIBUTED_COLUMN = /^(purchases|sales|unitsSoldClicks)(1d|7d|14d|30d)?$/;
const hasDocumentedSource = (entry) => {
    const sources = Array.isArray(entry?.source) ? entry.source : [entry?.source];
    return sources.length > 0 && sources.every((source) => typeof source === "string" && DOCUMENTED_SOURCE.test(source));
};
const accountKind = (accountType) => (String(accountType || "").toLowerCase() === "vendor" ? "vendor" : "seller");

/** Amazon ID columns. The importer file carries them as JSON integer literals with their exact digits, as v3 does. */
const ID_COLUMNS = Object.freeze(["campaignId", "adGroupId", "adId", "keywordId", "targetingId"]);
/** Columns that identify one importer row (the importers upsert on them); a v1 report may not repeat a key. */
const KEY_COLUMNS = Object.freeze(["date", "campaignId", "adGroupId", "adId", "keywordId", "targetingId", "searchTerm", "placementClassification", "targeting"]);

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

/** The verified entry for a v3 column in this flow and account type, or null. */
function verifiedV1Entry(flow, column, accountType) {
    const entry = V1_FLOW_FIELDS[flow.id]?.[column] ?? V1_FIELDS[column];
    if (!entry || typeof entry.field !== "string" || !V1_FIELD_NAME.test(entry.field) || !hasDocumentedSource(entry)) return null;
    if (!Array.isArray(entry.adProducts) || !entry.adProducts.includes(flow.adProduct)) return null;
    if (entry.requires !== undefined && (!Array.isArray(entry.requires) || !entry.requires.every((f) => typeof f === "string" && V1_FIELD_NAME.test(f)))) return null;
    if (ATTRIBUTED_COLUMN.test(column)) {
        const window = v3AttributionWindow(flow, column);
        if (!window || entry.attributionWindow?.[accountKind(accountType)] !== window) return null;
    }
    return entry;
}

/** The verified v1 field for a v3 column in this flow and account type, or null. */
function verifiedV1Field(flow, column, accountType) {
    return verifiedV1Entry(flow, column, accountType)?.field ?? null;
}

/** Ready only when every consumed column has a verified field and every requirement is resolved. */
function readyForV1(flow, accountType) {
    const missing = consumedColumns(flow, accountType).filter((c) => !verifiedV1Field(flow, c, accountType));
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
    const entries = Object.fromEntries(columns.map((c) => [c, verifiedV1Entry(flow, c, accountType)]));
    const fieldMap = Object.fromEntries(columns.map((c) => [c, entries[c].field]));
    const account = resolvedRequirement(flow, "account").value;
    if (!["advertiserAccountId", "managerAccountId"].includes(account?.accountType) || typeof account?.profileField !== "string") {
        throw new Error(`${flow.id}: the resolved account requirement has no accountType/profileField`);
    }
    const adProduct = resolvedRequirement(flow, "adProduct").value;
    if (!adProduct?.filter || typeof adProduct.filter !== "object") throw new Error(`${flow.id}: the resolved adProduct requirement has no filter`);
    // The filter must select this flow's ad product and nothing else: one EQUALS predicate, not negated.
    const on = adProduct.filter.on;
    if (!on || on.comparisonOperator !== "EQUALS" || on.not !== false || !Array.isArray(on.values) || on.values.length !== 1 || on.values[0] !== flow.adProduct) {
        throw new Error(`${flow.id}: the resolved adProduct filter does not select exactly ${flow.adProduct}`);
    }
    const currency = resolvedRequirement(flow, "currency").value;
    // Per-row checks on fields the importer does not store: each must hold on every row or the report is refused.
    const rowChecks = [];
    if (adProduct.rowField !== undefined) rowChecks.push({ field: adProduct.rowField, equals: flow.adProduct });
    if (currency?.rowField !== undefined || currency?.profileField !== undefined) rowChecks.push({ field: currency.rowField, profileField: currency.profileField });
    for (const check of rowChecks) {
        if (typeof check.field !== "string" || !V1_FIELD_NAME.test(check.field) || (check.profileField !== undefined && typeof check.profileField !== "string")) {
            throw new Error(`${flow.id}: a resolved row check has no valid field/profileField`);
        }
    }
    const companions = columns.flatMap((c) => entries[c].requires || []);
    return {
        flowId: flow.id,
        fieldMap,
        fields: [...new Set([...Object.values(fieldMap), ...companions, ...rowChecks.map((check) => check.field)])],
        filter: adProduct.filter,
        account,
        currencyOfView: currency?.currencyOfView || null,
        rowChecks,
        idColumns: columns.filter((c) => ID_COLUMNS.includes(c)),
        keyColumns: KEY_COLUMNS.filter((c) => columns.includes(c)),
        // Metrics the importers need as numbers. Some importers turn a missing value into 0 (keyword.controller.js
        // sales7d), so a v1 row without one is refused rather than imported as zero.
        requiredMetrics: columns.filter((c) => isMetricColumn(c) && !OPTIONAL_COLUMNS.includes(c)),
        // Metrics the importers accept blank: null passes, anything else must be a number (v1 types some as STRING).
        optionalMetrics: columns.filter((c) => isMetricColumn(c) && OPTIONAL_COLUMNS.includes(c)),
        // Columns whose null the importers would store over the existing value: refused when null.
        notNull: columns.filter((c) => NULL_OVERWRITES_COLUMNS.includes(c)),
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
    enabledV1Flows, reportingProviderFor, flowStatus, NULL_OVERWRITES_COLUMNS,
    V1_FLOW_FIELDS, V1_REQUIREMENTS, V1_RESOLVED, ID_COLUMNS, KEY_COLUMNS, requirementsFor, verifiedV1Field, verifiedV1Entry, v3AttributionWindow, v1ReportPlan };
