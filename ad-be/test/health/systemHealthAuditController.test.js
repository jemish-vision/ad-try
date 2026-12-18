const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../api-server/controllers/systemHealthAudit.controller.js'), 'utf8');

function fixture(executeLiveSyncAudit) {
  const updates = [];
  const logs = [];
  let disconnects = 0;
  class History {
    _id = 'audit-history';
    async save() {}
    static async findByIdAndUpdate(_id, update) { updates.push(update); }
  }
  const redis = { on() {}, async ping() {}, disconnect() { disconnects++; } };
  const modules = {
    mongoose: { connection: { db: {} } },
    'moment-timezone': require('moment-timezone'),
    '../models/cronJobHistory.model': History,
    '../services/liveSyncAudit.service': { executeLiveSyncAudit },
    '../../winston/cronAutomation/logger': { cron_logs: log => logs.push(log) },
    '../../queue-service/config/bullmq.config': { createRedisClient: () => redis },
    '../../queue-service/queues/queues': { getQueues: () => ({}) },
  };
  const exports = {};
  vm.runInNewContext(source, { exports, require: name => modules[name] });
  return { run: exports.cronDailySystemHealthAudit, updates, logs, disconnects: () => disconnects };
}

test('daily audit logs reasons and stores a bounded sample of slow operations without command data', async () => {
  const activeSlowDbOps = Array.from({ length: 13 }, (_, i) => ({
    ns: 'test.targetings', op: 'query', secsRunning: i + 5, waitingForLock: false, command: { filter: {} },
  }));
  const f = fixture(async () => ({ criticalAlerts: ['A staged report is stalled'], apiLatencyAudit: { activeSlowDbOps, lockedDbOpsCount: 0 } }));
  const result = await f.run();
  assert.equal(result.status, 'FAILED');
  assert.ok(f.logs.some(log => log.message.includes('A staged report is stalled') && log.log_type === 'error'));
  const latency = f.updates[0].$set['details.summary'].apiLatencyAudit;
  assert.equal(latency.activeSlowDbOpsCount, 13);
  assert.equal(latency.lockedDbOpsCount, 0);
  assert.equal(latency.slowDbOpSample.length, 10);
  assert.equal(latency.slowDbOpSample[0].secsRunning, 17);
  assert.equal(latency.slowDbOpSample[0].command, undefined);
  assert.equal(f.disconnects(), 1);
});

test('daily audit releases its Redis connection after a failed probe', async () => {
  const f = fixture(async () => { throw new Error('probe failed'); });
  assert.equal((await f.run()).status, 'FAILED');
  assert.equal(f.updates[0].error, 'probe failed');
  assert.equal(f.disconnects(), 1);
});

test('fast worker lets the audit own its history while wrapping other jobs', async () => {
  const worker = fs.readFileSync(path.join(__dirname, '../../worker-service/worker-fast.js'), 'utf8');
  const schedule = worker.slice(worker.indexOf('function scheduleJobs('), worker.indexOf('const runJobSafely ='));
  const callbacks = [];
  const wrapped = [];
  const audit = fixture(async () => ({ criticalAlerts: ['A staged report is stalled'] }));
  vm.runInNewContext(`${schedule}\nscheduleJobs([{ cronName: 'Daily System Health Audit' }, { cronName: 'Other' }]);`, {
    cron: { schedule: (_expr, callback) => { callbacks.push(callback); } },
    shouldLegacyExecute: () => true,
    cron_logs: () => {},
    jobStore: {},
    taskHandlers: { DailySystemHealthAudit: audit.run, Other: async () => {} },
    running: new Set(),
    JOB_TIMEOUT_MS: { default: 1000 },
    GLOBAL_LIMIT: execute => execute(),
    withTimeout: promise => promise,
    runJobSafely: (name, execute) => { wrapped.push(name); return execute(); },
  });
  for (const callback of callbacks) await callback();
  assert.equal(audit.updates.length, 1);
  assert.equal(audit.updates[0].status, 'FAILED');
  assert.deepEqual(wrapped, ['Other']);
});
