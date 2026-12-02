# AMS V2

New Amazon Marketing Stream V2 pipeline. It runs alongside V1 and writes only to its own `amsv2*` collections; V1 collections are never changed by it.

Status: settings, preflight, storage models, index migration, the fact writer, report generations and the source switch exist. The SQS reader, file decoder, projector and subscription management come in later phases. Nothing here runs on its own yet. Step-by-step commands: `scripts/AMS_V2_RUNBOOK.md`.

## Settings

`config.cjs` reads the `AMS_V2_*` variables and refuses to start a V2 service when a listed realm is incomplete or inconsistent (wrong region for the realm, queue URL and ARN naming different queues, a V1 queue used by mistake, ...). While `AMS_V2_ENABLED=false`, incomplete realms do not block anything.

| Variable | Meaning |
|---|---|
| `AMS_V2_ENABLED` | Master switch for V2 services |
| `AMS_V2_MODE` | `shadow` (V2 data is collected and compared only) or `live` |
| `AMS_V2_REALMS` | Realms the V2 reader handles: any of `NA,EU,FE` |
| `AMS_V2_CONCURRENCY` | Files processed at once (1–32) |
| `AMS_V2_VISIBILITY_SECONDS` | Must equal the stack's queue visibility timeout |
| `AMS_V2_AUTOMATION_ENABLED` | May V2 data drive bid/budget changes (must be `false` in shadow) |
| `AMS_V2_CUSTOMER_ALERTS_ENABLED` | May V2 data trigger customer alerts (must be `false` in shadow) |
| `AMS_V2_<REALM>_REGION`, `_BUCKET_ARN`, `_QUEUE_URL`, `_QUEUE_ARN`, `_DLQ_URL` | From that realm's CloudFormation outputs |
| `AMS_V2_AWS_ACCESS_KEY_ID`, `AMS_V2_AWS_SECRET_ACCESS_KEY` | Optional; without them the server's own AWS identity is used |

The Ads API host per realm comes from the existing `ROOT_LINK`, `EU_ROOT_LINK` and `FE_ROOT_LINK`.

## Scripts

Run from the backend root folder:

```bash
node scripts/ams-v2-preflight.js                    # read-only AWS checks for every realm
node scripts/ams-v2-preflight.js --read-sample      # also read one delivered file (S3 + KMS decrypt)
node scripts/ams-v2-preflight.js --check-v1-denied  # confirm the V2 keys cannot reach V1 queues
node scripts/ams-v2-migrate.js                      # dry run: which V2 indexes exist or are missing
node scripts/ams-v2-migrate.js --apply              # create missing V2 indexes, then verify
node --test test/unit/amsV2Config.test.js test/unit/amsV2Storage.test.js test/unit/amsV2FactStore.test.js test/unit/amsV2Generations.test.js test/unit/amsV2SourceOwnership.test.js   # V2 unit tests
```

The preflight never receives, deletes or writes messages or files. The migration only creates missing V2 indexes; it never drops anything and stops if an index exists with a different definition.

## Stores

| Collection | Holds |
|---|---|
| `amsv2accountmappings` | Global Account → permitted config/profile, the owning authorization, and the per-advertiser V2 switch (`v2Allowed`) |
| `amsv2subscriptions` | V2 subscriptions: remote id and status, local state, owner, destination |
| `amsv2notifications` | Each SQS notification as received (raw text), for replay |
| `amsv2filetasks` | Durable inbox: one task per delivered S3 object version |
| `amsv2facts` | Newest version of every Amazon record (or its deletion tombstone), per profile |
| `amsv2factconflicts` | Same-version records with different content, kept for investigation |
| `amsv2generations` | One rebuild of a profile's report rows for one date |
| `amsv2reportrows` | Hourly and daily report rows, tied to a generation |
| `amsv2publications` | Which generation readers use, per profile and date |
| `amsv2sourceownerships` | Which source (V1 or V2) owns each time interval, per profile and ad product |
| `amsv2managementobservations` | Polled budget and campaign/ad group/target state |

Identities and numbers (`keys.cjs`):

- **Fact identity** = hash of dataset + Global Account + all dimension columns, nulls included (`factKey`). It is stored per AdvertiseIQ configuration and profile: the unique key is (configId, profileId, factKey), so two customers connected to the same advertiser never share or overwrite records.
- **Versions** (64-bit) are kept as exact text and compared as 20-digit zero-padded strings.
- **Money and metrics** are Decimal128 built from text, never from JavaScript floats.

## Recovery without transactions (standalone MongoDB)

Every step is one of: a write that is safe to repeat, or a single-document switch. A crash anywhere leaves either the old state or a state the next attempt finishes.

1. **Capture.** Save the notification (unique on queue + SQS message id), then one file task per object (unique on bucket/key/version), then delete the SQS message. A crash before the delete means SQS redelivers and both saves are no-ops.
2. **Process a file** (`factStore.cjs`). Lease the task (`leaseOwner`, `leaseUntil`, renewed while working). For each row and each profile it maps to, one conditional update per fact, filtered on (configId, profileId, factKey): apply only if the incoming version is newer than the stored one (`versionKey` comparison in the filter), or insert if absent (a duplicate-key error on a concurrent insert is retried as an update). Replaying a file changes nothing. Mark the task `DONE` last; a dead worker's lease expires and the file is simply processed again.
3. **Build a generation** (`generations.cjs`). Create a `BUILDING` generation with a lease, write its report rows, then mark it `COMPLETE`. Readers never see it until step 4. A builder that dies leaves an unpublished generation that is abandoned.
4. **Publish.** One update of the publication pointer, guarded by `fence`. A slower or stale publisher matches nothing. The previous generation stays until it is marked superseded and expires.
5. **Choose the source** (`sourceOwnership.cjs`). Readers ask source ownership which source owns each hour; no document means V1. Changes are compare-and-set on `revision`, and intervals never overlap, so V1 and V2 copies are never added together.
