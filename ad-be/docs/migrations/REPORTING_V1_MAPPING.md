# ADS-02 Reporting v1: per-flow mapping and gap table

Checked December 7, 2026, against `api-server/helper/reportingV1Definitions.js` and Amazon's reporting v1 documentation (read as published, see section 1). Everything here was done offline with synthetic data and mocked responses. No Amazon account, database or deploy was used, and no Amazon report was created.

**Status: all 16 flows stay on v3. `ADS_REPORTING_V1_FLOWS` stays empty.**

- **sp-campaigns** is mapped from Amazon's documentation as far as the documentation goes. 12 of its 13 seller/vendor columns are verified in code, each with its source. Three of its six report-level questions are resolved (ad product, grain, currency); v3 attribution does not apply to SP.
- **What keeps sp-campaigns off:**
  - `campaignStatus`: the value sets differ;
  - `account`: no documented way to request a single profile's marketplace;
  - `dayBoundary`: v3's day boundary for SP is not documented.

  `readyForV1()` is false for both account types. The code enforces this: `reportingProviderFor()` keeps a listed flow on v3, and `v1ReportPlan()` throws.
- **The other 15 flows** have no verified entries of their own. The SP field entries do apply to the other SP flows' shared columns (campaign ID, impressions, and so on). The field library names most of their columns (section 4), but none of those flows was reviewed this round.
- **Existing records** without `adsReportingApi`, or with `"v3"`, are polled and imported through v3 exactly as before.

## 1. Sources

| Source | Used for | Standing |
|---|---|---|
| Amazon Ads API documentation, reporting v1 guides and field library, `https://advertising.amazon.com/API/docs/en-us/guides/reporting/ads-v1/...` (pages listed in section 2) | Field IDs, data types, descriptions, "Required fields", v3 equivalents ("Version 3 Reporting Name (Sponsored Ads)"), migration examples, dimensions/grain, dates, currency, attribution look-back, limits | **Authoritative.** These are Amazon's published docs, served by the docs site from its content store. The plain page is a client-side shell, so the text was read two ways: as the markdown the site loads (`toc2.json` lists the pages), and as a headless-browser render of the public URL. Both gave the same text. |
| Amazon Ads API documentation, reporting v3 columns and report types, `.../guides/reporting/v3/columns`, `.../v3/report-types/campaign` | v3 definitions of `cost`, `spend`, `campaignStatus` values, `campaignBudgetAmount`, `purchases7d`, `sales14d` | **Authoritative** (same site) |
| Amazon Ads API documentation, account management, `.../guides/account-management/accounts/retrieve-accounts` | Global ads account ↔ profile relation (`alternateIds`) | **Authoritative** |
| Spec `AmazonAdsAPIALLMerged_prod_3p.json` (paths `/adsApi/v1/create|retrieve|delete/reports` and their schemas) | Request/response contract, header, enums, filter shape | **Authoritative** for the contract. It has no field catalogue. |
| `amzn/ads-advanced-tools-docs` commit `d0a0dd9`: Postman collection, Marketing Stream sample schema | Example field names | **Candidates only.** They are samples, not definitions, and nothing in code relies on them. Every candidate used in round 11 is either confirmed by the library above or listed as unresolved. |

The code accepts only `https://advertising.amazon.com/...` pages or `spec:<file>.json#/<pointer>` as a source. An entry may cite several sources; every one must pass. A GitHub sample URL is refused, and tests cover this.

**Two published sources disagree:**

- **Client ID header.** The spec names it `Amazon-Ads-ClientId`; the quickstart and limits guides write `Amazon-Advertising-API-ClientId`. The router sends the spec's header. This is live check L2.
- **Field names on the migration pages.**
  - The spTargeting and spSearchTerm migration pages use `target.value` and `target.matchType`, which the field library does not list. The library has `targeting.value` and `targetingMatchType.value`.
  - All four SP migration pages map `campaignBudgetCurrencyCode` to `campaign.currencyCode`, which the library lists for DSP only. The quickstart uses `budgetCurrency.value` instead.

  Neither field is used for sp-campaigns.

## 2. sp-campaigns (chosen flow)

Chosen because Amazon publishes a "Migrating from: spCampaigns" page that maps a v3 spCampaigns request to a v1 request column by column. It is also the most common report, and every column it reads appears in the field library. Below, `DOCS` = `https://advertising.amazon.com/API/docs/en-us/guides/reporting`.

### 2.1 Fields

The writer requests `campaignId, campaignName, campaignStatus, campaignBudgetAmount, impressions, clicks, cost, spend, purchases{7d|14d}, sales{7d|14d}, date` with groupBy `campaign`, timeUnit `DAILY`. 7d is for sellers and 14d for vendors (`{attr}`).

