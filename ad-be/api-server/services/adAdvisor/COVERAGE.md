# AI Advertising Performance Advisor — coverage matrix

Dashboard-only advisor. Five recommendation types, evaluated by backend rules
(`advisorRules.js`) on data from this repository's Ads collections; the AI only
interprets the bounded, validated candidates (`advisorAi.js`). Nothing is ever
changed on Amazon.

Every evaluated case ends in exactly one internal outcome:

| Outcome | Meaning | Card? |
|---|---|---|
| `SUPPORTED` | Evidence meets the thresholds; a specific, bounded action is proposed. | Yes (if selected) |
| `NEEDS_INVESTIGATION` | Something is wrong or uncertain; a specific check is proposed, no value change. | Only when the next step is specific (`card: true`) |
| `INSUFFICIENT_DATA` | Too little, too new or immature data to judge. | No (counted in coverage) |
| `NO_ACTION` | Evaluated; nothing to do (healthy, already covered, inactive, handled elsewhere). | No |
| `UNSUPPORTED` | The data or capability needed does not exist for this ad type / entity. | No |

Case IDs below are used in `test/adAdvisor.rules.test.js` (one test per case).

## Supported ad types and entities

| | SP | SB | SD |
|---|---|---|---|
| Campaign metrics, status, daily budget | yes | yes | yes |
| Keyword / product / category / auto targets with bid | yes | yes (no ad-group default bid) | yes (no ad-group default bid) |
| Ad-group default bid (inherited bids) | yes | no field → `UNSUPPORTED` | no field → `UNSUPPORTED` |
| Search terms | yes | yes | no report → `UNSUPPORTED` |
| Bidding strategy / placement modifiers | evidence only (placement rows) | `bidOptimization` flag noted | — |
| Attribution window (maturity) | 7 days (vendor 14) | 14 days | 14 days |

## Data rules shared by all types

* Periods: analysis = 28 complete days ending at the latest imported campaign `reportDate`
  (never later than yesterday in the profile timezone); comparison = the 28 days before
  (weekday-aligned). Conversion/ACOS judgments use only *mature* days (older than the
  attribution window); delivery metrics (impressions, clicks, CTR, CPC) use all days.
* Ratios are computed from summed numerators/denominators; a zero denominator gives `null`
  (shown as "—"), never 0 or infinity.
* Goal: campaign `campaignBidThreshold.targetACOS` → profile `camapignSetting.targetAcos`
  (SP) / `targetAcosSB-SD` (SB/SD) → *fallback*: the account's own mature ACOS for the ad
  type, labelled "account average (no target ACOS set)".
* Thresholds are account-relative where possible (minimum clicks without an order from the
  account conversion rate; minimum spend from the account cost per order) and configurable
  in `advisorConfig.js`.
* Seasonal peaks (Thanksgiving–Cyber Monday, 10–24 December) inside one window but not the
  other lower confidence and turn trend findings into investigations. Prime Day and local
  events are not detected (limitation shown on the cards).
* Freshness: latest data older than 3 days → run marked partial; budgets/bids read from a
  row older than 3 days are treated as unknown.
* Bounds: entity scans keep the top 5,000 targets and 6,000 search terms by spend; when hit,
  the run is marked `partial` with the count left out.

## A. Reduce wasted ad spend (search terms SP/SB; keywords/targets SP/SB/SD)

| Case | Condition | Outcome | Action / card |
|---|---|---|---|
| A1 | Query: mature clicks ≥ min and spend ≥ min, 0 orders, query shares words with the advertised products (or titles unknown) | NEEDS_INVESTIGATION (card) | Relevance review before negating; zero orders alone is not irrelevance |
| A2 | Same, but no word overlap with any advertised product title | SUPPORTED | Add negative exact in the source ad group |
| A3 | Keyword/target: mature clicks ≥ min and spend ≥ min, 0 orders | SUPPORTED | Pause review of that keyword/target |
| A4 | Orders present but ACOS ≥ 1.5 × goal in both windows | Query → NEEDS_INVESTIGATION (card, links bid finding); target → handed to D | Bid review on the matched keyword/target |
| A5 | Clicks or spend below the minimum | INSUFFICIENT_DATA | — |
| A6 | Enough clicks overall but not in mature days (attribution pending), or any orders in the recent not-yet-settled days | INSUFFICIENT_DATA | never a negative or pause proposal |
| A7 | Zero orders now, ≥ 2 orders at/under goal in the comparison window | NEEDS_INVESTIGATION (card) | Investigate deterioration; do not negate |
| A8 | A negative for this query was recorded (AdvertiseIQ history) | NO_ACTION; spend after the negative date → NEEDS_INVESTIGATION (card, match scope) | — |
| A9 | User chose "never recommend" for this query | NO_ACTION | — |
| A10 | Campaign started < 30 days ago (possible launch) | NEEDS_INVESTIGATION (card) | Confirm launch intent before cutting |
| A11 | Entity, ad group or campaign paused/archived now | NO_ACTION | — |
| A12 | SD search terms | UNSUPPORTED | — |
| A13 | ASIN-like query (B0…) with 0 orders | SP: SUPPORTED negative *product target*; SB: NEEDS_INVESTIGATION | — |

