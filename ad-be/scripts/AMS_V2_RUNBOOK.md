# AMS V2 migration: runbook

Every step and command to run AMS V2, from a fresh start: first **locally in shadow mode**, then **locally in live mode** (switch one test profile to V2 and back), then **on the live server** (shadow first, then switching profiles one at a time, then retiring V1).

- Run every command from the **backend root folder** (the folder with `package.json`, `ams-v2` and `scripts`). The scripts read `.env` from the current folder.
- **Shadow mode** means V2 collects Amazon's V2 data into its own `amsv2*` collections and is compared with V1. Reports, dashboards, automatic bid/budget actions and customer alerts all keep using V1. Nothing V2 does is visible to customers.
- **Live mode** (`AMS_V2_MODE=live`) changes nothing by itself. Only a profile you switch with `scripts/ams-v2-switch.js` reads V2: from a whole UTC hour on, its report rows come from V2 (V1's rows for those hours are kept aside and come back on rollback). Every other profile stays on V1.
- Scripts that change something are **dry runs unless you add `--apply`**.
- Never run the V1 SQS worker (`ams-worker/index.js`) on your local machine: it would take messages from the live V1 queues.

## Bulk production cutover and new-profile activation

Deploy the V1 fixes, install the usual production dependencies, and run the AWS preflight before starting the V2 service. Run the index migration again for the new activation records:

```bash
node scripts/ams-v2-preflight.js --check-v1-denied --read-sample
node scripts/ams-v2-migrate.js
node scripts/ams-v2-migrate.js --apply
```

In your production backend, use `AMS_V2_ENABLED=true` and `AMS_V2_MODE=live`. The V2 worker can run with `--no-management` while V1 owns Budget Usage and Campaign, Ad Group, and Target Change History.

### Existing profiles

Run one preview for all active profiles. First verify traffic and conversions for the V2 profiles in scope. The command checks published coverage and report compatibility. The boundary must be a whole UTC hour. Review any blocked profiles and the scope of the rollout, then repeat with `--apply`.

```bash
node scripts/ams-v2-bulk-rollout.js --from <UTC_HOUR>
node scripts/ams-v2-bulk-rollout.js --from <UTC_HOUR> --apply
```

To also connect active profiles with a live V1 Traffic or Conversion subscription, enable `AMS_V2_AUTO_ACTIVATE_ENABLED=true` in the backend and V2 worker environments. Ensure the worker has loaded that setting. Then run:

```bash
node scripts/ams-v2-bulk-rollout.js --from <UTC_HOUR> --connect-missing
node scripts/ams-v2-bulk-rollout.js --from <UTC_HOUR> --connect-missing --apply
```

The preview reads local records only. On apply, the command verifies missing account mappings through Amazon Ads and creates or adopts the performance subscription. Ready profiles switch at the supplied boundary. Profiles marked `activation-queued` keep V1 while the worker waits for usable data, then switch at a verified recent hour. Unknown subscription outcomes require reconciliation, and manually cancelled activations require review. The command keeps V1 capture unless you separately request retirement. A deferred activation itself never archives V1 subscriptions.

Repeat the command with the same boundary to resume or process profiles that become ready later. Exit code 2 means some profiles or subscriptions need attention. Read the individual results because eligible profiles may already have switched. The default keeps the V1 performance subscriptions active during the rollback window. If you explicitly choose to stop V1 performance capture on cutover day, preview and then apply with `--retire-v1-performance-now`. The command archives only the V1 traffic and conversion subscriptions that pass checks for their own ad product. Budget Usage and all three Change History feeds stay on V1. If you later roll back, hours after performance capture stopped may require independent recovery.

### New profiles

Set `AMS_V2_AUTO_ACTIVATE_ENABLED=true` in the API and AMS V2 worker environments, then restart those services. This option is off by default. In **Manage Subscriptions**, save **Budget Usage**, **Campaigns**, **Ad Groups**, and **Targets** on V1. Click **Connect V2**. The API records an activation request and the worker applies the performance switch when usable hourly data passes its coverage checks. The modal shows waiting, switching, or a reason to investigate. Previously connected profiles retain their current report source until an explicit activation or the bulk rollout processes them.

Keep `AMS_V2_AUTOMATION_ENABLED=false` and `AMS_V2_CUSTOMER_ALERTS_ENABLED=false` until their workflows are verified. Set each to `true` independently after its production validation, and restart the services that run it. These flags are separate from ingestion and report source ownership.

## 0. Order of work

| Step | Who | Where | Section |
|---|---|---|---|
| Create the 3 AWS destinations (NA, EU, FE) and the V2 IAM user | AWS operator | AWS console | B |
| Local setup: code, MongoDB, Redis, `.env`, tests | Developer | Local machine | A |
| AWS check (preflight) | Developer | Local machine | B |
| Create V2 collections and indexes | Developer | Local database | C |
| Map the test advertiser, allow it into V2 | Developer | Local database | D |
| Create the V2 subscription | Developer | Amazon (via script) | E |
| First files: inspect and confirm the column mapping | Developer | Local machine | F |
| Run the V2 worker in shadow mode | Developer | Local machine | G |
| Compare V1 and V2 for 7–14 days | Developer | Local machine | H |
| Live mode locally: switch the test profile to V2, check, roll back | Developer | Local machine | K |
| Deploy V1 repair + V2 worker + frontend to live (shadow) | Operator | Live server | J |
| Switch profiles to V2 on live, one at a time | Operator | Live server | L |
| Rules and customer alerts for switched profiles | Operator | Live server | M |
| Monitoring and account cleanup | Operator | Live server | N |
| Retire V1 traffic and conversion feeds (other V1 feeds stay) | Operator | Live server | O |
| Confirm the parts built from incomplete Amazon documentation | Developer | First real run | P |

---

## A. Local machine setup (once)

### A1. Get the code

```bash
git pull
```

Then go to the backend root folder.

### A2. Install dependencies

```bash
npm install
```

This release adds `hyparquet` (Parquet reader) to `dependencies` and `hyparquet-writer` (used only by the tests) to `devDependencies`. `npm install` updates `package-lock.json` for them: **commit the updated `package-lock.json` together with `package.json`** in the same commit, so the live server installs exactly the same versions. Check both changed together:

```bash
git status --short package.json package-lock.json
```

Expected: both listed as modified (or both already committed).

### A3. Local MongoDB (standalone)

Install **MongoDB Community Server** (7.0 or 8.0) and start it as a standalone server. Check it answers:

```bash
mongosh "mongodb://127.0.0.1:27017" --eval "db.runCommand({ ping: 1 })"
```

Expected: `{ ok: 1 }`. Use a **local database** for all of this; never point local V2 runs at the live database.

### A4. Local Redis

Needed only for the two steps that call the Amazon Ads API (creating subscriptions in E, management polling in G5). It is the same Redis setup the app uses for Amazon tokens.

```bash
redis-cli ping
```

Expected: `PONG`.

### A5. Copy the test advertiser's configuration and profile into the local database

The V2 scripts need the advertiser's AdvertiseIQ **configuration** (with its encrypted Amazon Ads authorization) and **profile** (timezone, marketplace). Export only that configuration and its profiles from live (read-only on live), and import them locally. Replace `<LIVE_URI>`, `<CONFIG_ID>` and the database names.

```bash
mongoexport --uri "<LIVE_URI>" --collection configs --query '{"_id":{"$oid":"<CONFIG_ID>"}}' --out config.json
```

```bash
mongoexport --uri "<LIVE_URI>" --collection profiles --query '{"configId":{"$oid":"<CONFIG_ID>"}}' --out profiles.json
```

```bash
mongoimport --uri "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --collection configs --file config.json
```

```bash
mongoimport --uri "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --collection profiles --file profiles.json
```

These files contain the customer's encrypted Amazon tokens: keep them on your machine only and delete them when done. Note the **profile id** of the advertiser you will test with:

```bash
mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --eval "db.profiles.find({}, { profileId: 1, countryCode: 1, timezone: 1, name: 1 }).toArray()"
```

### A6. Local `.env` (backend root folder)

```dotenv
MONGO_URI=mongodb://127.0.0.1:27017/advertiseiq_amsv2_local
REDIS_URL=redis://127.0.0.1:6379
# Same value as live: needed to decrypt the copied configuration's Amazon tokens.
ENCRYPTION_KEY=<same as live>

# Ads API hosts (same values as live)
ROOT_LINK=https://advertising-api.amazon.com
EU_ROOT_LINK=https://advertising-api-eu.amazon.com
FE_ROOT_LINK=https://advertising-api-fe.amazon.com

# ---- AMS V2 ----
AMS_V2_ENABLED=false
AMS_V2_MODE=shadow
AMS_V2_REALMS=NA,EU,FE
AMS_V2_CONCURRENCY=1
AMS_V2_VISIBILITY_SECONDS=300
AMS_V2_AUTOMATION_ENABLED=false
AMS_V2_CUSTOMER_ALERTS_ENABLED=false

AMS_V2_NA_REGION=us-east-1
AMS_V2_NA_BUCKET_ARN=<NA StreamDataBucketArn>
AMS_V2_NA_QUEUE_URL=<NA StreamDestinationQueueUrl>
AMS_V2_NA_QUEUE_ARN=<NA StreamDestinationQueueArn>
AMS_V2_NA_DLQ_URL=<NA StreamDeadLetterQueueUrl>

AMS_V2_EU_REGION=eu-west-1
AMS_V2_EU_BUCKET_ARN=<EU StreamDataBucketArn>
AMS_V2_EU_QUEUE_URL=<EU StreamDestinationQueueUrl>
AMS_V2_EU_QUEUE_ARN=<EU StreamDestinationQueueArn>
AMS_V2_EU_DLQ_URL=<EU StreamDeadLetterQueueUrl>

AMS_V2_FE_REGION=us-west-2
AMS_V2_FE_BUCKET_ARN=<FE StreamDataBucketArn>
AMS_V2_FE_QUEUE_URL=<FE StreamDestinationQueueUrl>
AMS_V2_FE_QUEUE_ARN=<FE StreamDestinationQueueArn>
AMS_V2_FE_DLQ_URL=<FE StreamDeadLetterQueueUrl>

AMS_V2_AWS_ACCESS_KEY_ID=<V2 IAM user access key>
AMS_V2_AWS_SECRET_ACCESS_KEY=<V2 IAM user secret key>
```

Keep `AMS_V2_ENABLED=false` until step G1.

### A7. Automated tests (no database, AWS or Amazon needed)

```bash
node --test test/unit/amsV2Config.test.js test/unit/amsV2Storage.test.js test/unit/amsV2FactStore.test.js test/unit/amsV2Generations.test.js test/unit/amsV2SourceOwnership.test.js test/unit/amsV2Capture.test.js test/unit/amsV2Decoder.test.js test/unit/amsV2Projection.test.js test/unit/amsV2Subscriptions.test.js test/unit/amsV2Management.test.js test/unit/amsV2EndToEnd.test.js
```

Expected: `# fail 0`. Then the switch, rollback, guards, monitoring and status API tests:

```bash
node --test --test-force-exit test/unit/amsV2Switch.test.js test/unit/amsV2Cutover.test.js test/unit/amsV2Operations.test.js test/unit/amsV2StatusApi.test.js test/unit/auditOwnedPaths.test.js
```

Expected: `# fail 0`. Then the V1 repair tests:

```bash
node --test test/unit/amsV1Durability.test.js
```

Expected: `# fail 0`. Then, in the **frontend root folder**, the V2 status panel test:

```bash
CI=true npx react-scripts test --watchAll=false src/layout/views/sellerConfig/AmsV2StatusPanel.test.js
```

Expected: `Tests: 5 passed`.

---

## B. AWS (Phases 1–2)

Done by the AWS operator, in the same AWS account as the V1 queues:

1. **Three CloudFormation stacks** from Amazon's V2 template (`StreamV2_S3_CF_Template.yaml`): NA in `us-east-1`, EU in `eu-west-1`, FE in `us-west-2`. Copy each stack's **Outputs** into the `.env` block (A6).
2. **V2 IAM user** with only: `s3:GetObject` and `s3:GetObjectVersion` on the configured V2 data buckets' objects (the worker reads a pinned version); `s3:ListBucket` and `s3:GetBucketLocation` on the buckets; `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` on the configured V2 queues; `sqs:GetQueueAttributes` on their dead-letter queues; `kms:Decrypt` on the V2 data and queue keys. Its keys go into `AMS_V2_AWS_*`.
3. **KMS key policies** must contain the account root statement (`arn:aws:iam::<account>:root`), otherwise no IAM user can decrypt.

### B1. Preflight (read-only)

```bash
node scripts/ams-v2-preflight.js --check-v1-denied
```

Expected: every line `PASS`, ending `OK: 0 failure(s)`. It never receives, deletes or writes anything.

| FAIL says | Fix |
|---|---|
| `AMS V2 configuration is invalid` | A `.env` value is missing or wrong; the message names it |
| `cannot read notification queue attributes: AccessDenied` | IAM policy lacks `sqs:GetQueueAttributes` on that queue |
| `cannot list data bucket` | IAM policy lacks `s3:ListBucket` on that bucket |
| `visibility timeout is …` | `AMS_V2_VISIBILITY_SECONDS` differs from the stack |
| `the V2 keys can read the V1 queue` | The V2 IAM user has more access than intended |

---

## C. V2 collections and indexes (Phase 3)

### C1. Dry run (writes nothing)

```bash
node scripts/ams-v2-migrate.js
```

Expected on a fresh database: every V2 index `MISSING`, and no collection created. Check:

```bash
mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --eval "db.getCollectionNames().filter(n => n.startsWith('amsv2'))"
```

Expected: `[]`.

### C2. Create them

```bash
node scripts/ams-v2-migrate.js --apply
```

Expected: `created …` lines, then `OK: every AMS V2 index exists as declared.`

### C3. Check

```bash
node scripts/ams-v2-migrate.js
```

Expected: every line `OK`. If a line says `DIFFERENT` on a local database (an older definition), drop that collection locally and repeat C2:

```bash
mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --eval "db.amsv2facts.drop()"
```

After every `git pull` that changes V2 code, run C1 again: a release can add an index (for example `amsv2_publication_reports_pending`). A line `MISSING` means run C2 again; the V2 worker refuses to start while an index is missing.

---

## D. Map the test advertiser (Phase 4)

V2 identifies advertisers by **Global Account id** (`amzn1.ads-account.g.…`), not the profile id or the V1 `advertiserId`.

### D1. Find the Global Account id (needs Redis and the copied configuration)

```bash
node scripts/ams-v2-accounts.js discover --realm EU --config <CONFIG_ID>
```

It prints Amazon's raw answer; find the advertiser's `amzn1.ads-account.g.…` id. You can also take it from the Amazon Ads console.

### D2. Map it to the profile and allow it into V2

```bash
node scripts/ams-v2-accounts.js map --account amzn1.ads-account.g.XXX --realm EU --config <CONFIG_ID> --profile <PROFILE_ID> --allow
```

Add `--marketplace <marketplaceId>` when one Global Account has several profiles (one per marketplace) under the same configuration.

### D3. Check

```bash
node scripts/ams-v2-accounts.js list
```

Expected: the mapping with `V2 ALLOWED`. To stop V2 for it later:

```bash
node scripts/ams-v2-accounts.js disallow --account amzn1.ads-account.g.XXX
```

---

## E. Create the V2 subscription (Phases 4 and 6)

The local machine is the **only** V2 reader until the live deployment (J). Do not run the V2 worker anywhere else at the same time.

### E1. Dry run: see the exact request

```bash
node scripts/ams-v2-subscriptions.js create --account amzn1.ads-account.g.XXX --realm EU
```

### E2. Create it (calls Amazon; needs Redis and the copied configuration)

```bash
node scripts/ams-v2-subscriptions.js create --account amzn1.ads-account.g.XXX --realm EU --apply
```

Expected: `Result: CREATED` and Amazon's answer with a `streamSubscriptionId`. Write the id down (needed again in J7).

| Result | Meaning / what to do |
|---|---|
| `CREATED` | Done. Amazon sends about 70 days of history; the first files can take up to a day |
| `EXISTS` | A current subscription is already recorded; nothing was sent |
| `FAILED` | Amazon refused; the answer says why (access, destination, account). Fix and run E2 again |
| `UNKNOWN` | No clear answer (timeout). **Do not create again**: run E3 |

### E3. Check / resolve with Amazon

```bash
node scripts/ams-v2-subscriptions.js list
```

```bash
node scripts/ams-v2-subscriptions.js reconcile --realm EU
```

`ACTIVE` at Amazon only means accepted; delivery is proven by files arriving (F1).

---

## F. First files: confirm the column mapping (Phase 7)

### F1. A file has arrived and can be read and decrypted

```bash
node scripts/ams-v2-preflight.js --read-sample
```

Expected: `read and decrypted a delivered file (Parquet header found)` for the realm.

### F2. Look inside and save a proposed mapping

```bash
node scripts/ams-v2-inspect.js --realm EU --latest --rows 3 --write
```

It lists every column with its type, prints 3 rows, and writes `ams-v2/datasets/ads-performance-v1.mapping.json` with `"confirmed": false`.

### F3. Review and confirm the mapping (by hand)

Open `ams-v2/datasets/ads-performance-v1.mapping.json` and check (details in `ams-v2/datasets/README.md`):

- `fields.version` is the stream batch version column and is **not** in `dimensions`.
- `fields.advertiserAccountId` is the Global Account column.
- `fields.hourStart` is the hour's start (UTC unless `hourStartIsUtc` is `false`).
- `dimensions` holds every identifying column; `metrics` holds every measure.
- `report` points at the campaign, ad group, target, placement, impressions, clicks, cost, sales, purchases and units columns.

Then set `"confirmed": true` and check the file again:

```bash
node scripts/ams-v2-inspect.js --realm EU --latest
```

Expected: `Existing mapping (confirmed): fits this file.` Commit the mapping file to the repository (it is needed on live too).

---

## G. Run the V2 worker locally in shadow mode (Phases 5, 7, 8)

### G1. Switch V2 on (local `.env`)

```dotenv
AMS_V2_ENABLED=true
```

### G2. One pass, without management polling

```bash
node ams-v2/worker.js --once --no-management
```

It receives the waiting notifications, processes the files, publishes report rows and exits. Expected last line: `one pass done: {"captured":…,"files":…,"published":…}`.

If notifications were `REJECTED` (their format was not understood) or files arrived before the subscription was recorded, create the file tasks from the bucket instead (read-only on S3, never touches SQS):

```bash
node scripts/ams-v2-scan.js --realm EU --prefix streamDatasetId=ads-performance-v1/
```

```bash
node scripts/ams-v2-scan.js --realm EU --prefix streamDatasetId=ads-performance-v1/ --apply
```

### G3. Run continuously

```bash
node ams-v2/worker.js --no-management
```

Stop with Ctrl+C (current work finishes or is retried later).

### G4. Status (read-only, any time)

```bash
node scripts/ams-v2-status.js
```

Expected: `All healthy.` Lines marked `ATTENTION` say what needs a look (dead-letter messages, quarantined files, rejected notifications, polling errors).

### G5. Budget and campaign-state polling (needs Redis and the copied configuration)

```bash
node ams-v2/worker.js --once --no-capture --no-files --no-projector
```

Expected: `management poll profile <id>: N campaigns, M changed`. After that, the continuous worker can run with polling included:

```bash
node ams-v2/worker.js
```

### G6. Quarantined files

A file is quarantined when its columns do not match the confirmed mapping, the mapping is not confirmed yet, or it failed 5 times. `node scripts/ams-v2-status.js` shows the reason. After fixing the cause (usually F2–F3 again):

```bash
node scripts/ams-v2-reprocess.js
```

```bash
node scripts/ams-v2-reprocess.js --apply
```

---

## H. Shadow comparison (7–14 days)

### H1. Compare one profile and day

```bash
node scripts/ams-v2-compare.js --config <CONFIG_ID> --profile <PROFILE_ID> --date 2026-12-01
```

It sums V1 hourly data and the published V2 rows per ad product, campaign and hour. Expected: `OK: traffic matches.` (exit code 0). Impressions, clicks and cost must match; sales, orders and units are shown for information because V1 and V2 use different attribution.

V1 data on the local database: the V1 hourly rows live in the live database. For a local comparison, export that profile-day's V1 hourly rows from live (read-only) into the local database:

```bash
mongoexport --uri "<LIVE_URI>" --collection keywordshourlyperformances --query '{"configId":{"$oid":"<CONFIG_ID>"},"profileId":<PROFILE_ID>,"reportDate":"2026-12-01"}' --out v1-hourly.json
```

```bash
mongoimport --uri "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --collection keywordshourlyperformances --file v1-hourly.json
```

### H2. Daily checklist during the shadow period

1. `node scripts/ams-v2-status.js` shows `All healthy.`
2. `node scripts/ams-v2-compare.js …` for yesterday (complete day) shows `OK: traffic matches.`
3. Today's hours keep appearing (freshness): rerun compare for today with `--details`.
4. Investigate every `DIFFERENT`, `only V1` or `only V2` line before moving on. Expected one-off differences: hours V1 never received (V1 gaps), and late Amazon corrections that V2 applies and V1 did not.

---

## I. Troubleshooting

| Symptom | Check / fix |
|---|---|
| Worker says `AMS V2 indexes are not ready` | Run C2 on that database |
| Worker says `AMS_V2_ENABLED is not true` | Set it to `true` (G1) |
| Status: notifications `REJECTED` | Format not understood; raw message kept in `amsv2notifications`. Use the bucket scan (G2) and send the raw message to the developer |
| Status: file tasks `QUARANTINED` with `not confirmed` | Do F2–F3, then G6 |
| Status: `columns the mapping does not know` | Amazon changed the file; repeat F2–F3 (review the new columns), then G6 |
| Status: `row(s) … are invalid … nothing from this file was written` | A mapped field has unusable values (e.g. empty version or account); fix `fields` in the mapping (F3), then G6 |
| Status: dead-letter queue has messages | Notifications failed 5 times (usually REJECTED); use the bucket scan; do not purge the queue without investigating |
| Compare: `No published V2 data` | No files processed for that day yet, or mapping not confirmed (projector waits) |
| Subscription `UNKNOWN` | `node scripts/ams-v2-subscriptions.js reconcile --realm EU`, never create again blindly |
| Management poll errors | Redis running? Configuration's Amazon authorization valid? (`node scripts/ams-v2-status.js` shows the error) |
| Switch: `Refusing to switch: those hours would show no data` | V2 has not published those hours for that ad product; see K4. Do not use `--force` on live without checking why |
| Status: `reports not updated for profile … : N V2 row(s) cannot be written in V1's report format …` | A newer V2 file for a switched profile has a non-numeric id. Nothing of that generation was written: reports keep the last complete data and the worker retries every 10 minutes. Report the rows; roll the profile back (L5) if it lasts |
| Switch: `… The switch was undone: reports read V1 as before.` | A generation published during the 75-second wait had rows that cannot be written. Ownership and any moved V1 rows were put back; nothing changed. Report the rows and try again later |
| Worker log: `report update … failed (retried later)` / status: `waiting more than 30 min for the report collection update` | Live mode only: publishing worked but writing the report collection failed. The worker retries every pass; fix the cause (database, disk, index) and it catches up by itself |

---

## J. Deploy to live (still shadow mode)

### J1. Before the V2 deployment: V1 repair on live

The shadow comparison uses V1 as its baseline, so live V1 must run the repaired V1 code (`ams-worker/realtimeBatch.cjs`, AMS queue handlers in `campaign.controller.js`). After deploying it, change the processed-marker expiry from 7 to 15 days once on the live database:

```javascript
db.runCommand({ collMod: "processedsqsmessages", index: { keyPattern: { createdAt: 1 }, expireAfterSeconds: 1296000 } })
```

Check:

```javascript
db.processedsqsmessages.getIndexes().filter(i => i.key.createdAt)
```

Expected: `expireAfterSeconds: 1296000`.

### J2. Stop the local V2 worker

Only one V2 reader may consume the queues. Stop the local worker (Ctrl+C) and set `AMS_V2_ENABLED=false` and `AMS_V2_MODE=shadow` in the local `.env`. The local database keeps its data; live rebuilds its own from S3 (J8).

### J3. Release the code

Deploy the backend release the usual way (with the committed, confirmed mapping file `ams-v2/datasets/ads-performance-v1.mapping.json` and the committed `package-lock.json` from A2), then on the server in the backend root folder install exactly the locked versions:

```bash
npm ci --omit=dev
```

Deploy the frontend release the usual way too (it adds the read-only **Amazon Marketing Stream V2** panel in **Settings → Amazon account → Manage Subscriptions**). No database permission changes are needed: the panel uses the existing Settings view permission.

Check the Parquet reader is installed:

```bash
node -e "import('hyparquet').then(() => console.log('hyparquet ok'))"
```

### J4. Live `.env`

Add the same `AMS_V2_*` block as in A6 with the live values, `AMS_V2_ENABLED=false` and `AMS_V2_MODE=shadow` for now. Do not change any V1 setting.

### J5. Live database: V2 collections and indexes

```bash
node scripts/ams-v2-migrate.js
```

```bash
node scripts/ams-v2-migrate.js --apply
```

```bash
node scripts/ams-v2-migrate.js
```

Expected after `--apply`: every line `OK`. Nothing in V1 is changed.

### J6. AWS check from the live server

```bash
node scripts/ams-v2-preflight.js --check-v1-denied --read-sample
```

Expected: `OK: 0 failure(s)`.

### J7. Map the advertiser and record the existing subscription (live database)

```bash
node scripts/ams-v2-accounts.js map --account amzn1.ads-account.g.XXX --realm EU --config <CONFIG_ID> --profile <PROFILE_ID> --allow
```

The subscription already exists at Amazon (created in E2). Record it on live without calling Amazon, using the id from E2:

```bash
node scripts/ams-v2-subscriptions.js adopt --account amzn1.ads-account.g.XXX --realm EU --remote-id <streamSubscriptionId>
```

### J8. Rebuild the inbox from S3

The local run consumed earlier notifications, so create the live file tasks from the bucket:

```bash
node scripts/ams-v2-scan.js --prefix streamDatasetId=ads-performance-v1/
```

```bash
node scripts/ams-v2-scan.js --prefix streamDatasetId=ads-performance-v1/ --apply
```

### J9. Install the systemd service

1. Copy `ams-v2/deploy/advertiseiq-ams-v2.service` to `/etc/systemd/system/advertiseiq-ams-v2.service` and fill in the `<...>` values (service user, backend root folder, node path).
2. Set `AMS_V2_ENABLED=true` in the live `.env`.
3. Start it:

```bash
sudo systemctl daemon-reload
```

```bash
sudo systemctl enable --now advertiseiq-ams-v2
```

```bash
sudo systemctl status advertiseiq-ams-v2
```

Follow its log:

```bash
sudo journalctl -u advertiseiq-ams-v2 -f
```

Expected in the log: the settings line, `Shadow mode: …`, `running: capture, files, project, management`, then `done …` and `published …` lines as files are processed.

### J10. Verify on live

```bash
node scripts/ams-v2-status.js
```

```bash
node scripts/ams-v2-compare.js --config <CONFIG_ID> --profile <PROFILE_ID> --date <yesterday>
```

Keep the existing V1 services running: the V1 SQS worker, the staged AMS queue worker and the schedulers are not changed by V2.

### J11. Add more advertisers (one at a time)

For each: D2 (map with `--allow`) on the live database, E1–E2 (create the subscription) from the live server, then watch status and compare for that profile.

### J12. Stop or roll back V2 (V1 is never affected)

```bash
sudo systemctl stop advertiseiq-ams-v2
```

Then set `AMS_V2_ENABLED=false`. V2 collections stay; V1 continues as before. To stop receiving V2 data for an advertiser:

```bash
node scripts/ams-v2-subscriptions.js archive --realm EU --id <local record id> --apply
```

---

## K. Live mode locally: switch the test profile to V2 and back

Do this on your local machine **before J** (live deployment), after the shadow comparison (H) shows `OK: traffic matches.` for several days. It proves the switch and the rollback on your local copy, where nothing reaches customers.

### K1. Before you start

1. Choose the first hour V2 should serve, a whole UTC hour on a day already compared OK, e.g. `2026-12-01T00:00:00Z`. Below it is called `<FROM>`.
2. For **every** day from `<FROM>` to today, import that day's V1 hourly rows into the local database (the two H1 commands with that `reportDate`), and check `node scripts/ams-v2-compare.js … --date <day>` shows `OK: traffic matches.`
3. Redis is running (A4): the switch clears the profile's report caches.
4. The local V2 worker is stopped (Ctrl+C).

### K2. Turn on live mode (local `.env`)

```dotenv
AMS_V2_MODE=live
```

Keep `AMS_V2_AUTOMATION_ENABLED=false` and `AMS_V2_CUSTOMER_ALERTS_ENABLED=false`. Start the worker:

```bash
node ams-v2/worker.js --no-management
```

Expected near the top: `Live mode: hours switched to V2 (scripts/ams-v2-switch.js) are written into the report collections; profiles not switched still read V1.` Nothing switches yet. Leave it running in its own terminal and use a second terminal for the next steps.

### K3. Current state (read-only)

```bash
node scripts/ams-v2-switch.js status --config <CONFIG_ID> --profile <PROFILE_ID>
```

Expected: six lines (`performance` and `management` for SP, SB, SD), each `V1 …`, then `Profile on V2: no. Automatic rules: running. Customer alerts: running.`

### K4. Switch reports to V2: dry run

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <FROM>
```

Expected: `Dry run: profile … SP/SB/SD performance to V2 from …; days affected: …` and `Report rows on those days: N V1 row(s) in reports, 0 in V1's side collection.`

The dry run checks every hour from `<FROM>` where V1 has rows of the ad products being switched: V2 must have published rows for that ad product and hour, otherwise those hours would show no data after the switch.

- `Hours with V1 data but no published V2 data (N): 2026-12-01 SB 10:00, …` followed by `Refusing to switch …`: V2 has not published those hours (a day without a generation, or an empty or partial one). Wait for the worker (or run G2), check `node scripts/ams-v2-status.js`, then try again. Use `--force` only if you accept those hours showing no data.
- `Latest hours V2 has not published yet (normal; written when they arrive): …`: only hours of the last 3 hours; this does not block, the worker writes them when the V2 files arrive.
- `V2 rows that cannot be written in V1's report format (N): …` followed by `Refusing to switch …`: a published V2 row has an id that is not a number (or no campaign), so it cannot become a report row. Nothing is switched. Report those rows; do not use `--force` on live.

Hour times are the profile's local time and keep their minutes (an India profile shows `10:30`, not `10:00`). Ids above 2^53 are stored exactly as V1 stores them, so V2 rows land on the same report rows. To switch one ad product only, add `--ad-product SP` (or `SB`, `SD`).

### K5. Switch reports to V2: apply

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <FROM> --apply --wait-seconds 5
```

`--wait-seconds 5` is only for local use, where no V1 writer runs. **On live always use the default (75 seconds)** so every V1 writer sees the switch first.

The live worker and performance switch require unique hourly identity indexes on both report collections. Start the repaired V1 worker to establish the existing `unique_stream_hourly_identity` index on the report collection and run the V2 index migration for the rollback collection. If the V1 worker reports historical duplicates, reconcile them before switching. If a row transfer is interrupted, resume the same switch before reversing it. An overlapping traffic message ID in two copies requires reconciliation because the stored totals do not reveal how much of each copy overlaps. The transfer leaves both copies in place and reports the row.

Expected: `ownership recorded (V2 from …)`, one line per day like `2026-12-01: {"reportDate":"2026-12-01","movedAside":…,"written":…,"removed":0,"skipped":0}`, then `Done. Ownership revisions: …`. If it stops halfway, run the same command again.

After the wait the switch checks the generation published at that moment again, before any row moves, and writes exactly that generation. `"newerGenerationPending":true` on a day means V2 published a newer generation while the switch ran; the worker writes it within a minute (status shows it while pending). If the re-check finds rows that cannot be written, the switch undoes itself: `… The switch was undone: reports read V1 as before.`

### K6. Check the switch

1. Status:

```bash
node scripts/ams-v2-switch.js status --config <CONFIG_ID> --profile <PROFILE_ID>
```

Expected: `performance` lines show `V1 … → <FROM>` then `V2 <FROM> → now`, and `Profile on V2: yes. Automatic rules: paused (AMS_V2_AUTOMATION_ENABLED is not true). Customer alerts: paused (AMS_V2_CUSTOMER_ALERTS_ENABLED is not true).`

2. The comparison still uses V1's own rows (now kept aside), so it must still match:

```bash
node scripts/ams-v2-compare.js --config <CONFIG_ID> --profile <PROFILE_ID> --date <day after FROM>
```

Expected: `OK: traffic matches.`

3. In the database (`mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local"`):

```javascript
db.keywordshourlyperformances.countDocuments({ profileId: <PROFILE_ID>, reportDate: "<day after FROM>", source: "AMS_V2" })
```

```javascript
db.amsv2v1shadowhourlies.countDocuments({ profileId: <PROFILE_ID>, reportDate: "<day after FROM>" })
```

Expected: the first is above 0 (V2 rows in reports); the second equals the V1 rows moved aside for that day.

4. In the app: start the backend API and the frontend locally the way you normally do, pointing at the local database (do **not** start `ams-worker/index.js`). Open **Settings → the Amazon account → Manage Subscriptions** on the test profile. The **Amazon Marketing Stream V2** panel at the bottom must show `Live: some reports come from V2` and `Reports source: SP V2 · SB V2 · SD V2`. Open the dashboards and hourly reports of that profile for the switched days: they show data (from V2).

5. New hours keep coming: when the worker logs a new `published …` line for that profile, the new hours appear in `keywordshourlyperformances` with `source: "AMS_V2"`.

### K7. Budget and campaign-state tracking from V2 (optional locally; needs Redis and the copied configuration)

First check polling works (G5):

```bash
node ams-v2/worker.js --once --no-capture --no-files --no-projector
```

Then switch budget/state tracking from the current UTC hour (`<NOW_HOUR>`, e.g. `2026-12-02T09:00:00Z`):

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <NOW_HOUR> --contract management
```

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <NOW_HOUR> --contract management --apply --wait-seconds 5
```

Expected: `… management to V2 from … (no report rows move)` and `Done. …`. Run one polling pass again (command above), then check:

```javascript
db.campaigns.countDocuments({ profileId: <PROFILE_ID>, "budgetTracking.lastUpdated": { $gte: ISODate("<NOW_HOUR>") } })
```

Expected: above 0 when the profile has campaigns whose budget state Amazon reports (SB: `sbcampaigns`, SD: `sdcampaigns`).

### K8. Roll back to V1

Budget/state tracking first (only if you did K7):

```bash
node scripts/ams-v2-switch.js to-v1 --config <CONFIG_ID> --profile <PROFILE_ID> --from <NOW_HOUR> --contract management --apply --wait-seconds 5
```

Then reports:

```bash
node scripts/ams-v2-switch.js to-v1 --config <CONFIG_ID> --profile <PROFILE_ID> --from <FROM>
```

```bash
node scripts/ams-v2-switch.js to-v1 --config <CONFIG_ID> --profile <PROFILE_ID> --from <FROM> --apply --wait-seconds 5
```

Expected: one line per day like `2026-12-01: {"reportDate":"2026-12-01","removedV2":…,"restoredV1":…}`. Check again with K6 step 3: the first count is now `0`; the second count is `0`. The panel shows `Collecting in shadow mode (reports still use V1)`, and status shows `V1` from `<FROM>` on. Compare (K6 step 2) still shows `OK`.

### K9. Back to shadow before the live deployment

Stop the worker (Ctrl+C) and set `AMS_V2_MODE=shadow` in the local `.env`. Then continue with J.

---

## L. Switch profiles to V2 on live (one at a time)

### L1. Before the first switch

1. J is done and the live V2 worker has run in shadow mode for 7–14 days with `node scripts/ams-v2-compare.js` showing `OK` for the profile (H2 checklist on live).
2. The release with the V1 changes is deployed and **every V1 process was restarted after it** (V1 SQS worker, AMS queue worker, API, other workers), so every V1 writer knows about switched hours. An old V1 process would write V1 rows into hours that V2 owns.
3. The frontend release is deployed (the V2 panel in Manage Subscriptions).
4. Decide about automatic rules and customer alerts (M): from the moment a profile is switched, its automatic rules and customer alerts **pause** until you turn them on for V2. Tell the team before switching.

### L2. Live mode on the server

In the live `.env`:

```dotenv
AMS_V2_MODE=live
```

```bash
sudo systemctl restart advertiseiq-ams-v2
```

```bash
sudo journalctl -u advertiseiq-ams-v2 -n 50
```

Expected: the `Live mode: …` line. Nothing switches until L3.

### L3. Switch one profile's reports

Status, dry run, apply (default 75-second wait; do not shorten it on live):

```bash
node scripts/ams-v2-switch.js status --config <CONFIG_ID> --profile <PROFILE_ID>
```

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <FROM>
```

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <FROM> --apply
```

Then check exactly as in K6 (status, compare, the two counts on the live database, the panel and the dashboards in the live app). Watch the profile for at least one day (G4 status, compare for yesterday).

### L4. Switch its budget and campaign-state tracking

Only when `node scripts/ams-v2-status.js` shows no polling errors for the profile:

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <NOW_HOUR> --contract management
```

```bash
node scripts/ams-v2-switch.js to-v2 --config <CONFIG_ID> --profile <PROFILE_ID> --from <NOW_HOUR> --contract management --apply
```

From then on V2 polling owns the in/out-of-budget state and campaign-state history for that profile. Both feeds can provide the budget usage percentage and estimated spend during coexistence. The application checks the usage timestamp before overwriting a sample. Check with the K7 query after the next polling run (`journalctl` shows `management poll profile <id>: …`).

### L5. Roll back (any time)

Same commands as K8 without `--wait-seconds 5`. V1's rows for the switched hours were kept aside and come back. V1 keeps running for every profile during the whole migration, so rollback loses no data.

### L6. Next profiles

One profile at a time: L3, watch for a day, L4. A single ad product can be switched alone with `--ad-product SP`. Use the same `<FROM>` rules: a whole UTC hour, on days V2 has already published.

---

## M. Automatic rules and customer alerts for switched profiles

Two settings in the live `.env`, for **all switched profiles together** (profiles not switched are never affected):

| Setting | `false` (default) | `true` |
|---|---|---|
| `AMS_V2_AUTOMATION_ENABLED` | Budget, targeting, placement and dayparting rules skip switched profiles | Rules run on V2 data |
| `AMS_V2_CUSTOMER_ALERTS_ENABLED` | Ad-blackout and out-of-budget customer alerts skip switched profiles | Alerts run on V2 data |

When the switched profiles' data has been checked (L3–L4), set both to `true` and restart the backend processes that run rules and alerts (API, worker-service, queue workers) the way you restart them after any `.env` change. Check:

```bash
node scripts/ams-v2-switch.js status --config <CONFIG_ID> --profile <PROFILE_ID>
```

Expected last line: `Profile on V2: yes. Automatic rules: running. Customer alerts: running.` To pause them again, set `false` and restart the same processes.

---

## N. Monitoring and account cleanup (live)

1. Daily: `node scripts/ams-v2-status.js` (expected `All healthy.`).
2. The health runners include an `ams_v2` check when `AMS_V2_ENABLED=true` in their environment (stuck files, quarantine, rejected notifications, waiting rebuilds, unknown subscriptions, polling errors). They send emails, so run them on live where mail is configured:

```bash
node monitoring/runPreLive.js
```

```bash
node monitoring/runDaily.js
```

3. The backend's scheduled SQS monitor also watches the three V2 queues and their dead-letter queues when `AMS_V2_ENABLED=true` in its `.env` (restart it after the change).
4. Account cleanup: deleting an Amazon configuration in the app also deletes its V2 data. A V2 subscription created with that configuration's authorization is **not** cancelled at Amazon automatically; `node scripts/ams-v2-status.js` reports it (`… uses the authorization of configuration …, which no longer exists`). Archive it (find its local record id with `node scripts/ams-v2-subscriptions.js list`):

```bash
node scripts/ams-v2-subscriptions.js archive --realm <REALM> --id <local record id>
```

```bash
node scripts/ams-v2-subscriptions.js archive --realm <REALM> --id <local record id> --apply
```

---

## O. Retire V1 traffic and conversion feeds

Only the V1 **traffic and conversion** feeds (`sp/sb/sd-traffic`, `sp/sb/sd-conversion`) have a V2 replacement in this release. These V1 feeds are **always kept**, and the script never archives them:

- `budget-usage`: V2 polling reads in/out-of-budget and Amazon's campaign usage percentage for SP, SB and SD. Keep V1 for event coverage. In TOPLOT's sampled Amazon history, 5 of 33 completed out-of-budget intervals lasted less than the one-hour polling interval. The shortest lasted about six minutes. History can recover a past transition, while timely alerts require a separate latency check.

For fresh History API events, compare the original event time (`createdAt`) with the first successful import time (`ingestedAt`). This measures end-to-end delay, including the poll interval. Exclude backfills and records imported before this field was added. Compare campaign-days with the V1 stream as well. In a TOPLOT coexistence test, V1 recorded two out-of-budget transitions and two recoveries for a Sponsored Display campaign on December 1–2, 2026. Querying Amazon's History API directly for that campaign and date range returned zero events. Keep the V1 budget feed active while verifying a replacement for these gaps.
- `campaigns`, `adgroups`, `targets` (and the `ads-campaign-management-*` names): V2 polling reads campaign state and budget status only; these V1 feeds also bring ad group and target updates and the campaign/ad group/target change records.

The existing Amazon Ads History API integration imports campaign status and budget-availability events. The extended importer runs after Campaign Listing when `AMS_V2_CHANGE_HISTORY_ENABLED=true`. Leave this setting off on live while validating locally. It imports supported campaign budget, name, bidding-strategy and placement changes, ad-group status, default-bid and name changes, and keyword and product-target status and bid changes. It also imports creation events when Amazon includes them in the response. Amazon rejected `CREATED` as an explicit filter during testing, so creation-event completeness still needs validation. A TOPLOT sample imported 100 placement changes and 15 ad-group creations with zero duplicates on replay. Compare coverage and duplicate behavior across V1 and the History API during coexistence before retiring these feeds.

Target history pairs an API bid echo with one existing action when the campaign, ad group, target and old and new bids agree within 60 seconds. An intervening bid change prevents pairing. The original action and both raw records remain available.

### O1. One profile at a time

Only after the profile's reports (SP, SB, SD) have been on V2 for at least 14 days without problems. The command checks the ownership window and requires the Amazon subscription ID for each feed it can archive:

```bash
node scripts/ams-v2-retire-v1.js --config <CONFIG_ID> --profile <PROFILE_ID>
```

Expected: `can archive <dataset>` for eligible traffic and conversion feeds whose reports read V2, and `keep <dataset>: <reason>` for the remaining feeds. Then:

```bash
node scripts/ams-v2-retire-v1.js --config <CONFIG_ID> --profile <PROFILE_ID> --apply
```

It archives those V1 subscriptions at Amazon (V1 history in the database stays). Undo: subscribe the V1 datasets again in **Manage Subscriptions** and roll the profile back (L5).

### O2. V1 keeps running

Keep the V1 SQS worker (`ams-worker/index.js`), the AMS queue worker and the V1 queues running: they still carry `budget-usage` and the campaign, ad group and target feeds for every profile. Do not stop V1 in this release.

Amazon switches V1 off on **June 30, 2027**. Before then, validate budget polling as the replacement for V1 usage events and replace the remaining campaign/ad group/target history feeds.

---

## P. Confirm on the first real run

These parts follow Amazon's documentation as far as it was available; confirm them the first time they run and report anything unexpected before going further:

1. **Column mapping** (F3): confirmed by hand from a real file; nothing is processed until then.
2. **Subscription calls other than create** (`query`, `reconcile`, `archive` in `ams-v2-subscriptions.js`): check the first output against the Amazon Ads console. A `CREATE_UNKNOWN` state is always resolved with `reconcile`, never by creating again.
3. **Budget/state polling fields** (G5): the first `management poll profile …` lines must show campaigns seen; spot-check a few campaigns' state and out-of-budget status against the Amazon Ads console before L4.
