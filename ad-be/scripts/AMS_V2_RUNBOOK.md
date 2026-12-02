# AMS V2 migration: runbook

Every step and command to run AMS V2, from a fresh start: first **locally in shadow mode**, then **on the live server**.

- Run every command from the **backend root folder** (the folder with `package.json`, `ams-v2` and `scripts`). The scripts read `.env` from the current folder.
- **Shadow mode** means V2 collects Amazon's V2 data into its own `amsv2*` collections and is compared with V1. Reports, dashboards, automatic bid/budget actions and customer alerts all keep using V1. Nothing V2 does is visible to customers.
- Scripts that change something are **dry runs unless you add `--apply`**.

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
| Deploy V1 repair + V2 worker to live (shadow) | Operator | Live server | J |
| Switch reports to V2 | **Not in this release** | | K |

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

Expected: `# fail 0`. Then the V1 repair tests:

```bash
node --test test/unit/amsV1Durability.test.js
```

Expected: `# fail 0`.

---

## B. AWS (Phases 1–2)

Done by the AWS operator, in the same AWS account as the V1 queues:

1. **Three CloudFormation stacks** from Amazon's V2 template (`StreamV2_S3_CF_Template.yaml`): NA in `us-east-1`, EU in `eu-west-1`, FE in `us-west-2`. Copy each stack's **Outputs** into the `.env` block (A6).
2. **V2 IAM user** with only: `s3:GetObject` on the three data buckets' objects; `s3:ListBucket` and `s3:GetBucketLocation` on the buckets; `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` on the three queues; `sqs:GetQueueAttributes` on the three dead-letter queues; `kms:Decrypt` on the six KMS keys. Its keys go into `AMS_V2_AWS_*`.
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

Only one V2 reader may consume the queues. Stop the local worker (Ctrl+C) and set `AMS_V2_ENABLED=false` in the local `.env`. The local database keeps its data; live rebuilds its own from S3 (J8).

### J3. Release the code

Deploy the backend release the usual way (with the committed, confirmed mapping file `ams-v2/datasets/ads-performance-v1.mapping.json` and the committed `package-lock.json` from A2), then on the server in the backend root folder install exactly the locked versions:

```bash
npm ci --omit=dev
```

Check the Parquet reader is installed:

```bash
node -e "import('hyparquet').then(() => console.log('hyparquet ok'))"
```

### J4. Live `.env`

Add the same `AMS_V2_*` block as in A6 with the live values and `AMS_V2_ENABLED=false` for now. Do not change any V1 setting.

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

## K. Not in this release

Shadow mode is complete. Before any customer-visible switch to V2, a later release must still add:

1. **Report readers** (dashboards, analytics, chatbot, recommendations, blackout detection) reading V2 rows for hours owned by V2, using the source switch (`ams-v2/sourceOwnership.cjs`), with cache refresh on switch and rollback.
2. **Automation and customer alerts from V2 data** (`AMS_V2_AUTOMATION_ENABLED`, `AMS_V2_CUSTOMER_ALERTS_ENABLED` stay `false` until then).
3. **Subscription screens** in the frontend (V1/V2 side by side), account cleanup for the new collections, and V2 queues in the scheduled SQS monitor.

Until then, keep `AMS_V2_MODE=shadow`, and do not archive any V1 subscription. The V1 hard shutoff is **June 30, 2027**.