## B. Identify underperforming campaigns

| Case | Condition | Outcome |
|---|---|---|
| B1 | CPC ≥ +25% with clicks not growing > 10% | NEEDS_INVESTIGATION (card) |
| B2 | CTR ≤ −30% (≥ 1,000 impressions in both windows) | NEEDS_INVESTIGATION (card) |
| B3 | Conversion ≤ −35% (mature, ≥ 50 clicks in both) | NEEDS_INVESTIGATION (card) |
| B4 | Impressions ≤ −40%: with verified budget limits → links budget finding; otherwise checks bids/status/eligibility, never a budget increase | NEEDS_INVESTIGATION (card) |
| B5 | ACOS ≥ +20% and above goal | NEEDS_INVESTIGATION (card) |
| B6 | Contributors: top keywords/targets and products by excess spend are listed | part of B cards |
| B7 | Changes recorded in the window (bid, budget, status, targeting) are listed as *observed*, not causes | part of B cards |
| B8 | Comparison window < 20 clicks or < 30 spend, or campaign newer than the comparison window | INSUFFICIENT_DATA |
| B9 | Only one window overlaps a seasonal peak | NEEDS_INVESTIGATION with low confidence + limitation |
| B10 | No deterioration | NO_ACTION |
| B11 | Campaign paused/archived | NO_ACTION |
| B12 | Fewer than 90% of days have data in either window | INSUFFICIENT_DATA |
| B13 | SB/SD where only ACOS worsened (goal may be awareness; no goal field exists) | confidence lowered + limitation |

## C. Reallocate campaign budgets (same ad type, daily budgets)

| Case | Condition | Outcome |
|---|---|---|
| C1 | Receiver: ACOS ≤ goal, ≥ 5 mature orders, verified budget limit (≥ 3 out-of-budget days in 14, or Amazon time-in-budget < 65%) | receiver candidate |
| C2 | Donor: enabled, daily budget, spend ≥ min, ACOS ≥ 1.3 × goal or 0 orders on ≥ min clicks | donor candidate |
| C3 | Donor underspends its budget | allowed; card says the cut frees configured budget, not current spend |
| C4 | Receiver without any donor | NEEDS_INVESTIGATION (card): budget-limited efficient campaign |
| C5 | No receiver | NO_ACTION |
| C6 | Different ad types or non-daily budget | UNSUPPORTED pairing |
| C7 | Receiver products out of stock / low stock (< 14 days) / ineligible | NO_ACTION (withheld) |
| C8 | Budget changed in the last 7 days on donor or receiver | NEEDS_INVESTIGATION (wait) |
| C9 | Budget row older than 3 days | INSUFFICIENT_DATA |
| C10 | Account out of budget (ACCOUNT_OUT_OF_BUDGET alert) | NEEDS_INVESTIGATION (card); no transfer |
| C11 | Portfolio cap hit on the receiver | NO_ACTION (withheld) |
| C12 | Spend close to budget but no verified out-of-budget signal | INSUFFICIENT_DATA |
| C13 | Transfer bounded: ≤ 20% of receiver budget and ≤ 25% of donor budget, within profile budget limits; total configured budget unchanged | — |

## D. Optimize bids (bid-setting entity = keyword/target bid, or SP ad-group default bid)

