# `createSBCampaigns`: input and response contract (Sponsored Brands Manual Collection)

Applies to `exports.createSBCampaigns` in `api-server/controllers/campaign.controller.js`, with its helper in `api-server/helpers/sbCreationRecovery.helper.js`. In the frontend checkout that was reviewed (`ad-fe/src`), no caller of this endpoint was found. Callers outside it are unverified, so anything that calls this endpoint must be checked against the changes below.

## Input changes

| Field | Before | Now |
|---|---|---|
| `adFormat` | `"productCollection"` posted to `POST /sb/v4/ads/productCollection`, a route Amazon is retiring (January 2027; exact day unverified). | `"manualCollection"` is the new value. `"productCollection"` is still accepted as an alias and now creates a **Manual Collection** ad (`POST /sb/v4/ads/manualCollection`). No request reaches the retired route. |
| `creative.headline` | Sent as the ad headline. | **Not used for Manual Collection.** Send `creative.title` (at most 32 characters, not truncated). A request with `headline` and no `title` is refused with `400`, and the error names `creative.title`. A request with both is accepted, and only `title` is sent. |
| `creative.asins` | Any list. | 3–10 unique ASINs (10 characters, `A–Z0–9`). |
| `creative.brandName` | Any. | 1–30 characters. |
| `creative.name` | Any. | 1–255 characters. It is also used to find the ad again when a request is resumed. |
| `creative.customImage` | Ignored. | Refused (`400`). Manual Collection has no custom image. |
| `landingPageType` | `"store"` or anything else. | `"store"` (needs an http(s) `storePageUrl`), or `"productList"` / `"asins"` / `"asinList"` / omitted (product list). Any other value is refused. |
| `sbKeywordTargeting`, `sbProductTargeting`, `negativeKeywords`, `negativeProducts` | Sent as given. | The same item in a list twice is refused (`400`), because each item is tracked individually. Keywords are identified by text and match type; products by ASIN. Lists longer than 100 are sent in batches of 100, the documented maximum per request. |
| `resume` | — | Optional. Exactly `{ token, retryAmbiguousStep? }`, taken from a failed response. Any other field, such as `completedSteps` or `campaignId`, is refused (`400`). |

Validation runs before any Amazon call, so a refused request creates nothing.

## Steps and their confirmation

The steps run in this order: `campaign` → `adGroup` → `ad` → `targeting` → `negativeKeywords` → `negativeTargets`.

A step starts only after the previous one is confirmed:

- **Campaign, ad group, ad:** confirmed when Amazon's 207 response lists the ID (`campaignId`, `adGroupId`, `adId`), or when a lookup finds the resource.
- **Targeting and negatives:** confirmed per item. An item counts only when Amazon returns its ID with no error. This follows the Sponsored Brands v3 contract (`sponsored-brands/3-0/openapi.yaml`):
  - `/sb/keywords` and `/sb/negativeKeywords` return one `{ keywordId, code, errors }` per request item, in request order.
  - `/sb/targets` and `/sb/negativeTargets` return `createTargetSuccessResults` and `createTargetErrorResults`, matched to the request by `targetRequestIndex`.
  - The step is complete when every item is confirmed.

### Lookups before creating

Before creating, the controller looks for the resource with the SB v4 list operations (`POST /sb/v4/{campaigns,adGroups,ads}/list`, exact name or ID, ENABLED and PAUSED):

- **Campaign:** a campaign with the same name stops the request with `409 conflict`. Nothing is created. The exception is when the previous attempt's campaign create was unclear and exactly one match is found; then that campaign is reused.
- **Ad group or Manual Collection ad:** if exactly one with the same name exists inside the confirmed parent, it is reused. More than one returns `409 conflict`.
- **IDs carried in the token:** each one is checked to still exist in its parent. A missing one returns `409 not_found`.

### When Amazon's answer is unclear

A step is unclear when there is a timeout, no response, a 408, a 5xx, or a 207 success without an ID.

- **Campaign, ad group and ad:** on resume, the controller looks the resource up.
  - If the lookup finds it, it is reused.
  - **If the lookup finds nothing, nothing is sent again.** Amazon's list can lag behind a create, so an empty lookup is not proof that the create failed. The response stays `202 ambiguous`.
  - The step is sent again only when the caller has checked Amazon and resends with `resume.retryAmbiguousStep: true`.
- **Targeting items:** items without a confirmed result are held the same way. Confirmed items are never sent again. Rejected items can be corrected (for example, a bid) and are sent again on the next resume.

