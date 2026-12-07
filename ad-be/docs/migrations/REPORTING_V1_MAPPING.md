# ADS-02 Reporting v1: per-flow mapping and gap table

Checked December 7, 2026, against `api-server/helper/reportingV1Definitions.js` (the 16 flows and their columns) and Amazon's published OpenAPI file `AmazonAdsAPIALLMerged_prod_3p.json`. Everything here was done offline with mocked responses. No Amazon account, database or deploy was used.

**Status: all 16 flows stay on v3.** No v1 field is verified, so `V1_FIELDS` and `V1_FLOW_FIELDS` are empty. None of the six report-level requirements is resolved, so `V1_RESOLVED` is empty too. `readyForV1()` is false for every flow for both sellers and vendors. The code enforces this: `reportingProviderFor()` keeps a listed flow on v3, and `v1ReportPlan()` throws, while any consumed column or requirement is open. Listing a flow in `ADS_REPORTING_V1_FLOWS` changes nothing until then.

## 1. Sources and what each can establish

| Source | What it establishes | Status it can give |
|---|---|---|
| Spec: `AmazonAdsAPIALLMerged_prod_3p.json` (info.version 3.0), paths `/adsApi/v1/create/reports`, `/retrieve/reports`, `/delete/reports`, schemas `CreateReportRequest`, `ReportCreate`, `CreateReportingQuery`, `CreateFilter`, `CreateComparisonPredicate`, `Report`, `ReportPart`, `ReportStatus`, `ReportWarning`, `ReportMultiStatusResponse`, parameter `ClientIdHeader` | Request and response contract, headers, statuses, limits | **verified** (contract only; the spec has no field catalogue) |
| Amazon Ads documentation pages (`advertising.amazon.com/API/docs/...`, reporting v1 overview and field pages) | Field catalogue, meanings, attribution windows | Not readable. A plain fetch on December 7, 2026 returned the 14.5 KB client-side shell titled "Amazon Ads Advanced Tools Center" with no content. |
| Amazon's Postman sample, `amzn/ads-advanced-tools-docs` commit `d0a0dd9`, `postman/Amazon_Ads_Unified_API.postman_collection.json`, folder "Reports" (marked **P** below) | Example field names in example requests and responses | **candidate** only (examples, not the contract) |
| Amazon's Marketing Stream sample schema, same repository, `amazon_marketing_stream/stream-s3-reference-application/src/stream_staging/schemas/ads-performance-v1.yaml` (marked **S** below) | Field names delivered by the Marketing Stream `ads-performance-v1` dataset, generated from a Parquet footer | **candidate** only (a different product; types are "an expectation, not a guarantee") |

The code accepts only two kinds of source for a verified field or requirement: an `https://advertising.amazon.com/...` page or a spec pointer (`spec:<file>.json#/<pointer>`). This is the `DOCUMENTED_SOURCE` check in `verifiedV1Field()` and `resolvedRequirement()`. A GitHub sample URL is refused, and a test covers this.

## 2. Report-level contract: v3 today and v1

