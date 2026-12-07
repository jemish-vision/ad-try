const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const moment = require('moment');
const jobs = require('../../worker-service/cronJobs.enum');
const { ROLES } = require('../../api-server/constants/roles');
const { historicalReportFilter } = require('../../api-server/helper/historicalSyncReports');
const queue = require('../../api-server/services/historicalSyncQueue.service');

const read = name => fs.readFileSync(require.resolve(`../../api-server/${name}`), 'utf8');
const config = read('controllers/config.controller');
const organization = read('controllers/organization.controller');
const reply = () => ({ status(code) { this.code = code; return this; }, send(body) { this.body = body; return this; } });
const objectIds = { Types: { ObjectId: { isValid: id => /^[a-f0-9]{24}$/.test(id) } } };
const configId = '111111111111111111111111';

function loadExport(source, name, dependencies) {
    const start = source.indexOf(`exports.${name} =`);
    const end = source.indexOf('\nexports.', start + 1);
    assert.ok(start >= 0);
    const context = { exports: {}, writeAuditEvent: async () => {}, ...dependencies };
    vm.runInNewContext(source.slice(start, end < 0 ? undefined : end), context);
    return context.exports[name];
}

test('approval endpoints use Super Admin middleware and the same import handler', () => {
    const routes = read('routes/config.route');
    const orgRoutes = read('routes/organization.route');
    assert.match(routes, /"\/executeSync", verifyToken, requireSuperAdmin, executeProfileSyncCron/);
    assert.match(routes, /"\/syncLast30Days", verifyToken, requireSuperAdmin, syncLast30Days/);
    assert.match(routes, /"\/getSyncRequests", verifyToken, requireSuperAdmin, getSyncRequests/);
    assert.match(orgRoutes, /"\/superAdmin\/executeProfileSyncCron", verifyToken, requireSuperAdmin, executeProfileSyncCron/);
    const { requireSuperAdmin } = require('../../api-server/middleware/superAdmin.auth');
    const denied = { status(code) { this.code = code; return this; }, json() {} };
    requireSuperAdmin({ role: { roleName: ROLES.ADMIN } }, denied, () => assert.fail('not Super Admin'));
    assert.equal(denied.code, 403);
});

test('Super Admin organization list exposes running profiles while keeping their sync IDs out of retries', async () => {
    const requests = [
        { _id: 'running-only', profileId: 1, groupId: 'catalog', requestStatus: 'IN_PROGRESS' },
        { _id: 'running-mixed', profileId: 2, groupId: 'catalog', requestStatus: 'IN_PROGRESS' },
        { _id: 'retry', profileId: 2, groupId: 'orders', requestStatus: 'FAILED' },
        { _id: 'pending', profileId: 3, groupId: 'orders', requestStatus: 'PENDING' },
        { _id: 'done', profileId: 4, groupId: 'orders', requestStatus: 'COMPLETED' },
    ].map(row => ({ ...row, userId: 'owner', configId, selectedSyncDays: 30 }));
    const query = (rows) => {
        const chain = { populate: () => chain, sort: () => chain, select: () => chain, lean: async () => rows };
        return chain;
    };
    const list = loadExport(organization, 'getAllOrganizationsForSuperAdmin', {
        ROLES,
        organizationSchema: { find: () => query([{ _id: 'org', userId: { _id: 'owner' } }]) },
        roleBasedPermissionSchema: { find: () => query([]) },
        profileBasedPermissionSchema: { find: () => query([]) },
        synchronizeDetailsSchema: { find: filter => query(requests.filter(row => filter.requestStatus.$in.includes(row.requestStatus))) },
        profileSchema: { find: () => query([]) },
        coreGroupSchema: { find: () => query([]) },
        write_logs() {},
    });
    const res = reply();
    await list({}, res);
    assert.equal(res.code, 200);
    const [org] = res.body.data;
    assert.equal(org.hasPendingSync, true);
    assert.deepEqual(Array.from(org.pendingSyncProfiles, row => ({
        id: row.profileId, active: row.hasInProgress, failed: row.hasFailed,
        syncIds: Array.from(row.syncIds), statuses: Array.from(row.selectedGroups, group => group.requestStatus),
    })), [
        { id: 1, active: true, failed: false, syncIds: [], statuses: ['IN_PROGRESS'] },
        { id: 2, active: true, failed: true, syncIds: ['retry'], statuses: ['IN_PROGRESS', 'FAILED'] },
        { id: 3, active: false, failed: false, syncIds: ['pending'], statuses: ['PENDING'] },
    ]);
});