## Resume token

`resume.token` is issued by the server. It carries the confirmed IDs, completed steps, the unclear step, and which targeting items Amazon confirmed or left unconfirmed.

- **Signing:** HMAC-SHA256 with a key derived from `SB_RESUME_SECRET`, or from the app's existing `JWT_SECRET` if that is not set.
- **Expiry:** 7 days.
- **Binding:** a token is accepted only for:
  - the same account (`configId` and user);
  - the same `profileId`;
  - the same request identity: campaign name, ad group name, ad format and ad name.
- **Fields that may change between attempts:** bids, ASIN lists, title, targeting lists. This lets a rejected step be corrected without starting over.
- **Refusals:** an altered, expired or mismatched token is refused with `400` before any Amazon call.
- **No secret configured:**
  - failures return `resume: null` with a `nextAction` explaining why;
  - a request that sends `resume` is refused with `503`.

## Responses

Success (`200`):

```json
{ "isSuccess": true, "campaignId": "…", "adGroupId": "…", "adId": "…",
  "completedSteps": ["campaign", "adGroup", "ad", "targeting", "negativeKeywords", "negativeTargets"],
  "reconciled": ["campaign"] }
```

`reconciled` is present only when an existing resource was reused.

Failure after validation:

```json
{ "isSuccess": false, "partial": true, "failedStep": "targeting", "outcome": "rejected",
  "message": "2 of 3 targeting item(s) created, 1 rejected (Bid is below the minimum). Steps completed before this one: campaign, adGroup, ad.",
  "details": { "items": {
    "succeeded": [{ "index": 0, "keywordText": "mug", "matchType": "exact", "id": "7001" }],
    "failed": [{ "index": 1, "keywordText": "cup", "matchType": "phrase", "code": "INVALID_ARGUMENT", "message": "Bid is below the minimum" }],
    "unconfirmed": [], "notSent": [], "alreadyCreated": [] } },
  "confirmed": { "campaignId": "…", "adGroupId": "…", "adId": "…" },
  "completedSteps": ["campaign", "adGroup", "ad"],
  "resume": { "token": "…" },
  "nextAction": "…" }
```

When the outcome is `ambiguous`, `pendingConfirmation` names the step waiting for confirmation. After a conflict, `resume.options` holds one `{ campaignId | adGroupId | adId, token }` per existing resource; send one of those tokens to continue with that resource.

| `outcome` | HTTP | Meaning | What the caller does |
|---|---|---|---|
| `rejected` | 203 | Amazon refused the step or some items (a 4xx other than 408/429, a 207 error entry, or a per-item error). Nothing was created by the refused part. A 429 is also `rejected`, because it was throttled before being processed. | Fix the cause, then resend with `resume`. Only the refused or unsent items are sent again. |
| `ambiguous` | 202 | No confirmed answer, so Amazon may have applied it. | Resend with `resume`. The controller looks the resource up first. If it is still not found, nothing is sent and the response stays `202`. After checking Amazon, resend with `resume.retryAmbiguousStep: true`. |
| `conflict` | 409 | A campaign with this name already exists (`details.existingCampaignIds`), or more than one ad group or ad matches. | Resend with one of `resume.options`, or use another name. |
| `not_found` | 409 | An ID from the previous attempt no longer exists, or is archived. | Resend with the new `resume.token`; it continues with a lookup by name. |
| `lookup_failed` | 502 | The pre-create lookup failed. Nothing was created in this attempt. | Resend with `resume`. |

`confirmed` only ever contains IDs that Amazon returned or that a lookup found.

## Known limits

- **Reconciling unclear targeting items:** the v3 spec also has list operations for keywords and targets (`GET /sb/keywords`, `POST /sb/targets/list`, `GET /sb/negativeKeywords`, `POST /sb/negativeTargets/list`). Using them to reconcile unclear items is not implemented, so those items wait for the caller's confirmation.
- **Keyword response shape:** the v3 spec's 207 schema for `POST /sb/keywords` names a single `SBKeywordResponse`, while its description says the response is an array in request order. The parser accepts an array, or a single object for a one-item request. Any other shape leaves the items unconfirmed, never succeeded. Confirm the real shape on a test account.
- **ID types:** campaign and ad group IDs are sent to the v3 operations as strings, as before. The spec types them as int64.
- **Store Spotlight and video ads:** these keep their existing request bodies. They cannot be looked up by name, so after an unclear outcome they are held until the caller confirms.