| Aspect | v3 today (all 16 writers) | v1 | Status | Source |
|---|---|---|---|---|
| Create | `POST /reporting/reports`, `application/vnd.createasyncreportrequest.v3+json` | `POST /adsApi/v1/create/reports`, `application/json`; answers 207 | verified | spec path |
| Retrieve | `GET /reporting/reports/{reportId}` | `POST /adsApi/v1/retrieve/reports` with `{ reportIds: [id] }` (exactly 1) | verified | `RetrieveReportRequest` |
| Delete | not used | `POST /adsApi/v1/delete/reports` (exactly 1 ID); not used | verified | `DeleteReportRequest` |
| Headers | `Amazon-Advertising-API-ClientId`, `Amazon-Advertising-API-Scope` (profile), Bearer | `Amazon-Ads-ClientId` (required), Bearer. The report operations take no scope or account header. | verified | `components.parameters.ClientIdHeader`; the three report paths list only that parameter |
| Account scope | profile ID in the Scope header | body `accessRequestedAccounts` (1 to 2000), each `{ advertiserAccountId }` ("ADSP Regional Account or Global Account") or `{ managerAccountId }` | Shape verified. **Which ID a profile-scoped report sends is unresolved** (requirement `account`). The profile stores `advertiserId`, but nothing documents it as the v1 advertiser account ID. **S** has `advertiserAccountAlternateProfileId.value`. | `ReportCreateAccessRequestedAccountItem` |
| Ad product | `configuration.adProduct` | No property. Only `query.filter` (`and` with at most 10 filters, or `on`; `EQUALS`/`IN`; `field` must match `^[a-zA-Z0-9]+\.[a-zA-Z0-9]+$`; at most 2000 `values`). | Filter shape verified. **Field and values unresolved** (requirement `adProduct`). **P** shows `adProduct.value` as a field, never as a filter. | `ReportCreate`, `CreateFilter`, `CreateComparisonPredicate` |
| Report type | `configuration.reportTypeId` | none | verified (absent) | `ReportCreate` |
| Grouping | `configuration.groupBy` | none | Absence verified. **That the requested dimension fields give one row per v3 group key and day is unresolved** (requirement `grain`). | `ReportCreate` |
| Time unit | `timeUnit: DAILY` plus a `date` column | none; exactly one `periods[0].datePeriod { startDate, endDate }` | Absence verified. Daily rows need a date field (candidate `date.value`). **The day boundary is unresolved** (requirement `dayBoundary`). The **P** responses carry `timeZoneMode`, which is not in the spec. | `ReportCreate`, `CreateDatePeriod` |
| Fields | `configuration.columns` | `query.fields`, 1 to 1000 strings | Count verified; **names unresolved** (section 3) | `CreateReportingQuery` |
| Format | `GZIP_JSON` | `CSV`, `GZIP_JSON`, `PARTITIONED_CSV`, `PARTITIONED_GZIP_JSON`. The router asks for `GZIP_JSON` and imports `GZIP_JSON` or `PARTITIONED_GZIP_JSON` parts only. | verified | `ReportFormat` |
| Currency | profile currency | Optional `currencyOfView` (`CurrencyCode`). **P** field lists include `budgetCurrency.value`. | **unresolved** (requirement `currency`) | `ReportCreate.currencyOfView` |
| Status | `PENDING`, `PROCESSING`, `COMPLETED`, `FAILED` (writers also treat `FATAL`, `EXPIRED`, `CANCELLED` as terminal) | `PENDING`, `PROCESSING`, `COMPLETED`, `FAILED`. The **P** retrieve/delete example shows `DELETED`, which is not in the enum; the router records any status outside the enum as `FAILED`, so the writer requests a new report. | verified (enum) | `ReportStatus` |
| Download | one `url` | `completedReportParts` (0 to 100) `{ url, urlExpirationDateTime, sizeInBytes }`, all required | verified | `Report`, `ReportPart` |
| Warnings | none | `warnings[{ field, warningCodes }]`, codes `DATE_LIMITED` (no data for part of the period), `NO_PERMISSION` (redacted for some accounts), `PENDING_DEPRECATION`. The router refuses to import a report whose warning marks a field the importer reads as `DATE_LIMITED` or `NO_PERMISSION`. | verified | `ReportWarning`, `ReportWarningCode` |
| Errors | HTTP status | 207 `{ success: [{ index, report }], error: [{ index, errors: [{ code, message, fieldLocation }] }] }`; HTTP 400, 401, 403, 404, 413, 429, 500, 502, 503, 504 | verified | `ReportMultiStatusResponse`, path responses |
| Rate limits | not in spec | not in spec | n/a | - |
| IDs | JSON numbers (int64); importers read them as v3 writes them | Type not documented (string or number) | The importer file carries IDs as JSON integer literals with exact digits (`parseReportJson` keeps digits past 2^53-1). `null` stays `null`, as in v3 auto-target rows. Anything else is refused. The behaviour is tested; **the v1 type is unresolved**. | tests |

## 3. Column catalogue: candidate v1 field per v3 column

No row is verified. "Seen in" names where the candidate name appears (**P** = Postman sample, **S** = stream sample schema). A candidate is not a mapping: its meaning, type, attribution window and scope are undocumented. Columns that only some writers request and no importer reads (`purchases1d`, `purchases30d`, `sales1d`, `retailer`) are not requested on v1 (`dropOnV1`) and are not listed.