test('saving Seller groups preserves unchanged approvals and stores choices under the selected configuration', async () => {
    const scope = { configId, profileId: 7, type: 'seller' };
    const records = [
        { ...scope, _id: 'kept', groupId: 'catalog', selectedSyncDays: 30, requestStatus: 'COMPLETED' },
        { ...scope, _id: 'removed', groupId: 'listing', selectedSyncDays: 30, requestStatus: 'PENDING' },
        { ...scope, _id: 'ads', type: 'ads', groupId: 'ads-group', selectedSyncDays: 30, requestStatus: 'PENDING' },
        { ...scope, _id: 'other', configId: '222222222222222222222222', groupId: 'listing', selectedSyncDays: 30, requestStatus: 'PENDING' }
    ];
    const matches = (record, filter) => Object.entries(filter).every(([key, value]) => {
        if (value?.$in) return value.$in.includes(record[key]);
        if (value?.$ne) return record[key] !== value.$ne;
        return record[key] === value;
    });
    const pendingWrites = [];
    let failWrite = true;
    const save = loadExport(config, 'saveSynchronizationDetails', {
        mongoose: { isValidObjectId: objectIds.Types.ObjectId.isValid },
        configSchema: { findById: () => ({ lean: async () => ({ organizationId: 'org' }) }) },
        canManageAdsConfig: req => req.organizationId === 'org',
        sellerOwnerScope: (organizationId, userId) => ({ organizationId, userId }),
        profileSchema: { findOne: () => ({ lean: async () => ({ advertiserId: 'merchant' }) }) },
        sellerConfigSchema: { exists: async filter => filter.configId === configId && filter.sellerId === 'merchant' },
        coreGroupSchema: { find: query => ({
            lean: async () => query.id.$in.map(id => ({ id, maxDays: 90 }))
        }) },
        synchronizeDetailsSchema: {
            find(filter) {
                const lean = async () => records.filter(record => matches(record, filter));
                return { lean, sort: () => ({ lean }) };
            },
            findOneAndUpdate(filter, update) {
                return { lean: async () => {
                    if (failWrite) throw new Error('fixture write failure');
                    pendingWrites.push(filter.groupId);
                    const record = { ...filter, ...update.$setOnInsert, _id: 'inserted' };
                    records.push(record);
                    return record;
                } };
            },
            async deleteMany(filter) {
                const ids = new Set(records.filter(record => matches(record, filter)).map(record => record._id));
                for (let index = records.length - 1; index >= 0; index--) {
                    if (ids.has(records[index]._id)) records.splice(index, 1);
                }
                return { deletedCount: ids.size };
            }
        },
        write_logs() {}
    });
    const request = { organizationId: 'org', user: { _id: 'user' },
        body: { ...scope, items: [{ groupId: 'catalog', selectedSyncDays: 30 }, { groupId: 'orders', selectedSyncDays: 60 }] } };
    const failed = reply();
    await save(request, failed);
    assert.equal(failed.code, 500);
    assert.deepEqual(records.map(row => row._id), ['kept', 'removed', 'ads', 'other']);
    failWrite = false;

    const saved = reply();
    await save(request, saved);
    assert.equal(saved.code, 200);
    assert.match(saved.body.message, /Pending Super Admin approval/);
    assert.deepEqual(pendingWrites, ['orders']);
    assert.deepEqual(Array.from(saved.body.data, row => [row.groupId, row.selectedSyncDays, row.requestStatus]),
        [['catalog', 30, 'COMPLETED'], ['orders', 60, 'PENDING']]);
    assert.deepEqual(records.map(row => row._id), ['kept', 'ads', 'other', 'inserted']);

    const denied = reply();
    await save({ ...request, organizationId: 'foreign' }, denied);
    assert.equal(denied.code, 403);
    assert.deepEqual(pendingWrites, ['orders']);
});

