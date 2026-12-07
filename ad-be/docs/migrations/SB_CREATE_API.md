# `createSBCampaigns`: input and response contract (Sponsored Brands)

Applies to `exports.createSBCampaigns` in `api-server/controllers/campaign.controller.js`. The logic lives in:

| File | Role |
|---|---|
| `api-server/helpers/sbCreateRequest.helper.js` | Validates and normalizes the whole request before any Amazon call. |
| `api-server/helpers/sbCreateWorkflow.helper.js` | Runs the steps against the operation record. |
| `api-server/helpers/sbCreateOperation.store.js` + `api-server/models/sbCreateOperation.model.js` | The server-side operation record (MongoDB collection `sbcreateoperations`). |
| `api-server/helpers/sbCreationRecovery.helper.js` | v4/v3 response parsing, error classification, targeting item requests. |
| `api-server/helpers/sbManualCollection.helper.js` | Manual Collection creative rules and request body. |
| `api-server/helpers/amazonId.helper.js` | Amazon entity IDs as exact text, and JSON parsing that keeps int64 IDs exact. |
| `api-server/helpers/sbCreateBodies.helper.js` | The exact campaign, ad group and ad bodies the controller sends, and the comparison recovery uses against them. |

In the frontend checkout that was reviewed (`ad-fe/src`), no caller of this endpoint was found. Callers outside it are unverified, so anything that calls this endpoint must be checked against the changes below.

**Changed in round 5:** the signed `resume.token` from round 4 is gone. Progress is kept only on the server, in one operation record per request. A caller retries by **sending the same request again**. The only accepted `resume` field is `confirmPendingWrite`; any other (`token`, `retryAmbiguousStep`, `completedSteps`, `campaignId`, …) is refused with `400`. `SB_RESUME_SECRET` is no longer used.

## Input

Validation runs before the operation record is created and before any Amazon call. A refused request (`400`, `errors: [{ field, message }]`) writes nothing anywhere.

| Field | Rule |
|---|---|
| `profileId` | Required (missing → `203`, as before). |
| `campaignName` | 1–128 characters. Together with the account (`configId`) and `profileId` it is the **operation identity**: every request with the same three values is the same operation. |
| `dailyBudget` | A number > 0 (number or numeric string). |
| `startDate`, `endDate` | `YYYYMMDD` or `YYYY-MM-DD`, a real calendar date. Sent to Amazon as `YYYY-MM-DD` (the v4 pattern). `endDate` needs `startDate` and must not be before it. |
| `siteType` | `AMAZON_BUSINESS` → `siteRestrictions: ["AMAZON_BUSINESS"]` (the only value the v4 spec allows). `""`, `AMAZON`, `AMAZON_HAUL` → no `siteRestrictions`. Anything else is refused. Before, `["AMAZON"]` was sent, which the spec does not allow. |
| `placements.topOfSearch`, `placements.restOfSearch` | Percent bid adjustments, −99 to 900 → `bidding.bidAdjustmentsByPlacement` (`TOP_OF_SEARCH`, `OTHER`). **At least one is required** (`0` means no adjustment): the campaign is sent with manual placement bidding (`bidOptimization: false`, as before the migration), and Amazon refuses that without a placement adjustment, although the v4 schema allows an empty list. A request without one is refused with `400` before any Amazon call. (Live finding: the first live attempt without adjustments was refused by Amazon and created nothing.) |
| `adGroupName` | Optional, 1–255 characters; defaults to the campaign name. |
| `adFormat` | `manualCollection`, `productCollection` (alias: creates a **Manual Collection** ad; the retired `/ads/productCollection` route is never called), `storeSpotlight`, `video`. **Anything else is refused**, including non-strings and names an object inherits (`constructor`, `__proto__`, `toString`): only a string that is an own key of the allowlist counts. Match types are checked the same way. |
| `creative` (Manual Collection) | `name` 1–255; `brandName` 1–30; 3–10 unique ASINs; `title` ≤ 32 (a `headline` without `title` is refused); no `customImage`. `landingPageType` `store` (needs an http(s) `storePageUrl`) or product list. |
| `creative` (Store Spotlight) | `name`; `brandName` 1–30; `headline` 1–50; exactly 3 unique ASINs (the 3 subpages); `storePageUrl` http(s); `landingPageType` `store` or product list. |
| `creative` (Video) | `name`; exactly one `videoAssetId` (or `videoAssetIds` with one entry); at most 1 ASIN; optional `headline`. |
| `sbTargetType` | `keyword` or `product`. |
| `sbKeywordTargeting` | Array of `{ keyword, matchType: broad/exact/phrase (any case), bid > 0 }`. |
| `sbProductTargeting` | Array of `{ asin, bid > 0 }`. |
| `negativeKeywords` | Array of `{ keyword, matchType: NEGATIVE_EXACT/NEGATIVE_PHRASE (or negativeExact/negativePhrase) }`. |
| `negativeProducts` | Array of `{ product: { asin } }`. |
| `resume` | Optional. Only `{ confirmPendingWrite: "<pending.pendingWriteId>" }`. |