| v3 column | v1 field | Amazon's definition (v1 / v3) | Source | Status in code |
|---|---|---|---|---|
| `campaignId` | `campaign.id` | "The unique ID associated with the campaign." Primary key, type STRING / v3 Integer | `DOCS/ads-v1/report-types/sp-campaigns`; `DOCS/ads-v1/dimensions/level-of-detail/campaign#campaign-id-primary-key` | **verified**. The importer file writes it as an integer literal with exact digits; a non-digit string is refused. |
| `campaignName` | `campaign.name` | "The name of the campaign..."; requires `campaign.id` | migration page; `...campaign#campaign-name` | **verified** |
| `campaignStatus` | `campaign.deliveryStatus` (name only) | v1: "The status of the campaign like delivering, inactive, ended, etc." / v3: values `ENABLED`, `PAUSED`, `ARCHIVED` (`DOCS/v3/report-types/campaign`) | migration page; `...campaign#campaign-delivery-status` | **unresolved**. Amazon names the field, but its values are a different set and no v1 value list is published. |
| `campaignBudgetAmount` | `campaign.budgetAmount` | "The total budget allocated for the campaign." type STRING; requires `budgetCurrency.value`, `campaign.id` / v3: "Total budget allocated to the campaign." Decimal | migration page; `...campaign#campaign-budget-amount` | **verified** (optional in the importer). A non-numeric value is refused, and a null is refused (section 2.3). |
| `impressions` | `metric.impressions` | "The number of times the ad was displayed. This excludes impressions that were deemed invalid by traffic quality filters." / v3: "Total number of ad impressions." | migration page; `DOCS/ads-v1/metrics/delivery/impressions#impressions` | **verified** (live check L5 compares totals) |
| `clicks` | `metric.clicks` | "...excludes clicks that were deemed invalid..." / v3: "Total number of clicks on an ad." | `DOCS/ads-v1/metrics/delivery/clicks#clicks` (v3 name `clicks`) | **verified** (L5) |
| `spend` | `metric.totalCost` | "The total amount spent on running the campaign..." CURRENCY; requires `budgetCurrency.value`; v3 name `spend` | `DOCS/ads-v1/metrics/costs-and-fees/costs#total-cost` | **verified** |
| `cost` | `metric.totalCost` | v3 defines `cost` and `spend` with the same words, "Total cost of ad clicks." | costs page; `DOCS/v3/columns#cost`; `DOCS/v3/columns#spend` | **verified** (two-step: the library names `spend`, and v3 equates `cost` with it). The same v1 value fills both columns. |
| `purchases7d` (seller), `purchases14d` (vendor) | `metric.purchases` | "The number of purchases attributed to an ad interaction." LONG; v3 names "`purchases7d, purchases14d` [SP: 7d sellers / 14d vendors]". Overview: SP base metrics use a "7-day look-back for sellers and 14-day look-back for vendors". Base metrics include promoted and halo, as v3 `purchases7d` does: the halo-only and promoted-only v3 columns map to `purchasesHalo`/`purchasesPromoted`. SP has no view-through ("continue to report 0 for conversions from views"). | `DOCS/ads-v1/metrics/amazon-retail-conversions/purchases#purchases`; `DOCS/ads-v1/overview` | **verified per account type**: the entry states `attributionWindow { seller: "7d", vendor: "14d" }`. So `purchases14d` is never mapped for a seller (sp-adgroups reads both and stays unmapped). |
| `sales7d` (seller), `sales14d` (vendor) | `metric.sales` | "The sales from purchases attributed to an ad interaction." CURRENCY; requires `budgetCurrency.value`; v3 names "`sales7d, sales14d` [SP: 7d sellers / 14d vendors]" | `...purchases#sales`; overview | **verified per account type** (as purchases) |
| `date` | `date.value` | "The date included in the report."; helpful-concepts: `date.value` replaces timeUnit `DAILY` | `DOCS/ads-v1/helpful-concepts#time-dimensions`; `DOCS/ads-v1/dimensions/time/date#date-primary-key` | **verified** (name). The format is not documented (dates.md shows `11/5/2025` in an illustration), so anything other than `YYYY-MM-DD` is refused. |

