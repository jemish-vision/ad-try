# Development branch: worker timeouts and renewal failures

Verified locally on 2026-11-06. Not deployed or pushed.

## Evidence and scope

The supplied production log spans 00:00–03:25 UTC on November 6. It shows
MongoDB connection checkout and network timeouts across reports and rules,
deadline failures in the audit/snapshot jobs, missing mail credentials, and
an undefined `users` reference in the renewal reminder.

Code inspection found overlapping fire-and-forget staged report drains,
per-call bulk concurrency that multiplied across importers, and timeout races
that released worker slots before their underlying promises settled.
These are contributors to overload; the log does not establish the production
database/network root cause.

## Changes

- Coalesce report drains by entity and serialize them within each process.
  Existing Redis scope locks and fencing still govern cross-process ownership.
- Share a bulk-write lane across callers (default 2; optional positive integer
  `BULK_WRITE_CONCURRENCY`). Drain started sibling writes before returning errors.
- Stop report drains on infrastructure failures without consuming the data
  retry budget, deleting payloads, or completing failed reports.
- Keep fast/heavy/report worker slots and task guards until real work settles
  after a deadline. Log and attempt the existing throttled alert at the deadline.
  This does not cancel a hung operation; it prevents overlapping replacements.
- Await renewal deliveries, use the actual recipient count, and propagate
  failures so the worker cannot report a failed reminder as successful.
- Resolve mail credentials at use time; support `EMAIL_PASS`/`EMAIL_PASSWORD`
  and existing `PASS`. Missing credentials return an explicit delivery failure.
  Email body contents are no longer logged on failure.

## Verification

119 focused tests pass, with no skips:

| Direct Node test invocation | Passed |
| --- | ---: |
| `node test/productionTimeoutRecovery.test.js` | 13 |
| `node test/reportBatchWriter.recovery.test.js` | 29 |
| `node test/targetingReport.polling.test.js` | 17 |
| `node test/periodicReportSync.polling.test.js` | 39 |
| `node unittest/stagedReportCascade.test.js` | 3 |
| `node test/health/liveSyncAudit.test.js` | 7 |
| `node test/health/reportChecker.test.js` | 7 |
| `node test/health/emailAlert.test.js` | 4 |

Syntax checks on all ten changed production JavaScript files and
`git diff --check` pass. Tests use controlled dependencies; they do not send
emails, execute Amazon actions, or alter production databases.

## Production follow-up

After deployment/restart, verify checkout latency, MongoDB slow operations,
server resources, network timeouts, report backlog recovery, and worker failures.
Production email requires valid `EMAIL_USER` and a supported password variable.
No live credentials were changed and no production recovery is claimed here.
