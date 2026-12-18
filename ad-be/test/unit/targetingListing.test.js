const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createListingCheckpointStore, runNextTokenStage, runOffsetStage } = require('../../api-server/helper/listingCheckpoint.helper');

const controller = fs.readFileSync(require.resolve('../../api-server/controllers/targeting.controller'), 'utf8');
const listingCode = controller.slice(controller.indexOf('exports.cronListTargetingFromAmazon ='), controller.indexOf('async function fetchSDTargetsPage('));
const marketUnavailable = 'Marketplace A17E79C6D8DWNP do not have access to Sponsored Brands product targeting functionality';
const profile = { configId: 'config', profileId: 42, name: 'Test profile', timezone: 'UTC' };

function listingFixture(sponsoredBrandsTargets) {
  const logs = [];
  const calls = [];
  const statuses = [];
  class CronHistory {
    _id = 'scheduled';
    async save() {}
    static findById() { return { select: () => ({ lean: async () => ({}) }) }; }
    static async findByIdAndUpdate(_id, update) {
      if (update.status) statuses.push(update);
    }
  }
  const ctx = {
    exports: {}, global: {}, process: { env: { BATCH: '100' } },
    getAllowedSyncProfiles: async () => [profile], profileSchema: { find: () => ({ lean: async () => [profile] }) },
    profileLimit: callback => callback(), getAccessToken: async () => ({ adsAccessToken: 'mock' }),
    getProfile: async () => ({ amazonUrl: 'https://example.invalid' }),
    moment: { tz: () => ({ format: () => '2026-12-10' }) },
    cronJobHistorySchema: CronHistory, createListingCheckpointStore, runNextTokenStage, runOffsetStage,
    retryWithBackoff: callback => callback(), getAxiosErrorMessage: error => error.response?.data?.details || error.message,
    resolveTargeting: () => ({ targeting: 'example' }),
    sbTargetingSchema: {}, sbCampaignSchema: {}, parallelBulkWrite: async () => {},
    cron_logs: entry => { logs.push(entry); },
    amazonAxios: async request => {
      const resource = new URL(request.url).pathname;
      calls.push([resource, request.data?.nextToken]);
      if (resource === '/sb/targets/list') return sponsoredBrandsTargets(request.data);
      return { status: 200, data: resource === '/sb/keywords' ? [] : {} };
    },
    fetchSDTargetsPage: async () => async () => {
      calls.push(['/sd/targets', undefined]);
      return { targetingClauses: [] };
    },
  };
  vm.runInNewContext(listingCode, ctx);
  return { run: ctx.exports.cronListTargetingFromAmazon, calls, logs, statuses };
}

function badRequest(details, status = 400) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { details } } });
}

test('explicit SB marketplace limitation completes the historical listing after checking SD', async () => {
  const fixture = listingFixture(() => { throw badRequest(marketUnavailable); });
  await fixture.run({ ...profile, cronjobid: 'historical' });
  assert.deepEqual(fixture.calls.map(([resource]) => resource), ['/sp/keywords/list', '/sp/targets/list', '/sb/keywords', '/sb/targets/list', '/sd/targets']);
  assert.deepEqual(fixture.statuses.map(update => update.status), ['COMPLETED']);
  assert.ok(fixture.logs.some(log => log.message.includes('SB product targeting unavailable')));
});

test('an unrelated historical listing 400 fails the history and omits aggregate success', async () => {
  const fixture = listingFixture(() => { throw badRequest('Other invalid request'); });
  await fixture.run({ ...profile, cronjobid: 'historical' });
  assert.deepEqual(fixture.statuses.map(update => [update.status, update.error]), [['FAILED', 'Other invalid request']]);
  assert.ok(!fixture.logs.some(log => log.message.includes('successfully')));
  assert.ok(!fixture.calls.some(([resource]) => resource === '/sd/targets'));
});

test('a listing service failure propagates to the regular worker', async () => {
  const fixture = listingFixture(() => { throw badRequest(marketUnavailable, 503); });
  await assert.rejects(fixture.run(profile), /status code 503/);
  assert.deepEqual(fixture.statuses.map(update => update.status), ['FAILED']);
  assert.ok(!fixture.logs.some(log => log.message.includes('successfully')));
});

test('SB listing follows all pages when supported', async () => {
  const fixture = listingFixture(({ nextToken }) => ({ status: 200, data: nextToken ? { targets: [{ targetId: 7 }] } : { nextToken: 'next' } }));
  await fixture.run(profile);
  assert.deepEqual(fixture.calls.filter(([resource]) => resource === '/sb/targets/list'), [['/sb/targets/list', undefined], ['/sb/targets/list', 'next']]);
  assert.deepEqual(fixture.statuses.map(update => update.status), ['COMPLETED']);
});

test('SB listing surfaces a partial page failure even when its text matches the marketplace limitation', async () => {
  const fixture = listingFixture(({ nextToken }) => {
    if (nextToken) throw badRequest(marketUnavailable);
    return { status: 200, data: { nextToken: 'next' } };
  });
  await assert.rejects(fixture.run(profile), /status code 400/);
  assert.deepEqual(fixture.statuses.map(update => update.status), ['FAILED']);
});