A list that is not an array, an item with a missing or invalid field, and the same item twice (keyword text + match type, or ASIN) are all refused. Lists longer than 100 are sent in batches of 100.

## Requests sent to Amazon (aligned with the v4 spec)

| Step | Operation | Notes |
|---|---|---|
| campaign | `POST /sb/v4/campaigns`, `Content-Type`/`Accept: application/vnd.sbcampaignresource.v4+json` | Before: `application/json`. |
| adGroup | `POST /sb/v4/adGroups`, `application/vnd.sbadgroupresource.v4+json` | No `defaultBid` (not in the v4 ad group). |
| ad | `POST /sb/v4/ads/{manualCollection,storeSpotlight,video}` | Store Spotlight: `creative.subpages` from the 3 ASINs, `landingPage` `STORE` url or `PRODUCT_LIST` asins, no `campaignId` in the ad item. Video: `name`, `creative.videoAssetIds` (array of one), optional `asins`. |
| targeting / negatives | v3 `/sb/keywords`, `/sb/targets`, `/sb/negativeKeywords`, `/sb/negativeTargets` | Unchanged shapes. |

Before each create the controller looks the resource up with `POST /sb/v4/{campaigns,adGroups,ads}/list`.

## The operation record

One document per operation identity (unique `opKey` = SHA-256 of account, profile and trimmed campaign name). It holds:

- `status`: `running`, `pending`, `failed` or `completed`;
- `claim`: `{ owner, until }`, the execution claim, with a 2-minute lease renewed on every save;
- `version`: incremented on every change;
- `ids`: confirmed `campaignId`, `adGroupId`, `adId`;
- `completedSteps`, and `inputs`: the hash of the inputs that completed each entity step;
- `items`: per targeting item `{ step, identity, input hash, status: done|failed, id | message }`;
- `pendingWrite`: the write that was sent and not yet answered, `{ id, step, input | items[], at }`;
- `lastResult`: the response of the last attempt.

Records expire 90 days after creation (TTL index).

### Rules

- **One executor.** A request claims the record atomically (`findOneAndUpdate` on "no claim or expired lease", or the unique-key insert for a new operation). Every save is fenced on the claim owner, so an instance whose lease was taken over cannot record anything or continue. A request that does not get the claim returns `202 in_progress`, or the stored result if the operation has completed.
- **Completed operations replay.** The same request after completion returns `200` with the stored IDs and `replayed: true`, and sends nothing.
- **Atomic transitions.** Each recovery transition is one save:
  - adopting a pending write saves the adopted ID, the completed step with its input hash, and the cleared pending write together;
  - a confirmed retry is not cleared on its own: the new attempt's pending write replaces the old one in the save that precedes sending it (for targeting, the confirmed items go first, so they are all in that batch);
  - a definite answer saves the ID or item results and the cleared pending write together.

  So a restart at any point finds either the pending write (and reconciles it, or needs a new confirmation) or the completed step. A record that has a confirmed ID but not the completed step (from before this change) is verified by ID and completed, never created again.
