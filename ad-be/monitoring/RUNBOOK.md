# AdvertiseIQ Operational Runbook & Deployment Guide

This guide describes how to verify, deploy, and monitor the AdvertiseIQ backend using the native Node.js test runner and automated health checks.

---

## 1. Pre-Deployment Verification (Before FTP Upload)

Always run the test suites locally before uploading any changes via FTP.

### Step 1: Run Full Regression & Safety Suite
```bash
npm run predeploy
```
- **What it checks**:
  - Math & Metrics (ACoS, RoAS, CTR, CPC, zero-division safety)
  - Query Filters & Condition Logic
  - Transformers (DST, leap-year, timezones, time buckets)
  - Bid bounds safety (`applyMinMax`) & Idempotent action execution
  - BullMQ deterministic job IDs & payload contracts
  - Redis distributed leases (`profileLease`)
  - All health checks & alert mechanisms
  - Queue integration tests
- **Requirement**: Must output `fail 0`.

### Step 2: Run Pre-Live Health Gate
```bash
npm run health:prelive
```
- **What it checks**:
  - `report_checker`: Ensures data freshness and flags stuck reports.
  - `queue_watcher`: Audits BullMQ backlogs and SQS Dead-Letter-Queues.
  - `worker_health`: Verifies active heartbeats for all 4 worker daemons.
  - `rule_audit`: Detects stuck rules (> 15m / > 30m) and missing audit logs.
- **Verdict Rules**:
  - `[GO]` (Exit code `0`): All systems healthy. Safe to deploy.
  - `[GO WITH CAUTION]` (Exit code `0`): Minor warnings. Review output before deploying.
  - `[NO-GO]` (Exit code `1`): Critical issues detected. Deployment blocked; alert email dispatched.

---

## 2. FTP Deployment Procedure

Since deployment is handled manually over FTP:

1. **Verify Local Status**: Ensure `npm run predeploy` passes (291/291 tests).
2. **Update the Vendor Sales unique index** before enabling the new application code:
   ```bash
   npm run migrate:vendor-sales-index
   ```
   Run this with the production `MONGO_URI` after testing it in staging. It creates the
   account-scoped unique index before removing the legacy index; if creation finds conflicting
   data, it exits without removing the old index.
3. **Excluded Files**:
   - Do **NOT** upload local `.env` if the production server has its own environment configuration.
   - Do **NOT** upload `node_modules/` or temporary `.log` files.
4. **Upload Files**:
   - Upload modified backend directories (`api-server/`, `queue-service/`, `monitoring/`, `emailTemplate/`).
5. **Restart Processes**:
   - Restart the PM2 worker processes if applicable:
     ```bash
     pm2 restart all
     ```
   - Vendor Purchase Order and Sales manifests are drained and reconciled by the existing
     `REPORT_BATCH_WRITER` queue task. Keep the queue scheduler and hourly-sync worker running;
     no additional recurring writer schedule is required.

---

## 3. Daily Automated Health Monitoring (`npm run health:daily`)

The daily monitor audits data continuity, 24-hour error accumulation, and dispatches a morning executive digest email to administrators.

### Windows Task Scheduler Setup (Daily at 8:00 AM IST)

1. Open **Task Scheduler** on the Windows Server (`taskschd.msc`).
2. Click **Create Basic Task...**
3. **Name**: `AdvertiseIQ-Daily-Monitor`
4. **Trigger**: Select **Daily** $\rightarrow$ Set to `08:00:00 AM`.
5. **Action**: Select **Start a Program**.
   - **Program/script**: `node` (or full path, e.g. `C:\Program Files\nodejs\node.exe`)
   - **Add arguments**: `monitoring/runDaily.js`
   - **Start in**: `E:\Project\AdervertiseIQ\code\2\Node-AdvertiseIQ` (or your production root folder)
6. **Finish**: Check "Open the Properties dialog for this task when I click Finish".
   - In General tab, check **Run whether user is logged on or not** and **Run with highest privileges**.

### Linux / Crontab Alternative (Daily at 02:30 UTC / 08:00 IST)
```bash
30 2 * * * cd /path/to/Node-AdvertiseIQ && npm run health:daily >> logs/daily-health.log 2>&1
```

---

## 4. Scheduled Report Health Alerts (`npm run health:reports`)

This focused monitor checks report freshness, stuck reports, and recent import/validation failures, then sends a deduplicated email for `WARN` or `CRITICAL` results. It requires MongoDB and Redis; Redis keeps the 30-minute alert deduplication effective across separate scheduled executions.

Run once manually before scheduling:

```bash
npm run health:reports
```

Configure the production host's scheduler to run every 15 minutes. Do not start this command from every API or worker replica.

### Windows Task Scheduler

1. Create a task named `AdvertiseIQ-Report-Health`.
2. Set a daily trigger and configure it to repeat every `15 minutes` for `1 day`.
3. Set the action to start `cmd.exe` (or its full path) with arguments `/c "node monitoring\runReportHealth.js >> logs\report-health.log 2>&1"`. Use the full Node.js executable path if `node` is not on the scheduled account's `PATH`.
4. Set **Start in** to the deployed `Node-AdvertiseIQ` directory and ensure the task account can write to its `logs` directory.
5. In task settings, choose **Do not start a new instance** if the task is already running.
6. Run the task once manually and verify the task history, `logs\report-health.log`, and alert mailbox.

### Linux / Crontab

```bash
*/15 * * * * cd /path/to/Node-AdvertiseIQ && npm run health:reports >> logs/report-health.log 2>&1
```

The scheduled process must have the production `MONGO_URI`, `REDIS_URL`, `EMAIL_USER`, `EMAIL_PASS`, and `RECEIVER_EMAIL` configured through the server's environment or secret manager. Never copy local credentials to the server.

Alerts with the same check name and severity are deduplicated for 30 minutes. A failed email delivery releases the deduplication key so the next run can retry. `CRITICAL` results and alert-delivery failures exit non-zero; `WARN` results exit successfully after an alert is delivered or deduplicated.

---

## 5. Quick Command Reference

| Command | Purpose | Duration |
| :--- | :--- | :--- |
| `npm run test:unit` | Fast in-memory unit tests (Phases 0–6) | ~7s |
| `npm run test:queue` | BullMQ contracts & Redis concurrency tests | ~4s |
| `npm run test:health` | All 7 health & alert check suites (37 tests) | < 1s |
| `npm run predeploy` | Full local regression safety net (291 tests) | ~20s |
| `npm run health:prelive` | Standalone Pre-Live Gate (GO / NO-GO) | Live |
| `npm run health:daily` | Daily morning health audit & email digest | Live |
| `npm run health:reports` | Focused report health check and deduplicated alerts | Live |

---

## 6. Alert & Escalation Matrix

| Component | Status | Threshold | Recommended Action |
| :--- | :--- | :--- | :--- |
| **SQS DLQ** | `CRITICAL` | $> 0$ poison messages | Check SQS DLQ console; inspect `ams-worker` crash logs. |
| **Worker Heartbeats** | `CRITICAL` | Heartbeat $> 45$s or missing role | Check if worker process crashed; restart with PM2 or nodemon. |
| **Stuck Rules** | `CRITICAL` | Rule `isRunning` for $> 30$m | Check database locks; verify worker didn't terminate mid-batch. |
| **Report Staleness** | `CRITICAL` | No completed report for $> 6$h | Verify Amazon SP-API credentials and token refreshes. |
| **Metric Drop** | `WARN` / `CRITICAL` | Spend dropped $> 80\%$ vs prior day | Check if SP-API sync stalled or reports failed ingestion. |
