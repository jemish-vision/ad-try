# Finances 2024-06-19: diagnostics, candidate mappings and the writer adapter (SP-02)

The production writer (`api-server/controllers/transactions.controller.js`) still reads Finance v0. Nothing below writes to MongoDB or changes the writer. This page covers the comparison diagnostics, the `ProductAdsPayment` candidate, the adjustment classification and the prepared v2024 adapter. The gates are listed in `AMAZON_API_MIGRATION_PLAN.md`; the live run steps are in `TEST_RUNS.md` 4.3.

## 1. Why orders appear only in v2024

Amazon's 2024-06-19 definition has things v0 does not:

- **Status.** `transactionStatus` is `DEFERRED`, `RELEASED` or `DEFERRED_RELEASED`. "The status of a deferred transaction is updated to `DEFERRED_RELEASED` when the transaction is released." v0 events have no status.
- **Deferral context.** `DeferredContext` carries `deferralReason` (for example `B2B` for invoiced orders, `DD7` for the delivery date policy) and `maturityDate`, "the release date of the transaction".
- **Linked records.** The related identifiers `DEFERRED_TRANSACTION_ID` ("the transaction ID for the related deferred transaction") and `RELEASE_TRANSACTION_ID` show that a release can be a separate record pointing to its deferred original.
- **48-hour note.** The 2024-06-19 definition says financial events "might not include orders from the last 48 hours"; v0's documentation carries the same caveat.

The working explanation is not documented by Amazon, so it must be confirmed per seller. v0 publishes an order's money only once it is released, and it posts it at release. v2024 lists the transaction in its original posting window, first as `DEFERRED` and later as `DEFERRED_RELEASED`. The order is then v2024-only in the posting window and v0-only in the release window. A release record that names its deferred original could also count the same money a second time.

The live comparison found mostly `DEFERRED` and `DEFERRED_RELEASED` extras. That fits this explanation. The `RELEASED`-only extras are not explained by it. Their likely causes are a different posted date in the two APIs (the money lands in a neighbouring window), v0 lag inside the 48-hour note, or a release whose deferred original was posted in an earlier window. The range reconciliation (section 2) tells these apart.

Writer boundary (a finding, not a cause): the writer and the comparison use `PostedBefore = endOf("day")` formatted to whole seconds, so `23:59:59`. Because `postedBefore` is exclusive, both APIs skip events posted in the last second of each local day. This is identical on both sides and is not changed here.

## 2. Diagnostics (output only)

Diagnostics never change a window's pass/fail.

`compareWindow(v0, transactions, { window: { postedAfter, postedBefore } })` adds `v2024OnlyDiagnostics`, which breaks v2024-only orders down by:

- `ordersByStatusSet`: for example `DEFERRED`, `DEFERRED_RELEASED`, `DEFERRED+RELEASED`
- `byStatus`
- `byType`
- `byPostedPosition`: `inside`, `before` or `after` the window; `postedBefore` itself is outside
- `byMaturityPosition`
- `byDeferralReason`
- `byCause`

Each v2024-only order also carries `v2024Diagnostics`, one entry per transaction, with no identifiers.

| cause | meaning |
| --- | --- |
| `deferred:maturity-after-window` / `deferred:no-maturity-date` | not yet released; v0 is expected to show it at release |
| `deferred:maturity-inside-window` / `-before-window` | past maturity but still deferred; ask Amazon |
| `deferred-released:maturity-after-window` | released after this window; look for the v0 event in a later window |
| `deferred-released:maturity-inside-window` | released inside this window but missing in v0: unexplained |
| `deferred-released:no-maturity-date` | released, release date unknown |
| `released:deferred-original-outside-window` | a release record whose deferred original is in another window |
| `released:deferred-original-in-window` | release and original both here (see `linked-deferral-pair`) |
| `released:no-deferral-link` | plain release: check neighbouring windows and the 48-hour note |
| `posted-outside-requested-window` | Amazon returned a posting date outside the request |

