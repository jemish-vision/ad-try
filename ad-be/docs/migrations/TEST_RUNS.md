# Amazon API migration: test runs and live-check list

Rounds 2–4, December 7, 2026. Round 2 is commit `c1df7a0`; round 3 is commit `98f9709`; round 4 is the next commit on this branch. Everything here ran locally with mocked Amazon responses. No MongoDB, no live Amazon account, no deploy, no push. Live parity is pending for every operation and is the reviewer's step (section 4).

Runtime: Node `v22.23.5`, `node:test`. Commands run from `ad-be/`.

## 1. Targeted tests (round 4)

```bash
node --test test/unit/sbManualCollection.test.js test/unit/financeTransactions.test.js test/unit/unifiedAdsRead.test.js test/unit/unifiedReadSwitch.test.js test/unit/adsReportingV1.test.js test/unit/catalogItems.test.js test/unit/feesEstimateBatch.test.js
```

Result: **92 tests, 92 pass, 0 fail, 0 cancelled** (round 3: 81 tests, 81 pass; round 2: 68 tests, 68 pass).

| File | Tests | Covers |
|---|---|---|
| `test/unit/sbManualCollection.test.js` | 25 | Round 4: a stale lookup after a campaign, ad group or ad timeout sends no second create; re-send only after explicit confirmation; caller-written, altered, expired or mismatched resume state refused; no signing secret gives 503; mixed keyword 207 with per-item results and a resume that sends only the rejected keyword; missing keyword results held; target and negative-target error lists; item parsing. Round 3: ADS-01 body and input errors; controller flow against a stateful fake Amazon: ad rejected after campaign and ad group, blind resubmit refused, resume without duplicates, timeout after Amazon accepted the campaign or the ad, targeting rejected or unclear after the ad, success without an ID, throttling, malformed or unknown resume |
| `test/unit/financeTransactions.test.js` | 16 | SP-02 comparison: one v2024 type mapped to two buckets is refused (the $42 double-count case); one-cent adjustment, offsetting adjustments and a missing v0 amount, each with zero v2024 transactions; coverage before tolerance; the USD 42 regression |
| `test/unit/unifiedAdsRead.test.js` | 16 | Unified adapter and parity, including the SB ads diagnostics-field regression |
| `test/unit/unifiedReadSwitch.test.js` | 9 | Legacy-default switch and pager; all five wired fetchers (SP campaigns, SP and SB ad groups, SP and SD product ads) run over multiple pages on both paths, with identical persisted documents and exact persisted key sets |
| `test/unit/adsReportingV1.test.js` | 15 | Reporting v1 client, provider stamping, setting, 2^53 ID regression; the null-ID/null-metric row on both sides fails; an optional column blank on both sides passes |
| `test/unit/catalogItems.test.js` | 5 | Catalog aliases and both entry points (`checkASIN`, `productSearchOnAmazon`) |
| `test/unit/feesEstimateBatch.test.js` | 6 | Fee ordering, mixed success, failed items, 429, cache isolation by currency |

Mutation checks: each guard below was reverted and its tests were seen to fail, then restored.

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
| Round 4 | **761 tests, 750 pass, 5 fail, 6 cancelled** | did not finish in 600 s (same two failures) | 1 fail (same `concurrency` TypeError) |

The 5 failing files are the same in all three trees:

- `test/queues/biweeklyAndReportWriter.test.js`
- `test/queues/hourlyDataConsolidation.test.js`
- `test/queues/rulesWorker.test.js` ("Rule Action Idempotency")
- `test/queues/spApi.test.js` ("Hourly Sync Prerequisite")
- `test/unit/queue/rulesProcessor.test.js`

rulesProcessor fails identically on all three trees under the same runner: `TypeError: Expected concurrency to be a number from 1 and up`. The error is thrown when the module loads, because a concurrency setting is not set in this environment. It is unrelated to this round.

The root suite needs Redis, which is not available here. It hangs after the two Redis tests on every tree.