**Companion fields** (the library's "Required fields") are requested with the report, because v1 rejects a field without them (error 400006): `budgetCurrency.value` (for `metric.sales`, `metric.totalCost`, `campaign.budgetAmount`) and `campaign.id`.

**The v1 field list sent** (same for sellers and vendors), with the three open items filled by test placeholders:

```
campaign.id, campaign.name, <campaignStatus: unresolved>, campaign.budgetAmount, metric.impressions, metric.clicks,
metric.totalCost, metric.purchases, metric.sales, date.value, budgetCurrency.value, adProduct.value
filter: { on: { field: "adProduct.value", comparisonOperator: "EQUALS", not: false, values: ["SPONSORED_PRODUCTS"] } }
```

### 2.2 Report-level requirements

| Requirement | Answer | Source | Status in code |
|---|---|---|---|
| `adProduct` | "By default, the new reporting API will include data from all ad products". Filter on `adProduct.value`, `EQUALS`. The example prints the value inside backticks (`` `SPONSORED_BRANDS` ``). We send `SPONSORED_PRODUCTS` and also request `adProduct.value`, and the router refuses any row whose `adProduct.value` is not `SPONSORED_PRODUCTS`. A wrong literal therefore cannot import another product's rows; it could only give an empty report (live check L3). The plan also refuses a filter that is not a single, non-negated `EQUALS` on exactly this flow's product. | `DOCS/ads-v1/building-queries#ad-product-filtered-report` | **resolved** for sp-campaigns |
| `grain` | "When you request a report with a specific dimension, each row will represent a unique value for that dimension"; `date.value` gives daily rows. The dimensions requested are date, campaign, ad product and budget currency. The last two have one value per campaign under the filter. The router refuses a report with a repeated (`campaignId`, `date`), which v3's stager would only log and overwrite. | `DOCS/ads-v1/helpful-concepts#dimensions`, `#time-dimensions` | **resolved** for sp-campaigns |
| `currency` | Unconverted money metrics are in the budget currency (`budgetCurrency.value`, "The currency in which the advertising spend was made"). Conversion needs `currencyOfView` plus `*Converted` fields, and neither is used. The router requires each row's `budgetCurrency.value` to equal the stored profile's `currencyCode`, and refuses to create or import for a profile without one. | `DOCS/ads-v1/dimensions/currency/budget-currency#budget-currency-primary-key`; `DOCS/ads-v1/new-features#metric-currency-conversion` | **resolved** for sp-campaigns |
| `v3Attribution` | Not applicable: SP columns carry their window in the name | - | n/a |
| `account` | v1 takes `advertiserAccountId` for a "Global Account" or `managerAccountId` (helpful-concepts, "Accounts"). A global ads account (`amzn1.ads-account.g...`) lists its profiles in `alternateIds` and "can contain multiple countries" (retrieve-accounts). So a report for that account covers every marketplace of the advertiser. The library documents no field that limits a report to one profile's marketplace (`campaign.country` exists; using it as a filter is not documented). The stored profile (`profiles.model.js`) has no global account ID; `advertiserId` is the profile's `accountInfo.id`, not a v1 account. | `DOCS/ads-v1/helpful-concepts#accounts`; `.../account-management/accounts/retrieve-accounts` | **unresolved** |
| `dayBoundary` | v1: "performance is measured and data is aggregated based on each campaign timezone". `timeZone.value` is mentioned there, but it is not in the dimension library. The v3 docs do not say which time zone an SP `date` uses. | `DOCS/ads-v1/dates#measurement-and-aggregation-dates` | **unresolved** |

### 2.3 Open items and what the importer would do

The campaign importer is `reportFileStager` → `normalizeReportRow` → `buildMongoUpsertOp` (`reportNormalization.helper.js`).

| Open item | If v1 left it out or got it wrong, the importer would... | Why that blocks enablement |
|---|---|---|
| `campaignStatus` | **Missing:** store nothing (`...(campaignStatus && { campaignStatus })`), so `status` keeps its last v3 value. **Mapped to `campaign.deliveryStatus`:** upper-case it and store e.g. `DELIVERING` over `ENABLED`/`PAUSED`. | With no field, report imports stop updating campaign status. With the delivery status, status would hold values the rest of the app does not know. Either is a product decision (drop the column, or define a value map with a source), not a mapping. |
| `account` | Refuse nothing: rows from the advertiser's other marketplaces would carry their own campaign IDs and be upserted under this profile. The currency check would catch other-currency marketplaces only. | Imports would mix marketplaces into one profile. |
| `dayBoundary` | Import the rows as they are. If a campaign's time zone differs from the profile's, every daily row covers a different 24 hours than v3's. | Daily totals would not match v3 or the console. |
| `campaignBudgetAmount` = null (v1 writes null for "no value") | `normalizeReportRow` stores `Number(null)` = **0** as the budget; `reportExtendedEntities` would store null. | A blank would wipe a real budget. The router refuses such a row (tested) until the importer can skip a null. |
| A required metric is null (impressions, clicks, cost/spend, purchases, sales) | `parseStrictMetric` refuses the row. The router refuses it first; the docs say "A missing value does not imply zero". | (guarded) |

### 2.4 Synthetic fixture

`test/fixtures/reportingV1/sp-campaigns.v1-report.json` is a synthetic v1 `GZIP_JSON` report: 3 rows, field IDs as keys, `campaign.id` as a string (STRING), an explicit zero row, and budget as a string. It is imported through the router with only the three open items filled by test placeholders. For sellers it gives exactly `sp-campaigns.importer-rows.seller.json` (`purchases7d`, `sales7d`); for vendors, exactly `...vendor.json` (`purchases14d`, `sales14d`). Each row then passes the real `normalizeReportRow`. The tests are in `test/unit/adsReportingV1SpCampaigns.test.js`.

## 3. Report-level contract: v3 today and v1

| Aspect | v3 today (all 16 writers) | v1 | Source |
|---|---|---|---|
| Create | `POST /reporting/reports` | `POST /adsApi/v1/create/reports`, `application/json`; answers 207 (only one sub-request is supported, and "the `207` status code is not used for errors") | spec path; error-handling guide |
| Retrieve | `GET /reporting/reports/{reportId}` | `POST /adsApi/v1/retrieve/reports` `{ reportIds: [id] }`; recommended "once per minute" | spec; quickstart |
| Headers | `Amazon-Advertising-API-ClientId`, `Amazon-Advertising-API-Scope`, Bearer | Spec: `Amazon-Ads-ClientId` (required), Bearer, no scope header. Guides write `Amazon-Advertising-API-ClientId` (live check L2). | `ClientIdHeader`; quickstart, limits |
| Account | profile in the Scope header | `accessRequestedAccounts`: `advertiserAccountId` (DSP regional or global account) or `managerAccountId`, up to 5 accounts per the guide (the spec allows 1 to 2000) | spec; helpful-concepts "Accounts" |
| Ad product | `configuration.adProduct` | none; all products by default; `query.filter` on `adProduct.value` | building-queries |
| Report type, groupBy | `reportTypeId`, `groupBy` | none; the dimensions requested decide the grain ("GROUP BY fashion") | quickstart; helpful-concepts |
| Time unit | `timeUnit: DAILY` + `date` | `date.value` field; one inclusive `periods[0].datePeriod`; campaign time zone; `date.value` max range 120 days, retention 24 months | helpful-concepts; dates |
| Empty values | - | JSON `null`; "A missing value does not imply zero"; a real zero is `0` | helpful-concepts "Empty and null values" |
| Currency | profile currency (not documented for v3) | unconverted money in `budgetCurrency.value`; optional `currencyOfView` + `*Converted` fields | library; new-features |
| Format | `GZIP_JSON` | `CSV`, `GZIP_JSON`, `PARTITIONED_CSV`, `PARTITIONED_GZIP_JSON` (parts of up to 1 GB uncompressed). The router asks for `GZIP_JSON`. | spec; new-features |
| Status | `PENDING`, `PROCESSING`, `COMPLETED`, `FAILED` (+ writers' `FATAL`, `EXPIRED`, `CANCELLED`) | `PENDING`, `PROCESSING`, `COMPLETED`, `FAILED`. Anything else is recorded as `FAILED`. | spec `ReportStatus`; quickstart |
| Download | one `url` | `completedReportParts[{ url, urlExpirationDateTime, sizeInBytes }]` | spec; quickstart |
| Warnings | - | `warnings[{ field, warningCodes }]`: `DATE_LIMITED`, `NO_PERMISSION`, `PENDING_DEPRECATION`. Non-fatal; the router refuses the first two on a field it reads. | spec; new-features |
| Limits | per profile | "applies its rate and concurrency limits per client ID", not per account; concurrency "as low as 1", rate "as low as 1 request per second"; about 100 reports per day | limits; overview |
| IDs | JSON numbers | `campaign.id`, `adGroup.id`, `ad.id` typed STRING | library |

## 4. Column catalogue (all flows)

"Named by Amazon" means the field library lists the v3 column as the field's "Version 3 Reporting Name (Sponsored Ads)", or an SP migration page sends that field for the column. Only the sp-campaigns review turned names into code entries. The other flows also need value sets, attribution and grain checked, as section 2 did for sp-campaigns. Columns no importer reads (`purchases1d`, `purchases30d`, `sales1d`, `retailer`) are not requested on v1 and are not listed.

| v3 column | Flows that read it | v1 field named for it by Amazon | Where Amazon names it | In code | Note |
|---|---|---|---|---|---|
| `adGroupId` | sp-adgroups, sb-adgroups, sd-adgroups, sp-targeting, sb-targeting, sd-targeting, sp-advertised-product, sd-advertised-product, sp-keyword, sp-search-term, sb-search-term | `adGroup.id` | library (dimensions/level-of-detail/ad-group); migration pages (sp-advertised-product, sp-search-term, sp-targeting) | not mapped |  |
| `adGroupName` | sp-adgroups, sb-adgroups, sd-adgroups, sp-targeting, sb-targeting, sd-targeting, sp-advertised-product, sd-advertised-product, sp-search-term, sb-search-term | `adGroup.name` | library (dimensions/level-of-detail/ad-group); migration pages (sp-advertised-product, sp-search-term, sp-targeting) | not mapped |  |
| `adId` | sp-advertised-product, sd-advertised-product | `ad.id` | library display name "Ad Id"; migration page (sp-advertised-product) | not mapped |  |
| `adKeywordStatus` | sp-targeting, sb-targeting, sd-targeting, sp-keyword | none | - | not mapped |  |
| `adStatus` | sp-adgroups, sb-adgroups | `adGroup.deliveryStatus` | library (dimensions/level-of-detail/ad-group) | not mapped | values differ in the same way as campaign status ("delivering, inactive, ended, etc.") |
| `advertisedAsin` | sp-advertised-product | `advertisedProduct.id` | library (dimensions/product/advertised-product); migration page (sp-advertised-product) | not mapped | library and migration page; the ID is typed STRING |
| `campaignBiddingStrategy` | sp-placement | `campaign.bidStrategy` | library display name; migration page (sp-campaigns) | not mapped | v1: "front loaded or evenly spread"; value domain against v3 not documented |
| `campaignBudgetAmount` | sp-campaigns, sb-campaigns, sd-campaigns, sp-placement, sb-placement, sp-targeting, sb-targeting | `campaign.budgetAmount` | migration pages (sp-advertised-product, sp-campaigns, sp-search-term, sp-targeting) | verified for SP (seller, vendor) |  |
| `campaignBudgetType` | sp-placement, sb-placement, sp-targeting, sb-targeting | `campaign.budgetType` | library display name; migration pages (sp-advertised-product, sp-campaigns, sp-search-term, sp-targeting) | not mapped |  |
| `campaignId` | all 16 | `campaign.id` | library (dimensions/level-of-detail/campaign); migration pages (sp-advertised-product, sp-campaigns, sp-search-term, sp-targeting) | verified for SP (seller, vendor) |  |
| `campaignName` | sp-campaigns, sb-campaigns, sd-campaigns, sp-placement, sb-placement, sp-targeting, sb-targeting, sd-targeting, sp-advertised-product, sd-advertised-product, sp-search-term, sb-search-term | `campaign.name` | library (dimensions/level-of-detail/campaign); migration pages (sp-advertised-product, sp-campaigns, sp-search-term, sp-targeting) | verified for SP (seller, vendor) |  |
| `campaignStatus` | sp-campaigns, sb-campaigns, sd-campaigns, sp-placement, sb-placement, sp-targeting, sb-targeting, sp-search-term, sb-search-term | `campaign.deliveryStatus` | library (dimensions/level-of-detail/campaign); migration pages (sp-advertised-product, sp-campaigns, sp-search-term, sp-targeting) | not mapped | values differ: v3 `ENABLED`/`PAUSED`/`ARCHIVED` (v3 campaign report page); v1 "delivering, inactive, ended, etc." |
| `clickThroughRate` | sp-placement, sp-search-term | `metric.ctr` | library (metrics/delivery/clicks) | not mapped |  |
| `clicks` | all 16 | `metric.clicks` | library (metrics/delivery/clicks) | verified for SP (seller, vendor) |  |
| `cost` | all 16 | `metric.totalCost` | library (via v3 `spend`) + v3 columns (`cost` = `spend`) | verified for SP (seller, vendor) |  |
| `costPerClick` | sp-placement, sp-advertised-product, sp-search-term | `metric.cpc` | library (metrics/delivery/clicks) | not mapped |  |
| `date` | all 16 | `date.value` | helpful-concepts (`date.value` = DAILY); library display name "Date" | verified for SP (seller, vendor) |  |
| `impressions` | all 16 | `metric.impressions` | library (metrics/delivery/impressions); migration pages (sp-advertised-product, sp-campaigns, sp-search-term, sp-targeting) | verified for SP (seller, vendor) |  |
| `keyword` | sp-keyword | `target.value` | migration pages (sp-search-term, sp-targeting) | not mapped | migration pages (spTargeting, spSearchTerm) send `target.value`; the field library has no `target.*` field, only `targeting.value` |
| `keywordBid` | sp-targeting, sb-targeting, sp-keyword, sp-search-term | none | - | not mapped | no v3 name in the library; `adGroupTarget.bid` ("The bid amount for the target") is the nearest field |
| `keywordId` | sp-keyword, sp-search-term, sb-search-term | none | - | not mapped | no v3 name in the library; `adGroupTarget.id` is the nearest field |
| `keywordType` | sp-targeting, sb-targeting, sp-keyword, sp-search-term, sb-search-term | none | - | not mapped |  |
| `matchType` | sp-targeting, sb-targeting, sp-keyword | `target.matchType` | migration pages (sp-search-term, sp-targeting) | not mapped | migration pages send `target.matchType`; the library has `targetingMatchType.value` |
| `placementClassification` | sp-placement, sb-placement | `placementClassification.value` | library (dimensions/supply/placement-classification) | not mapped |  |
| `purchases` | sb-campaigns, sd-campaigns, sb-adgroups, sd-adgroups, sb-placement, sb-targeting, sd-targeting, sd-advertised-product | `metric.purchases` | library (metrics/amazon-retail-conversions/purchases) | not mapped | SB/SD: v1 standard look-back 14 days; v3 window of the unsuffixed column open (`v3Attribution`); SD click/view scope open |
| `purchases14d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-keyword, sp-search-term | `metric.purchases` | library (metrics/amazon-retail-conversions/purchases) | verified for SP (vendor) |  |
| `purchases7d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-keyword, sp-search-term | `metric.purchases` | library (metrics/amazon-retail-conversions/purchases) | verified for SP (seller) |  |
| `sales` | sb-campaigns, sd-campaigns, sb-adgroups, sd-adgroups, sb-placement, sb-targeting, sd-targeting, sd-advertised-product, sb-search-term | `metric.sales` | library (metrics/amazon-retail-conversions/purchases) | not mapped | as `purchases` |
| `sales14d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-search-term | `metric.sales` | library (metrics/amazon-retail-conversions/purchases) | verified for SP (vendor) |  |
| `sales7d` | sp-campaigns, sp-adgroups, sp-placement, sp-targeting, sp-advertised-product, sp-keyword, sp-search-term | `metric.sales` | library (metrics/amazon-retail-conversions/purchases) | verified for SP (seller) |  |
| `searchTerm` | sp-search-term, sb-search-term | `searchTerm.value` | library (dimensions/targeting/search-term); migration page (sp-search-term) | not mapped |  |
| `spend` | sp-campaigns, sp-placement, sp-advertised-product | `metric.totalCost` | library (metrics/costs-and-fees/costs) | verified for SP (seller, vendor) |  |
| `targeting` | sp-targeting, sp-keyword, sp-search-term | `target.value` | migration pages (sp-search-term, sp-targeting) | not mapped | same `target.value` / `targeting.value` inconsistency as `keyword` |
| `targetingId` | sb-targeting, sd-targeting | none | - | not mapped | no v3 name in the library; `adGroupTarget.id` is the nearest field |
| `targetingText` | sb-targeting, sd-targeting | none | - | not mapped |  |
| `topOfSearchImpressionShare` | sp-targeting, sb-targeting | `metric.topOfSearchImpressionShare` | library display name | not mapped | requires `adProduct.value` |
| `unitsSoldClicks` | sb-placement | `metric.unitsSoldFromClicks` | library (metrics/amazon-retail-conversions/purchases) | not mapped | SB: "standard look-back is 14 days" for non-SP campaign types; the v3 window of the unsuffixed column is still open (`v3Attribution`) |
| `unitsSoldClicks14d` | sp-placement | `metric.unitsSoldFromClicks` | library (metrics/amazon-retail-conversions/purchases) | not mapped |  |
| `unitsSoldClicks7d` | sp-placement | `metric.unitsSoldFromClicks` | library (metrics/amazon-retail-conversions/purchases) | not mapped |  |

## 5. Attribution and seller/vendor

| Flow group | v3 columns | v3 window | v1 | Status |
|---|---|---|---|---|
| SP (campaigns, placement, targeting, advertised product, search term) | `purchases{7d,14d}`, `sales{7d,14d}`, `unitsSoldClicks{7d,14d}` | in the name; the writer requests 7d for sellers and 14d for vendors | base metric with no suffix: "7-day look-back for sellers and 14-day look-back for vendors" | **documented**. Mapped in code for sp-campaigns as `attributionWindow { seller: "7d", vendor: "14d" }`. |
| SP ad groups | `purchases7d`, `purchases14d`, `sales7d`, `sales14d` for both account types | in the name | one `metric.purchases` per account type | One field can serve only the account type's own window. Keeping the other window would need another source (not documented). **unresolved** |
| SP keyword | `purchases7d`, `purchases14d`, `sales7d` | in the name; the importer stores 7d for both types | as above | **unresolved** for vendors (7d from a 14d metric) |
| SB, SD | unsuffixed `purchases`, `sales`, `unitsSoldClicks` | not in the name (`v3Attribution`) | "Other campaign types: The standard look-back is 14 days" | The v1 side is documented; the v3 window of the unsuffixed columns is not, so it is **unresolved**. SD click/view scope is still open (the v3 `sales14d` page: views count for vCPM, not CPC). |

Promoted vs halo: v1 base metrics include both, and so do v3 `purchases7d`/`sales7d`. The library maps `purchasesSameSku7d` to `purchasesPromoted` and `purchasesOtherSku7d` to `purchasesHalo`, so the base metric is the total.

## 6. Per-flow status

The tables are generated from `reportingV1Definitions.js` and Amazon's field library. "Verified in code" for an SP flow other than sp-campaigns lists only the shared SP entries from section 2.

### sp-campaigns  (`campaign.controller.js`)

| | |
|---|---|
| v3 today | `spCampaigns`, SPONSORED_PRODUCTS, groupBy `campaign`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `spend`, `purchases7d`, `sales7d`, `date` |
| Seller / vendor | vendor reads `purchases14d`, `sales14d` instead of `purchases7d`, `sales7d` |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | `campaignId`, `campaignName`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `spend`, `purchases7d`, `sales7d`, `date`, `purchases14d`, `sales14d` |
| Named by Amazon, not mapped | `campaignStatus` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `dayBoundary` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sb-campaigns  (`campaign.controller.js`)

| | |
|---|---|
| v3 today | `sbCampaigns`, SPONSORED_BRANDS, groupBy `campaign`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases`, `sales`, `date` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases`, `sales`, `date` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sd-campaigns  (`campaign.controller.js`)

| | |
|---|---|
| v3 today | `sdCampaigns`, SPONSORED_DISPLAY, groupBy `campaign`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases`, `sales`, `date` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases`, `sales`, `date` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sp-adgroups  (`adGroups.controller.js`)

| | |
|---|---|
| v3 today | `spCampaigns`, SPONSORED_PRODUCTS, groupBy `campaign` + `adGroup`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `adGroupId`, `adGroupName`, `adStatus`, `impressions`, `clicks`, `cost`, `purchases7d`, `purchases14d`, `date`, `sales7d`, `sales14d` |
| Seller / vendor | both 7d and 14d columns are read for both account types; one v1 `metric.purchases` cannot serve both (it is 7d for sellers, 14d for vendors) |
| Dropped on v1 (no importer reads them) | `purchases1d`, `purchases30d`, `sales1d` |
| Verified in code | `campaignId`, `impressions`, `clicks`, `cost`, `date` |
| Named by Amazon, not mapped | `adGroupId`, `adGroupName`, `adStatus`, `purchases7d`, `purchases14d`, `sales7d`, `sales14d` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sb-adgroups  (`adGroups.controller.js`)

| | |
|---|---|
| v3 today | `sbAdGroup`, SPONSORED_BRANDS, groupBy `adGroup`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `adGroupId`, `adGroupName`, `adStatus`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `date` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `campaignId`, `adGroupId`, `adGroupName`, `adStatus`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `date` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sd-adgroups  (`adGroups.controller.js`)

| | |
|---|---|
| v3 today | `sdAdGroup`, SPONSORED_DISPLAY, groupBy `adGroup`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `adGroupId`, `adGroupName`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `date` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `campaignId`, `adGroupId`, `adGroupName`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `date` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sp-placement  (`placement.controller.js`)

| | |
|---|---|
| v3 today | `spCampaigns`, SPONSORED_PRODUCTS, groupBy `campaign` + `campaignPlacement`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType`, `impressions`, `clicks`, `cost`, `purchases7d`, `unitsSoldClicks7d`, `sales7d`, `campaignBiddingStrategy`, `costPerClick`, `clickThroughRate`, `spend`, `placementClassification`, `date` |
| Seller / vendor | vendor reads `purchases14d`, `unitsSoldClicks14d`, `sales14d` instead of `purchases7d`, `unitsSoldClicks7d`, `sales7d` |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | `campaignId`, `campaignName`, `campaignBudgetAmount`, `impressions`, `clicks`, `cost`, `purchases7d`, `sales7d`, `spend`, `date`, `purchases14d`, `sales14d` |
| Named by Amazon, not mapped | `campaignStatus`, `campaignBudgetType`, `unitsSoldClicks7d`, `campaignBiddingStrategy`, `costPerClick`, `clickThroughRate`, `placementClassification`, `unitsSoldClicks14d` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sb-placement  (`placement.controller.js`)

| | |
|---|---|
| v3 today | `sbCampaignPlacement`, SPONSORED_BRANDS, groupBy `campaignPlacement`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType`, `impressions`, `clicks`, `cost`, `purchases`, `unitsSoldClicks`, `sales`, `placementClassification`, `date` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `campaignId`, `campaignName`, `campaignStatus`, `campaignBudgetAmount`, `campaignBudgetType`, `impressions`, `clicks`, `cost`, `purchases`, `unitsSoldClicks`, `sales`, `placementClassification`, `date` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sp-targeting  (`targeting.controller.js`)

| | |
|---|---|
| v3 today | `spTargeting`, SPONSORED_PRODUCTS, groupBy `targeting`, timeUnit DAILY |
| Columns read (seller) | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `campaignStatus`, `targeting`, `keywordType`, `adKeywordStatus`, `matchType`, `impressions`, `clicks`, `cost`, `purchases7d`, `sales7d`, `campaignBudgetType`, `campaignBudgetAmount`, `keywordBid`, `topOfSearchImpressionShare` |
| Seller / vendor | vendor reads `purchases14d`, `sales14d` instead of `purchases7d`, `sales7d` |
| Dropped on v1 (no importer reads them) | `sales1d`, `retailer` |
| Verified in code | `date`, `campaignName`, `campaignId`, `impressions`, `clicks`, `cost`, `purchases7d`, `sales7d`, `campaignBudgetAmount`, `purchases14d`, `sales14d` |
| Named by Amazon, not mapped | `adGroupName`, `adGroupId`, `campaignStatus`, `targeting`, `matchType`, `campaignBudgetType`, `topOfSearchImpressionShare` |
| No v1 field named by Amazon | `keywordType`, `adKeywordStatus`, `keywordBid` |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sb-targeting  (`targeting.controller.js`)

| | |
|---|---|
| v3 today | `sbTargeting`, SPONSORED_BRANDS, groupBy `targeting`, timeUnit DAILY |
| Columns read (seller) | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `campaignStatus`, `targetingText`, `targetingId`, `keywordType`, `adKeywordStatus`, `matchType`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `campaignBudgetType`, `campaignBudgetAmount`, `keywordBid`, `topOfSearchImpressionShare` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `campaignStatus`, `matchType`, `impressions`, `clicks`, `cost`, `sales`, `purchases`, `campaignBudgetType`, `campaignBudgetAmount`, `topOfSearchImpressionShare` |
| No v1 field named by Amazon | `targetingText`, `targetingId`, `keywordType`, `adKeywordStatus`, `keywordBid` |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sd-targeting  (`targeting.controller.js`)

| | |
|---|---|
| v3 today | `sdTargeting`, SPONSORED_DISPLAY, groupBy `targeting`, timeUnit DAILY |
| Columns read (seller) | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `targetingText`, `targetingId`, `adKeywordStatus`, `impressions`, `clicks`, `cost`, `sales`, `purchases` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `date`, `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `impressions`, `clicks`, `cost`, `sales`, `purchases` |
| No v1 field named by Amazon | `targetingText`, `targetingId`, `adKeywordStatus` |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sp-advertised-product  (`productAds.controller.js`)

| | |
|---|---|
| v3 today | `spAdvertisedProduct`, SPONSORED_PRODUCTS, groupBy `advertiser`, timeUnit DAILY |
| Columns read (seller) | `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `adId`, `impressions`, `purchases7d`, `clicks`, `cost`, `advertisedAsin`, `costPerClick`, `spend`, `sales7d`, `date` |
| Seller / vendor | vendor reads `purchases14d`, `sales14d` instead of `purchases7d`, `sales7d` |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | `campaignName`, `campaignId`, `impressions`, `purchases7d`, `clicks`, `cost`, `spend`, `sales7d`, `date`, `purchases14d`, `sales14d` |
| Named by Amazon, not mapped | `adGroupName`, `adGroupId`, `adId`, `advertisedAsin`, `costPerClick` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sd-advertised-product  (`productAds.controller.js`)

| | |
|---|---|
| v3 today | `sdAdvertisedProduct`, SPONSORED_DISPLAY, groupBy `advertiser`, timeUnit DAILY |
| Columns read (seller) | `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `adId`, `impressions`, `purchases`, `clicks`, `cost`, `sales`, `date` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `campaignName`, `campaignId`, `adGroupName`, `adGroupId`, `adId`, `impressions`, `purchases`, `clicks`, `cost`, `sales`, `date` |
| No v1 field named by Amazon | none |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sp-keyword  (`keyword.controller.js`)

| | |
|---|---|
| v3 today | `spTargeting`, SPONSORED_PRODUCTS, groupBy `targeting`, timeUnit DAILY |
| Columns read (seller) | `campaignId`, `adGroupId`, `keywordId`, `keyword`, `adKeywordStatus`, `keywordBid`, `targeting`, `keywordType`, `matchType`, `impressions`, `clicks`, `cost`, `purchases7d`, `purchases14d`, `date`, `sales7d` |
| Seller / vendor | the keyword importer stores `purchases7d`/`sales7d` for both account types. Requests sales7d but not sales14d, so a vendor account has no 14-day sales column in this report (existing behaviour, unchanged). |
| Dropped on v1 (no importer reads them) | `purchases1d`, `purchases30d`, `sales1d` |
| Verified in code | `campaignId`, `impressions`, `clicks`, `cost`, `date` |
| Named by Amazon, not mapped | `adGroupId`, `keyword`, `targeting`, `matchType`, `purchases7d`, `purchases14d`, `sales7d` |
| No v1 field named by Amazon | `keywordId`, `adKeywordStatus`, `keywordBid`, `keywordType` |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sp-search-term  (`searchTerm.controller.js`)

| | |
|---|---|
| v3 today | `spSearchTerm`, SPONSORED_PRODUCTS, groupBy `searchTerm`, timeUnit DAILY |
| Columns read (seller) | `impressions`, `clicks`, `cost`, `campaignId`, `adGroupId`, `date`, `targeting`, `searchTerm`, `keywordType`, `keywordId`, `costPerClick`, `clickThroughRate`, `sales7d`, `campaignName`, `campaignStatus`, `adGroupName`, `keywordBid`, `purchases7d` |
| Seller / vendor | vendor reads `sales14d`, `purchases14d` instead of `sales7d`, `purchases7d` |
| Dropped on v1 (no importer reads them) | `sales1d`, `purchases1d` |
| Verified in code | `impressions`, `clicks`, `cost`, `campaignId`, `date`, `sales7d`, `campaignName`, `purchases7d`, `sales14d`, `purchases14d` |
| Named by Amazon, not mapped | `adGroupId`, `targeting`, `searchTerm`, `costPerClick`, `clickThroughRate`, `campaignStatus`, `adGroupName` |
| No v1 field named by Amazon | `keywordType`, `keywordId`, `keywordBid` |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

### sb-search-term  (`searchTerm.controller.js`)

| | |
|---|---|
| v3 today | `sbSearchTerm`, SPONSORED_BRANDS, groupBy `searchTerm`, timeUnit DAILY |
| Columns read (seller) | `impressions`, `clicks`, `cost`, `campaignId`, `adGroupId`, `date`, `searchTerm`, `keywordType`, `keywordId`, `sales`, `campaignName`, `campaignStatus`, `adGroupName` |
| Seller / vendor | no difference (unsuffixed columns) |
| Dropped on v1 (no importer reads them) | none |
| Verified in code | none |
| Named by Amazon, not mapped | `impressions`, `clicks`, `cost`, `campaignId`, `adGroupId`, `date`, `searchTerm`, `sales`, `campaignName`, `campaignStatus`, `adGroupName` |
| No v1 field named by Amazon | `keywordType`, `keywordId` |
| Requirements open | `account`, `adProduct`, `grain`, `dayBoundary`, `currency`, `v3Attribution` |
| Status | **stays on v3** (`readyForV1` false for seller and vendor) |

## 7. How the code keeps this off

- **Setting.** `ADS_REPORTING_V1_FLOWS` defaults to empty, which means v3. A listed flow uses v1 only while `readyForV1(flow, accountType)` is true.
- **What counts as verified.** A field entry counts only if:
  - its `source` (one or several, all checked) is an Amazon docs page or spec pointer;
  - its `field` has the `<entity>.<name>` form;
  - `adProducts` lists the flow's ad product;
  - its `requires` are v1 field names;
  - for attributed columns, `attributionWindow[seller|vendor]` equals the v3 window for that account type.

  A requirement counts only with a documented source.
- **Create.** The writers' v3 request runs unchanged unless the flow is selected. A v1 request comes only from `v1ReportPlan()`, which:
  - throws when the flow is not ready;
  - refuses an ad product filter that does not select exactly the flow's product;
  - refuses an invalid row check;
  - requests companion and row-check fields;
  - refuses a profile without the value a row check needs (for sp-campaigns, `currencyCode`).
- **Retrieve.** The record's own provider decides, never the setting. Legacy and `"v3"` records go to the v3 GET.
- **Import.** v1 and v3 sources cannot be crossed. A v1 report is refused if:
  - the plan is no longer ready;
  - the report was created with other fields;
  - it is not `GZIP_JSON`;
  - a part is missing, fails or is truncated;
  - a read field carries `DATE_LIMITED` or `NO_PERMISSION`.

  A single row also causes refusal if:
  - its ad product or budget currency is not the expected one;
  - its key (`campaignId`, `date`) repeats;
  - an ID or date is malformed;
  - a required metric is missing or not a number;
  - an optional metric is not a number;
  - `campaignBudgetAmount` is null.

  Nothing partial is imported.
- **Default proof.** With the setting empty, all 16 writers send the same requests and save the same records as before: 160 side-by-side scenarios, re-run this round, plus `adsReportRouter.test.js`.

## 8. Reviewer live checks (sp-campaigns, read-only, with an authorized account)

Create one v3 spCampaigns report and one v1 report for the same profile and dates, seller and vendor. Then compare with:

```
node scripts/reporting-v1-compare.js --flow sp-campaigns --account seller|vendor --v3 v3.json.gz --v1 v1.json.gz --partial
```

`--partial` compares only the verified columns, keyed on `date` and `campaignId`, and lists what it skipped. It never reports a pass (exit 3 = no differences, 2 = differences).

| # | Check | Settles |
|---|---|---|
| L1 | Request a v1 report with `advertiserAccountId` = the global account that lists the profile in `alternateIds` (`GET /adsAccounts`). Check whether rows from other countries appear, and whether any documented field or filter (e.g. `campaign.country`) limits the report to the profile's marketplace. | `account` |
| L2 | Send the create request with `Amazon-Ads-ClientId` and, separately, `Amazon-Advertising-API-ClientId`; record which is accepted. | header |
| L3 | The filter `adProduct.value EQUALS SPONSORED_PRODUCTS` returns SP rows, and every row's `adProduct.value` is exactly `SPONSORED_PRODUCTS` (not the backticked form). | `adProduct` value |
| L4 | For a profile whose time zone is not UTC, compare one campaign's daily `impressions`/`clicks`/`cost` between v3 and v1 over 3 days; check that `campaign.id` values are the v3 `campaignId` digits. | `dayBoundary`, ID equality |
| L5 | `--partial` shows no differences for impressions, clicks, cost, spend, purchases, sales for seller (7d) and vendor (14d), over a range that includes late conversions (re-pull after 14 days). | metric parity, look-back |
| L6 | Every row's `budgetCurrency.value` equals the profile `currencyCode`; `date.value` is `YYYY-MM-DD`; `campaign.budgetAmount` is a decimal string or null (how often null?). | currency, date format, budget |
| L7 | List the distinct `campaign.deliveryStatus` values seen against v3 `campaignStatus` for the same campaigns. Decide: drop `campaignStatus` from report imports, or define a value map with a source. | `campaignStatus` |
| L8 | Note concurrency: v1 allows as little as 1 concurrent report per client ID. The writers' parallel report creation would need a queue before any flow is enabled. | rollout |

Enable nothing until L1, L4 and L7 are settled in code (with sources) and `readyForV1` is true. Then enable one flow for one profile and keep v3 as the rollback: emptying the setting returns new reports to v3, and in-flight v1 reports finish through v1.
