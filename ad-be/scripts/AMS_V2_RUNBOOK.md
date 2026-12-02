# AMS V2 migration — commands, step by step

Every command to set up, check and run the AMS V2 migration, in order. Each phase's section is added when its code is committed. Run every command from the **backend root folder** (the folder that contains `package.json`, `ams-v2` and `scripts`): the scripts read `.env` from the current folder.

**First target: run V2 locally in shadow mode.** V2 collects and compares data only. Reports, automatic actions and customer alerts all stay on V1.

Status of the phases:

| Phase | What | State |
|---|---|---|
| 1 | AWS destinations (NA, EU, FE stacks) | AWS console, by the AWS operator |
| 2 | AWS permissions + `AMS_V2_*` settings | AWS console + `.env`; checked by the preflight |
| 3 | V2 storage (collections, indexes) | Code done |
| 7 (part) | Fact writer (newest version wins) | Code done |
| 8 (part) | Report generations, safe publishing, V1/V2 source switch | Code done |
| 4 | Account discovery, V2 subscriptions | Waiting for Amazon API formats |
| 5 | SQS notification reader, durable inbox | Waiting for Amazon notification format |
| 7 (rest) | Parquet file decoder | Waiting for the `ads-performance-v1` column list or a sample file |
| 8 (rest) | Mapping `ads-performance-v1` facts to report rows | Waiting for the column list |
| 9–11 | Management polling, report readers, UI, monitoring | Not started |

---

## Part A — Local machine setup (once)

### A1. Get the code

```bash
git pull
```

Then go to the backend root folder.

### A2. Install dependencies

```bash
npm install
```

The backend has no `package-lock.json`, so versions may differ slightly between machines. A lockfile is required before the live release.

### A3. Local MongoDB (standalone, never the live database)

Install **MongoDB Community Server** (7.0 or 8.0) and run it as a standalone server on your machine. Then check it answers:

```bash
mongosh "mongodb://127.0.0.1:27017" --eval "db.runCommand({ ping: 1 })"
```

Expected: `{ ok: 1 }`.

### A4. Local `.env` in the backend root folder

Use a **local** database name. Never put the live connection string in your local `.env` while testing V2.

```dotenv
MONGO_URI=mongodb://127.0.0.1:27017/advertiseiq_amsv2_local

# Ads API hosts (same values as live; needed by the V2 settings check)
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

Keep `AMS_V2_ENABLED=false` until a later phase tells you to switch it on.

### A5. Run the automated tests

```bash
node --test test/unit/amsV2Config.test.js test/unit/amsV2Storage.test.js test/unit/amsV2FactStore.test.js test/unit/amsV2Generations.test.js test/unit/amsV2SourceOwnership.test.js
```

Expected: all pass, `# fail 0`. They need no database or AWS.

```bash
node --test test/unit/amsV1Durability.test.js
```

Expected: all pass. These are the V1 repair tests.

---

## Part B — AWS checks (Phases 1–2)

Run after the AWS operator has created the three stacks and the V2 IAM user, and the `AMS_V2_*` values in `.env` are filled in.

### B1. Read-only preflight

```bash
node scripts/ams-v2-preflight.js --check-v1-denied
```

Expected:
- every line `PASS`, ending with `OK: 0 failure(s)`;
- for each realm: queue reachable, visibility timeout matches, dead-letter queue configured and empty, KMS encryption on, bucket can be listed;
- the V2 keys are **denied** on the V1 queues.

What a `FAIL` usually means:

| FAIL says | Fix |
|---|---|
| `AMS V2 configuration is invalid` | A `.env` value is missing or wrong; the message names it |
| `cannot read notification queue attributes: AccessDenied` | The IAM policy is missing `sqs:GetQueueAttributes` for that queue |
| `cannot list data bucket` | The IAM policy is missing `s3:ListBucket` for that bucket |
| `visibility timeout is …` | `AMS_V2_VISIBILITY_SECONDS` differs from the stack setting |
| `the V2 keys can read the V1 queue` | The V2 IAM user has more access than intended |

The preflight never receives, deletes or writes messages or files.

### B2. After the first file is delivered (later, Phase 6)

```bash
node scripts/ams-v2-preflight.js --read-sample
```

Expected: `read and decrypted a delivered file (Parquet header found)`. This proves S3 read and KMS decrypt work for the V2 user.

---

## Part C — Database (Phase 3)

### C1. Dry run: what exists, what is missing (writes nothing)

```bash
node scripts/ams-v2-migrate.js
```

On a fresh local database expect every V2 index as `MISSING`, and `Dry run: N missing, 0 different`. This must not create any collection. Confirm with:

```bash
mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --eval "db.getCollectionNames().filter(n => n.startsWith('amsv2'))"
```

Expected: `[]` (empty list).

### C2. Create the V2 collections and indexes

```bash
node scripts/ams-v2-migrate.js --apply
```

Expected: one `created …` line per index, then `OK: every AMS V2 index exists as declared.`

### C3. Check again

```bash
node scripts/ams-v2-migrate.js
```

Expected: every line `OK`, `Dry run: 0 missing, 0 different`.

If a line says `DIFFERENT`, an index with that name exists with an older definition. Nothing is changed automatically. On a **local** test database, drop the collection and repeat C2:

```bash
mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --eval "db.amsv2facts.drop()"
```

Never drop anything on the live database without a review.

---

## Part D — V1 repair on live (independent of V2, before the shadow comparison)

The V2 shadow comparison uses V1 as its baseline, so live V1 must run the repaired V1 code (`ams-worker/realtimeBatch.cjs` and the AMS queue handlers in `campaign.controller.js`) and its marker expiry must be 15 days.

### D1. After deploying the V1 repair, change the marker expiry from 7 to 15 days (live MongoDB, once)

```javascript
db.runCommand({ collMod: "processedsqsmessages", index: { keyPattern: { createdAt: 1 }, expireAfterSeconds: 1296000 } })
```

### D2. Check it

```javascript
db.processedsqsmessages.getIndexes().filter(i => i.key.createdAt)
```

Expected: `expireAfterSeconds: 1296000`.

---

## Part E — Report generations and source switch (Phase 8)

Nothing to run on its own yet: the V2 projector service that builds generations comes with the file decoder. What exists now, and is covered by the tests in A5:

- **Generations:** each profile-day is rebuilt into a new generation while the previous one stays readable, then switched over in one step. A crashed or slow builder never shows partial or older data.
- **Source switch:** per profile and ad product, "from this hour on, read V2" (or V1 to roll back). With no setting, everything is V1.

### E1. Check the switch is still V1 everywhere (any time, read-only)

```bash
mongosh "mongodb://127.0.0.1:27017/advertiseiq_amsv2_local" --eval "db.amsv2sourceownerships.countDocuments()"
```

Expected during shadow mode: `0` (no profile reads from V2).

---

## Part F — Next phases

Sections for Phases 4, 5, 6 (first subscription), 7 (decoder) and later are added here as each phase's code is committed, with the exact command to run and the result to expect.
