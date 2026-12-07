# Amazon API migration: test runs and live-check list

Rounds 2–12, December 7, 2026. Round 2 is commit `c1df7a0`; round 3 is commit `98f9709`; round 4 is commit `9f0f4f4`; round 5 is commit `31056db`; round 6 is commit `de8d120`; round 7 is commit `6aab6a6`; round 8 is commit `891cf11`; round 9 is commit `c834a17`; round 10 is commit `7dae81e`; round 11 is commits `6dffaaf`, `942a0f5`, `82dc6e1`, `6a386d5` and `29df541`; the user's commit `44e9fea` followed; round 12 is commits `1f5e4dc`, `6de7636`, `53ba19a` and `7e8907c`; the round 12 review fixes are the next commit. Everything here ran locally with mocked Amazon responses. No MongoDB, no live Amazon account, no deploy, no push. Live parity is pending for every operation and is the reviewer's step (section 4).

Runtime: Node `v22.23.5`, `node:test`. Commands run from `ad-be/`.

## 00000000. Round 12 review fixes

**Live result reported by the reviewer** (read-only; evidence kept outside this repository): SP campaigns matched 50/50 and 119/119 on two profiles; SD product ads matched 126/126 through scoped listings and 264/264 including 8 resolved through the legacy SD read. That profile still depends on the legacy read, so the pass does not close legacy retirement. The reviewer's combined local run passed 328/329; the one failure was a test that starts a child process, which the reviewer's runner blocked (its four CLI scenarios gave the expected exit codes when run directly).