test('profile controls require access and an existing completed request for each enabled sync type', async () => {
    let access = false;
    let approved = [];
    const writes = [];
    const update = loadExport(config, 'updateProfileSyncSettings', {
        mongoose: objectIds, ROLES,
        profileBasedPermissionSchema: { exists: async () => access },
        sellerConfigSchema: { exists: async () => false },
        synchronizeDetailsSchema: {
            distinct: async (_field, filter) => {
                assert.equal(filter.configId, configId);
                assert.equal(filter.profileId, 7);
                assert.equal(filter.requestStatus, 'COMPLETED');
                return approved;
            },
            findOne: () => ({ lean: async () => null })
        },
        profileSchema: { updateOne: async (...args) => writes.push(args) },
        clearProfileCache: () => {}, clearActivePlanProfilesCache: () => {}, write_logs: () => {}
    });
    const invoke = async flags => {
        const res = reply();
        await update({ user: { _id: 'requester' }, body: { configId, profileId: 7, ...flags } }, res);
        return res.code;
    };
    assert.equal(await invoke({ isAdsSyncEnabled: true }), 403);
    access = true;
    assert.equal(await invoke({ isAdsSyncEnabled: true }), 403);
    approved = ['ads'];
    assert.equal(await invoke({ isAdsSyncEnabled: true, isSpSyncEnabled: true }), 403);
    assert.equal(writes.length, 0);
    assert.equal(await invoke({ isAdsSyncEnabled: false }), 200);
    assert.equal(await invoke({ isAdsSyncEnabled: true }), 200);
    assert.deepEqual(writes.map(([scope, update]) => [scope.configId, scope.profileId, update.$set.isAdsSyncEnabled]), [[configId, 7, false], [configId, 7, true]]);
});

test('connecting Seller can resume an approved profile but does not enable a new profile', async () => {
    const start = config.indexOf('async function resumeApprovedSellerSync(');
    const source = config.slice(start, config.indexOf('exports.amazonSPCallback =', start));
    let approved = false;
    const writes = [];
    const resume = vm.runInNewContext(`${source}\nresumeApprovedSellerSync`, {
        synchronizeDetailsSchema: { exists: async query => {
            assert.equal(query.configId, configId);
            assert.equal(query.profileId, 7);
            assert.equal(query.type, 'seller');
            assert.equal(query.requestStatus, 'COMPLETED');
            return approved;
        } },
        profileSchema: { updateOne: async (_, update) => writes.push(update.$set.isSpSyncEnabled) },
        clearProfileCache: async () => {}, clearActivePlanProfilesCache: async () => {}
    });
    await resume(configId, '7');
    assert.deepEqual(writes, []);
    approved = true;
    await resume(configId, '7');
    assert.deepEqual(writes, [true]);
});

test('historical windows have at most 30 inclusive days and no gaps across a leap year', () => {
    for (const [days, sizes] of [[1, [1]], [30, [30]], [60, [30, 30]], [90, [30, 30, 30]], [65, [30, 30, 5]], [180, [30, 30, 30, 30, 30, 30]]]) {
        const period = queue.historicalDateRange(days, moment('2024-03-02'));
        const chunks = queue.splitSyncDateRange(period.startDate, period.endDate);
        assert.equal(chunks[0].startDate, period.startDate);
        assert.equal(chunks.at(-1).endDate, '2024-03-01');
        assert.deepEqual(chunks.map(c => moment.utc(c.endDate).diff(moment.utc(c.startDate), 'days') + 1), sizes);
        chunks.slice(1).forEach((chunk, index) => {
            assert.equal(chunk.startDate, moment.utc(chunks[index].endDate).add(1, 'day').format('YYYY-MM-DD'));
        });
    }
    assert.throws(() => queue.historicalDateRange(0), /positive integer/);
    assert.throws(() => queue.splitSyncDateRange('2026-02-30', '2026-03-01'), /Invalid/);
    assert.deepEqual(queue.brandAnalyticsWeeks('2026-11-03', '2026-11-16'), [
        { startDate: '2026-11-01', endDate: '2026-11-07' },
        { startDate: '2026-11-08', endDate: '2026-11-14' },
    ]);
});