| v3 column | Flows that read it | Candidate v1 field | Seen in | Status | Note |
|---|---|---|---|---|---|
| `adGroupId` | sp-adgroups, sb-adgroups, sd-adgroups, sp-targeting, sb-targeting, sd-targeting, sp-advertised-product, sd-advertised-product, sp-keyword, sp-search-term, sb-search-term | `adGroup.id` | P, S | candidate |  |
| `adGroupName` | sp-adgroups, sb-adgroups, sd-adgroups, sp-targeting, sb-targeting, sd-targeting, sp-advertised-product, sd-advertised-product, sp-search-term, sb-search-term | `adGroup.name` | P | candidate |  |
| `adId` | sp-advertised-product, sd-advertised-product | `ad.id` | S | candidate |  |
| `adKeywordStatus` | sp-targeting, sb-targeting, sd-targeting, sp-keyword | none found | - | **unresolved** |  |
| `adStatus` | sp-adgroups, sb-adgroups | none found | - | **unresolved** |  |
| `advertisedAsin` | sp-advertised-product | `advertisedProduct.id` | S | candidate | whether the ID is the ASIN is undocumented |
| `campaignBiddingStrategy` | sp-placement | none found | - | **unresolved** |  |
| `campaignBudgetAmount` | sp-campaigns, sb-campaigns, sd-campaigns, sp-placement, sb-placement, sp-targeting, sb-targeting | none found | - | **unresolved** | importer accepts blank (OPTIONAL_COLUMNS) |
| `campaignBudgetType` | sp-placement, sb-placement, sp-targeting, sb-targeting | none found | - | **unresolved** |  |
| `campaignId` | all 16 | `campaign.id` | P, S | candidate |  |
| `campaignName` | sp-campaigns, sb-campaigns, sd-campaigns, sp-placement, sb-placement, sp-targeting, sb-targeting, sd-targeting, sp-advertised-product, sd-advertised-product, sp-search-term, sb-search-term | `campaign.name` | P | candidate |  |
| `campaignStatus` | sp-campaigns, sb-campaigns, sd-campaigns, sp-placement, sb-placement, sp-targeting, sb-targeting, sp-search-term, sb-search-term | none found | - | **unresolved** |  |
| `clickThroughRate` | sp-placement, sp-search-term | `metric.ctr` | P | candidate | importer accepts blank (OPTIONAL_COLUMNS) |
| `clicks` | all 16 | `metric.clicks` | P, S | candidate |  |
| `cost` | all 16 | `metric.totalCost` | P, S | candidate | `metric.supplyCost` also exists; which equals v3 cost is undocumented |
| `costPerClick` | sp-placement, sp-advertised-product, sp-search-term | none found | - | **unresolved** | importer accepts blank (OPTIONAL_COLUMNS) |
| `date` | all 16 | `date.value` | P, S | candidate | day boundary undocumented (requirement dayBoundary) |
| `impressions` | all 16 | `metric.impressions` | P, S | candidate |  |
| `keyword` | sp-keyword | none found | - | **unresolved** |  |
| `keywordBid` | sp-targeting, sb-targeting, sp-keyword, sp-search-term | none found | - | **unresolved** | importer accepts blank (OPTIONAL_COLUMNS) |
| `keywordId` | sp-keyword, sp-search-term, sb-search-term | `adGroupTarget.id` | S | candidate | whether a v1 target ID equals the v3 keyword/target ID is undocumented |
| `keywordType` | sp-targeting, sb-targeting, sp-keyword, sp-search-term, sb-search-term | none found | - | **unresolved** |  |
| `matchType` | sp-targeting, sb-targeting, sp-keyword | none found | - | **unresolved** |  |
| `placementClassification` | sp-placement, sb-placement | `placementClassification.value` | S | candidate | `placement.name` also exists; v3 placement labels may differ |
| `purchases` | sb-campaigns, sd-campaigns, sb-adgroups, sd-adgroups, sb-placement, sb-targeting, sd-targeting, sd-advertised-product | `metric.purchases` | P, S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `purchases14d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-keyword, sp-search-term | `metric.purchases` | P, S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `purchases7d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-keyword, sp-search-term | `metric.purchases` | P, S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `sales` | sb-campaigns, sd-campaigns, sb-adgroups, sd-adgroups, sb-placement, sb-targeting, sd-targeting, sd-advertised-product, sb-search-term | `metric.sales` | P, S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `sales14d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-search-term | `metric.sales` | P, S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `sales7d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-keyword, sp-search-term | `metric.sales` | P, S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `searchTerm` | sp-search-term, sb-search-term | `searchTerm.value` | S | candidate |  |
| `spend` | sp-campaigns, sp-placement, sp-advertised-product | `metric.totalCost` | P, S | candidate | `metric.supplyCost` also exists; which equals v3 cost is undocumented |
| `targeting` | sp-targeting, sp-keyword, sp-search-term | none found | - | **unresolved** |  |
| `targetingId` | sb-targeting, sd-targeting | `adGroupTarget.id` | S | candidate | whether a v1 target ID equals the v3 keyword/target ID is undocumented |
| `targetingText` | sb-targeting, sd-targeting | none found | - | **unresolved** |  |
| `topOfSearchImpressionShare` | sp-targeting, sb-targeting | none found | - | **unresolved** | importer accepts blank (OPTIONAL_COLUMNS) |
| `unitsSoldClicks` | sb-placement | `metric.unitsSoldFromClicks` | S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `unitsSoldClicks14d` | sp-placement | `metric.unitsSoldFromClicks` | S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |
| `unitsSoldClicks7d` | sp-placement | `metric.unitsSoldFromClicks` | S | candidate | attribution window, click/view scope and promoted/halo scope undocumented (section 4) |

