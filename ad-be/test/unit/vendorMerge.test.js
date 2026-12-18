const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const { resolveMigratedSchedule } = require('../../queue-service/scheduler/scheduleRegistry');
const { validateJobPayload } = require('../../queue-service/contracts/jobPayload');
const { SP_API_TASKS } = require('../../queue-service/queues/queueNames');

const read = (name) => fs.readFileSync(require.resolve(`../../${name}`), 'utf8');
const configId = new mongoose.Types.ObjectId();

test('profile schema defaults Vendor sync off and keeps enable and pause updates', () => {
  const Profile = require('../../api-server/models/profiles.model');
  assert.equal(new Profile({ type: 'vendor' }).isVendorSyncEnabled, false);
  for (const isVendorSyncEnabled of [true, false]) {
    const query = Profile.updateOne({ configId, profileId: 42 }, { $set: { isVendorSyncEnabled } });
    assert.deepEqual(query._castUpdate(query.getUpdate()), { $set: { isVendorSyncEnabled } });
  }
});

test('vendor schedules validate and dispatch into four distinct queue handlers', async () => {
  const cases = [
    ['Amazon Vendor Catalog & BSR Sync', 'cronVendorCatalogSync'],
    ['Amazon Vendor Purchase Orders Sync', 'cronVendorOrderSync'],
    ['Sync Vendor Inventory', 'cronGenerateVendorInventoryReport'],
    ['Sync Vendor Coupons', 'cronListVendorCouponFromAmazon'],
  ];
  let shadow = false;
  const calls = [];
  const controllers = Object.fromEntries(cases.map(([, name]) => [name, async () => { calls.push(name); return name; }]));
  const modules = {
    '../contracts/jobPayload': { validateJobPayload },
    '../queues/queueNames': { SP_API_TASKS },
    '../../shared/automationMode': { isShadowModeEnabled: () => shadow },
    '../../winston/cronAutomation/logger': { cron_logs() {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(read('queue-service/processors/spApi.processor.js'), {
    module,
    require: (name) => name.startsWith('../../api-server/controllers/') ? controllers : modules[name],
  });

  const processJob = module.exports.createSpApiProcessor();
  for (const [cronName, handler] of cases) {
    const schedule = resolveMigratedSchedule(cronName);
    assert.equal(schedule.family, 'sp-api');
    const job = { id: schedule.task, data: { task: schedule.task, scheduledFor: '2026-12-10T04:00:00Z', timeBlock: '20261210T04Z' } };
    shadow = true;
    assert.equal((await processJob(job)).dryRun, true);
    shadow = false;
    assert.equal((await processJob(job)).result, handler);
  }
  assert.deepEqual(calls, cases.map(([, handler]) => handler));
});

test('Vendor sales uses the authenticated scope and consults the exact profile grant before syncing', async () => {
  const source = read('api-server/controllers/productPerformance.controller.js');
  const start = source.indexOf('async function resolveProductPerformanceScope');
  const finish = source.indexOf('\n/**', start);
  const calls = [];
  const exports = {};
  let allowed = false;
  vm.runInNewContext(source.slice(start, finish) + '\n' + source.slice(source.indexOf('exports.syncVendorSales =')), {
    exports, mongoose, moment, ROLES: { SUPER_ADMIN: 'SUPER_ADMIN' },
    profileBasedPermissionSchema: { exists: async (filter) => { calls.push(['grant', filter]); return allowed; } },
    resolveVendorInventoryContext: async (configId, profileId) => {
      calls.push(['profile', String(configId), profileId]);
      return { profile: { configId, profileId }, isVendor: true, activeVendorCfg: true, vendorId: 'test-vendor' };
    },
    getVendorAccessToken: async () => ({ vendorAccessToken: 'mock' }),
    syncVendorSalesForRange: async () => { calls.push(['sync']); return { isSuccess: true, count: 1 }; },
  });
  const req = { user: { _id: 'test-user' }, organizationId: 'test-organization', config: { configId }, body: { profileId: 42 } };
  const res = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; } });
  const denied = res();
  await exports.syncVendorSales(req, denied);
  assert.equal(denied.code, 403);
  assert.deepEqual(calls.map(([kind]) => kind), ['grant']);
  assert.equal(calls[0][1].profileId, 42);
  assert.equal(calls[0][1].organizationId, req.organizationId);
  assert.equal(String(calls[0][1].configId), String(configId));

  allowed = true;
  const success = res();
  await exports.syncVendorSales(req, success);
  assert.equal(success.code, 200);
  assert.equal(success.body.count, 1);
  assert.deepEqual(calls.slice(-2), [['profile', String(configId), 42], ['sync']]);
});

test('Vendor OAuth claims pending Vendor state before any external token exchange', async () => {
  const source = read('api-server/controllers/config.controller.js');
  const start = source.indexOf('exports.amazonVendorCallback =');
  const end = source.indexOf('\nexports.', start + 1);
  const exports = {};
  let exchangeCount = 0;
  const lookups = [];
  vm.runInNewContext(source.slice(start, end), {
    exports, process: { env: {} },
    tempStateConfigSchema: {
      findOne: async (scope) => { lookups.push(scope); return { _id: 1, expiresAt: new Date(Date.now() + 60000) }; },
      updateOne: async (filter) => { lookups.push(filter); return { modifiedCount: 0 }; },
    },
    axios: { post: async () => { exchangeCount++; } },
  });
  const res = { redirect(url) { this.url = url; } };
  await exports.amazonVendorCallback({ query: { code: 'mock-code', state: 'mock-state' } }, res);
  assert.equal(lookups[0].type, 'VENDOR');
  assert.equal(lookups[1].type, 'VENDOR');
  assert.equal(lookups[1].isUsed.$ne, true);
  assert.equal(exchangeCount, 0);
  assert.match(res.url, /status=error/);
});

test('Vendor connection management requires access to the selected Vendor profile', async () => {
  const source = read('api-server/controllers/config.controller.js');
  const start = source.indexOf('async function getAuthorizedVendorProfile');
  const end = source.indexOf('\nexports.amazonVendorRedirect', start);
  const reads = [];
  let allowed = false;
  const authorize = vm.runInNewContext(source.slice(start, end) + '\ngetAuthorizedVendorProfile', {
    mongoose,
    ROLES: { SUPER_ADMIN: 'SUPER_ADMIN' },
    profileBasedPermissionSchema: { exists: async (filter) => { reads.push(filter); return allowed; } },
    profileSchema: { findOne: (filter) => ({ lean: async () => { reads.push(filter); return { configId, profileId: 42 }; } }) },
  });
  const req = { user: { _id: 'test-user' }, organizationId: 'test-organization' };
  assert.equal(await authorize(req, configId, 42), null);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].profileId, 42);
  assert.equal(reads[0].hasAccess, true);
  assert.equal(reads[0].organizationId, 'test-organization');
  allowed = true;
  assert.equal((await authorize(req, configId, 42)).profileId, 42);
  assert.ok(reads[2].type.test('Vendor'));
  assert.equal(reads[2].type.test('Seller'), false);
});