test('queue submits every report before polling, retries failures, and leaves timed-out reports resumable', async () => {
    const calls = [];
    const failures = [];
    const attempts = new Map();
    let clock = 0;
    const jobs = ['slow', 'broken', 'ready', 'inline', 'retry'].map(id => ({ id, isReport: id !== 'inline' }));
    const result = await queue.runHistoricalSyncQueue(jobs, {
        maxAttempts: 2, retryDelay: 10, timeout: 21, now: () => clock,
        wait: async ms => { clock += ms; },
        fail: async ({ id }, error) => failures.push([id, error]),
        execute: async ({ id }, phase) => {
            calls.push([id, phase, clock]);
            if (id === 'inline' || (id === 'ready' && phase === 'poll')) return { status: 'COMPLETED' };
            if (id === 'broken') throw new Error('Provider request failed');
            if (id === 'retry') {
                const count = (attempts.get(id) || 0) + 1;
                attempts.set(id, count);
                return { status: count > 1 ? 'COMPLETED' : 'FAILED' };
            }
            return { status: 'PENDING' };
        },
    });
    assert.deepEqual(calls.slice(0, 7), [
        ['slow', 'submit', 0], ['broken', 'submit', 0], ['ready', 'submit', 0],
        ['inline', undefined, 0], ['retry', 'submit', 0], ['slow', 'poll', 0], ['ready', 'poll', 0],
    ]);
    assert.equal(calls.filter(([id, phase]) => id === 'slow' && phase === 'submit').length, 1);
    assert.equal(calls.filter(([id, phase]) => id === 'broken' && phase === 'submit').length, 2);
    assert.deepEqual(result.map(item => item.status), ['FAILED', 'FAILED', 'COMPLETED', 'COMPLETED', 'COMPLETED']);
    assert.match(failures[0][1], /timed out.*resumed/);
    assert.deepEqual(failures[1], ['broken', 'Provider request failed']);
});

test('historical dispatch keeps separate window histories and skips completed chunks on replay', async () => {
    const start = organization.indexOf('const runReportCronByName');
    const end = organization.indexOf('\nexports.getUserOrganizations', start);
    const history = new Map();
    const key = data => [data.configId, data.profileId, data.cronName, data.startDate, data.endDate,
        data['details.historicalSyncRequestId'] ?? data.details?.historicalSyncRequestId,
        data['details.historicalSyncRequestVersion'] ?? data.details?.historicalSyncRequestVersion].join(':');
    const calls = [];
    const run = vm.runInNewContext(organization.slice(start, end) + '\nrunHistoricalCronChunk', {
        CRON_JOBS: jobs,
        getDatesBetween: () => [],
        cronJobHistorySchema: {
            findOne: query => ({ sort: () => ({ lean: async () => history.get(key(query)) }) }),
            create: async data => {
                const row = { ...data, _id: history.size + 1 };
                history.set(key(data), row);
                return row;
            },
            findById: id => ({ lean: async () => Array.from(history.values()).find(row => row._id === id) }),
            updateOne: async ({ _id }, { $set }) => Object.assign(Array.from(history.values()).find(row => row._id === _id), $set),
        },
        cronGenerateCampaignReport: async (_weekly, _biweekly, scope) => {
            calls.push([scope.cronjobid, scope.reportPhase]);
            if (scope.reportPhase === 'poll') Array.from(history.values()).find(row => row._id === scope.cronjobid).status = 'COMPLETED';
        },
    });
    const base = { configId, profileId: 7, reportName: jobs.CAMPAIGN_REPORT, syncRequestId: 'request',
        requestVersion: '2026-11-15T08:00:00.000Z', historyDate: '2026-11-16' };
    const first = { ...base, startDate: '2026-09-17', endDate: '2026-10-16' };
    const second = { ...base, startDate: '2026-10-17', endDate: '2026-11-15' };
    assert.equal((await run(first, 'submit')).status, 'PENDING');
    assert.equal((await run(second, 'submit')).status, 'PENDING');
    assert.equal((await run(first, 'poll')).status, 'COMPLETED');
    assert.equal((await run(first, 'submit')).status, 'COMPLETED');
    assert.deepEqual(calls, [[1, 'submit'], [2, 'submit'], [1, 'poll']]);
});