Round 2 added 30 tests (707 → 737), round 3 added 13 (737 → 750) and round 4 adds 11 (750 → 761). No round introduces a new failure or skips a test. The 6 cancelled tests are the same ones in every tree.

## 3. Static checks

```bash
git diff --cached --check
```

Result: no output, exit 0 (round 2 and round 3). `git diff --check` on the working tree: no output, exit 0.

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
- **Recovery cases (round 3; contract in [SB_CREATE_API.md](SB_CREATE_API.md)):**
  5. Case 4 again, then the same body resent with no `resume`. Expected: 409 `conflict` naming the existing campaign ID. No second campaign appears in `POST /sb/v4/campaigns/list`.
  6. The case 4 body with a valid ASIN list and the `resume` object from case 4's response. Expected: 200, the same `campaignId` and `adGroupId`, one new ad, and exactly one campaign, ad group and ad of that name in the list operations.
  7. A keyword-targeted request with one keyword Amazon rejects (for example, a bid below the minimum). Expected: 203 with `failedStep: "targeting"`, and every confirmed ID including `adId`. A resume after fixing the bid creates the keyword only, and no second ad.
  8. Exact-name lookup timing: create a campaign, then immediately call `POST /sb/v4/campaigns/list` with `nameFilter` `EXACT_MATCH`. Record how long the new campaign takes to appear. Reconciliation after a timeout depends on it.
  9. Record the 207 body of `/sb/keywords` with one accepted and one rejected keyword (array or single object), and of `/sb/targets` with one rejected ASIN. Expected: the app returns 203 with `details.items.succeeded` and `details.items.failed`, and a resume with a corrected bid sends only the rejected item.
  10. Stale lookup: force a timeout on a campaign create (for example, a very short client timeout on a test build) and resume immediately. Expected: 202 `ambiguous` with `pendingConfirmation: "campaign"` while the list does not show it, then reuse once it does. No second campaign at any point.
  11. Resume binding: send a valid `resume.token` with another profile, or with `completedSteps` added to `resume`. Expected: 400 before any Amazon call.
- **Recovery pass:** no duplicate campaign, ad group or ad in any case, and every failed response lists exactly the IDs that exist in Amazon.

### 4.2 Unified reads (ADS-05/06/07)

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
  - `v0InvalidAmounts`, `v2024MissingAmounts` and `v2024MissingCurrencies` are all 0. Amounts are compared to the cent, so a one-cent difference fails.
- **Fail:**
  - an empty or incomplete window
  - any currency, status or amount difference
  - an unmapped type
- **Before any writer change:** Profit Analysis totals for the same window must also match.

### 4.4 ADS-02 Reporting v1 (blocked on the field catalogue)

```bash
node scripts/reporting-v1-compare.js --list
```

- **Prerequisite:** Amazon's v1 field catalogue, read and recorded in `V1_FIELDS`. Until then `readyForV1()` is false for all 16 flows, and `ADS_REPORTING_V1_FLOWS` cannot move any flow.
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
  - `invalidRows` is 0 on both sides (no missing key part, malformed date, or missing required metric, even when both sides are blank)
- **Fail:** anything else.

### 4.5 Seller smoke (SP-03, SP-04)

- **Catalog:** run `checkASIN` for one active ASIN, and `productSearchOnAmazon` with a keyword and a brand, in one US and one non-US marketplace. **Pass:** HTTP 200, and `summaries[0]` has `brandName`, `browseNode` (where Amazon sends a classification), `itemName`, and the 2022-04-01 fields.
- **Fees:** run 3 ASINs at one price, plus one invalid ASIN. **Pass:** results come back in input order. The invalid ASIN is failed and not cached. The same price in a second currency is fetched, not served from the cache.

### 4.6 Not part of this round

- Marketing Stream: deferred, with no changes.
- Practice Orders (SP-01): implemented locally outside this checkout. Reviewed where that code lives.
