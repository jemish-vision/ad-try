# Real-time SQS worker

`index.js` owns the queue lifecycle. `realtimeBatch.cjs` builds MongoDB updates and saves each batch.

## Message flow

1. Each configured region starts four SQS readers. Readers parse and validate each message and keep its SQS `SentTimestamp`.
2. Traffic messages are written directly. Conversion, budget, and management messages are staged in `sqsMessages` for the MongoDB queue worker because they have different update rules.
3. Readers add prepared messages to a shared queue buffer. The buffer flushes every 15 seconds or when it reaches 500 messages. While a batch saves, its SQS visibility is extended every 45 seconds.
4. Each message takes a lease on its `processedSQSMessage` marker, so only one worker handles it at a time. Each step records its progress on the marker, and the marker is marked `COMPLETED` at the end.
5. Messages are deleted from SQS only once they are `COMPLETED`. If deletion fails, SQS redelivers them and the completed marker stops them being applied again.

## Why figures stay correct without transactions

Standalone MongoDB has no multi-document transactions, so every write is safe to repeat on its own:

- **Hourly traffic rows.** The `$inc` and the message id are written in one single-document update (`streamMessageIds`, retained for the row's lifetime). A message already on the row is skipped, even if the worker crashed after the write and before saving its progress and more than 100 later messages arrived. Do not truncate the IDs independently of the row: outstanding retries still need this evidence. Metadata grows with the number of unique messages for the hourly identity and is removed with the row under its retention policy.
- **Campaign-day totals** (`streaming.*`). These are recalculated from the hourly rows, never incremented. `streaming.computedAt` stops a slower recalculation from overwriting a newer one. They are written with `bulkWrite`, because the campaign models' `findOneAndUpdate` hook would reset ACoS, ROAS, CPC, CVR and CTR.
- **Conversion snapshots.** A snapshot replaces the hourly values only if it is newer than the stored one (`conversionUpdatedAt`). The version is a timestamp in the message if there is one, otherwise the SQS sent time, otherwise the time it was staged.
- **Management events.** The raw event row (`bidData`) gets an id derived from the message's idempotency id, so a retry cannot store it twice.

Invalid JSON, unsupported datasets, and messages without one clear active profile remain in SQS for retry.

## Staged queue (`processAMSQueue` in `campaign.controller.js`)

Rows are claimed one at a time with a lease that is renewed while the batch runs. A failed row is retried after 30 and then 60 seconds; after 3 failures it is marked `QUARANTINED` and kept.

## Indexes and tests

The worker creates the `processedSQSMessage`, `sqsMessages` and hourly identity indexes at startup. Exactly-once hourly writes do not depend on the hourly index being unique, but historical duplicates should still be cleaned up.

Run the tests with `node --test --experimental-test-isolation=none test/unit/amsV1Durability.test.js test/unit/amsV2*.test.js`. Check syntax with `node --check ams-worker/index.js` and `node --check ams-worker/realtimeBatch.cjs`.