`reconcileRange(days)` runs over all days of a script run and is written to the report's `range`. It reports order coverage over the whole range:

- A transaction ID seen in several windows (or twice in one) counts once, in its released state. A repeat with a different amount or currency is a `conflict`.
- Each order is compared with its v0 total over the range and gets one of these statuses:
  - `match`
  - `match-released-only`: matches only when `DEFERRED` money is left out
  - `match-linked-once`: matches only when a release and its linked original of the same amount count once
  - `pending-deferred`: all of its money is still deferred
  - `v2024-only`, `v0-only`, `differs` or `conflict`
- `shiftDays` is the first v0 day minus the first v2024 day.
- `v2024OnlyResolvedAcrossWindows` counts orders that were v2024-only in some window and are accounted for over the range. It is broken down by status set and by shift.
- `unresolvedAtRangeEdge` counts unmatched orders that touch the first or last day. Widen the range before drawing conclusions from them.
- `transactions.conserved` checks that every transaction seen was either counted once or collapsed as a repeat.

The two policies `match-released-only` and `match-linked-once` are hypotheses. They are reported separately and only show which explanation fits.

### Order differences (output only)

Every order that does not match gets a `difference` with one `category`, one `class` and its `facts`. Facts are the v2024 statuses and types, the v0 event kinds, the posting and maturity positions, the deferral reasons, `postedGapSeconds` (earliest v2024 posting minus earliest v0 posting) and the signed `delta` per currency. They carry no identifiers. Each window reports `orderDifferences` with `byClass` and `byCategory`. `conserved` checks that every non-matching order has exactly one category and one class, and `transactions` counts the transactions in those orders.

Classes:

- `explained`: a documented status or timing fact accounts for the whole difference, to the cent and in the same currencies. **The window still fails.** An explanation is not a match.
- `needs-range`: the money is plausibly in a neighbouring window. `reconcileRange` decides.
- `range-edge` (range only): the order touches the first or last day, or its release falls after the range.
- `unexplained`: nothing above accounts for it.

Window categories:

| order status | category | class |
| --- | --- | --- |
| `mixed-deferred-released` | `deferred-and-released-both-counted` | explained |
| `linked-deferral-pair` | `linked-pair-both-counted` | explained |
| `v0-only` | `v0-event-without-v2024-transaction` | needs-range |
| `v2024-only`, `deferred:maturity-after-window` / `no-maturity-date` | `deferred-not-released` | explained |
| `v2024-only`, `deferred:maturity-inside-window` / `-before-window` | `deferred-past-maturity` | unexplained |
| `v2024-only`, `deferred-released:maturity-after-window` | `released-after-window` | explained |
| `v2024-only`, `deferred-released:maturity-inside-window` | `released-inside-window-without-v0-event` | unexplained |
| `v2024-only`, `deferred-released:maturity-before-window` | `released-before-posting` | unexplained |
| `v2024-only`, `deferred-released:no-maturity-date` | `released-without-maturity-date` | needs-range |
| `v2024-only`, `released:deferred-original-outside-window` | `release-record-without-v0-event` | needs-range |
| `v2024-only`, `released:deferred-original-in-window` | `linked-pair-without-v0-event` | unexplained |
| `v2024-only`, `released:no-deferral-link` | `released-without-v0-event` | needs-range |
| `v2024-only`, `posted-outside-requested-window` | `posted-outside-window` | explained |
| `v2024-only`, `window-not-given` / `unknown-status` | the cause itself | unexplained |
| `v2024-only` with transactions in several categories | `mixed` (with `parts`) | the worst class of its parts |

For an order on both sides with a different total, these are tried in order. Each leaves out a named subset of the v2024 transactions (or one v0 event kind), keeps at least one, and requires the rest to equal v0 in every currency to the cent:

1. `deferred-portion` (explained): leave out `DEFERRED`.
2. `released-after-window` (explained): leave out `DEFERRED_RELEASED` with a maturity after the window.
3. `posted-outside-window` (explained): leave out transactions not posted inside the window.
4. `linked-pair-counted-once` (explained): leave out a release that repeats its linked original's amount and currency, whichever side names the other.
5. `v2024-type-not-in-v0-window` with `transactionType` (needs-range): leave out one transaction type.
6. `v0-kind-not-in-v2024-window` with `v0Kind` (needs-range): leave out one v0 kind (`shipment`, `refund`, `serviceFee`); at least one kind stays.
7. `currency-mismatch`, then `sign-differs` (opposite signs in a shared currency), then `unexplained`.

Over a range, `reconcileRange` gives each order that does not match as-is a `difference`, and `range.summary.differences` counts them:

| range status | category | class |
| --- | --- | --- |
| `match-linked-once` | `linked-pair-counted-once` | explained |
| `match-released-only` / `pending-deferred` | `deferred-pending-at-range-end` | explained |
| the same, with a `DEFERRED` maturity before the range end | `deferred-past-maturity` | unexplained |
| the same, without window bounds | `deferred-pending-no-window-bounds` | needs-range |
| `conflict` | `conflicting-repeat` | unexplained |
| any other, touching the first or last day | `range-edge` | range-edge |
| `v2024-only`, every transaction `DEFERRED_RELEASED` maturing after the range | `released-after-range` | range-edge |
| `v2024-only`, otherwise | `v2024-only-in-range` | unexplained |
| `v0-only` | `v0-only-in-range` | unexplained |
| `differs` | `v2024-type-not-in-v0` / `v0-kind-not-in-v2024` (attribution only), `currency-mismatch`, `sign-differs`, `unexplained` | unexplained |

The script passes each day's `postedAfter`/`postedBefore` to the range. Each order then carries `maturity`: the window holding its deferral's maturity date against the first window where v0 shows it. `v0-0-days-after-maturity-window` means the same window, and `v0-1-days-...` the next one. The other values are `between-windows` (the last second of a local day, which no request covers), `outside-range`, `no-v0-event`, `no-maturity-date` and `no-window-bounds`. `v2024OnlyResolvedAcrossWindows.byMaturity` tallies it for the resolved orders. If v0 posts at release, most resolved deferred orders show `v0-0-days-after-maturity-window`.

The per-window gate got two stricter checks:

- A repeated `transactionId` in one window counts in `v2024DuplicateTransactionIds` and fails the window.
- An order whose total matches only together with a linked release/original pair in the same window is `linked-deferral-pair`, which fails.

## 3. ProductAdsPayment (candidate for the v0 advertising bucket)

The candidate is off by default. The default map has no advertising types, so a `ProductAdsPayment` transaction stays an unexplained type. To enable it, use the following map entry (`--non-order-map`) or `withCandidate(map, "advertising")`:

```json
{ "advertising": { "v2024Types": ["ProductAdsPayment"], "statuses": ["RELEASED", "DEFERRED_RELEASED"], "candidate": true } }
```

The usual event-by-event bucket check still runs. On top of it, `candidateVerification` pairs each v0 `ProductAdsPaymentEventList` event with exactly one v2024 transaction by invoice. The writer keys ads rows by `adInvoiceId`, so the v2024 side must carry the same invoice as `INVOICE_ID`. Each pair is then checked:

- **Counts:** the same number of v0 events and v2024 transactions in an applicable status. `DEFERRED` ones do not count.
- **Invoices:** no event without an invoice ID, and no invoice ID used twice.
- **Signs:** the same sign. The writer stores `transactionValue` with Amazon's sign in `adSpendTotal`, `total` and `totalAmazonFees`, so v0 charges stay negative.
- **Amounts:** equal to the cent.
- **Currencies:** equal.
- **Posted dates:** equal to the second.