| Case | Condition | Outcome |
|---|---|---|
| D1 | ACOS ≥ 1.3 × goal on ≥ 3 mature orders, not efficient in the comparison window | SUPPORTED decrease, −5% … −30% toward goal |
| D2 | ACOS ≤ 0.7 × goal, ≥ 3 mature orders, CPC ≥ 90% of bid, campaign not budget-limited, stock OK | SUPPORTED increase, +10% (cap +15%) |
| D3 | Efficient without expansion evidence | NO_ACTION (low ACOS alone does not justify a raise) |
| D4 | CPC ≥ 1.5 × account CPC but ACOS ≤ goal | NO_ACTION |
| D5 | < 100 impressions or < 10 clicks | INSUFFICIENT_DATA |
| D6 | < 3 mature orders (with spend) | INSUFFICIENT_DATA |
| D7 | Bid or default bid changed in the last 7 days | NEEDS_INVESTIGATION (no card; review after the date) |
| D8 | Keyword, product, category, auto and keyword-group targets | supported when a bid field exists |
| D9 | SP targets without their own bid → the ad-group default bid is the entity, decided once on the combined metrics of the enabled targets that use it (never a raise and a cut together); they are listed | SUPPORTED on the ad group |
| D10 | SB/SD target without a bid (no default-bid field) | UNSUPPORTED |
| D11 | SP bidding strategy and placement modifiers shown in evidence; "up and down" noted as a trade-off | evidence |
| D12 | Target, ad group or campaign paused/archived | NO_ACTION |
| D13 | Proposal clamped to marketplace/profile min and campaign/profile max bid; no movement possible → NO_ACTION | — |
| D14 | 0-order targets | NO_ACTION here (handled by A3) |

## E. Discover winning keywords (search terms SP/SB)

| Case | Condition | Outcome |
|---|---|---|
| E1 | ≥ 2 mature orders, ≥ 8 clicks, ACOS ≤ goal, source not the same exact keyword, relevant | SUPPORTED add exact keyword |
| E2 | Variants (plural, word order, punctuation) grouped in one finding | grouping |
| E3 | Enabled exact keyword with the same normalized text already exists | NO_ACTION (covered) |
| E4 | A recorded negative for the text exists in the destination campaign | NEEDS_INVESTIGATION (card) |
| E5 | No word overlap with advertised product titles | NEEDS_INVESTIGATION (card) |
| E6 | < 2 mature orders | INSUFFICIENT_DATA |
| E7 | Destination: same ad group for manual keyword sources; else an enabled manual keyword ad group advertising the same product; none → NEEDS_INVESTIGATION (card) | — |
| E8 | ASIN-like query → product target (SP), destination product-targeting ad group with the same product; else NEEDS_INVESTIGATION | — |
| E9 | Source is already the same exact keyword | NO_ACTION |
| E10 | SD → UNSUPPORTED; SB → SB keyword ad group | — |
| E11 | User "never recommend" or already added through AdvertiseIQ | NO_ACTION |
| E12 | Advertised product out of stock / low stock | NEEDS_INVESTIGATION (card) — expansion withheld |

## Reconciliation (before cards are shown)

* A zero-order search term under a keyword/target with a pause review → listed on that card.
* A high-ACOS search term → merged into a bid *decrease* card on its matched keyword/target; a bid
  *increase* on that keyword/target is withheld (conflict) and the search-term card stays.
* No budget transfer to a receiver whose ACOS or conversion is getting worse.
* Grouping: same action + same ad group → one card listing every entity with its own metrics.

## Generation safeguards

* Manual only: a signed, single-use preview (profile, periods, billing source, estimate) must be
  confirmed; one confirmation starts at most one generation.
* One running generation per organization/profile (partial unique index, created at first use —
  autoIndex is off — plus an earliest-run-wins check); process-wide concurrency limit.
* Credits are held only right before the single AI call; failures and cancellations release them;
  the previous completed insights stay visible however many refreshes fail.

## Known data gaps (shown as limitations)

* Negatives created outside AdvertiseIQ are not stored in this database; only negatives
  added through AdvertiseIQ (change history) are checked.
* No campaign goal field exists; launch intent is inferred only from a recent start date.
* SB/SD ad groups have no default-bid field; SD has no search-term report.
* Budget-limit evidence depends on the budget-usage stream, status history and blackout
  alerts being enabled for the profile; without them, transfers are withheld (C12).
* Product relevance uses advertised product titles only; listing quality, price and reviews
  are not assessed.