- **Write-ahead.** `pendingWrite` is saved before every Amazon write. If that save fails, nothing is sent (`503 store_unavailable`). It is cleared only on a definite answer: a confirmed ID, or a definite rejection. A timeout, no response, a 408 or 5xx, a 207 without an ID, a failed lookup, an empty lookup and a process restart all leave it in place.
- **Reconciling a pending entity write.** On the next attempt the resource is looked up by name inside the confirmed parent:
  - exactly one result with **positive evidence** that it is this attempt → adopted (`reconciled` in the response). One validator (`adoption` in the workflow) decides every adoption, after an unconfirmed write and before a fresh create alike. It needs:
    - a valid Amazon ID (`campaignId`, `adGroupId`, `adId`: digits);
    - every field of the body the controller sends (built by `sbCreateBodies.helper.js`, so the comparison cannot drift from the request), present and equal, except `state`: for a campaign that includes budget, dates, `bidding` and its placement adjustments, site restrictions, brand entity and portfolio; for an ad group its name and campaign; for an ad its name, ad group, every creative field sent (brand name, **brand logo asset and crop when sent**, ASINs, title, headline, subpages, video asset) and the landing page;
    - for an ad, also the confirmed campaign and `creative.type` (`MANUAL_COLLECTION`, `STORE_SPOTLIGHT` or `VIDEO`).

    IDs (`campaignId`, `adGroupId`, `adId`, `portfolioId`) are compared as exact text (see [IDs](#ids)): a returned ID that is not a valid ID is missing evidence, a valid other ID differs. Other numbers compare numerically only while both are exact, otherwise as text. Lists of values are compared as sets, lists of objects (subpages) element by element in any order, numbers numerically. Placement adjustments are matched by placement: every placement sent must come back once with the same percentage; Amazon also returns the placements the request did not send (live: `DETAIL_PAGE` and `HOME` at `0`), and those are accepted only at `0`. A sent placement missing or changed, a placement listed twice, an entry without a placement or a number, or an unsent placement with a nonzero value is a conflict. Fields Amazon adds, or returns for something the request did not send, are not evidence either way.
  - one result that lacks the ID or a field needed to tell → still `202 pending` with `details.missingEvidence`, nothing sent;
  - one result where a field differs (another logo, a Video ad with the same name and ASINs as a pending Manual Collection ad), or several results → `409 conflict` with `details.differs`, still pending;
  - lookup fails → still `202 pending`, nothing sent;
  - results that do not single out a match → `409 conflict` with `details.candidates`, still pending;
  - empty → still `202 pending`, nothing sent. Amazon's list can lag behind a create, so an empty result is not proof.
  - The write is sent again only when the request carries `resume.confirmPendingWrite` equal to the current `pending.pendingWriteId`. An old ID (from an earlier pending write, or after the operation moved on) has no effect.
- **Pending targeting items** are held the same way; only the confirmed `pendingWriteId` releases them. Confirmed items are never sent again. Rejected items are sent again on the next attempt.
- **Completed work is bound to its inputs.** On every attempt, before anything is sent:
  - a completed campaign, ad group or ad whose inputs changed → `409 inputs_changed`;
  - a confirmed targeting item that is changed (for example its bid) or removed → `409 inputs_changed`;
  - a new item for a step that already completed → `409 inputs_changed`;
  - a pending (unconfirmed) item that is changed → `409 inputs_changed`, because it may exist;
  - a **rejected** item may be corrected or replaced, and a step that has not completed may get new items.
- **Before the first create of a fresh operation:** a campaign with the same name in Amazon stops it with `409 conflict` (nothing created). An ad group or ad with the same name inside the confirmed parent goes through the same validator: adopted on a full match, `202` with `missingEvidence` when the lookup lacks the ID or a field (nothing created, nothing pending), `409` otherwise.
- **IDs from a create** are used only when they are valid Amazon IDs; a 207 success with another value (for example `"undefined"`) is pending and looked up.
- **Steps completed earlier** are checked to still exist in their confirmed parent; if not, `409 not_found` (never recreated).

## IDs

Every Amazon entity ID the endpoint reads (created, listed, per item) must be a **positive decimal string without leading zeros** (up to 30 digits), or a JavaScript number that is a **safe positive integer**; it is then kept as that exact text. Anything else is not an ID: `0` and `"0"`, `"0123"`, negatives, decimals, and numbers beyond 2^53-1, which have already lost digits when parsed (`9007199254740993` parses as `9007199254740992`).

- **Responses** of every SB create and lookup call are parsed with `parseJsonExact`: an integer literal beyond 2^53-1 keeps its exact digits (as text). This needs JSON source-text access (Node 22+); without it, such a value stays an unsafe number and is refused as an ID instead of being rounded.
- **Create results** without a valid ID are pending (looked up before anything is sent again); **per-item results** without a valid ID are unconfirmed.
- **Lookups:** a candidate without a valid own ID, or with an invalid parent ID, is missing evidence (`202`); a valid different parent ID is a conflict (`409`). IDs are never converted to numbers for comparison.

## Responses

Success (`200`):

```json
{ "isSuccess": true, "message": "SB Campaign created successfully.", "operationId": "…",
  "campaignId": "…", "adGroupId": "…", "adId": "…",
  "completedSteps": ["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"],
  "reconciled": ["campaign"] }
```

`reconciled` is present only when a pending write was adopted. A replay adds `"replayed": true`.

Failure after validation:

```json
{ "isSuccess": false, "operationId": "…", "failedStep": "targeting", "outcome": "rejected",
  "message": "…",
  "details": { "items": {
    "succeeded": [{ "index": 0, "keywordText": "mug", "matchType": "exact", "id": "7001" }],
    "failed": [{ "index": 1, "keywordText": "cup", "matchType": "phrase", "code": "INVALID_ARGUMENT", "message": "Bid is below the minimum" }],
    "unconfirmed": [], "notSent": [], "alreadyCreated": [] } },
  "confirmed": { "campaignId": "…", "adGroupId": "…", "adId": "…" },
  "completedSteps": ["campaign", "adGroup", "ad"],
  "nextAction": "…" }
```

When a write is pending the body also has `pending: { step, pendingWriteId, items? }`. When the lookup found a resource but could not prove it is this attempt, `details` has `candidates` and `missingEvidence` (the fields the lookup did not return).

| `outcome` | HTTP | Meaning | What the caller does |
|---|---|---|---|
| `rejected` | 203 | Amazon refused the step or some items (a 4xx other than 408, a 207 error entry, a per-item error). A 429 is `rejected` too: it was throttled before being processed. | Fix the cause, send the same request again. Only the failed step or failed items are sent. |
| `pending` | 202 | A write has no confirmed answer, so Amazon may have applied it. | Send the same request again later; the controller looks first. Only after checking Amazon yourself and finding nothing, send it with `resume.confirmPendingWrite`. |
| `in_progress` | 202 | Another attempt of the same operation holds the claim. | Send the same request again shortly. |
| `conflict` | 409 | A same-name campaign exists for a fresh operation, or a lookup returned resources that do not single out a match. `details.candidates` lists them. | Resolve it in Amazon or use another campaign name. |
| `inputs_changed` | 409 | The request changes completed work (`details.changes`). | Send the original values, or use a new campaign name. |
| `not_found` | 409 | A resource this operation created is gone or archived. | Use a new campaign name. |
| `lookup_failed` | 502 | The lookup before a create (or of a completed step) failed. Nothing was sent. | Send the same request again. |
| `store_unavailable` | 503 | The operation record could not be read or written. Nothing more was sent. | Send the same request again. |

`confirmed` only ever contains IDs that Amazon returned or that a lookup matched.

## Deployment requirement

The collection `sbcreateoperations` needs two indexes, defined once in `api-server/helpers/sbCreateOperation.indexes.js` (a test checks them against the model):

| Index | Options | Why |
|---|---|---|
| `{ opKey: 1 }` | `unique: true`, not partial or sparse | The duplicate guard: of two first requests for the same create, only one can insert the record and write to Amazon. |
| `{ createdAt: 1 }` | `expireAfterSeconds: 7776000` (90 days) | Records expire; a later request with the same name starts fresh and stops on the existing campaign name. |

**How the app gets them.** `autoIndex` is off for the app connection. On the first create request in each process, the store calls `createIndexes()`. If that fails (for example because the app user may not create indexes), it reads the indexes back with `listIndexes` and continues only if both exist with exactly these options. Otherwise the request gets `503 store_unavailable`, and nothing is claimed or sent to Amazon. So the endpoint is safe without the indexes, but unusable.

**Operator procedure, once per environment, before the release:**

1. Check (read-only; needs `listIndexes` on the app database):

   ```bash
   SB_OPERATIONS_MONGO_URI='<app database URI>' node scripts/sb-create-operations-indexes.js
   ```

   The script prints a JSON report with `present`, `missing` and `conflicting`, and never prints the URI. Exit code `0` means both indexes are in place. `1` means something is missing or conflicting. `2` means the check could not run (no URI, malformed URI, cannot connect). A collection that does not exist yet is reported as both indexes missing.
2. If it reports `missing`, either leave it to the app (when the app user has `createIndex` on the collection) or create them with a user that has `createIndex`:

   ```bash
   SB_OPERATIONS_MONGO_URI='<app database URI, user with createIndex>' node scripts/sb-create-operations-indexes.js --apply
   ```

   `--apply` creates only the missing indexes, with the options above, and reports `created` and `errors`. The equivalent shell commands are `db.sbcreateoperations.createIndex({ opKey: 1 }, { unique: true })` and `db.sbcreateoperations.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7776000 })`.
3. If it reports `conflicting` (an index on `opKey` that is not unique, or is partial or sparse; or an index on `createdAt` with another TTL or none), the script creates nothing and drops nothing. The operator decides: drop the conflicting index and rerun with `--apply`. Do not release with a conflict: the store refuses to claim, and every create returns 503.
4. If `--apply` fails on the `opKey` index with `E11000`, records with the same `opKey` already exist. That can happen only if the endpoint ran without the index. Resolve the duplicates first (each one is a separate create attempt, so check them against Amazon), then rerun.
5. Rerun step 1 and keep the exit code `0` report with the release evidence.

Tests: `test/unit/sbCreateOperationIndexes.test.js` (in-memory collection doubles; no MongoDB).

## Known limits

- **Reconciling unclear targeting items:** the v3 spec has list operations for keywords and targets. Using them to reconcile unconfirmed items is not implemented, so those items wait for the caller's `confirmPendingWrite`.
- **Keyword response shape:** the v3 spec's 207 schema for `POST /sb/keywords` names a single `SBKeywordResponse`, while its description says the response is an array in request order. The parser accepts an array, or a single object for a one-item request. Any other shape leaves the items unconfirmed. Confirm the real shape on a test account.
- **ID types:** campaign and ad group IDs are sent to the v3 operations as strings, as before. The spec types them as int64.
- **Lease length:** 2 minutes, renewed on every save. A single Amazon call that takes longer than that lets another attempt take over; the stalled one is then fenced out and cannot record or continue, and the new one reconciles its pending write.
- **Evidence depends on the list response:** the v4 `Ad` schema returns `creative.type`, the creative fields (`brandLogoAssetID`, `brandLogoCrop`, subpages and so on) and an ad-level `landingPage`; the v4 `Campaign` returns `bidding`, with every placement (the ones not sent at `0`). Amazon must echo the values as sent (for example the subpage URL); a normalized value counts as a difference. If Amazon leaves any of them out for a format, an unconfirmed ad of that format stays pending until someone resolves it; it is never adopted on name alone.
- **Not verified against a live account:** everything here is tested against fakes built from the v4/v3 specs. Response shapes for Store Spotlight and Video 207s, list-filter behaviour, and list lag need checking on a test account.