test('admin claims each request once, imports both account types and leaves failed groups retryable', async () => {
    const ids = ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccc'];
    const rows = [
        { _id: ids[0], profileId: 7, configId, groupId: 'CAMPAIGNS', type: 'ads', selectedSyncDays: 90, requestStatus: 'PENDING' },
        { _id: ids[1], profileId: 8, configId, groupId: 'ORDERS_AND_FINANCE', type: 'seller', selectedSyncDays: 180, requestStatus: 'FAILED' },
        { _id: ids[2], profileId: 8, configId, groupId: 'EMPTY', type: 'seller', selectedSyncDays: 30, requestStatus: 'PENDING' }
    ];
    const dispatches = [];
    const auditEvents = [];
    const flags = new Map();
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    const batchStart = organization.indexOf('async function executeHistoricalSyncBatch(');
    const batchEnd = organization.indexOf('\nexports.updateOrganizationBySuperAdmin', batchStart);
    const firstStart = organization.indexOf('const asyncReportCrons');
    const firstEnd = organization.indexOf('\nconst runReportCronByName', firstStart);
    const execute = vm.runInNewContext(organization.slice(firstStart, firstEnd) + '\n' +
        organization.slice(batchStart, batchEnd) + '\nexports.executeProfileSyncCron', {
        exports: {}, CRON_JOBS: jobs,
        ...queue,
        runHistoricalSyncQueue: (work, options) => queue.runHistoricalSyncQueue(work, { ...options, maxAttempts: 1 }),
        mongoose: objectIds,
        writeAuditEvent: async event => auditEvents.push(event),
        synchronizeDetailsSchema: {
            findOneAndUpdate: (filter, update) => ({ lean: async () => {
                const row = rows.find(r => r._id === filter._id && filter.requestStatus.$in.includes(r.requestStatus));
                return row && Object.assign(row, update.$set);
            } }),
            findByIdAndUpdate: async (id, update) => Object.assign(rows.find(r => r._id === id), update.$set)
        },
        profileSchema: {
            findOne: () => ({ lean: async () => ({ timezone: 'UTC' }) }),
            updateOne: async (scope, update) => flags.set(scope.profileId, update.$set)
        },
        clearProfileCache: () => {}, clearActivePlanProfilesCache: () => {}, write_logs: () => {},
        moment: () => require('moment-timezone').utc('2026-11-16'),
        historicalReportFilter, reportDetailsSchema: { find: filter => {
            assert.deepEqual(filter.name.$nin, [jobs.BEST_PERFORMER_REPORT, jobs.KEYWORD_ANALYSIS_REPORT]);
            return { lean: async () => filter.groupId === 'EMPTY' ? [] : filter.groupId === 'CAMPAIGNS'
                ? [{ name: jobs.CAMPAIGN_REPORT }] : [{ name: jobs.ORDER_LISTING }, { name: jobs.SALES_REPORT }] };
        } },
        runHistoricalCronChunk: async (settings, phase) => {
            const name = settings.reportName;
            const profile = rows.find(row => row.profileId === settings.profileId);
            assert.equal(profile.requestStatus, 'IN_PROGRESS');
            assert.equal(flags.get(settings.profileId)[profile.type === 'ads' ? 'isAdsSyncEnabled' : 'isSpSyncEnabled'], true);
            dispatches.push([name, settings.startDate, settings.endDate, phase]);
            return { status: name === jobs.ORDER_LISTING ? 'FAILED' : 'COMPLETED' };
        },
        cron_logs: ({ message }) => { if (message.includes('Sync batch completed')) finish(); }
    });
    const res = reply();
    await execute({ body: { syncIds: [...ids, ids[0]] } }, res);
    assert.equal(res.code, 200);
    await finished;
    assert.deepEqual(rows.map(row => row.requestStatus), ['COMPLETED', 'FAILED', 'FAILED']);
    assert.deepEqual(auditEvents.map(row => row.event), [
        'HISTORICAL_SYNC_ACCEPTED', 'HISTORICAL_SYNC_ACCEPTED', 'HISTORICAL_SYNC_ACCEPTED',
        'HISTORICAL_SYNC_COMPLETED', 'HISTORICAL_SYNC_FAILED', 'HISTORICAL_SYNC_FAILED'
    ]);
    assert.equal(auditEvents.filter(row => row.outcome === 'FAILED').length, 2);
    assert.equal(auditEvents[3].operationId, auditEvents[0].operationId);
    assert.ok(auditEvents[3].operationId.endsWith(ids[0]));
    assert.notEqual(auditEvents[0].operationId, auditEvents[1].operationId);
    assert.equal(dispatches.length, 15);
    assert.deepEqual(dispatches.slice(0, 3), [
        [jobs.CAMPAIGN_REPORT, '2026-08-18', '2026-09-16', 'submit'],
        [jobs.CAMPAIGN_REPORT, '2026-09-17', '2026-10-16', 'submit'],
        [jobs.CAMPAIGN_REPORT, '2026-10-17', '2026-11-15', 'submit'],
    ]);
    assert.equal(dispatches[3][0], jobs.ORDER_LISTING);
    assert.equal(dispatches.at(-1)[0], jobs.SALES_REPORT);
    assert.equal(dispatches.at(-1)[2], '2026-11-15');
    const replay = reply();
    await execute({ body: { syncIds: [ids[0]] } }, replay);
    assert.equal(replay.code, 404);
});