`costPerClick` and `clickThroughRate` are recomputed by the importers (comment on `OPTIONAL_COLUMNS`). They could be dropped from the v1 request instead of mapped, but only once the reviewer confirms nothing else reads them. Until then they count as required.

## 4. Attribution, scope and seller/vendor differences

| Flow group | v3 metric columns | v3 window | v1 window | Status |
|---|---|---|---|---|
| SP (campaigns, placement, targeting, advertised product, search term) | `purchases{7d,14d}`, `sales{7d,14d}`, `unitsSoldClicks{7d,14d}` (placement) | In the column name. The writer requests 7d for sellers and 14d for vendors. | Not documented. **P**/**S** show a single `metric.purchases`/`metric.sales` with no window, plus `...Promoted`/`...Halo` and (in **S**) `...FromClicks`/`...FromViews` variants. | **unresolved** for every SP metric |
| SP ad groups | `purchases7d`, `purchases14d`, `sales7d`, `sales14d` for both account types | In the name. The importer reads 7d for sellers and 14d for vendors. | not documented | **unresolved** |
| SP keyword | `purchases7d`, `purchases14d`, `sales7d` | In the name. The keyword importer stores 7d for both account types; there is no `sales14d` (existing behaviour). | not documented | **unresolved** |
| SB and SD (all) | unsuffixed `purchases`, `sales`, `unitsSoldClicks` (SB placement) | Not in the name. Amazon's v3 column pages could not be re-read here, so the window is **unresolved** (requirement `v3Attribution`). The code needs it before any SB/SD attributed column can map. | not documented | **unresolved** |

What else must be settled per metric before a field is verified:

- **Promoted vs. halo.** v3 SP `sales7d`/`purchases7d` are the all-product totals; v1 offers `metric.sales`, `metric.salesPromoted` and `metric.salesHalo` (**P**, **S**). Which equals the v3 value is undocumented.
- **Click vs. view.** SD conversions in v3 can include views (vCPM). **S** splits `...FromClicks`/`...FromViews` and has a `conversionSourceAttributionType.value` dimension.
- **Cost.** `metric.totalCost` and `metric.supplyCost` both exist (**P**); which equals v3 `cost`/`spend` is undocumented.

In code, an attributed column maps only when its entry states `attributionWindow` and that equals the v3 window: the suffix, or the resolved `v3Attribution` for SB/SD. A seller-only mapping of an SP flow therefore leaves vendors on v3 (tested).

## 5. Per-flow mapping and gaps

Every flow has the same report-level gaps: `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, plus `v3Attribution` for SB/SD. Every consumed column is unverified. "Columns with no candidate at all" lists the columns for which not even a sample name was found. They are the hardest gaps, and the reviewer must find the field or confirm the column can be dropped.

### sp-campaigns  (`campaign.controller.js`)

| | |
|---|---|
| v3 today | `spCampaigns`, SPONSORED_PRODUCTS, groupBy `campaign`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `spend`, `purchases7d`, `sales7d`, `date` |
| Seller / vendor | vendor reads `purchases14d`, `sales14d` instead of `purchases7d`, `sales7d` |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases7d` = 7d; `sales7d` = 7d; `purchases14d` = 14d; `sales14d` = 14d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `campaignBudgetAmount` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sb-campaigns  (`campaign.controller.js`)

| | |
|---|---|
| v3 today | `sbCampaigns`, SPONSORED_BRANDS, groupBy `campaign`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases`, `sales`, `date` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases` = v3 window unresolved (`v3Attribution`); `sales` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `campaignBudgetAmount` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sd-campaigns  (`campaign.controller.js`)

| | |
|---|---|
| v3 today | `sdCampaigns`, SPONSORED_DISPLAY, groupBy `campaign`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases`, `sales`, `date` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases` = v3 window unresolved (`v3Attribution`); `sales` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `campaignBudgetAmount` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sp-adgroups  (`adGroups.controller.js`)

| | |
|---|---|
| v3 today | `spCampaigns`, SPONSORED_PRODUCTS, groupBy `campaign` + `adGroup`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `adGroupId`, `adGroupName`, `adStatus`, `impressions`, `clicks`, `cost`, `purchases7d`, `purchases14d`, `date`, `sales7d`, `sales14d` |
| Seller / vendor | the writer requests 7d and 14d columns for both; the importer reads 7d for sellers and 14d for vendors |
| Requested but dropped on v1 | `purchases1d`, `purchases30d`, `sales1d` |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases7d` = 7d; `purchases14d` = 14d; `sales7d` = 7d; `sales14d` = 14d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `adStatus` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sb-adgroups  (`adGroups.controller.js`)

| | |
|---|---|
| v3 today | `sbAdGroup`, SPONSORED_BRANDS, groupBy `adGroup`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `adGroupId`, `adGroupName`, `adStatus`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `date` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `sales` = v3 window unresolved (`v3Attribution`); `purchases` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `adStatus` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sd-adgroups  (`adGroups.controller.js`)

| | |
|---|---|
| v3 today | `sdAdGroup`, SPONSORED_DISPLAY, groupBy `adGroup`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `adGroupId`, `adGroupName`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `date` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `sales` = v3 window unresolved (`v3Attribution`); `purchases` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | none |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sp-placement  (`placement.controller.js`)

| | |
|---|---|
| v3 today | `spCampaigns`, SPONSORED_PRODUCTS, groupBy `campaign` + `campaignPlacement`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType`, `impressions`, `clicks`, `cost`, `purchases7d`, `unitsSoldClicks7d`, `sales7d`, `campaignBiddingStrategy`, `costPerClick`, `clickThroughRate`, `spend`, `placementClassification`, `date` |
| Seller / vendor | vendor reads `purchases14d`, `unitsSoldClicks14d`, `sales14d` instead of `purchases7d`, `unitsSoldClicks7d`, `sales7d` |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases7d` = 7d; `unitsSoldClicks7d` = 7d; `sales7d` = 7d; `purchases14d` = 14d; `unitsSoldClicks14d` = 14d; `sales14d` = 14d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType`, `campaignBiddingStrategy`, `costPerClick` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sb-placement  (`placement.controller.js`)

| | |
|---|---|
| v3 today | `sbCampaignPlacement`, SPONSORED_BRANDS, groupBy `campaignPlacement`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType`, `impressions`, `clicks`, `cost`, `purchases`, `unitsSoldClicks`, `sales`, `placementClassification`, `date` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases` = v3 window unresolved (`v3Attribution`); `unitsSoldClicks` = v3 window unresolved (`v3Attribution`); `sales` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sp-targeting  (`targeting.controller.js`)

| | |
|---|---|
| v3 today | `spTargeting`, SPONSORED_PRODUCTS, groupBy `targeting`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `campaignStatus`, `targeting`, `keywordType`, `adKeywordStatus`, `matchType`, `impressions`, `clicks`, `cost`, `purchases7d`, `sales7d`, `campaignBudgetType`, `campaignBudgetAmount`, `keywordBid`, `topOfSearchImpressionShare` |
| Seller / vendor | vendor reads `purchases14d`, `sales14d` instead of `purchases7d`, `sales7d` |
| Requested but dropped on v1 | `sales1d`, `retailer` |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases7d` = 7d; `sales7d` = 7d; `purchases14d` = 14d; `sales14d` = 14d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `targeting`, `keywordType`, `adKeywordStatus`, `matchType`, `campaignBudgetType`, `campaignBudgetAmount`, `keywordBid`, `topOfSearchImpressionShare` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sb-targeting  (`targeting.controller.js`)

| | |
|---|---|
| v3 today | `sbTargeting`, SPONSORED_BRANDS, groupBy `targeting`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `campaignStatus`, `targetingText`, `targetingId`, `keywordType`, `adKeywordStatus`, `matchType`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `campaignBudgetType`, `campaignBudgetAmount`, `keywordBid`, `topOfSearchImpressionShare` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `targetingId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `sales` = v3 window unresolved (`v3Attribution`); `purchases` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `campaignStatus`, `targetingText`, `keywordType`, `adKeywordStatus`, `matchType`, `campaignBudgetType`, `campaignBudgetAmount`, `keywordBid`, `topOfSearchImpressionShare` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sd-targeting  (`targeting.controller.js`)

| | |
|---|---|
| v3 today | `sdTargeting`, SPONSORED_DISPLAY, groupBy `targeting`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `targetingText`, `targetingId`, `adKeywordStatus`, `impressions`, `clicks`, `cost`, `sales`, `purchases` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `targetingId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `sales` = v3 window unresolved (`v3Attribution`); `purchases` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `targetingText`, `adKeywordStatus` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sp-advertised-product  (`productAds.controller.js`)

| | |
|---|---|
| v3 today | `spAdvertisedProduct`, SPONSORED_PRODUCTS, groupBy `advertiser`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `adId`, `impressions`, `purchases7d`, `clicks`, `cost`, `advertisedAsin`, `costPerClick`, `spend`, `sales7d`, `date` |
| Seller / vendor | vendor reads `purchases14d`, `sales14d` instead of `purchases7d`, `sales7d` |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `adId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases7d` = 7d; `sales7d` = 7d; `purchases14d` = 14d; `sales14d` = 14d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `costPerClick` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sd-advertised-product  (`productAds.controller.js`)

| | |
|---|---|
| v3 today | `sdAdvertisedProduct`, SPONSORED_DISPLAY, groupBy `advertiser`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `adId`, `impressions`, `purchases`, `clicks`, `cost`, `sales`, `date` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `adId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases` = v3 window unresolved (`v3Attribution`); `sales` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | none |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sp-keyword  (`keyword.controller.js`)

| | |
|---|---|
| v3 today | `spTargeting`, SPONSORED_PRODUCTS, groupBy `targeting`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `campaignId`, `adGroupId`, `keywordId`, `keyword`, `adKeywordStatus`, `keywordBid`, `targeting`, `keywordType`, `matchType`, `impressions`, `clicks`, `cost`, `purchases7d`, `purchases14d`, `date`, `sales7d` |
| Seller / vendor | no account-type switch: the keyword importer in keyword.controller.js stores `sales7d` and `purchases7d` for sellers and vendors alike. Requests sales7d but not sales14d, so a vendor account has no 14-day sales column in this report (existing behaviour, unchanged). |
| Requested but dropped on v1 | `purchases1d`, `purchases30d`, `sales1d` |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `keywordId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `purchases7d` = 7d; `purchases14d` = 14d; `sales7d` = 7d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `keyword`, `adKeywordStatus`, `keywordBid`, `targeting`, `keywordType`, `matchType` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sp-search-term  (`searchTerm.controller.js`)

| | |
|---|---|
| v3 today | `spSearchTerm`, SPONSORED_PRODUCTS, groupBy `searchTerm`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `impressions`, `clicks`, `cost`, `campaignId`, `adGroupId`, `date`, `targeting`, `searchTerm`, `keywordType`, `keywordId`, `costPerClick`, `clickThroughRate`, `sales7d`, `campaignName`, `campaignStatus`, `adGroupName`, `keywordBid`, `purchases7d` |
| Seller / vendor | vendor reads `sales14d`, `purchases14d` instead of `sales7d`, `purchases7d` |
| Requested but dropped on v1 | `sales1d`, `purchases1d` |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `keywordId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `sales7d` = 7d; `purchases7d` = 7d; `sales14d` = 14d; `purchases14d` = 14d. v1 window: unresolved for every metric |
| Columns with no candidate at all | `targeting`, `keywordType`, `costPerClick`, `campaignStatus`, `keywordBid` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

### sb-search-term  (`searchTerm.controller.js`)

| | |
|---|---|
| v3 today | `sbSearchTerm`, SPONSORED_BRANDS, groupBy `searchTerm`, timeUnit DAILY, GZIP_JSON |
| v3 columns read (seller) | `impressions`, `clicks`, `cost`, `campaignId`, `adGroupId`, `date`, `searchTerm`, `keywordType`, `keywordId`, `sales`, `campaignName`, `campaignStatus`, `adGroupName` |
| Seller / vendor | no difference: SB/SD columns are unsuffixed and the writer has no account-type switch |
| Requested but dropped on v1 | none |
| v1 request | fields: none verified; ad product filter: unresolved; grain from the requested dimension fields: unresolved |
| IDs | `campaignId`, `adGroupId`, `keywordId`: written to the importer file as integer literals with exact digits (null stays null); v1 type (string or number) unresolved |
| Attribution | `sales` = v3 window unresolved (`v3Attribution`). v1 window: unresolved for every metric |
| Columns with no candidate at all | `keywordType`, `campaignStatus` |
| Requirements unresolved | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **unresolved: stays on v3** (`readyForV1` false for seller and vendor; enforced in code) |

## 6. How the code keeps this off

- **Setting.** `ADS_REPORTING_V1_FLOWS` defaults to empty, which means v3. A listed flow uses v1 only while `readyForV1(flow, accountType)` is true. That needs a verified field for every consumed column (documented source, `<entity>.<name>` form, matching attribution window) and every requirement resolved with a documented source.
- **Create.** `adsReportRouter.createReport()` runs the writer's unchanged v3 request unless the flow is selected, and re-derives the v1 request from `v1ReportPlan()`, which throws when not ready.
- **Retrieve.** The record's own provider decides, never the setting. A record without `adsReportingApi` (legacy) or with `"v3"` goes to the v3 GET; a `"v1"` record goes to v1 retrieve and never to v3. In-flight v1 reports still drain through v1 after the setting is emptied.
- **Import.** `stageDownloadedAdsReport` refuses a v1 record with a v3 URL and a v3 record with a v1 download, before any lock or download. The v1 download is rebuilt from the current plan. It is refused if the plan is no longer ready, if the report was created with other fields, if a part is missing, truncated or fails, if a read field carries a `DATE_LIMITED`/`NO_PERMISSION` warning, if an ID or date is malformed, or if a required metric is missing or not a number (the keyword importer would otherwise store 0). Nothing partial is imported.
- **Default proof.** With the setting empty, all 16 writers, for both account types, in submit and in four poll states, send the same requests, save the same records and make the same import calls as before this change (`test/unit/adsReportRouter.test.js`, plus a side-by-side run of the original and changed writers recorded in the round notes).

## 7. What the reviewer must establish before enabling any flow

1. **The v1 field catalogue page(s).** For each column in section 3, record the field, its meaning, its type and, for metrics, the attribution window, promoted/halo and click/view scope. Record each as `V1_FIELDS[column]` or `V1_FLOW_FIELDS[flowId][column] = { field, source, attributionWindow? }`, with `source` the documentation URL.
2. **Each requirement**, as `V1_RESOLVED` (`{ value, source }`):
   - `account`: which ID to send for a profile, and which stored profile field holds it;
   - `adProduct`: the filter field and values;
   - `grain`: one row per v3 group key per day;
   - `dayBoundary`: the time zone of the v1 date;
   - `currency`: the currency of money metrics, and whether to send `currencyOfView`;
   - `v3Attribution` (SB/SD): the v3 window of the unsuffixed columns.
3. **Live checks with an authorized account** (read-only; `TEST_RUNS.md` 4.4 per flow, seller and vendor):
   - the v1 ID type for campaign, ad group, ad and target, and that it equals the v3 ID;
   - whether `completedReportParts` can be empty for a report with no rows (today: refused);
   - whether `sizeInBytes` is the downloaded (compressed) size, so it could be checked;
   - whether `DELETED` or any other status outside the enum occurs;
   - whether `warnings` appear on the chosen fields;
   - whether a profile-scoped token is accepted for the chosen account ID.
4. **Then, one flow at a time:** add it to `ADS_REPORTING_V1_FLOWS`, compare with `scripts/reporting-v1-compare.js` (0 invalid rows), and keep v3 as the rollback. To roll back, empty the setting. Any in-flight v1 report still finishes through v1. If v1 itself is broken, mark those records `FAILED` and the writers request v3 reports.
