# AdvertiseIQ Amazon API migration and compatibility updates

**Date:** December 7, 2026 · **Deliverable:** Implementation task and release criteria · **Status:** Scope documented. Implementation and production cutover are tracked separately.

## 1. Objective and scope decision

Move AdvertiseIQ to verified replacement Amazon Ads and Selling Partner API (SP-API) operations, including supported older operations with a usable newer alternative. Preserve the fields, business calculations, links, scheduling behavior, and stored history the application consumes. Apply the migration to the backend wrappers and controllers, scheduled jobs and queues, data imports, test scripts and deployment checks that actually call the affected operations.

| Decision | Meaning |
|---|---|
| **Implement** | Build and test the verified replacement. Some migrations require an adapter or phased rollout. |
| **Implement with cutover gate** | The migration is mandatory. Safe implementation and isolated comparison can proceed. Production continues on the current path until the stated compatibility gap is resolved. If a gate is still unmet before sunset, use a tested, explicitly approved fallback. If none exists, escalate the affected workflow before the deadline. |
| **Pending verification** | Keep the current call or feature until the specific missing evidence is obtained. Track each separately so it does not hold up verified changes. |
| **Keep current** | No verified shutdown for the operation and no verified equivalent for data or behavior in use. |
| **Deferred** | Out of scope for this task. No code changes now. The deadline stays tracked in this register. |

This document covers the two audit PDFs, current backend call sites, the frontend consumers identified in the audit, the existing Marketing Stream v2 implementation (recorded but deferred, see section 3), and the separate `adsIQ-practice` project. Amazon Ads reporting and Seller Reports API are separate integrations. Production Seller flat-file order sync and the supported Seller Reports transport remain in place.

**Deadline confirmation:** every Amazon date in this document comes from the two audit PDFs and earlier documentation checks. Re-confirm each date on Amazon's current deprecation pages before scheduling the work, starting with ADS-01.

## 2. Migration register