test('listing crons run once as snapshots across the full range and heartbeat updates progress', async () => {
    const id = 'dddddddddddddddddddddddd';
    const rows = [
        { _id: id, profileId: 9, configId, groupId: 'CAMPAIGNS', type: 'ads', selectedSyncDays: 90, requestStatus: 'PENDING' },
    ];
    const dispatches = [];
    const progressUpdates = [];
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    const batchStart = organization.indexOf('async function executeHistoricalSyncBatch(');
    const batchEnd = organization.indexOf('\nexports.updateOrganizationBySuperAdmin', batchStart);
    const firstStart = organization.indexOf('const asyncReportCrons');
    const firstEnd = organization.indexOf('\nconst runReportCronByName', firstStart);
    const execute = vm.runInNewContext(organization.slice(firstStart, firstEnd) + '\n' +
        organization.slice(batchStart, batchEnd) + '\nexports.executeProfileSyncCron', {
        exports: {}, CRON_JOBS: jobs,
        ...queue,
        runHistoricalSyncQueue: (work, options) => queue.runHistoricalSyncQueue(work, { ...options, maxAttempts: 1 }),
        mongoose: objectIds,
        writeAuditEvent: async () => {},
        synchronizeDetailsSchema: {
            findOneAndUpdate: (filter, update) => ({ lean: async () => {
                const row = rows.find(r => r._id === filter._id && filter.requestStatus.$in.includes(r.requestStatus));
                return row && Object.assign(row, update.$set);
            } }),
            updateOne: async (filter, update) => { progressUpdates.push([filter._id, update.$set.updatedAt]); },
            findByIdAndUpdate: async (syncId, update) => Object.assign(rows.find(r => r._id === syncId), update.$set)
        },
        profileSchema: {
            findOne: () => ({ lean: async () => ({ timezone: 'UTC' }) }),
            updateOne: async () => {}
        },
        clearProfileCache: () => {}, clearActivePlanProfilesCache: () => {}, write_logs: () => {},
        moment: () => require('moment-timezone').utc('2026-11-16'),
        historicalReportFilter, reportDetailsSchema: { find: () => ({ lean: async () => [
            { name: jobs.CAMPAIGN_LISTING },
            { name: jobs.PRODUCT_ADS_LISTING },
            { name: jobs.CAMPAIGN_REPORT },
        ] }) },
        runHistoricalCronChunk: async (settings, phase) => {
            dispatches.push([settings.reportName, settings.startDate, settings.endDate, phase]);
            return { status: 'COMPLETED' };
        },
        cron_logs: ({ message }) => { if (message.includes('Sync batch completed')) finish(); }
    });
    const res = reply();
    await execute({ body: { syncIds: [id] } }, res);
    assert.equal(res.code, 200);
    await finished;
    assert.equal(rows[0].requestStatus, 'COMPLETED');
    assert.deepEqual(dispatches, [
        [jobs.CAMPAIGN_LISTING, '2026-08-18', '2026-11-15', undefined],
        [jobs.PRODUCT_ADS_LISTING, '2026-08-18', '2026-11-15', undefined],
        [jobs.CAMPAIGN_REPORT, '2026-08-18', '2026-09-16', 'submit'],
        [jobs.CAMPAIGN_REPORT, '2026-09-17', '2026-10-16', 'submit'],
        [jobs.CAMPAIGN_REPORT, '2026-10-17', '2026-11-15', 'submit'],
    ]);
    assert.equal(progressUpdates.length, 1);
    assert.equal(progressUpdates[0][0], id);
});