**Fix 1: blank report values became 0.** A whitespace-only `campaign.budgetAmount` passed the v1 download adapter (`Number("  ")` is 0), and the real importer normalizer stored a budget of 0. `isNumberValue` in `adsReportRouter.service.js` now accepts only a finite JSON number or a plain decimal string (`^-?\d+(\.\d+)?$`); blanks, whitespace, surrounding spaces, hex, exponent and `Infinity` strings are refused for the budget and for every required and optional metric. Regression: `adsReportingV1SpCampaigns.test.js` "a blank or whitespace-only budget or metric is refused" (11 budget values, 4 values for each of the 5 required metric fields; plain decimal strings still accepted; the normalizer's blank-to-0 behaviour shown as the reason).

**Fix 2: a rounded audience ID was accepted.** An audience ID sent as a number beyond 2^53-1 is rounded by `JSON.parse`, and `String()` of it gave a different ID. `audienceIdText` in `unifiedAdsRead.service.js` keeps string IDs exactly as sent (no trimming) and accepts a number only as a safe positive integer; anything else is rejected, so the SP campaign page stops. Regressions: `unifiedAdsRead.test.js` (the rounded literal `9007199254740993`, exact strings kept, unsafe, fractional, zero, negative, blank and padded values rejected, valid entries next to an unsafe one) and `unifiedReadSwitch.test.js` (a page parsed from response text with that literal: the pager throws and the real `processSPCampaigns` writes nothing).

Mutations: restoring either previous check, accepting unsafe numbers, accepting padded audience IDs, or trimming report strings before the check: each fails at least one new test (5 of 5).

Focused command (as in round 12): **332 tests, 332 pass, 0 fail, 0 cancelled.** Deployment suite: **895 tests, 884 pass, 5 fail, 6 cancelled** (round 12: 892; the 3 new tests pass; the 5 failing files are the baseline ones). `node --check` and `git diff --check`: clean.

The round 12 test and fixture files the reviewer listed as untracked are tracked on this branch (commits `1f5e4dc` and `53ba19a`): `test/unit/financeOrderDifferences.test.js`, `test/unit/adsReportingV1SpCampaigns.test.js`, `test/fixtures/reportingV1/sp-campaigns.v1-report.json`, `sp-campaigns.importer-rows.seller.json`, `sp-campaigns.importer-rows.vendor.json`.

## 0000000. Round 12 (audience bidding, SD identity fallback, Reporting v1 sp-campaigns, Finance differences)

Everything ran locally against mocks and synthetic fixtures. No MongoDB, no Amazon call, no deploy, no switch change: `UNIFIED_ADS_READS` empty with SD.ads `NOT_ELIGIBLE`, `ADS_REPORTING_V1_FLOWS` empty (no flow ready), Finance writer on v0 (`transactions.controller.js` unchanged), Marketing Stream untouched.

**Focused command:** the round 11 command plus `test/unit/financeOrderDifferences.test.js` and `test/unit/adsReportingV1SpCampaigns.test.js`. Result: **329 tests, 329 pass, 0 fail, 0 cancelled.**

| Workstream | Tests (round 11 → 12) | Mutations caught |
|---|---|---|
| ADS-05 Unified reads | `unifiedAdsRead` 28 → 38, `unifiedReadSwitch` 12 → 15 | 38 of 38 |
| ADS-02 Reporting v1 | `adsReportingV1SpCampaigns` 6 (new), `adsReportRouter` 12, `adsReportingV1` 19, `adsReportImport` 8, `historicalAdsReportPhase` 28, root writer tests 17/17/39 | 21 of 21 |
| SP-02 Finance | `financeOrderDifferences` 10 (new), `financeTransactions` 21, `financeTransactionsDiagnostics` 7, `financeV2024Adapter` 9, `financeWriterSource` 2 | 34 of 34 |

**SP audience bidding (ADS-05).** Unified `audienceBidAdjustments` → legacy `shopperCohortBidding`: audience IDs as exact strings, percentage, Unified order. Verified live by the reviewer (22/22 nonzero entries, two profiles, by campaign ID, audience ID and percentage). New tests: multiple adjustments, reordered results (parity equal; the stored Audience Segment modifier compared strictly, because the sync takes the first entry), missing and repeated audience IDs (the page stops), changed percentages and out-of-range values (fail), 0 % entries kept. `audienceSegmentType` is not produced (deprecated in the legacy schema, no consumer reads it; the real `processSPCampaigns` writes identical placement rows on both paths with a legacy fixture carrying `BEHAVIOR_DYNAMIC`). The profile-time-zone date conversion from `44e9fea` is unchanged.

**SD identity fallback (ADS-05).** Order: the Unified creative's own ASIN, then the scoped listing lookup, then the optional legacy read (`GET /sd/productAds` by ad ID, same profile and marketplace, refused otherwise). A legacy record is accepted only with the exact ad ID, matching campaign and ad group IDs, the same SKU and one valid ASIN. New tests: missing, stale (other campaign or ad group), conflicting (two ASINs) and SKU-mismatched records stay unmapped and the batch guard stops the page; the fallback never overrides a listing result; sync and parity give the same result and the same source counts. **Legacy dependency:** a run with `legacyFallback > 0` still reads SD v3 and is not a legacy retirement.

**Reporting v1 sp-campaigns (ADS-02).** Field definitions read from Amazon's published reporting v1 docs (field library and the spCampaigns migration page), cited per field. 12 of 13 seller/vendor columns verified; ad product, grain and currency resolved with import checks; a null budget is refused. Blocked by `campaignStatus`, the account scope and the day boundary; `readyForV1()` is false for all 16 flows. Details and live checks L1–L8: [REPORTING_V1_MAPPING.md](REPORTING_V1_MAPPING.md).

**Finance (SP-02).** No `ProductAdsPayment` fallback matcher: the invoice ID is the only identifier both APIs carry; the rest stays unresolved even when totals match. Order differences classified per window and over the range; explained differences still fail. Details: [FINANCE_V2024.md](FINANCE_V2024.md).

Deployment suite (`npm test` command in section 2): **892 tests, 881 pass, 5 fail, 6 cancelled** (round 11: 863; the 29 new tests all pass). The 5 failing files and 6 cancelled tests are the same as the pre-migration baseline `928bc56`.

`node --check` on every changed file: clean. `git diff --check` / `--cached --check`: no output. Practice Orders and Practice Finance: not in this environment.

## 000000. Round 11 (Unified reads, Reporting v1, Finance diagnostics, SB release handoff)

Everything below ran locally against mocks and synthetic fixtures. No MongoDB, no Amazon call, no deploy. Release switches unchanged: `UNIFIED_ADS_READS` empty, `ADS_REPORTING_V1_FLOWS` empty (and refused for every flow), Finance writer on v0, Marketing Stream untouched.

**Focused command (round 11 set):**

```bash
node --test test/unit/sbManualCollection.test.js test/unit/sbCreateWorkflow.test.js test/unit/sbCreateOperationIndexes.test.js test/unit/financeTransactions.test.js test/unit/financeTransactionsDiagnostics.test.js test/unit/financeV2024Adapter.test.js test/unit/financeWriterSource.test.js test/unit/unifiedAdsRead.test.js test/unit/unifiedReadSwitch.test.js test/unit/adsReportingV1.test.js test/unit/adsReportRouter.test.js test/unit/adsReportImport.test.js test/unit/historicalAdsReportPhase.test.js test/unit/catalogItems.test.js test/unit/feesEstimateBatch.test.js test/targetingReport.polling.test.js test/sbCampaign.requestReuse.test.js test/periodicReportSync.polling.test.js
```

Result: **300 tests, 300 pass, 0 fail, 0 cancelled.**

| Workstream | Test files (tests) | Mutations caught |
|---|---|---|
| ADS-05 Unified reads | `unifiedAdsRead` (28, was 16), `unifiedReadSwitch` (12, was 9) | 19 of 19 |
| ADS-02 Reporting v1 | `adsReportingV1` (19), `adsReportRouter` (12, new), `adsReportImport` (8, +3), `historicalAdsReportPhase` (28), root writer tests `targetingReport.polling` (17), `sbCampaign.requestReuse` (17), `periodicReportSync.polling` (39) | 20 of 20 |
| SP-02 Finance | `financeTransactions` (21, unchanged), `financeTransactionsDiagnostics` (7, new), `financeV2024Adapter` (9, new), `financeWriterSource` (2, new) | 30 of 30 |
| ADS-01 SB release | `sbCreateOperationIndexes` (10, new), `sbCreateWorkflow` (53), `sbManualCollection` (7) | 8 of 8 |

**ADS-05 Unified reads** (reviewer's live parity findings):

- **SB ad groups page size:** Unified pages follow each product's spec (SB/SD 100, SP 1000), in the sync and in the parity script, which now uses the runtime query. Tests: 250 records over 3 pages through parity, 205 through the sync pager against a fake that refuses more than 100, and a source check that the script has no second query.
- **SP campaigns:** 0 % placement entries on either side are equivalent (the sync drops them, and both readers of stored placements treat 0 % and missing alike); they are counted in `normalized`, not hidden. Non-zero differences fail. `shopperCohortBidding` (audience adjustments, read by the SP sync) is now compared; Unified does not map it. Start and end dates are kept as written (`YYYY-MM-DD`, what sync stores today); a difference fails with evidence: the raw Unified value, the profile time zone and whether the date in that zone matches legacy.
- **SP ad groups `defaultBid`:** neither the legacy SP v3 schema nor the Unified one states a precision (both doubles). One rule, `bidAtMinorUnit`: round half-up to the currency's ISO 4217 minor unit. `26.86`/`26.864` and `5.14`/`5.13999` are equivalent (counted); `26.86`/`26.87`, `26.86`/`26.866` and a missing currency fail. The rule is an assumption until the reviewer's rerun confirms it.
- **SD product ads:** one eligibility rule for sync and parity (a test asserts identical results). Kept: `COMPONENT` with exactly one product (`responsiveEcommerceSettings` or `productVideoSettings`) and an ASIN. Flagged, never stored, failing parity: a SKU without an ASIN, no product, several products, an unknown product ID type, any other ad type. A seller record keeps both SKU and ASIN. `SD.ads` moved to `NOT_ELIGIBLE` until the live rerun passes.
- **SP product ads:** mapping unchanged; the sync now applies the same `PRODUCT_AD` filter the passing parity run used.

**ADS-02 Reporting v1:** routing in `adsReportRouter.service.js` for all 16 writers (create by switch and mapping, retrieve and import by the record's provider, retry around both). With the switch empty, 160 side-by-side writer scenarios (16 writers × seller/vendor × submit and polls at PENDING, PROCESSING, FAILED, COMPLETED) sent the same requests, saved the same records and made the same import calls as before, over 3 runs, and a test asserts no v1 call by default. No v1 field is verified (the documentation pages render client-side; the spec has no field catalogue), so every flow stays on v3. Mapping and gap table: [REPORTING_V1_MAPPING.md](REPORTING_V1_MAPPING.md).

**SP-02 Finance:** diagnostics for v2024-only orders by status, type, posting and release window and reason; a range reconciliation that counts a transaction once across a status transition; `ProductAdsPayment` as an opt-in candidate; adjustments listed and still unresolved; a v2024 → v0 adapter with Profit Analysis totals and a writer-source gate. `transactions.controller.js` is byte-identical. Likely causes of the v2024-only orders, from the definition only (not confirmed live): deferred money that v0 publishes only at release; DEFERRED_RELEASED records that keep their original posting window while v0 posts at release; released-only records whose deferred original is in another window, or posting-date differences at a day boundary. Reference: [FINANCE_V2024.md](FINANCE_V2024.md).

**ADS-01 SB release handoff:** the store accepted only indexes it created itself, so an app user without `createIndex` got `503` on every request even with operator-created indexes. It now reads the indexes back and continues only if both exist with the exact options. New operator script `scripts/sb-create-operations-indexes.js` (read-only check by default, `--apply` creates only what is missing and never drops or changes a conflicting index). Procedure: [SB_CREATE_API.md](SB_CREATE_API.md#deployment-requirement).

Deployment suite (`npm test` command in section 2): **863 tests, 852 pass, 5 fail, 6 cancelled** (round 10: 805; the 58 new tests all pass). The 5 failing files and 6 cancelled tests are the same as the pre-migration baseline `928bc56`, and they remain a deployment gate (fix or waiver). The root suite (`test/*.test.js`) needs Redis and was not run as a whole; the three root writer tests changed in this round were run individually (above).

`node --check` on every changed file: clean. `git diff --check` / `--cached --check`: no output. Practice Orders and Practice Finance: not in this environment.

**Found, not changed:** `scripts/downloadReport.js` (tracked since before this migration) contains a hard-coded SP-API access token. It should be removed and the credential rotated by its owner.

## 00000. Round 10 (live finding: placement defaults in the readback)

**Live result reported by the reviewer:** the round 9 validation passed. The readback of the created campaign returned the two placement adjustments sent plus `DETAIL_PAGE` and `HOME` at `0`. Passed into the recovery comparator, it was flagged as a conflict, so after a lost create response recovery would have refused to adopt the campaign it had just created.

**Fix (`api-server/helpers/sbCreateBodies.helper.js`, `comparePlacements`):** placement adjustments are matched by placement, not compared as a list.

- Every placement sent must come back once with the same percentage; missing or changed is a conflict.
- Placements Amazon returns that were not sent are accepted only at `0`; any other value is a conflict.
- A placement listed twice, or an entry without a placement name or an exact number, is a conflict.
- Order does not matter. A readback without `bidding` is still missing evidence (`202`).

**Fixture:** `test/fixtures/sb/campaign-readback-placement-defaults.json`, in the live shape with synthetic IDs and names. It was reconstructed from the reviewer's description, because the live readback file is outside this repository. Replace it with the redacted live readback (IDs, names and account data replaced) when it is available. The comparator checks every field sent, so the test request in `pendingCampaign` (`test/unit/sbCreateWorkflow.test.js`) must then be given the readback's name, budget, start date and placement values.

Same focused command as section 0. Result: **136 tests, 136 pass, 0 fail, 0 cancelled**. `sbCreateWorkflow.test.js` has 53 tests (round 9: 49). The fake account now reads campaigns back the way Amazon did, with every placement and the unsent ones at `0`, so every campaign adoption in the suite goes through the new comparison. The default test request sends both placements.

New tests:

- **Reported: live-shape readback.** Two placements sent; the create response is lost; the lookup returns the fixture shape with four placements. The campaign is adopted with no second campaign create, and the workflow completes.
- **Matched by placement.** Each case below asserts zero follow-on writes when it does not adopt:
  - a sent placement changed (`409`), missing (`409`), or listed twice (`409`);
  - an unsent placement nonzero (`409`), or an entry without a percentage (`409`);
  - `bidding` missing (`202`, missing evidence);
  - the entries reordered, or the unsent defaults omitted (`200`, adopted).
- **One placement sent:** the other three at `0` are adopted; `OTHER` at `15` is a conflict.
- **The fake reads back the defaults.**

Mutation checks (each change restored afterwards):

| Mutation | Failing tests |
|---|---|
| Unsent nonzero placements allowed | 2 |
| Duplicate placements allowed | 1 |
| Missing sent placement allowed | 1 |
| Changed sent value allowed | 2 |
| Generic list comparison (the round 9 behaviour) | 7 |

The round 9 comparator fails the live-shape test with `409`, as reported. The round 5–8 mutation sets were re-run, and every mutation is still caught except "valid-ID check dropped from create results" (unchanged since round 8; see section 000).

Deployment suite (`npm test` command in section 2): **805 tests, 794 pass, 5 fail, 6 cancelled** (round 9: 801; the 4 new SB tests). The 5 failing files and 6 cancelled tests are the same as the pre-migration baseline `928bc56`, and they remain a deployment gate (fix or waiver).

`node --check` on the changed files: clean. `git diff --check` / `--cached --check`: no output. Practice Orders: not in this environment.

## 0000. Round 9 (live finding: placement adjustments)

**Live result reported by the reviewer** (authorized seller account, application workflow with a paused API adapter and a local operation store; the evidence file is kept outside this repository):

- One campaign, one ad group and one Manual Collection ad were created, all `PAUSED`. Readback showed the ad as `MANUAL_COLLECTION` with the three intended ASINs.
- Resending the same request returned the same IDs with zero Amazon writes.
- An exact-name lookup found one campaign.
- **Defect:** the first attempt sent `bidOptimization: false` without placement adjustments. Amazon refused it and created nothing. The retry passed with placement values taken from an existing campaign.
- **Not covered:** the deployed controller, targeting and negative writes.

**Fix:** a request needs `placements.topOfSearch` or `placements.restOfSearch` (−99 to 900; 0 means no adjustment), or it is refused with `400` before any Amazon call. The campaign body always carries the adjustments with `bidOptimization: false`. The fake account now refuses the combination as the live API did, so no test path can send it unnoticed.

Same focused command as section 0. Result: **132 tests, 132 pass, 0 fail, 0 cancelled**. `sbCreateWorkflow.test.js` has 49 tests (round 8: 46); the default test request now carries placements, as callers did before the migration.

New tests:

- **No placements** (missing, `null`, `{}`, blanks) gives `400` on `placements`, with zero Amazon calls and no record.
- **Bad placements** give `400` on the right field:
  - out of range (`-100`, `901`);
  - not a number;
  - not an object (an array or a string).
- **Accepted values:** `topOfSearch` alone (`0` included), `restOfSearch` alone at `-99`, and both at `900`/`12.5` are each sent exactly.
- **The fake refuses manual bidding without adjustments.**

Mutation checks: removing the "at least one adjustment" check, or the range check, fails the regression test.

Deployment suite (`npm test` command in section 2): **801 tests, 790 pass, 5 fail, 6 cancelled**. The 5 failing files and 6 cancelled tests are the same as the pre-migration baseline `928bc56` (fix or waiver needed before deployment).

`git diff --check` / `--cached --check`: no output. Practice Orders: not in this environment.

## 000. Round 8 (SB IDs as exact text)

Same focused command as section 0. Result: **129 tests, 129 pass, 0 fail, 0 cancelled**; `sbCreateWorkflow.test.js` has 46 tests (round 7: 41), and the other files are unchanged.

New SB tests (every failing case asserts zero follow-on writes: no ad group, ad or targeting write after the refused step):

- **Reported: adjacent large parent IDs.** A pending ad under ad group `9007199254740993` and a listed ad whose `adGroupId` is:
  - `9007199254740992` as a JSON number literal, which is kept exact: `409` with `differs: ["adGroupId"]`;
  - `"9007199254740992"` as a string: `409`;
  - an already-rounded JavaScript number, for either ID: `202`, with `adGroupId` in `missingEvidence`.

  Control: `9007199254740993` as a JSON number literal is kept exact and adopted.
- **Reported: zero in both forms.** `adId` `"0"`/`0` in a lookup, `adGroupId` `"0"`/`0` as a parent, `campaignId`/`adGroupId`/`adId` `"0"`/`0` in create results, and `keywordId` `"0"`/`0` all give `202` with no next-step write.
- **int64 IDs end to end.** A campaign ID and a keyword ID sent as the number literal `9007199254740993` are kept exact. The exact campaign ID is sent on as the ad group's parent and recorded for the keyword. The same values already parsed to unsafe numbers are refused.
- **ID rules.** Valid: `"1"`, 30 digits, `MAX_SAFE_INTEGER`. Invalid: `"0"`, `0`, `"00"`, `"0123"`, negatives, `1.5`, `"1e3"`, 31 digits, unsafe numbers, non-scalars. The comparator treats IDs as text, never rounds non-ID numbers into a match, and still accepts `25` against `"25.00"`.
- **The 207 ad parser** counts only valid ad IDs as created.

The round 7 code (`6aab6a6`) run against these tests fails all 4 regression tests.

Mutation checks (each restored; all caught):

| Mutation | Failing tests |
|---|---|
| IDs compared like other numbers | 3 |
| Numbers compared numerically even when inexact | 1 |
| Zero and leading zeros accepted as ID text | 3 |
| Unsafe numbers accepted as IDs | 5 |
| Controller responses parsed with plain `JSON.parse` | 2 |
| Ad create IDs read with `String()` | 1 |
| Campaign/ad group create IDs read with `String()` | 1 |
| Keyword results accept any positive number | 1 |
| Evidence ID check dropped (round 7 entry, re-pointed) | 4 |
| Round 5–7 sets re-run | all caught except "valid-ID check dropped from create results": that check in the workflow is now a second layer behind the parsers, which are tested directly |

Deployment suite (`npm test` command in section 2): **798 tests, 787 pass, 5 fail, 6 cancelled**. The 5 failing files and 6 cancelled tests are the same as on the pre-migration baseline `928bc56` (section 2), and they remain a deployment gate (fix or waiver).

`git diff --check` and `git diff --cached --check`: no output. `node --check` on changed files: all parse. Practice Orders tests: not in this environment (the reviewer reports 5 passing).

## 00. Round 7 (SB adoption validator)

Same focused command as section 0. Result: **124 tests, 124 pass, 0 fail, 0 cancelled**; `sbCreateWorkflow.test.js` has 41 tests (round 6: 34), and the other files are unchanged.

New SB tests. Every failing case also asserts zero targeting writes.

- **Reported: different brand logo.** A pending Manual Collection ad and a listed ad with another `brandLogoAssetID` give 409 `conflict` with `differs: ["creative.brandLogoAssetID"]`. The ad is sent once, nothing is adopted.
- **Reported: listed ad without `adId`.** A matching listed ad with `adId` missing, `null`, `""`, `"undefined"`, `"abc"`, `"12a"`, `0`, `-5` or `1.5` gives 202 `pending` with `adId` in `missingEvidence`. No `adId` is returned.
- **Crop.** A different `brandLogoCrop` gives 409. A crop missing from the lookup gives 202. The same crop with numbers as strings is adopted. A crop the request never sent is ignored.
- **Fresh adoption** goes through the same validator. An existing same-name ad with another logo, another title or the Video type gives 409. One with no `adId` or no logo gives 202 with nothing pending. A full match is adopted, and no ad is created in any case.
- **Campaign recovery** compares the whole sent body. A different placement adjustment or end date gives 409. A missing `campaignId` or a missing `bidding` gives 202. A full match is adopted, with one create.
- **Create IDs.** A 207 success with `adId: "undefined"` is pending.
- **Comparison helper.** Scalar lists compare as sets and subpages in any order; Amazon's extra fields are ignored; `brandLogoAssetId` is read as `brandLogoAssetID`.

The round 6 workflow (`de8d120`) run against these tests fails 6 of them, including both reported cases.

Mutation checks (each restored; all caught):

| Mutation | Failing tests |
|---|---|
| Logo and crop left out of the ad comparison | 3 |
| Valid-ID check dropped from evidence | 3 |
| Fresh path adopts any single same-name resource | 1 |
| Valid-ID check dropped from create results | 1 |
| Missing fields treated as equal | 5 |
| Scalar lists compared by overlap only | 2 |
| Round 6 and round 5 sets re-run | all still caught (the round 6 old-matcher entry no longer applies: that code was replaced) |

Deployment suite (`npm test` command in section 2): **793 tests, 782 pass, 5 fail, 6 cancelled**. The 5 failing files and 6 cancelled tests are the same as on the pre-migration baseline `928bc56` (section 2), and they remain a deployment gate that needs a fix or a waiver.

`git diff --check` and `git diff --cached --check`: no output. `node --check` on changed files: all parse. Practice Orders tests: not in this environment (the reviewer reports 5 passing).

## 0. Round 6 (SB review fixes)

```bash
node --test test/unit/sbManualCollection.test.js test/unit/sbCreateWorkflow.test.js test/unit/financeTransactions.test.js test/unit/unifiedAdsRead.test.js test/unit/unifiedReadSwitch.test.js test/unit/adsReportingV1.test.js test/unit/catalogItems.test.js test/unit/feesEstimateBatch.test.js
```

Result: **117 tests, 117 pass, 0 fail, 0 cancelled** (round 5: 107). `sbCreateWorkflow.test.js` has 34 tests (round 5: 24); every other file is unchanged.

New SB regressions:

- **Restart after any save of a campaign recovery.** Amazon applied the create and the response timed out; the recovery attempt is stopped after its 1st, 2nd, … save; then the list lags (campaign not visible) and the request is resent. No second campaign create at any crash point, and the record never holds a campaign ID without the step completed or pending. The operation then finishes with exactly one of each resource.
- **Restart after any save of a confirmed campaign retry.** A resend without confirmation, or with the used confirmation, sends no campaign.
- **Restart after any save of a confirmed keyword retry.** The same, for the keyword.
- **A pending Manual Collection ad is not adopted from a same-name Video ad** with the same ASINs and another title: 409 `conflict`, nothing sent, no targeting.
- **Ad evidence, field by field.** A different title, different ASINs or another landing page type gives 409. A lookup without `creative.type`, landing page, ASINs or `campaignId` gives 202 with `missingEvidence`. A full match is adopted. Adoption from the v4 list shape works for all three formats.
- **Inherited names.** `adFormat` set to `constructor`, `__proto__`, `toString`, `hasOwnProperty`, `valueOf`, `""`, a number, an array or an object gives 400, with zero Amazon calls and no record. The same holds for keyword and negative match types `constructor`, `__proto__` and `toString`.
- **A record from before the fix** (campaign ID saved, step not completed) is verified by ID, never recreated.

Mutation checks (each restored and re-run; all caught):

| Restored behaviour | Failing tests |
|---|---|
| Adoption saved in two steps (pre-fix) | campaign-recovery restart (invariant). With the older-record path also removed, the test reproduces the reported bug: `k=1: no campaign create after the restart (got 200)`, a second campaign. |
| Confirmed campaign retry clears the pending write first (pre-fix) | confirmed-campaign restart |
| Confirmed keyword retry clears the pending write first (pre-fix) | confirmed-keyword restart |
| Previous ad matcher (name, parents, Manual Collection ASINs only) | Video-vs-Manual-Collection, evidence |
| Missing evidence treated as a match | evidence |
| `FORMATS[value]` lookup (pre-fix) | inherited names |
| Older-record verification removed | older record |
| Round 5 set re-run against the new code (claim lease, save/release fencing, pending holds, failed lookup, ambiguous write, binding, empty 207, allowlist) | each still caught |

Deployment suite (`npm test` command in section 2): **786 tests, 775 pass, 5 fail, 6 cancelled**. The 5 failing files and the 6 cancelled tests are the same as the baseline. The root suite and rulesProcessor were not re-run in round 6 because no file they load changed; see the round 5 row.

`git diff --check`: no output. `node --check` on the changed files: all parse. Practice Orders tests: not in this environment (only `ad-be` and `ad-fe` are checked out); the reviewer reports 5 passing there.

## 1. Targeted tests (round 5)

```bash
node --test test/unit/sbManualCollection.test.js test/unit/sbCreateWorkflow.test.js test/unit/financeTransactions.test.js test/unit/unifiedAdsRead.test.js test/unit/unifiedReadSwitch.test.js test/unit/adsReportingV1.test.js test/unit/catalogItems.test.js test/unit/feesEstimateBatch.test.js
```

Result: **107 tests, 107 pass, 0 fail, 0 cancelled** (round 4: 92; round 3: 81; round 2: 68). Round 5 replaced 18 round 4 SB tests (resume-token design, now removed) with the 24 workflow tests.

| File | Tests | Covers |
|---|---|---|
| `test/unit/sbCreateWorkflow.test.js` | 24 | Round 5, the real controller code (vm slice), workflow, validation and operation store against a fake Amazon (v4/v3 shapes) and an in-process collection with MongoDB update semantics. Concurrent fresh requests (one campaign, other `in_progress`, then replay); sequential and concurrent reuse of a confirmation; create accepted → timeout → lookup 503 → lookup empty → no second create, then adopt; restart with lease takeover, stalled instance fenced (timeout and late-success variants); invalid format and malformed inputs: 400, zero Amazon calls, no record; empty 207 for Manual Collection, Store Spotlight and Video: pending, zero targeting writes; changed targeting/bid/ad after completion: 409, zero writes, while a corrected rejected item is accepted; mixed keyword 207; held unconfirmed items; target error lists; 429; ID-less success; reconcile mismatch; same-name campaign; `not_found`; record write failure and index creation failure: nothing sent. |
| `test/unit/sbManualCollection.test.js` | 7 | Manual Collection creative rules and body; unrecognised item responses never read as success |
| `test/unit/financeTransactions.test.js` | 21 | Round 5: strict money parsing on both sides (17 malformed amounts and 5 bad currency codes, v0 and v2024, including breakdowns and items); +42/−42 against one 0.00 is `coverage-unresolved`; event-level comparison; `aggregationEvidence` required and validated for net-only comparison. Earlier: map overlap, coverage before tolerance, USD 42 |
| `test/unit/unifiedAdsRead.test.js` | 16 | Unified adapter and parity, including the SB ads diagnostics-field regression |
| `test/unit/unifiedReadSwitch.test.js` | 9 | Legacy-default switch and pager; all five wired fetchers on both paths |
| `test/unit/adsReportingV1.test.js` | 19 | Round 5: IDs 9007199254740992/9007199254740993 stay exact through `downloadReport` and through the script's loader; without JSON source access, unsafe integers are refused with their path; unsafe or non-integer numeric IDs make rows invalid. Earlier: client, stamping, setting, invalid rows |
| `test/unit/catalogItems.test.js` | 5 | Catalog aliases and both entry points |
| `test/unit/feesEstimateBatch.test.js` | 6 | Fee ordering, mixed success, failed items, 429, cache isolation by currency |

Round 5 mutation checks (each guard reverted alone, the suite run, then restored; every one caught):

| Guard removed | Failing tests |
|---|---|
| SB claim ignores a live lease | restart test |
| SB `save` not fenced on the claim owner | late-success stalled instance |
| SB `release` not fenced on the claim owner | restart test |
| SB pending entity write resent without confirmation | 4 (empty 207 for each format, …) |
| SB failed lookup treated as empty | timeout → 503 → empty |
| SB pending targeting items resent without confirmation | held items |
| SB ambiguous write clears the pending write | 2 |
| SB input binding check skipped | 2 (changed targeting, edited pending item) |
| SB empty 207 read as success | 12 |
| SB unknown format accepted | validation test |
| Finance lenient v0 / v2024 amounts or currencies (4 mutations) | #13 or #14 |
| Finance net-only bucket comparison | 2–3 |
| Finance unequal counts accepted without evidence / evidence not validated | 2 / 1 |
| Finance `passed` ignores the new invalid counters | 1 |
| Reporting plain `JSON.parse` in download, loader, or both | 1, 1, 2 |
| Reporting unsafe-number check removed from `compareReportRows` | 1 |

Practice Orders (SP-01): its code is not in this environment (only `ad-be` and `ad-fe` are checked out), so its tests were not run.

Round 2 mutation checks: each guard below was reverted and its tests were seen to fail, then restored.

- Manual Collection validation and multi-status guards
- Finance non-order gate (3 tests failed)
- SB ads diagnostics fields in parity (4 tests failed)
- Exact-string report comparison (1 test failed)
- Report provider stamping hook (1 test failed)

Round 3 mutation checks:

- SB name lookup before create removed (2 tests failed)
- SB hold after an unclear targeting outcome removed (1 test failed)
- Finance bucket coverage gate removed (2 tests failed)
- Reporting invalid-row rejection removed (3 tests failed)
- Unified adapter `targetingType` or `asin` broken (4 tests failed)

Round 4 mutation checks (all restored after the run):

- Hold after a stale lookup removed for campaign, ad group and ad (4 tests failed)
- Resume token signature not checked (1 test failed)
- Caller-written resume fields accepted (2 tests failed)
- Resume token profile binding not checked (1 test failed)
- Every targeting item read as succeeded (4 tests failed)
- A resume re-sends items Amazon already confirmed (3 tests failed)
- Finance overlap check removed (1 test failed). Without it, the reviewer's case reproduces: one $42 transaction mapped to fees and adjustments returns `passed: true`.

## 2. Full suites, baseline versus final

Runner: `run-suites.sh` (session scratchpad, not committed). It runs the three commands below in one tree, one after another, with the same Node binary.

```bash
node --test "unittest/**/*.test.js" "test/unit/**/*.test.js" "test/health/**/*.test.js" test/queues/biweeklyAndReportWriter.test.js test/queues/hourlyDataConsolidation.test.js test/queues/jobId.test.js test/queues/producers.test.js test/queues/ruleActionExecution.test.js test/queues/rulesWorker.test.js test/queues/services.test.js test/queues/spApi.test.js test/queues/syncWorker.test.js
```

```bash
node --test "test/*.test.js"
```

```bash
node --test test/unit/queue/rulesProcessor.test.js
```

The first command is `npm test`, which `predeploy` also runs. It is the deployment validation check. The root suite was capped at 600 seconds and rulesProcessor at 300 seconds.

| Tree | Deployment suite (`npm test`) | Root suite | rulesProcessor alone |
|---|---|---|---|
| Baseline `928bc56` (before the migration work) | 669 tests, 658 pass, 5 fail, 6 cancelled | did not finish in 600 s (`not ok 79` Redis auth primitives, `not ok 80` distributed concurrency) | 1 fail |
| Pre-round `dd18d98` (round 1, as pushed) | 707 tests, 696 pass, 5 fail, 6 cancelled | did not finish in 600 s (same two failures) | 1 fail |
| Round 2 (`c1df7a0`) | 737 tests, 726 pass, 5 fail, 6 cancelled | did not finish in 600 s (same two failures) | 1 fail |
| Round 3 (`98f9709`) | 750 tests, 739 pass, 5 fail, 6 cancelled | did not finish in 600 s (same two failures) | 1 fail |
| Round 4 (`9f0f4f4`) | 761 tests, 750 pass, 5 fail, 6 cancelled | did not finish in 600 s (same two failures) | 1 fail (same `concurrency` TypeError) |
| Round 5 | **776 tests, 765 pass, 5 fail, 6 cancelled** | did not finish in 600 s (same two failures, `not ok 79`, `not ok 80`) | 1 fail (same `concurrency` TypeError) |

The 5 failing files are the same in every tree:

- `test/queues/biweeklyAndReportWriter.test.js`
- `test/queues/hourlyDataConsolidation.test.js`
- `test/queues/rulesWorker.test.js` ("Rule Action Idempotency")
- `test/queues/spApi.test.js` ("Hourly Sync Prerequisite")
- `test/unit/queue/rulesProcessor.test.js`

rulesProcessor fails identically on every tree under the same runner: `TypeError: Expected concurrency to be a number from 1 and up`. The error is thrown when the module loads, because a concurrency setting is not set in this environment. It is unrelated to this round.

The root suite needs Redis, which is not available here. It hangs after the two Redis tests on every tree.

Round 2 added 30 tests (707 → 737), round 3 added 13 (737 → 750), round 4 added 11 (750 → 761) and round 5 adds 15 (761 → 776: +24 workflow, −18 replaced SB, +5 Finance, +4 Reporting). No round introduces a new failure or skips a test. The 6 cancelled tests are the same ones in every tree.

## 3. Static checks

```bash
git diff --cached --check
```

Result: no output, exit 0 (rounds 2–5). `git diff --check` on the working tree: no output, exit 0.

```bash
node --check <each changed .js file>
```

Result: all files parse.

## 4. Live-check list for the reviewer

Read-only throughout. Use a read-only Mongo user, keep outputs redacted (the default), and keep credentials and raw order data out of the evidence. Each check passes only if every criterion holds. Otherwise the operation stays on its current route.

### 4.1 ADS-01 SB Manual Collection (write: needs an authorized SB test account, not a customer account)

- **Account:** a Sponsored Brands seller or vendor test profile with a brand, a brand logo asset and a Store, in one marketplace.
- **Cases:**
  1. Store landing page, 3 ASINs, 32-character title.
  2. Product-list landing page, 10 ASINs, no title.
  3. Invalid inputs: 2 ASINs, 11 ASINs, a 33-character title, a duplicate ASIN.
  4. A case Amazon rejects. For example, an ASIN not owned by the brand.
- **Expected:**
  - Cases 1–2 return HTTP 207 with `ads.success[0].adId`. The app returns 200 with `adId`, `campaignId` and `adGroupId`.
  - In `POST /sb/v4/ads/list` (with `includeExtendedDataFields`), the ad shows the same ASINs, name, brand, logo and landing page, and its campaign and ad group IDs match.
  - Case 3 is refused with 400 before any Amazon call, and no campaign is created.
  - Case 4 returns 203 with Amazon's message, and targeting is not created.
- **Pass:**
  - All four cases behave as expected.
  - No request goes to `/sb/v4/ads/productCollection`.
  - The title is never truncated.
  - Nothing switches to Auto Collection.
- **Fail:** anything else. Note the deadline: January 2027.
- **Recovery cases (round 5 contract: [SB_CREATE_API.md](SB_CREATE_API.md)). Retrying always means sending the same request again; there is no resume token.**
  5. Case 4, then the same body with a valid ASIN list. Expected: 200 with the same `campaignId` and `adGroupId` as case 4's `confirmed`, one new ad, and exactly one campaign, ad group and ad of that name in the list operations.
  6. The request from case 1 sent twice at the same moment (two parallel clients). Expected: one 200; the other 202 `in_progress`, and on resend 200 `replayed: true` with the same IDs. Exactly one campaign in `POST /sb/v4/campaigns/list`.
  7. A completed request sent again. Expected: 200 `replayed: true`, and no new create request in the app's outbound log.
  8. A fresh request (new campaign name) whose name already exists in the account. Expected: 409 `conflict` with `details.candidates`, nothing created.
  9. A keyword-targeted request with one keyword Amazon rejects (bid below the minimum). Expected: 203 `failedStep: "targeting"`, `details.items.succeeded`/`failed`, and every confirmed ID including `adId`. Resent with the corrected bid: only that keyword is created, no second ad. Resent instead with a different text for an accepted keyword: 409 `inputs_changed`, nothing sent.
  10. Record the 207 bodies of `/sb/keywords` (array or single object), `/sb/targets` and `/sb/negativeTargets` with one rejected item, and of `/sb/v4/ads/storeSpotlight` and `/sb/v4/ads/video` on success. Any shape other than the spec's leaves the step pending (202), never succeeded.
  11. Exact-name lookup timing: create a campaign, then immediately call `POST /sb/v4/campaigns/list` with `nameFilter` `EXACT_MATCH`. Record how long it takes to appear.
  12. Unclear create (test build with a very short client timeout on the campaign create): expected 202 `pending` with `pending.step: "campaign"`. Resend at once: still 202 while the list does not show it, nothing sent. Resend after it appears: 200 with `reconciled: ["campaign"]`. Exactly one campaign at every point.
  13. Old request shapes: `resume.token`, `resume.retryAmbiguousStep` or `resume.completedSteps` → 400 before any Amazon call; `adFormat: "carousel"` → 400, nothing created.
  14. Store Spotlight (3 ASINs, store URL, headline ≤ 50) and Video (one video asset) end to end: 200 with `adId`, ads visible in `POST /sb/v4/ads/list` under the right ad group.
- **Operation records:** after the run, each case has exactly one document in `sbcreateoperations` (read-only check), `status` matches the last response, and `pendingWrite` is null for every completed one.
- **Recovery pass:** no duplicate campaign, ad group or ad in any case, and every failed response lists exactly the IDs that exist in Amazon.

### 4.2 Unified reads (ADS-05/06/07)

**Round 12 reruns** (parity script, read-only):

- **SP.campaigns** on both reviewed profiles: no `shopperCohortBidding`, `audienceSegmentModifier` or `unmappedAudienceAdjustments` in `fieldDiffs`; the 22 nonzero entries match; record the `normalized.shopperCohortBidding` count. An `audienceSegmentModifier` difference means Unified orders entries differently or returns a leading 0 % entry: SP.campaigns then stays off.
- **SD.ads** on the same profiles: `identitySources` about `{ listing: 126 }` and `{ listing: 256, legacyFallback: 8 }`, `unmapped` empty, status pass, `legacyDependency: true` on the second. Confirm `GET /sd/productAds?adIdFilter=` with `count=100` returns every requested ID, archived included.
- **SP.ads, SP.adGroups, SB.adGroups:** unchanged.

**Round 11 reruns** (in addition to the ones below):

- **Page size:** SB ad groups (and SB/SD campaigns, ad groups and ads) on an account with more than 100 records: no 400, IDs agree, `onlyByState.ARCHIVED` equal on both sides.
- **SP campaigns:** report `normalized.placementBidding` (expected: only 0 % entries); `fieldDiffs.startDate`/`endDate` with `diagnostics.startDate`/`endDate` by kind, on a US profile and a non-US one if available; `fieldDiffs.shopperCohortBidding`.
- **SP ad groups:** `fieldDiffs.defaultBid` 0; report `normalized.defaultBid` with a few redacted examples and the currency.
- **SD ads:** on a seller and a vendor profile, `unmapped` by reason (especially `ASIN_NOT_DERIVABLE` and `NO_ADVERTISED_PRODUCT`), `legacyOnly` and `onlyByState`; once with `--raw-ids` locally (deleted afterwards) to note the creative settings key and whether `resolvedProductId` is present. `SD.ads` stays `NOT_ELIGIBLE` until this passes.
- **SP ads:** still passes; `outOfSlice.unified` counts `COMPONENT` ads.

```bash
node scripts/unified-ads-read-parity.js --config <configId> --profile <profileId> --out unified-parity.json
```

- **Accounts:** one seller and one vendor profile, each with SP, SB and SD campaigns. Each must include archived and paused records, at least one portfolio with a budget, and more than one page of ad groups.
- **Slices:**
  - portfolios
  - SP, SB and SD campaigns
  - SP, SB and SD ad groups
  - SP, SB and SD ads
  - SP and SD product targets
- **Expected fields** are the ones in each slice in `api-server/services/unifiedAdsParity.service.js` `SLICES`. SB ads now include `asins`, `servingStatus`, `servingStatusDetails`, `moderationStatus` and `moderationReasons`.
- **Pass, per slice:**
  - status `pass`
  - 0 legacy-only and 0 Unified-only IDs
  - 0 missing or duplicate IDs
  - no field diffs
  - archived counts equal on both sides
- **To enable:** only after a pass, add the slice to `UNIFIED_ADS_READS`. Only the eligible consumers listed in `api-server/helper/unifiedReadSwitch.js` `ELIGIBLE` will switch.
- **Expected failures** (these stay on legacy):
  - SB campaigns (`productLocation`, `bidOptimization*`)
  - SD campaigns (`tactic`, `deliveryProfile`)
  - SD ad groups (`bidOptimization`)
  - SB ads (`servingStatus`, `servingStatusDetails`)
- **Extra check:** record whether v4 `extendedData.servingStatusDetails` items are strings (as the spec says) or objects with `name` (as Ad Blackout Diagnostics reads). If they are strings, the diagnostics `rejectionReason` is always null today. That is a pre-existing defect to fix separately.

### 4.3 SP-02 Finance (comparison only; the writer stays on v0)

**Round 12 checks:** per day record `orderDifferences` by class and category with `conserved` true; for the range record `range.summary.differences` and `v2024OnlyResolvedAcrossWindows.byMaturity` (any `unexplained` blocks the cutover). On the US windows of the six-day review record `pairing` (by invoice ID, without invoice ID, unpaired with `totalsMatch`, ambiguous groups, invoice IDs found only in other fields); look up each charge without an invoice ID in Seller Central, and ask Amazon whether `INVOICE_ID` is guaranteed on `ProductAdsPayment`.

**Round 11 checks** (in addition to the ones below):

1. **Range run:** 21 or more consecutive closed days ending at least 3 days ago. Per day record `v2024OnlyDiagnostics.byCause`, `ordersByStatusSet` and `byDeferralReason`; for the range record `range.summary.byStatus`, `v2024OnlyResolvedAcrossWindows.byShiftDays`, `unresolvedAtRangeEdge` and `transactions.conserved` (must be true).
2. **Re-run after maturity:** re-run one past window after its deferrals mature. Record whether the same `transactionId` moves from `DEFERRED` to `DEFERRED_RELEASED` in place, whether `postedDate` changes, and whether a separate `RELEASED` record with `DEFERRED_TRANSACTION_ID` appears and carries the money again.
3. **`ProductAdsPayment`:** the US window with ad charges under `{ "advertising": { "v2024Types": ["ProductAdsPayment"], "candidate": true } }`. Record `candidateVerification` (counts, sign tallies, `maxDifferenceSeconds`, whether `INVOICE_ID` is present). Promote only on `accepted`.
4. **Adjustments:** record `adjustmentClassification` with the `sameAmountV2024` hints per `AdjustmentType`.
5. **India TCS/TDS:** record `itemIdentity.matchedAs` and the item `breakdownInventory` paths; build an adapter map and re-run with `--adapter-map` until `adapter.unresolvedByReason` is empty.
6. **Easy Ship:** the v2024 type and breakdown carrying `MFNPostageFee`, and a source for return-fee labels.
7. **SAFE-T:** claim currency and reimbursement posting date from a Seller Central export.
8. **By-order:** `relatedIdentifierName=ORDER_ID` for a recent order and one older than 180 days; the filter is honoured and no date is needed.
9. **Profit Analysis:** `profitAnalysisTotals` of the v0 rows and the adapted rows for the same windows (needs `buildBulkOps` exported from the writer; see the plan's SP-02 gates).

```bash
node scripts/finance-transactions-compare.js --config <configId> --profile <profileId> --from <YYYY-MM-DD> --to <YYYY-MM-DD> --out finance-compare.json
```

- **Accounts and windows:**
  - one US seller: a closed 14-day window with orders, refunds, service fees, advertising charges and an adjustment
  - one India seller: a closed window with TCS/TDS
  - one window containing a SAFE-T reimbursement
- **Expected:** order and refund items match by typed ID. Money matches by currency and status. Each non-order bucket shows `match`.
- **Pass:**
  - `passed: true` under a reviewed non-order map (`--non-order-map map.json`), with every v2024 transaction type in the map backed by a v0 event in the same window.
  - `nonOrderBucketsFailing`, `v2024UnexplainedNonOrderTypes` and `v0UnmappedEventTypes` are all empty.
  - `v0InvalidAmounts`, `v2024MissingAmounts`, `v2024MissingCurrencies`, `v2024InvalidAmounts` and `v2024InvalidCurrencies` are all 0. Amounts are compared to the cent, so a one-cent difference fails.
  - No non-order bucket is `coverage-unresolved` or `amount-differs`. A bucket compared by `net (aggregationEvidence)` is listed in the evidence with the note it relied on.
- **Fail:**
  - an empty or incomplete window
  - any currency, status or amount difference
  - an unmapped type
- **Before any writer change:** Profit Analysis totals for the same window must also match.

### 4.4 ADS-02 Reporting v1 (blocked on the field catalogue)

```bash
node scripts/reporting-v1-compare.js --list
```

- **Prerequisite:** Amazon's v1 field catalogue, read and recorded in `V1_FIELDS`/`V1_FLOW_FIELDS` with documentation sources, and every requirement in `V1_RESOLVED`. Until then `readyForV1()` is false for all 16 flows, and `ADS_REPORTING_V1_FLOWS` cannot move any flow.
- **Round 12, sp-campaigns:** live checks L1–L8 in [REPORTING_V1_MAPPING.md](REPORTING_V1_MAPPING.md) section 8 (account scope, client ID header, ad product filter literal, day boundary and ID equality, seller 7-day and vendor 14-day metric parity, value formats, `deliveryStatus` values, concurrency), then `node scripts/reporting-v1-compare.js --flow sp-campaigns --account seller|vendor --v3 <file> --v1 <file> --partial` (verified columns only; exit 3 = no differences, never a pass).
- **Round 11 checks before the first flow** (detail in [REPORTING_V1_MAPPING.md](REPORTING_V1_MAPPING.md) section 7): the v1 ID type for campaign, ad group, ad and target and its equality with v3 (one ID above 2^53 if available); whether a COMPLETED report with no rows has empty `completedReportParts` (today refused and retried); whether `ReportPart.sizeInBytes` is the compressed size; whether `DELETED` or other out-of-enum statuses occur (today recorded FAILED); whether `warnings` appear on the chosen fields; whether the app's ads token is accepted for the chosen account ID with no scope header.
- **Then, per flow:**
  - accounts: one seller (7-day attribution) and one vendor (14-day)
  - three completed days, at least 3 days old
  - the same profile and grain on v3 and v1
- **Pass:**
  - the same keys and row count
  - no duplicate keys
  - IDs and names equal as exact strings
  - metrics within 0.005
  - no missing metric read as 0
  - `invalidRows` is 0 on both sides (no missing key part, malformed date, or missing required metric, even when both sides are blank, and no unsafe numeric ID)
  - IDs in the saved comparison output are the exact digits from the report files (spot-check one campaign ID above 2^53 if the account has one)
- **Fail:** anything else.

### 4.5 Seller smoke (SP-03, SP-04)

- **Catalog:** run `checkASIN` for one active ASIN, and `productSearchOnAmazon` with a keyword and a brand, in one US and one non-US marketplace. **Pass:** HTTP 200, and `summaries[0]` has `brandName`, `browseNode` (where Amazon sends a classification), `itemName`, and the 2022-04-01 fields.
- **Fees:** run 3 ASINs at one price, plus one invalid ASIN. **Pass:** results come back in input order. The invalid ASIN is failed and not cached. The same price in a second currency is fetched, not served from the cache.

### 4.6 Not part of this round

- Marketing Stream: deferred, with no changes.
- Practice Orders (SP-01): implemented locally outside this checkout. Reviewed where that code lives.
