# `createSBCampaigns`: input and response contract (Sponsored Brands Manual Collection)

Applies to `exports.createSBCampaigns` in `api-server/controllers/campaign.controller.js`. In the frontend checkout that was reviewed (`ad-fe/src`), no caller of this endpoint was found. Callers outside it are unverified, so anything that calls this endpoint must be checked against the changes below.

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
| `resume` | — | Optional. Send it back unchanged from a failed response to continue that attempt (see below). |

Validation runs before any Amazon call, so a refused request creates nothing.

## Steps and their confirmation

The steps run in this order: `campaign` → `adGroup` → `ad` → `targeting` → `negativeKeywords` → `negativeTargets`.

A step starts only after the previous one is confirmed:

- **campaign, ad group, ad:** confirmed when Amazon's 207 lists the ID (`campaignId`, `adGroupId`, `adId`).
- **targeting and negatives:** confirmed when the existing step function reports success.

Before creating, the controller looks for the resource with the SB v4 list operations (`POST /sb/v4/{campaigns,adGroups,ads}/list`, exact-name or ID filter, ENABLED and PAUSED):

- **Campaign:** if one with the same name exists and the request is not resuming an unclear campaign create, the request stops with `409 conflict`. Nothing is created. This prevents a resubmitted request from making a second campaign.
- **Ad group or Manual Collection ad:** if exactly one with the same name exists inside the confirmed parent, it is reused. More than one returns `409 conflict`.
- **IDs sent in `resume`:** each one is checked to still exist in its parent. A missing one returns `409 not_found`.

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
{ "isSuccess": false, "partial": true, "failedStep": "ad", "outcome": "rejected",
  "message": "Amazon's reason…", "errors": [ … ],
  "confirmed": { "campaignId": "…", "adGroupId": "…" },
  "completedSteps": ["campaign", "adGroup"],
  "resume": { "campaignId": "…", "adGroupId": "…", "completedSteps": ["campaign", "adGroup"] },
  "nextAction": "…" }
```

| `outcome` | HTTP | Meaning | What the caller does |
|---|---|---|---|
| `rejected` | 203 | Amazon refused the step (a 4xx other than 408/429, or a 207 error entry). Nothing was created by that step. A 429 is also `rejected`, because it was throttled before being processed. | Fix the cause, then resend the same body with `resume`. |
| `ambiguous` | 202 | No confirmed answer: timeout, no response, 408, 5xx, or a 207 success without an ID. Amazon may have applied it. `resume.ambiguousStep` names the step. | Resend with `resume`. For campaign, ad group and Manual Collection ad, the controller looks the resource up first and reuses it if found. For `targeting`, `negativeKeywords` and `negativeTargets` (no verified list contract), the step is **not** resent until the caller checks Amazon and sets `resume.retryAmbiguousStep: true`. |
| `conflict` | 409 | A campaign with this name already exists (`details.existingCampaignIds`), or more than one ad group or ad matches. | Resend with `resume.campaignId` (or `adGroupId` / `adId`) to continue that resource, or use another name. |
| `not_found` | 409 | An ID in `resume` no longer exists, or is archived. | Remove it from `resume`, or start again. |
| `lookup_failed` | 502 | The pre-create lookup failed. Nothing was created in this attempt. | Resend with `resume`. |

`confirmed` only ever contains IDs that Amazon returned or that a lookup found.

## Known limits

- **Targeting and negatives:** these use the v3 SB operations (`/sb/keywords`, `/sb/targets`, `/sb/negativeKeywords`, `/sb/negativeTargets`). Their per-item error handling is unchanged.
  - `AddSBTargeting` reads errors from `response.data.keywords`, but v3 `/sb/keywords` returns an array, so a per-keyword error in a 207 may not be detected.
  - This existed before this change. It needs the v3 contract and a live check.
- **Store Spotlight and video ads:** these keep their existing request bodies. They cannot be looked up by name, so after an unclear outcome they are held like targeting.