| ID | Existing surface | Replacement and change | Priority and decision |
|---|---|---|---|
| ADS-01 | `POST /sb/v4/ads/productCollection` | `POST /sb/v4/ads/manualCollection` with manual collection inputs. Use the Unified equivalent only after its write flow is verified. | **Implement first. January 2027** (Amazon's notice lists January 2027 for legacy Product Collection creation; the exact day is unverified). |
| ADS-02 | `POST /reporting/reports` and `GET /reporting/reports/{reportId}` | `POST /adsApi/v1/create/reports` and `POST /adsApi/v1/retrieve/reports`; map each report definition and import. | **Implement with cutover gate. June 30, 2027.** |
| ADS-03 | Marketing Stream v1 performance subscriptions and event consumers | Existing Stream v2 subscription flows and S3/Parquet/SQS ingestion in `ams-v2/`. Roll out with the manual switch first; automatic activation and bulk rollout stay off until the gate in section 3 is met. | **Deferred.** Not part of this task. Deadline June 30, 2027. |
| ADS-04 | Stream v1 budget-usage and campaign/ad-group/target change events | Budget and campaign status: the existing Ads API polling in `ams-v2/management.cjs`. Change records: the existing Amazon History API sync (`POST /history`, `api-server/services/amazonHistory.service.js`, enabled by `AMS_V2_CHANGE_HISTORY_ENABLED`). | **Deferred.** Not part of this task. Deadline June 30, 2027. |
| ADS-05 | SP/SB campaign, ad group and ad lists; SD campaign, ad group and product ad lists | Unified `POST /adsApi/v1/query/{campaigns,adGroups,ads}`; per-product adapters. | **Implement verified reads.** No confirmed shutdown for the existing calls. |
| ADS-06 | SP and SD product targeting list reads | Unified `POST /adsApi/v1/query/targets`; preserve target IDs, scopes, state, expression and bid. | **Implement verified read slices.** Hold unreconciled target types. |
| ADS-07 | `POST /portfolios/list` | `POST /adsApi/v1/query/portfolios`; normalize response, filters and paging. | **Implement.** |
| ADS-08 | Campaign, ad-group, ad and target creates and updates across SP/SB/SD; legacy keyword/negative writes; SB collection, video and spotlight writes | Unified `POST /adsApi/v1/{create,update}/{campaigns,adGroups,ads,targets}` as applicable. | **Pending write verification**, except ADS-01 on the dedicated v4 path. |
| ADS-09 | SB targets and keywords, SD legacy keywords, and negative targeting reads | Unified query targets where supported. | **Pending** until matching legacy IDs, match/negative semantics and response coverage are demonstrated. |
| ADS-10 | Legacy Brand Store list and page list | Unified `query/brandStores` and `query/brandStorePages`. | **Keep current for dependent flows** because existing landing-page URL and status data did not carry over directly. |
| ADS-11 | SD creative preview; SP bid and budget recommendations | No verified equivalent for SD preview. No verified Unified replacement for the SP recommendation routes. | **Keep current.** Re-check if Amazon announces a shutdown or publishes a replacement. |
| ADS-12 | `POST /streams/subscriptions` and `PUT /streams/subscriptions/{subscriptionId}` (V1 subscribe and archive, `api-server/services/amazonAms.service.js`) | `POST /adsApi/v1/create/streamSubscriptions` and `POST /adsApi/v1/delete/streamSubscriptions`. The V2 side already uses these routes in `ams-v2/adsApi.cjs`. | **Deferred.** Not part of this task. Deadline June 30, 2027. |
| SP-01 | `adsIQ-practice` Orders v0 list/detail/items | `GET /orders/2026-01-01/orders`; `GET /orders/2026-01-01/orders/{orderId}` includes items. | **Implement in the practice app. March 27, 2027.** |
| SP-02 | Finances v0 event reads, including practice by-order calls | `GET /finances/2024-06-19/transactions`; use documented related identifier filters where needed. | **Implement with cutover gate. August 27, 2027.** Do not switch the live writer with unresolved Finance/SAFE-T parity. |
| SP-03 | Catalog `2020-12-01` item lookup and keyword search | Catalog `2022-04-01` corresponding get/search operations. | **Implement** with summary normalization. No removal announced; optional upgrade. |
| SP-04 | Single ASIN fee estimates | `POST /products/fees/v0/feesEstimate` batch operation within the same API version. | **Implement** with per-item status handling. Optional upgrade. |
| SP-05 | Pricing v0 competitive price and offer reads | Pricing `2022-05-01` Competitive Summary has different data; `itemOffers` batch retains v0 semantics. | **Keep current where equivalent output is absent or unverified.** Keep the existing batch used for snapshots. |
| SP-06 | FBA Inbound v0 shipment status and shipment item reads | Newer workflow requires inbound plan IDs and returns package items. | **Keep current.** Amazon preserves these operations and reconciliation uses `QuantityReceived`. |

The broader Seller deprecation PDF includes report types, feeds, notifications and vendor-only operations. Absence of a matching runtime call is not an instruction to migrate. Keep those rows in the audit register as not applicable or remote configuration unverified, as appropriate.

## 3. Implementation requirements

### ADS-01 · Sponsored Brands Manual Collection

- Start at the live branch in `api-server/controllers/campaign.controller.js` (the `productCollection` call at line 5183). The call in `productAds.controller.js` (line 2138) is commented out. Trace other routes for reuse and distinguish live calls from commented examples or local-only writes.
- Preserve campaign/ad-group association, ad name, brand and brand logo, seller-selected ASINs, eligible landing-page choice and the app's ad ID/status contract. Use the replacement request schema and its documented headers and media type. Handle Amazon's multi-status success and per-ad errors without treating an HTTP success as a successful creation.
- Replace the legacy headline input with the supported title behavior. Validate 3–10 eligible ASINs and the 32-character title limit. Return actionable validation errors. Do not silently truncate copy, swap to Auto Collection, or change products or landing page.
- The active legacy request did not send a custom image. Manual Collection does not render custom images; keep that constraint explicit for any other caller that exposes an image input. Test no partial success being displayed as full success.
- Schedule this item first and independently of every other item. Amazon's notice lists January 2027 for legacy Product Collection creation; the exact day is unverified, so release before the start of January 2027.

### ADS-02 · Ads Reporting

- Own the seven legacy controllers: campaign, ad groups, keyword, targeting, search term, placement and product ads. The audited baseline had 32 URL references for 16 create/retrieve flows. Enumerate variants by ad product and by entity grain, including SP/SB/SD campaign, ad group, targeting and advertised product where currently supported; SP/SB search terms; SP/SB placements; and the SP keyword flow. Record the old and new report definitions per flow rather than inferring from shared URL names.
- For each definition document account scope, marketplace, timezone, reporting date/grain, entity IDs and joins, conversion definitions, dimensions, media type, pagination if applicable, poll status and download handling. Normalize v1 output to the existing importer contract. Keep report records, cron status and import idempotency compatible with legacy in-flight jobs.
- Preserve impressions, clicks, cost, sales, orders, applicable units, campaign/ad-group/target/ASIN identifiers and names, placement/search term fields, and top-of-search impression share where the app uses it. Preserve SP standard 7-day seller and 14-day vendor attribution and verify promoted/halo and click/view scope. Recreate derived CPC, CTR, ACoS and ROAS from the correct base values where needed.
- The extra 1-day and 30-day attribution columns (`sales1d`, `purchases1d`, `purchases30d`) and the legacy `retailer` field appear only in report request lists in the adGroups, keyword, searchTerm and targeting controllers. `targeting.controller.js` line 8936 only sets default zeros. No reader was found. Drop those requests only after confirming the importer, exports and UI do not expose them. The `sales30d` value in `keywordSuggestion.controller.js` is a rolling 30-day total of daily sales; it is a different calculation and stays supported. Never substitute zero for a missing required metric.
- Prove old/new results for the same completed dates, account, product and grain. Compare key coverage, duplicates, precision and metric totals. Record known semantic differences explicitly. Handle report jobs already created by v3 through their original poll/download path until drained; use provider version or an equivalent reliable discriminator.

### ADS-03, ADS-04 and ADS-12 · Marketing Stream (deferred)

The Marketing Stream V1 to V2 migration is out of scope for this task and is tracked separately in [MARKETING_STREAM_TASK.md](MARKETING_STREAM_TASK.md) (deadline June 30, 2027). Make no code, configuration, subscription or ownership changes to `ams-v2/`, the V1 stream consumers or `api-server/services/amazonAms.service.js` as part of this work. The items stay in the register so the June 30, 2027 deadline remains visible.

Notes for when this work is picked up again:

- **ADS-03 (performance):** the V2 pipeline exists in `ams-v2/` with its runbook `scripts/AMS_V2_RUNBOOK.md`. Use `scripts/ams-v2-compare.js` on fresh data as the comparison gate, test a manual switch and rollback on live first, and keep automatic activation (`AMS_V2_AUTO_ACTIVATE_ENABLED`) and bulk rollout off until then. Known open issue: automatic activation can stay in "waiting for data" indefinitely if V1 data for the current hour arrives before V2's.
- **ADS-04 (budget and change history):** budget and campaign status come from Ads API polling (`ams-v2/management.cjs`). Change records can come from Amazon's History API (`api-server/services/amazonHistory.service.js`, `AMS_V2_CHANGE_HISTORY_ENABLED`). Sponsored Brands and Sponsored Display coverage, latency and ad-level changes are unverified. Budget usage from polling is a snapshot, not an event stream.
- **ADS-12 (subscription endpoints):** V1 subscribe and archive use `/streams/subscriptions`, which retires June 30, 2027. Either move them to `adsApi/v1` stream subscription routes or finish all V1 archiving before then.
- Archive V1 performance feeds only after 14 days of V2 ownership; do not use same-day retirement.

### ADS-05 through ADS-11 · Unified Ads compatibility

- Use a narrow adapter for verified reads. Change request method, account/profile headers, pagination, filters and response mapping together. Use the product-specific OpenAPI contract and documented account context. Preserve canonical IDs as strings across Amazon operations so long numeric IDs are not rounded.
- Preserve read fields consumed by sync, recommendation joins, diagnostics, user views and automation: ID relationships, names/states, budgets and currencies, dates, bid and expression fields, ad/creative identifiers and serving/status details where used. Sampled SP/SB/SD entity IDs and states and campaign budgets matched. The Unified read needed an explicit `ARCHIVED` state filter to retrieve sampled archived SP and SD ads.
- Verify exact ID/field parity in eligible account scopes before enabling each migrated route. Test all pages, no results, archived visibility, throttling and incomplete data. For optional read slices with a newly discovered missing required field, leave that slice on the existing endpoint and record the failed check.
- Keep writes, SB target/keyword equivalence, SD keyword identity reuse, and negative targeting pending. Read success does not validate write payloads, exact IDs, statuses or batch partial failures. Do not exercise production mutations for this task's validation.
- Keep both legacy Store reads in the landing-page workflow until the actual URL/status contract is recoverable; Unified returned the same store and 19 page entries in one sample but returned different metadata. Do not synthesize URLs or status from page tags without verifying them.
- Keep SD creative preview and the existing SP bid/budget recommendation operations. No verified replacement exists for either; re-check if Amazon announces a shutdown.

### SP-01 · Practice Orders

- Update the three runtime reads, practice route labels, and seller test runner. Use v2026 pagination and response fields, preserve marketplace scope and time semantics, and map legacy fields still displayed by the practice app. Verify timestamps at the granularity the app consumes and use `includedData` only for required groups.
- Earlier paired samples matched 43 order IDs and two sampled line-item IDs. Timestamps agreed to the minute, with second-level differences. Do not fabricate legacy aggregate shipped/unshipped counts, regulated flag or other unsupported fields. Remove an unused dependency or document a display change if the practice app exposes an unsupported attribute. Buyer and recipient permissions are untested. Keep production flat-file order sync unchanged.

### SP-02 · Finance and SAFE-T

- Build a separate read/normalization path that preserves transaction identifiers, signs, currencies, timezone boundaries, line identity, and nested amounts. Map shipment payments, refunds, service and Easy Ship fees, advertising cost, adjustments and reimbursement data the existing parser handles. Check TCS/TDS, fee breakdowns and Profit Analysis order/SKU joins. Preserve eligibility rules or explicitly handle deferred, released and reversal states to prevent double counting.
- Replay old and new into isolated comparison data using the same test seller, dates and all pages. Compare by order, SKU, currency, date, transaction type and settlement as applicable. Missing stable line identity and differences in monetary totals are cutover blockers. Do not overwrite production history or merge unrelated events to make totals match.
- SAFE-T claim data is absent from two live replacement samples. The existing seller-fulfilled Returns XML pipeline supplied matching claim ID and amount for 8/8 AdsIQ and 16/22 Amaya known claims in the dumps. Reuse existing Returns data for matching claims. Verify whether the flat-file Returns report covers the six unmatched Amaya claims; check date-range semantics, permissions and coverage. Use Seller Central SAFE-T exports for unresolved cases if needed. Keep claim history, validate posting dates and per-item detail separately, and deduplicate reimbursements if two sources describe the same event.
- The ledger migration cannot be dropped because v0 is scheduled for removal. Its blocked production writer stays pending until an accepted reconciliation path exists. Record any unsupported item, its business impact and the verified fallback or explicit release decision before sunset.

### SP-03 through SP-06 · Seller optional upgrades and exclusions

- **Catalog:** migrate both keyword search and item lookup (`order.controller.js` still calls `2020-12-01`; other callers already use `2022-04-01`). Preserve query inputs, ASIN ordering and pagination contract, attributes, summaries, images, product types, and language extraction. Adapt changed summary keys such as `brandName` / `brand` and `browseNode` / `browseClassification`; preserve UI field names. Both sample searches matched the first five ASINs, and both sample lookups returned the required top-level fields.
- **Batch fees:** batch eligible cache misses only. Keep matching by request identifier or an equally stable key, preserve input order, FBA/FBM and price/currency inputs, normalize fee categories, and isolate per-item failures. Do not cache unresolved failures as successful results. Both sampled normalized batch results matched the single-item result. Verify mixed success, throttle handling and a multi-item batch.
- **Pricing and Inbound:** keep Pricing v0 fields used by Competitor Comparison, diagnostics and snapshots, including seller feedback and offer counts. Keep preserved Inbound v0 shipment status and received quantity reads (`reconciliationReimbursement.controller.js`). Competitive Summary and inbound package reads may be introduced independently for a use case that does not depend on the missing data.

## 4. Engineering, test, and release requirements

1. Capture the exact branch and baseline before implementation. Map each register entry to actual backend helpers, handlers, frontend consumers, worker/queue or cron entry points, collections and scripts. Coordinate independent implementation lanes while keeping shared adapters and rate limits consistent.
2. Use existing auth, regional routing, retry and rate-limit infrastructure. Update per-operation method/path matching and limits using Amazon's current contract. Handle appropriate 429/5xx retries, pagination token progress, expired credentials, authorized account scope, partial successes, and ambiguous write timeouts. A retry of a create must not duplicate an ad, report or subscription.
3. Preserve current internal payloads, IDs, dates, statuses and storage formats wherever possible. Document any necessary additive fields and compatibility with older stored rows, active queue payloads and already-started jobs. Missing upstream data should be distinguishable from a genuine zero or empty result.
4. Run focused contract and regression tests for each changed family, queue/cron and importer tests where relevant, and the backend deployment validation suite. The stored baseline shows pre-existing failures and is not a passing release gate. Reproduce and classify them on the implementation branch and report any unresolved failures alongside targeted results. Do not weaken tests. For changed UI, run relevant frontend tests/build and Playwright through the affected flow.
5. Use the local Mongo datasets `ads_iq_local` and `AmayaAdvertiseIq` for comparison and regression. Treat both production Mongo databases as read-only. The earlier Amaya read succeeded and AdsIQ production authentication failed on the connection tested. Use no production database writes or uncontrolled Amazon mutations in validation. Test writes with fixtures or an authorized test-account path when available. Never include credentials, raw order data, or private customer information in evidence.
6. Use rollout switches or narrowly scoped routing where concurrent old/new verification is required. Validate account-specific behavior before promotion. Capture rollback to the legacy path while Amazon still serves it, plus the fallback after retirement. Check a full relevant scheduled cycle, report status, data completeness and error/lag monitoring before retiring old paths. Production deployment and GitHub actions require the applicable explicit authorization.
7. Security: production Mongo credentials were shared in an earlier chat. Rotate both database passwords before implementation starts, and keep credentials only in server environment files.

## 5. Definition of done

- Every migration has a register entry with the exact modules, legacy and replacement operations, deadline, field mapping, validation results and release status.
- Implementation covers mandatory work and verified newer alternatives according to the register, including scripts and affected scheduled workflows. Pending or protected call sites have a written reason and a verifiable condition for reconsideration.
- Every required output used by the existing app is mapped to a verified source, preserved with a documented companion source, or identified as an explicit unresolved release blocker. No missing value is silently backfilled with an estimate.
- Deferred items (ADS-03, ADS-04, ADS-12) remain in the register with their deadline; they are not part of this task's done criteria.
- Every mandatory item with a cutover gate either passes its gate before sunset, has a tested and explicitly approved fallback, or has been escalated before the deadline.
- Evidence includes exact provider status, matched sample scope, counts, file/report coverage, known differences, test results and the deployed configuration if a release is later authorized.
- Mandatory endpoint retirement is tracked to its deadline, and each deadline has been re-confirmed on Amazon's current pages. A blocked mandatory cutover remains visible until resolved. A supported legacy operation with a known data loss remains on the current path.

## 6. Reference material and existing evidence

- [AdvertiseIQ Ads and Seller endpoint inventory](pdf/AdvertiseIQ-Amazon-API-Migration.pdf) and [Seller deprecation inventory](pdf/Amazon-SP-API-Migration-List-2026-12-02.pdf).
- [Amazon Ads deprecations](https://advertising.amazon.com/API/docs/en-us/release-notes/deprecations) ([Sponsored Brands Product Collection notice](https://advertising.amazon.com/API/docs/en-us/release-notes/deprecations#june-2026---deprecation-of-sponsored-brands-product-collection-ad-type)), [Reporting API v1](https://advertising.amazon.com/API/docs/en-us/api-spec-v1-reports), [Reporting metric library](https://advertising.amazon.com/API/docs/en-us/guides/reporting/ads-v1/metrics/library), and [Stream v2 delivery setup](https://advertising.amazon.com/API/docs/en-us/guides/amazon-marketing-stream/v2/set-up-your-destination).
- [Amazon SP-API deprecations](https://developer-docs.amazon.com/sp-api/docs/sp-api-deprecations), [Orders migration](https://developer-docs.amazon.com/sp-api/docs/orders-api-migration-guide), [Finance transactions](https://developer-docs.amazon.com/sp-api/reference/listtransactions), [Seller Returns reports](https://developer-docs.amazon.com/sp-api/docs/report-type-values-returns), and [preserved Inbound operations](https://developer-docs.amazon.com/sp-api/docs/migrating-fulfillment-inbound-workflows#preserved-workflows).
- [Account API read comparisons](amazon-parity-local-api-evidence.jsonl), [SAFE-T paired Finance samples](amazon-parity-claims-evidence.jsonl), [Stream traffic comparison](amazon-parity-stream-evidence.jsonl), [local Mongo metadata](amazon-parity-local-evidence.jsonl), and [live Mongo read metadata](amazon-parity-live-metadata-evidence.jsonl). These are point-in-time samples. Re-run affected checks on the release revision.
- [Existing backend baseline](amazon-migration-backend-baseline.json) and [Marketing Stream v2 runbook](../Node-AdvertiseIQ/scripts/AMS_V2_RUNBOOK.md).
- The PDF and evidence links above are relative to the local output folder and open only from there.

## 7. Implementation status

| ID | Status | Where |
|---|---|---|
| SP-03 Catalog | Done. Both `2020-12-01` calls moved to `2022-04-01`; summaries keep the old field names (`brandName`, `browseNode`, `colorName`, `sizeName`, `styleName`) next to the new ones. | `api-server/controllers/order.controller.js`, `api-server/helper/catalogItems.js`, `test/unit/catalogItems.test.js` |
| SP-04 Batch fees | Done. Cache misses go to `POST /products/fees/v0/feesEstimate` in one request; results matched by identifier, per-item errors, failures not cached. | `api-server/controllers/competitorComparison.controller.js`, `api-server/helpers/feesEstimateBatch.helper.js`, `test/unit/feesEstimateBatch.test.js` |
| SP-02 Finance | Adapter and isolated comparison built. Production writer unchanged (v0). Run the comparison on the test sellers before any writer change. | `api-server/services/financeTransactions.service.js`, `scripts/finance-transactions-compare.js`, `test/unit/financeTransactions.test.js` |
| ADS-01 Manual Collection | Not started: needs the Sponsored Brands v4 OpenAPI contract (`manualCollection` request schema and media type), which could not be downloaded from this environment. | — |
| ADS-05/06/07 Unified reads | Not started: needs the Amazon Ads API v1 (Unified) OpenAPI contract. | — |
| ADS-02 Reporting v1 | Not started: needs the Reporting v1 OpenAPI contract and metric catalog. | — |
| SP-01 Practice Orders | Not started: the `adsIQ-practice` repository is not available in this workspace. | — |
| ADS-03/04/12 Marketing Stream | Deferred; separate task. | [MARKETING_STREAM_TASK.md](MARKETING_STREAM_TASK.md) |
