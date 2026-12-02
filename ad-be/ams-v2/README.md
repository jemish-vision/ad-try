# AMS V2

Amazon Marketing Stream V2 pipeline. It runs alongside V1 and writes only to its own `amsv2*` collections; V1 data, reports, automation and alerts are never changed by it.

**Step-by-step commands (local shadow run and live deployment): `scripts/AMS_V2_RUNBOOK.md`.**

## How data flows

```text
Amazon -> S3 Parquet files (one bucket per realm: NA, EU, FE)
       -> SQS notification -> capture.cjs: save raw notification + one file task per file, then delete the message
       -> processor.cjs: read the file by ranges (parquetSource.cjs), check it against the confirmed
          column mapping (mapping.cjs), route rows to allowed profiles (routing.cjs), decode (decoder.cjs),
          store the newest version of each record (factStore.cjs), mark the profile-days changed
       -> projection.cjs + generations.cjs: rebuild each changed profile-day into a new generation of
          hourly/daily report rows and publish it in one step
       -> compare.cjs: V1 vs V2 per campaign-hour (shadow comparison)
Amazon Ads API -> management.cjs: campaign state and budget observations (V2 has no budget stream)
```

`worker.js` runs all of it (via `service.cjs`); `scan.cjs` rebuilds file tasks by listing a bucket.

## Modules

| File | Role |
|---|---|
| `config.cjs` | Reads and checks the `AMS_V2_*` settings; a V2 service refuses to start on any inconsistency |
| `db.cjs`, `cli.cjs` | Database connection for V2 (no automatic collection or index creation), script helpers |
| `models.cjs`, `indexPlan.cjs` | The eleven `amsv2*` models; index comparison and the startup index check |
| `keys.cjs`, `decimal.cjs` | Record identity over all dimensions, exact 64-bit versions, exact decimals |
| `notifications.cjs`, `inbox.cjs`, `capture.cjs`, `scan.cjs` | Phase 5: SQS capture and the durable inbox |
| `parquetSource.cjs`, `mapping.cjs`, `routing.cjs`, `decoder.cjs`, `processor.cjs` | Phase 7: reading and decoding files |
| `factStore.cjs` | Newest-version-wins fact writes, safe on standalone MongoDB |
| `generations.cjs`, `projection.cjs`, `sourceOwnership.cjs` | Phase 8: report generations, publishing, V1/V2 switch per hour |
| `accounts.cjs`, `subscriptions.cjs`, `adsApi.cjs` | Phase 4: Global Account mapping and V2 subscriptions |
| `management.cjs` | Phase 9: campaign state and budget polling |
| `compare.cjs` | Shadow comparison |
| `service.cjs`, `worker.js` | The V2 worker service |
| `datasets/` | Confirmed column mapping per dataset (see `datasets/README.md`) |
| `deploy/advertiseiq-ams-v2.service` | systemd unit for the live server |

## Recovery without transactions (standalone MongoDB)

Every step is either a write that is safe to repeat or a single-document switch, so a crash anywhere leaves the old state or a state the next attempt finishes:

1. **Capture.** Notification saved (unique on queue + message id), then one task per file (unique on bucket/key), then the SQS message is deleted. A crash before the delete means SQS delivers again and the saves are no-ops. Unusable messages are kept and not deleted, so they reach the dead-letter queue.
2. **Process a file.** The task is leased and the lease renewed; every row is validated first and a file with any invalid row is quarantined with nothing written; facts are written with one conditional upsert each, filtered on (configId, profileId, factKey) and "stored version older"; the days are marked changed after the facts are stored; the task is marked done last. A dead worker's file is simply processed again.
3. **Build a generation.** A leased BUILDING generation is written in full and marked COMPLETE; readers never see it before step 4.
4. **Publish.** One fenced update of the publication pointer; an older or slower generation can never replace a newer one. The day stays marked for rebuild unless its change revision is still the one read before the facts. Rows of the published generation never get an expiry, even if the clean-up after publishing is interrupted.
5. **Choose the source.** Each hour is owned by exactly one source (V1 by default), so V1 and V2 copies are never added together.

## Tests

```bash
node --test test/unit/amsV2Config.test.js test/unit/amsV2Storage.test.js test/unit/amsV2FactStore.test.js test/unit/amsV2Generations.test.js test/unit/amsV2SourceOwnership.test.js test/unit/amsV2Capture.test.js test/unit/amsV2Decoder.test.js test/unit/amsV2Projection.test.js test/unit/amsV2Subscriptions.test.js test/unit/amsV2Management.test.js test/unit/amsV2EndToEnd.test.js
```

They need no database, AWS or Amazon: in-memory stand-ins enforce the same unique indexes, and real Parquet files are generated with `hyparquet-writer`.
