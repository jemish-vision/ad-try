# AdvertiseIQ Amazon API migration and compatibility updates

**Date:** December 7, 2026 · **Deliverable:** Implementation task and release criteria · **Status:** Implementation in progress (section 7). Production cutovers are gated; ADS-01 is escalated (no contract, no fallback, January 2027).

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

- Audit inputs kept outside this repository (not linked, because they are not committed here): `AdvertiseIQ-Amazon-API-Migration.pdf` (Ads and Seller endpoint inventory) and `Amazon-SP-API-Migration-List-2026-12-02.pdf` (Seller deprecation inventory).
- Earlier point-in-time evidence, also kept outside this repository and not linked: `amazon-parity-local-api-evidence.jsonl`, `amazon-parity-claims-evidence.jsonl`, `amazon-parity-stream-evidence.jsonl`, `amazon-parity-local-evidence.jsonl`, `amazon-parity-live-metadata-evidence.jsonl` and `amazon-migration-backend-baseline.json`. Re-run affected checks on the release revision. If these files are needed in review, commit redacted copies under `docs/migrations/evidence/` and link them here.
- Amazon Ads pages: [deprecations](https://advertising.amazon.com/API/docs/en-us/release-notes/deprecations) ([Sponsored Brands Product Collection notice](https://advertising.amazon.com/API/docs/en-us/release-notes/deprecations#june-2026---deprecation-of-sponsored-brands-product-collection-ad-type)), [Reporting API v1](https://advertising.amazon.com/API/docs/en-us/api-spec-v1-reports), [Reporting metric library](https://advertising.amazon.com/API/docs/en-us/guides/reporting/ads-v1/metrics/library), [Stream v2 delivery setup](https://advertising.amazon.com/API/docs/en-us/guides/amazon-marketing-stream/v2/set-up-your-destination). These pages render client-side; on December 7, 2026 a plain fetch returned only the page shell, so their content could not be re-read (see section 8).
- SP-API pages: [deprecations](https://developer-docs.amazon.com/sp-api/docs/sp-api-deprecations), [Orders migration](https://developer-docs.amazon.com/sp-api/docs/orders-api-migration-guide), [Finance transactions](https://developer-docs.amazon.com/sp-api/reference/listtransactions), [Seller Returns reports](https://developer-docs.amazon.com/sp-api/docs/report-type-values-returns), [preserved Inbound operations](https://developer-docs.amazon.com/sp-api/docs/migrating-fulfillment-inbound-workflows#preserved-workflows).
- [Marketing Stream v2 runbook](../../scripts/AMS_V2_RUNBOOK.md) and [Marketing Stream task](MARKETING_STREAM_TASK.md).

## 7. Implementation status

Four separate states per operation. **Implementation**: code on branch `claude/stoic-pascal-u5t9s3` (round 2 is commit `c1df7a0`; round 3 is commit `98f9709`; round 4 is the next commit on this branch). **Fixture**: what unit tests with mocked Amazon responses prove (`node --test`; "mutation-checked" means the guard was reverted and the test was seen to fail). **Live**: read-only checks against real Amazon accounts, run by the reviewer. **Production**: what production runs today. An adapter that exists is not a completed migration: nothing below is complete until its live check passes and it is released.

| ID | Implementation | Fixture | Live | Production | Rollback / fallback |
|---|---|---|---|---|---|
| ADS-01 SB Manual Collection | **Implemented, with step recovery (rounds 3–4).** `AddSBProductAds` in `api-server/controllers/campaign.controller.js` calls `POST /sb/v4/ads/manualCollection` (`application/vnd.sbadresource.v4+json`); body from the v4 spec only (`api-server/helpers/sbManualCollection.helper.js`). Validation before any Amazon call: 3–10 unique ASINs, 32-char title (business rule), headline-without-title refused, brand 1–30, name 1–255, custom image refused, Store needs an http(s) URL, a targeting item listed twice refused. `createSBCampaigns` runs campaign → ad group → ad → targeting → negative keywords → negative targets and advances only on confirmed IDs (`api-server/helpers/sbCreationRecovery.helper.js`). Any failure returns the failed step, every confirmed ID and a structured outcome. Round 4: (1) after an unclear create, an empty lookup keeps the step pending (202) and nothing is sent until the caller confirms with `retryAmbiguousStep`; this applies to campaigns, ad groups and ads. (2) Resume state is a server-signed token (HMAC, `SB_RESUME_SECRET` or `JWT_SECRET`, 7 days) bound to the account, profile and request identity; caller-written `completedSteps` or IDs are refused. (3) Targeting and negatives are parsed per item from the v3 SB contract (`sponsored-brands/3-0/openapi.yaml`): a 207 reports succeeded, failed, unconfirmed and not-sent items, and a resume sends only rejected items (and unconfirmed ones after confirmation). The old per-item checks read fields the v3 responses do not have, so a rejected keyword or target was reported as success; that code is replaced. Input contract: [SB_CREATE_API.md](SB_CREATE_API.md). No frontend caller of `createSBCampaigns` exists in `ad-fe`. | `test/unit/sbManualCollection.test.js` (25 tests, stateful fake Amazon returning v3/v4 contract shapes). Round 4 regressions: a stale lookup after a campaign, ad group or ad timeout sends no second create; caller-written, altered, expired or mismatched (account, profile, request) resume state skips nothing; a mixed keyword 207 reports per-item results and the resume sends only the rejected keyword; missing keyword results are held; target and negative-target error lists fail the step. All mutation-checked (each guard removed: 1–4 tests fail). | **Pending.** Needs an authorized SB test account (`TEST_RUNS.md` 4.1). | Live code still calls `productCollection` until this branch is released. | Deadline January 2027 (exact day unverified). Rollback = revert while `productCollection` is still served; after the cutoff there is no API fallback, only console creation with business approval. |
| ADS-02 Reporting v1 | **Partial, not wired; v1 disabled.** Client (create/retrieve/poll/download), strict importer renaming, comparison, provider stamping (`adsReportingApi: "v3"` on new Ads report records), per-flow setting `ADS_REPORTING_V1_FLOWS` (default empty = v3, and refused while `readyForV1()` is false). Round 3: `compareReportRows` rejects any row with a missing key part, a malformed date, or a missing or non-numeric required metric, **even when both sides are blank**; such rows are counted in `invalidRows` and fail the comparison. Columns the importer legitimately accepts blank (`OPTIONAL_COLUMNS` in `api-server/helper/reportingV1Definitions.js`: keyword bid, top-of-search share, budget, advertised ASIN, CPC, CTR) may be blank on both sides; a key column can never be optional. **All 16 flows remain on v3.** `V1_FIELDS` stays empty: no Amazon field definition (meaning, attribution window, type) was readable, so no mapping is verified. Outstanding: the field map (candidates below in the release gates) and provider-aware v3 pollers. | `test/unit/adsReportingV1.test.js` (15 tests; invalid-row guard mutation-checked): the reproduced null-ID/null-metric row on both sides, an optional column blank on both sides, plus the round 2 client, stamping, setting and 2^53 tests. | **Pending** (field catalogue first, then an authorized account). | All 16 writers on v3. | Not needed while writers stay on v3. Deadline June 30, 2027. |
| ADS-05 / ADS-07 Unified reads (portfolios, campaigns, ad groups, ads) | **Wired behind `UNIFIED_ADS_READS` (default empty = legacy; off by default)** for the five consumers whose every persisted field Unified carries: `fetchSPCampaignPage`, `fetchSPAdGroupsPage`, `fetchSBAdGroupsPage`, `fetchSPProductAdsPage`, `fetchSDProductAdsPage` (`api-server/helper/unifiedReadSwitch.js`). **Kept on legacy** (`NOT_ELIGIBLE`), with the missing fields: portfolios (`inBudget`, `extendedData.servingStatus` for diagnostics; `getPortfolios` passes the caller's body through raw), SB campaigns (`productLocation`, `bidding.bidOptimization`/`bidOptimizationStrategy`), SD campaigns (`tactic`, `deliveryProfile`), SD ad groups (`bidOptimization`), SB ads (v4 `servingStatus`/`servingStatusDetails`, no published Unified mapping), SP product targets (`KEYWORD_GROUP_SAME_AS` clauses), SD product targets (audience targets). | `test/unit/unifiedAdsRead.test.js` (16 tests) and `test/unit/unifiedReadSwitch.test.js` (9 tests). Round 3 adds controller-level tests for the four remaining wired fetchers (SP campaigns, SB ad groups, SP product ads, SD product ads): each runs the real fetcher source over multiple pages on the legacy path and the Unified path and asserts identical persisted documents and the exact persisted key set (adapter field mutations fail 4 tests). | **Pending.** Run the parity script per slice; enable a slice only after it passes. | All consumers on legacy endpoints. | Remove the slice from `UNIFIED_ADS_READS`. |
| ADS-06 SP/SD product-target reads | Adapter and parity only. **Not wired**: the SP target sync also writes `KEYWORD_GROUP_SAME_AS` clauses and the SD target sync writes audience targets, which the Unified product-target mapping does not produce. | Fixture tests in `unifiedAdsRead.test.js`. | **Pending** (parity only). | Legacy. | Not applicable. |
| Ad Blackout Diagnostics (SB ads) | **Stays on legacy.** Unified SB ads have `status.deliveryStatus/deliveryReasons` and creative `moderationStatus` (`SBModerationStatus`); Amazon publishes no mapping to v4 `extendedData.servingStatus`/`servingStatusDetails`. The adapter keeps the Unified values in separate fields and never writes them into the legacy ones. Note: the v4 spec types `servingStatusDetails` as `string[]`, while the consumer reads `[0].name`; parity accepts both, and the live check should confirm which shape Amazon returns. | Covered in `unifiedAdsRead.test.js`. | **Pending** (shape check above). | Legacy. | — |
| ADS-08 / ADS-09 writes, SB keyword/target identity, SD keyword ID reuse, negatives | Pending (by decision). | — | — | Legacy. | — |
| ADS-10 / ADS-11 Brand Store, SD preview, SP recommendations | Kept on current routes (by decision). | — | — | Legacy. | — |
| ADS-03 / 04 / 12 Marketing Stream | Deferred; no changes in this round. | — | — | Unchanged. | See [MARKETING_STREAM_TASK.md](MARKETING_STREAM_TASK.md). |
| SP-01 Practice Orders | **Implemented locally** (in the practice folder, outside this checkout; not reviewed here). | Not run here. | Pending. | Practice app (not production). | Deadline March 27, 2027. |
| SP-02 Finance | **Comparison only; the production writer stays on v0.** Round 3: amounts are compared in whole cents after coverage is proven; tolerance is never applied before it. Both sides must carry a usable amount and currency: a v0 money object without an amount or currency is listed in `v0InvalidAmounts`, a v2024 transaction without one counts in `v2024MissingAmounts` or `v2024MissingCurrencies`, and any of these fails. Every populated non-order bucket must be accounted for by event count and currencies, even when it nets to 0.00 (offsetting adjustments); a bucket present on one side only, any unclaimed v2024 non-order type (even at 0.00), a currency difference or a one-cent difference fails. Round 4: a map that lists one v2024 transaction type in two buckets (or twice in one) is refused by `compareWindow` and by the script's `--non-order-map`. Buckets claim transactions by type only, so an overlap would let one transaction satisfy two v0 buckets. The non-order map starts empty (Amazon documents only `Shipment` as a 2024-06-19 type) and needs a reviewed map (`--non-order-map map.json`). | `test/unit/financeTransactions.test.js` (16 tests; coverage gate and overlap check mutation-checked): one $42 transaction mapped to both fees and adjustments is refused; one-cent adjustment, offsetting adjustments and a missing v0 amount, each with zero v2024 transactions, under both the default and a reviewed map; coverage before tolerance; the USD 42 regression. | **Pending.** | Live writer on v0 (unchanged). | v0 retires August 27, 2027. |
| SP-03 Catalog | **Implemented.** `2022-04-01` in `checkASIN` and `productSearchOnAmazon` with legacy summary aliases. | `test/unit/catalogItems.test.js` (5 tests): aliases, no invented values, both entry points with Amazon mocked (URL, encoding, brand filter, aliases), failure paths. | **Pending** (lookup + search smoke). | Code on branch; not deployed. | Revert (2020-12-01 still served). |
| SP-04 Batch fees | **Implemented.** | `test/unit/feesEstimateBatch.test.js` (6 tests): ordering, mixed success, failed items not cached, whole-batch failure, 429, cache isolation by currency. | **Pending.** | Code on branch; not deployed. | Revert (single-item route still served). |
| SP-05 / SP-06 Pricing v0, Inbound `QuantityReceived` | Kept on current routes (by decision). | — | — | Legacy. | — |

**Commands for the pending live checks** (read-only; point the Mongo URI at a read-only user; outputs are redacted unless `--raw-ids`):

```bash
node scripts/unified-ads-read-parity.js --config <configId> --profile <profileId> --out unified-parity.json
```

```bash
node scripts/finance-transactions-compare.js --config <configId> --profile <profileId> --from <YYYY-MM-DD> --to <YYYY-MM-DD> --out finance-compare.json
```

```bash
node scripts/reporting-v1-compare.js --list
```

### 7.1 Release gates

The code in this branch is not a completed migration until every gate for its operation is checked. The gates marked **account** need an authorized Amazon account and a read-only database user. The reviewer runs them; none were run here.

**ADS-01 SB Manual Collection** (deadline January 2027)

- [ ] **account** The four creation cases in `TEST_RUNS.md` 4.1 pass on an SB test profile, and no request goes to `/sb/v4/ads/productCollection`.
- [ ] **account** The recovery cases in `TEST_RUNS.md` 4.1 pass:
  - an ad Amazon rejects after the campaign and ad group were created;
  - a blind resubmit is refused with 409;
  - a resume finishes with exactly one campaign, one ad group and one ad.
- [ ] **account** Confirm the SB v4 list operations find a just-created campaign, ad group and Manual Collection ad by exact name, and record any delay. An unclear create stays pending until the lookup finds it or the caller confirms, so a long delay means more manual confirmations.
- [ ] **account** Per-item targeting results (`TEST_RUNS.md` 4.1, cases 7 and 9). Fixed in code from the v3 spec, but confirm the real 207 bodies:
  - `/sb/keywords`: an array, or a single object as the schema names it;
  - `/sb/targets`: `createTargetSuccessResults` / `createTargetErrorResults` with `targetRequestIndex`;
  - `/sb/negativeKeywords` and `/sb/negativeTargets`: the same two shapes.
  Any other shape leaves items unconfirmed (202), never succeeded.
- [ ] `SB_RESUME_SECRET` set in each environment, or a decision to rely on `JWT_SECRET`. Rotating the secret invalidates outstanding resume tokens.
- [ ] Optional: reconcile unclear targeting items with the v3 list operations (`GET /sb/keywords`, `POST /sb/targets/list`) instead of asking the caller to confirm.
- [ ] Any caller outside `ad-fe` that posts `adFormat: "productCollection"` or `creative.headline` is updated to send `creative.title` ([SB_CREATE_API.md](SB_CREATE_API.md)).

**SP-02 Finance** (v0 retires August 27, 2027; the writer stays on v0 until every gate passes)

- [ ] A reviewed non-order map (v0 event type to v2024 transaction type, per bucket), checked against real v2024 responses. Amazon documents only `Shipment` as a type. Each v2024 type may belong to one bucket only; an overlapping map is refused. If a real type carries money for two buckets, a per-transaction classifier (for example, from breakdown types) is needed before that type can be mapped.
- [ ] **account** `TEST_RUNS.md` 4.3 passes for the US, India and SAFE-T windows under that map. `v0InvalidAmounts`, `v2024MissingAmounts` and `v2024MissingCurrencies` must all be 0.
- [ ] **account** Profit Analysis totals match for the same windows before any writer change.

**ADS-02 Reporting v1** (v3 retires June 30, 2027; v1 stays disabled)

- [ ] Amazon's v1 field catalogue, with definitions (meaning, type, attribution window), read and recorded in `V1_FIELDS` per flow. Field names seen only in Amazon's Postman sample (`amzn/ads-advanced-tools-docs` `d0a0dd9`) are **candidates, unverified**:
  - `date.value`, `campaign.id`, `campaign.name`, `adGroup.id`, `ad.id`, `advertisedProduct.id`, `searchTerm.value`, `placement.name`
  - `metric.impressions`, `metric.clicks`, `metric.totalCost`, `metric.purchases`, `metric.sales`, `metric.unitsSold`

  No attribution window, top-of-search share, keyword or target ID, or campaign status or budget field was found.
- [ ] Provider-aware v3 pollers. Every v3 poll and import site must skip report records stamped `adsReportingApi: "v1"`, and a v1 poller must handle them, before the first flow is enabled.
- [ ] **account** `TEST_RUNS.md` 4.4 passes per flow, with 0 `invalidRows` on both sides.

**Unified Ads reads** (stays off: `UNIFIED_ADS_READS` empty)

- [ ] **account** The parity script passes per slice (`TEST_RUNS.md` 4.2) before that slice is added to `UNIFIED_ADS_READS`. Enable one slice at a time and keep the legacy path as the rollback.
- [ ] Blocked consumers stay on legacy until Amazon publishes the missing fields: the `NOT_ELIGIBLE` list in `api-server/helper/unifiedReadSwitch.js` and the ADS-05/07 row above.
- [ ] **account** Record the shape of v4 `servingStatusDetails`: strings, as the spec says, or objects with `name`, as Ad Blackout Diagnostics reads.

**Seller and practice**

- [ ] **account** Catalog and fee smoke checks (`TEST_RUNS.md` 4.5).
- [ ] Practice Orders (SP-01) tests run where that code lives (deadline March 27, 2027). That checkout is not in this environment.

**Deployment**

- [ ] `npm test` (also `predeploy`): the 5 failing files and 6 cancelled tests listed in `TEST_RUNS.md` section 2 fail the same way on the pre-migration baseline, so they need their own fix or an explicit waiver before deployment.
- [ ] The root suite (`test/*.test.js`) runs where Redis is available.

## 8. Documentation evidence per operation

Checked December 7, 2026. "Spec" means Amazon's published OpenAPI file, read locally. The Amazon Ads documentation pages render client-side and returned only a page shell to a plain fetch, so **no retirement date below was re-confirmed**; they come from the audit PDFs. Amazon Ads specs do not state rate limits (they are dynamic and signalled by 429). Content from `amzn/ads-advanced-tools-docs` (commit `d0a0dd9`) is Amazon's public sample repository and is treated as examples, not as the contract.

| Operation | Source | Method and path | Headers / scope | Inputs | Response and paging | Rate limit | Errors | Retirement (unconfirmed) |
|---|---|---|---|---|---|---|---|---|
| SB v4 Manual Collection create | Spec: `SponsoredBrands_prod_3p.json` (info.version 3.0), operation `CreateSponsoredBrandsManualCollectionAds`, Amazon Ads OpenAPI distribution `…/openapi/en-us/dest/` | `POST /sb/v4/ads/manualCollection` | `Amazon-Advertising-API-ClientId`, `Amazon-Advertising-API-Scope` (both required), Bearer; `application/vnd.sbadresource.v4+json` | `ads[1..10]{adGroupId, name 1–255, state ENABLED/PAUSED/PROPOSED, creative{asins 3–10, brandName 1–30, brandLogoAssetID?, brandLogoCrop?, title?, landingPage?{pageType PRODUCT_LIST/STORE, url?}}}`; no campaignId | 207 `{ads:{success:[{index, adId, ad}], error:[{index, errors:[{errorType, errorValue}]}]}}` | Not in spec | 400, 401, 403, 429, 500 `{code, details}` | Product Collection creation: January 2027 |
| Unified query campaigns / adGroups / ads / targets / portfolios | Spec: `AmazonAdsAPIALLMerged_prod_3p.json` (+ SP, SB, SD merged); SB ad schema also in `unified-api-sb.json` (docs repo) | `POST /adsApi/v1/query/{campaigns,adGroups,ads,targets,portfolios}` | `Amazon-Ads-ClientId` (required), `Amazon-Advertising-API-Scope` or `Amazon-Ads-AccountId`, Bearer; `application/json` | `adProductFilter` (1 product; not on portfolios), `stateFilter` (≤3; portfolios 1), ID/name filters, `maxResults` 1–1000 (targets 1–5000), `nextToken` | `{<entity>, nextToken}`. SB ad: `creative.componentCreative.<type>Settings` (`productInclusions`/`products` → ASINs), `status{deliveryStatus, deliveryReasons}`, creative `moderationStatus` | Not in spec | 400, 401, 403, 404, 413, 429, 500, 502, 503, 504 | No confirmed shutdown of the legacy reads |
| Reporting v1 create / retrieve | Spec: `AmazonAdsAPIALLMerged_prod_3p.json`. **Field catalogue missing**; partial field names from the Postman example in the docs repo (not a catalogue). | `POST /adsApi/v1/create/reports`, `POST /adsApi/v1/retrieve/reports` | As above | create: `accessRequestedAccounts`, one report with `format`, `datePeriod`, `query.fields` (≤1000), optional `filter`; retrieve: `reportId` | 207 `{success, error}`; status PENDING/PROCESSING/COMPLETED/FAILED; `completedReportParts[{url, urlExpirationDateTime}]` | Not in spec | As above | v3 reporting: June 30, 2027 |
| Catalog getCatalogItem / searchCatalogItems | Spec: `catalogItems_2022-04-01.json` | `GET /catalog/2022-04-01/items/{asin}`, `GET /catalog/2022-04-01/items` | `x-amz-access-token` | `marketplaceIds`, `includedData`; search adds `keywords`, `brandNames`, `identifiers`, `pageSize` | Item with `summaries`, `attributes`; search `{items, pagination}` | 2/s, burst 2 | 400, 403, 404, 413, 415, 429, 500, 503 | `2020-12-01`: none announced |
| Product Fees getMyFeesEstimates | Spec: `productFeesV0.json` | `POST /products/fees/v0/feesEstimate` | `x-amz-access-token` | ≤20 `{IdType, IdValue, FeesEstimateRequest}` | Results matched by `SellerInputIdentifier` | 0.5/s, burst 1 | 400, 401, 403, 404, 429, 500, 503 | None announced |
| Finances listTransactions | Spec: `finances_2024-06-19.json`; `transactionType` documents only `Shipment`; statuses DEFERRED, RELEASED, DEFERRED_RELEASED | `GET /finances/2024-06-19/transactions` | `x-amz-access-token` | `postedAfter`, `postedBefore`, `marketplaceId`, `transactionStatus`, `nextToken` | `{payload:{transactions, nextToken}}` | 0.5/s, burst 10 | 400, 403, 404, 413, 415, 429, 500, 503 | Finances v0: August 27, 2027 |
| Orders 2026-01-01 (SP-01) | Not re-checked here (implemented locally outside this checkout). | `GET /orders/2026-01-01/orders`, `…/orders/{orderId}` | — | — | — | — | — | Orders v0: March 27, 2027 |

## 9. Test runs

See [TEST_RUNS.md](TEST_RUNS.md) for commands, baseline-versus-final suite results and the live-check list for the reviewer.
