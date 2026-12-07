# Marketing Stream V1 → V2 (tracked task)

**Owner:** jemish (proposed — confirm before work starts) · **Deadline:** June 30, 2027 (Amazon retires Marketing Stream v1 and the `/streams/subscriptions` endpoints) · **Status:** Deferred from the Amazon API migration task. No changes are being made under that task.

Plan references: ADS-03, ADS-04 and ADS-12 in [AMAZON_API_MIGRATION_PLAN.md](AMAZON_API_MIGRATION_PLAN.md). Runbook: `scripts/AMS_V2_RUNBOOK.md`.

## Scope

| Item | What | Current state |
|---|---|---|
| ADS-03 Performance | Hourly traffic and conversion for SP, SB and SD from Stream v2 (`ads-performance-v1`, S3/Parquet/SQS). | Pipeline built in `ams-v2/` with manual switch and rollback (`scripts/ams-v2-switch.js`). Not rolled out. |
| ADS-04 Budget and change history | Replacement for V1 `budget-usage` and campaign/ad-group/target change events. | Budget and campaign status: Ads API polling (`ams-v2/management.cjs`). Change records: Amazon History API (`api-server/services/amazonHistory.service.js`, `AMS_V2_CHANGE_HISTORY_ENABLED`, off by default). Full event coverage and latency unverified. |
| ADS-12 Subscription endpoints | V1 subscribe/archive (`POST`/`PUT /streams/subscriptions`) in `api-server/services/amazonAms.service.js`. | Not migrated. The V2 side already uses `adsApi/v1` stream subscription routes. |

## Gates before production cutover

1. Fresh comparison with `scripts/ams-v2-compare.js` per profile and ad product, excluding hours before the V2 subscription started.
2. A real switch and rollback on live for at least one profile per realm (NA, EU, FE).
3. History API: verify SB and SD coverage, ad-level changes, event latency against V1, and that automation rules, alerts and the change history UI behave the same.
4. Record that budget usage becomes polling snapshots (usage between polls is not observed); get explicit approval or treat it as a blocker.
5. Fix before enabling automatic activation (`AMS_V2_AUTO_ACTIVATE_ENABLED`): activation requires V2 rows for every hour with V1 data, including the hour in progress, so a profile can wait in "waiting for data" indefinitely with no message.
6. Archive V1 performance feeds only after 14 days of V2 ownership; do not use same-day retirement.
7. Move V1 subscription archive to `POST /adsApi/v1/delete/streamSubscriptions`, or finish archiving all V1 feeds, before June 30, 2027.

If a gate is still unmet before the deadline, use a tested, explicitly approved fallback. If none exists, escalate the affected workflow before June 30, 2027.

## Milestones

| Milestone | Target |
|---|---|
| Owner confirmed, gates 1–3 scheduled | to be set by owner |
| First profile per realm switched and rolled back on live | to be set by owner |
| All profiles on V2 performance; V1 performance feeds archived | before May 31, 2027 (leaves margin for the 14-day window) |
| Budget/change history decision recorded; V1 management feeds archived | before June 30, 2027 |