test('cronListCampaignsFromAmazon tolerates transient status history errors without leaving cronjobid PENDING', async () => {
    const campaignSource = read('controllers/campaign.controller');
    const fn = campaignSource.slice(
        campaignSource.indexOf('exports.cronListCampaignsFromAmazon ='),
        campaignSource.indexOf('async function processSPCampaigs('),
    );
    const updates = [];
    const logs = [];
    const context = {
        exports: {}, global: {}, process: { env: { AMS_V2_CHANGE_HISTORY_ENABLED: 'true' } }, Number, String, Date, Promise, moment,
        limit: fnArg => fnArg(),
        cron_logs: entry => logs.push(entry),
        getAllowedSyncProfiles: async () => [{ profileId: 123, configId: String(configId) }],
        profileSchema: { find: () => ({ lean: async () => [{ _id: configId, configId, profileId: 123, name: 'CK', timezone: 'UTC' }] }) },
        getAccessToken: async () => ({ adsAccessToken: 'tok' }),
        processSPCampaigs: async () => {},
        processSBCampaigs: async () => {},
        processSDCampaigs: async () => {},
        syncProfileCampaignStatusHistory: async () => { throw new Error('Amazon is currently busy processing data for this profile.'); },
        syncProfileEntityChangeHistory: async () => ({ unmapped: 2 }),
        cronJobHistorySchema: {
            findByIdAndUpdate: async (id, update) => updates.push([id, update]),
            findOneAndUpdate: () => ({ lean: async () => ({}) }),
        },
    };
    vm.runInNewContext(fn, context);
    await context.exports.cronListCampaignsFromAmazon({ configId, profileId: 123, cronjobid: 'hist-1', dates: ['2026-12-01'] });
    assert.deepEqual(updates.map(([id, u]) => [id, { ...u }]), [['hist-1', { status: 'COMPLETED' }]]);
    assert.ok(logs.some(entry => entry.log_type === 'warn' && entry.message.includes('Amazon is currently busy')));
    assert.ok(logs.some(entry => entry.log_type === 'warn' && entry.message.includes('2 unmapped event')));
});

test('historical sync queue activates background-worker context for amazonAxios rate-limit waits', async () => {
    const executionContext = require('../../api-server/helper/executionContext');
    const amazonAxiosSource = read('helper/amazonAxios');
    const fnStart = amazonAxiosSource.indexOf('function isBackgroundWorkerExecution(');
    const fnEnd = amazonAxiosSource.indexOf('\namazonAxios.interceptors', fnStart);
    const isBackgroundWorkerExecution = vm.runInNewContext(
        `${amazonAxiosSource.slice(fnStart, fnEnd)}\nisBackgroundWorkerExecution`,
        {
            isBackgroundWorkerContextActive: executionContext.isBackgroundWorkerContextActive,
            process: { env: {}, argv: ['node', 'app.js'] },
        },
    );

    assert.equal(executionContext.isBackgroundWorkerContextActive(), false);
    assert.equal(isBackgroundWorkerExecution({}), false);

    let observedInTask = null;
    await queue.runHistoricalSyncQueue([{ id: 'bg-check', isReport: false }], {
        execute: async () => {
            await Promise.resolve();
            observedInTask = {
                active: executionContext.isBackgroundWorkerContextActive(),
                detected: isBackgroundWorkerExecution({}),
                explicitFalse: isBackgroundWorkerExecution({ meta: { isBackgroundWorker: false } }),
            };
            return { status: 'COMPLETED' };
        },
        fail: async () => {},
    });

    assert.deepEqual(observedInTask, { active: true, detected: true, explicitFalse: false });
    assert.equal(executionContext.isBackgroundWorkerContextActive(), false);
});