### Pairing and the fallback decision

The six-day review matched event counts, but some v2024 transactions had no `INVOICE_ID`, so not every event could be paired. Every identifier the 2024-06-19 definition lets a transaction carry was checked against v0 `ProductAdsPaymentEvent`, which has `postedDate`, `transactionType`, `invoiceId`, `baseValue`, `taxValue` and `transactionValue`:

| v2024 field (definition path) | also in v0 ads event? |
| --- | --- |
| `relatedIdentifiers` `INVOICE_ID` (`RelatedIdentifier.relatedIdentifierName` enum) | yes: `invoiceId` |
| other related identifiers: `ORDER_ID`, `SHIPMENT_ID`, `REFUND_ID`, `DISBURSEMENT_ID`, `TRANSFER_ID`, `DEFERRED_TRANSACTION_ID`, `RELEASE_TRANSACTION_ID`, `SETTLEMENT_ID` | no |
| `FINANCIAL_EVENT_GROUP_ID` | no; a group (scope) identifier, not one per event |
| `Transaction.transactionId` | no |
| item identifiers (`ItemRelatedIdentifier`: `ORDER_ADJUSTMENT_ITEM_ID`, `COUPON_ID`, `REMOVAL_SHIPMENT_ITEM_ID`, `TRANSACTION_ID`) | no |
| `PaymentsContext.paymentReference` | no |
| `sellingPartnerMetadata`, `marketplaceDetails`, `description` | no identifier; account, marketplace and free text |

**Decision: no fallback matcher.** The invoice ID is the only identifier both APIs expose, and amount plus date is not an identifier. Two charges of the same amount on the same day cannot be told apart. `candidateVerification.pairing` therefore reports:

- `byInvoiceId`: pairs made by invoice ID
- `v2024WithoutInvoiceId`, `v2024RepeatedInvoiceId`, `v2024InvoiceIdNotInV0`, and the same three for v0
- `fallback: "none: invoice ID is the only identifier both APIs expose"`
- `unpaired`: the leftover counts on each side, `resolution: "unresolved"`, `totalsMatch`, the leftover nets, and the leftovers grouped by currency, amount and UTC posting day. `ambiguousGroups` counts groups with more than one event on a side.
- `invoiceIdInOtherFields`: v2024 transactions without `INVOICE_ID` whose other fields (for example `description`) contain an unpaired v0 invoice ID. This is a hint for the reviewer, not a pairing.

When v2024 transactions lack an invoice ID, the failure reads "N v2024 transaction(s) have no INVOICE_ID and no other identifier both APIs share: unresolved", followed by "although the unpaired totals match" when they do. `summary.candidatePairing` repeats the counts per window, and the script adds them up over the range. A totals-only match stays unresolved and the candidate stays rejected.

The candidate is accepted only when nothing fails. A bucket that would otherwise match is `candidate-rejected` and fails. `summary.candidateMappings` records `advertising:ProductAdsPayment:accepted` or `rejected`. Only `advertising` can be a candidate; the map is refused otherwise. The report carries counts only, never invoice IDs.

## 4. Adjustments

Amazon documents no 2024-06-19 transaction type for any v0 `AdjustmentType`. `nonOrder.adjustmentClassification` lists each `AdjustmentType` with:

- its event count and net per currency
- `sameAmountV2024`, the v2024 non-order types with a transaction of the same amount and currency, as a hint only
- a classification: `unresolved` unless the adjustments bucket of a reviewed map matched (`covered-by-reviewed-map`)

`summary.unresolvedAdjustmentTypes` lists the unresolved types. The adjustments bucket keeps failing (`unmapped`) as before.

## 5. Adapter (`api-server/services/financeV2024Adapter.service.js`)

The adapter is not wired into the writer.

`adaptTransactions(transactions, mapping, { safetClaims })` returns:

- v0-shaped `FinancialEvents`, which the writer's own `buildBulkOps` persists unchanged. The adapter does not reimplement it.
- `deferred`
- `unresolved`
- `stats`, where `transactions = used + deferred + unresolved + duplicatesCollapsed`

Rules:

- **Order and item identity.** Shipment and refund transactions need:
  - exactly one `ORDER_ID`
  - items with exactly one reviewed item identifier: refunds use `ORDER_ADJUSTMENT_ITEM_ID` (documented); shipments use the identifier the comparison's `itemIdentity.matchedAs` shows
  - a ProductContext `sku` (Profit Analysis joins on order and SKU)

  These become `OrderItemId` / `OrderAdjustmentItemId`, `SellerSKU` and `QuantityShipped`.
- **Fee breakdowns.**
  - Every leaf breakdown must be mapped to a v0 charge, fee, promotion or withheld-tax name.
  - The leaves must add up to the item total, and the items to the transaction total.
  - Otherwise the transaction is unresolved: the writer persists only item-level money, so nothing may fall outside the items.
  - Breakdown order is kept, because the writer pairs promotions by position.
- **Easy Ship and other order service fees** use the `serviceFee` kind (fee breakdowns only). The writer then labels them from the fee types (for example `MFNPostageFee` becomes "Amazon Easy Ship Charges"). v2024 has no `FeeReason`, so return-fee labels need a reviewed source.
- **Ads** are mapped only after the candidate is accepted. They need one `INVOICE_ID` and base and tax breakdowns that add up to the total.
- **Status transitions.**
  - A repeated transaction ID counts once, in its released state; repeats with different amounts are unresolved.
  - A release together with its linked original is unresolved.
  - `DEFERRED` money is carried in `deferred`, not written.
- **SAFE-T.** v2024 samples carried no claim data, so SAFE-T events come from `safetClaims`: the Returns pipeline or a Seller Central export. Each claim needs `claimId`, `amount`, a `currencyCode` and a `postedDate`. The Returns data has no currency and only a claim creation time; neither is guessed. A claim ID given twice counts once if the amounts agree and is unresolved if not.
- **Known field gap.** v2024 has no seller order ID, so `sellerOrderId` is persisted as `null`. No reader of `transactions.sellerOrderId` was found.
- **Mapping evidence.** Defaults hold only documented facts. Every other choice needs an `evidence` entry or the mapping is refused (`adapterMappingProblems`): each type other than `Shipment`, `breakdowns`, `shipmentItemIdentity` and `adsBreakdowns`.

`profitAnalysisTotals(bulkOps)` replays the writer's upserts: the same filter is one row and the last write wins. It then computes what Profit Analysis and its siblings read from the `transactions` collection:

- **Per order:**
  - refunded (Refund `totalProductCharges`)
  - Amazon fees (`totalAmazonFees` of Order Payment and Refund rows)
  - shipping fees (Easy Ship `totalAmazonFees`)
  - other cost (`itemTDS + mfnPostageFee + tcsIGST`)
  - principal (used by campaign hourly sales)
- **Per order + SKU:** commission, FBA, closing, Easy Ship, technology and Amazon fees as absolute values, and other cost.
- **Not read by Profit Analysis:** non-order rows (ads, adjustments, SAFE-T, non-order service fees). They are counted in `notReadByProfitAnalysis`. Profit Analysis takes claims from the `reimbursements` collection, not from SAFE-T rows.

`compareProfitTotals(a, b)` compares two of these to the cent. `test/unit/financeWriterSource.test.js` runs the real writer on v0 events and on adapted v2024 transactions for the same synthetic window. The rows are equal except `sellerOrderId`, and the totals are equal.

**Practice by-order callers.** `fetchOrderFinancialEvents({ request, endpoint, accessToken, orderId, mapping, safetClaims })` replaces `GET /finances/v0/orders/{orderId}/financialEvents`:

- It calls `listTransactions` with `relatedIdentifierName=ORDER_ID&relatedIdentifierValue=<orderId>` and no dates. Dates are not required with a related identifier.
- It sends no `marketplaceId`, as Amazon advises for US MFN orders.
- It returns `{ FinancialEvents, deferred, unresolved, stats }`.
- It refuses a response that contains another order's transaction.

The practice app is not in this checkout, and no by-order call exists in `ad-be` or `ad-fe`. Its callers were not changed or tested here.

**Cutover gate.** `resolveWriterSource({ setting = FINANCE_WRITER_SOURCE, evidence })` returns `v0` unless both of these hold:

- the setting is exactly `v2024`
- the evidence has a reviewer, a review date, and `US`, `IN` and `SAFE-T` windows, each with `comparisonPassed: true`, `profitAnalysisMatched: true` and `adapterUnresolved: 0`

In every other case it stays on v0 and gives the reason. The writer does not call the gate yet. Wiring it in, and feeding adapted events to `buildBulkOps`, is the reviewed cutover change.

## 6. Reviewer live checks (new)

1. **Range run.** Run the comparison over at least 21 consecutive closed days ending at least 3 days ago. For each day, record:
   - `v2024OnlyDiagnostics`: `byCause`, `ordersByStatusSet` and `byDeferralReason`
   - `orderDifferences`: `byClass` and `byCategory`, and confirm `conserved` is true

   Then record from `range.summary`:
   - `byStatus`
   - `v2024OnlyResolvedAcrossWindows`: `byShiftDays` and `byMaturity`
   - `differences`: `byClass` and `byCategory`
   - `unresolvedAtRangeEdge` and `transactions.conserved`

   Any `unexplained` count, in a day or in the range, blocks the cutover until it is explained or a reviewed policy covers it.
2. **Re-run after maturity.** Re-run one past window after its deferrals matured and record:
   - whether a transaction keeps its ID and posted date when it changes from `DEFERRED` to `DEFERRED_RELEASED`
   - whether a separate `RELEASED` record with `DEFERRED_TRANSACTION_ID` appears, and whether it carries the money again
   - the answer that decides `match-linked-once`
3. **ProductAdsPayment.** Run US windows with advertising charges under the candidate map. Record from `candidateVerification`:
   - counts, signs and the date difference
   - `pairing`: `byInvoiceId`, `v2024WithoutInvoiceId`, `unpaired` with `totalsMatch` and `ambiguousGroups`, and `invoiceIdInOtherFields`

   Also record the script's range line for the candidate. For each transaction without an invoice ID, check in Seller Central (Advertising invoices) whether an invoice exists for that charge, and ask Amazon whether `INVOICE_ID` is guaranteed for `ProductAdsPayment`. The candidate can only be accepted once every event pairs by invoice ID.
4. **Adjustments.** Record `adjustmentClassification` with its `sameAmountV2024` hints for each adjustment type seen.
5. **Item identity and breakdowns.** For the India TCS/TDS window, record the item identifier that matches the shipment `OrderItemId` (`itemIdentity.matchedAs`) and the item breakdown paths (`breakdownInventory`). These are the inputs for the adapter mapping. Then re-run with `--adapter-map` until `adapter.unresolvedByReason` is empty.
6. **Easy Ship fees.** Find the v2024 type and breakdown that carry `MFNPostageFee`, and how return fees can be labelled without `FeeReason`.
7. **SAFE-T.** Obtain the claim currency and reimbursement posting date for the SAFE-T window from a Seller Central export.
8. **By-order.** Make one by-order call for a recent order and one for an order older than 180 days. Confirm the `ORDER_ID` filter is honoured and that no date is needed.
9. **Profit Analysis.** Compare totals for the same windows (v0 rows against adapted rows) before any writer change. For live data this needs the writer's `buildBulkOps` to be reachable from a script. Today it is not exported; exporting it changes no behaviour but touches the writer, so that needs a decision.
