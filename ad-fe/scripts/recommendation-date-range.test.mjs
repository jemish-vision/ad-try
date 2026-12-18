import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { normalizeRecommendationDateRange as normalize, recommendationDateRangePayload as payload } from '../src/layout/views/recommandation/recommendationDateRange.mjs';
const require = createRequire(import.meta.url);
const parser = require('@babel/parser');
const base = new URL('../src/layout/views/recommandation/', import.meta.url);
function callback(file, name, context) {
  const source = fs.readFileSync(new URL(file, base), 'utf8');
  const ast = parser.parse(source, { sourceType: 'module', plugins: ['jsx'] });
  let fn;
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id?.name === name) fn = node.init.type === 'CallExpression' ? node.init.arguments[0] : node.init;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(ast);
  assert.ok(fn, name);
  return vm.runInNewContext(`(${source.slice(fn.start, fn.end)})`, context);
}
const range = ['2026-11-01', '2026-11-07'];
const later = ['2026-11-08', '2026-11-14'];
const datePayload = payload(range);
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('unset date override preserves rule defaults', () => assert.deepEqual(payload(null), {}));
test('local calendar dates serialize without UTC shifts', () => assert.deepEqual(payload([new Date(2026, 10, 1, 0, 1), new Date(2026, 10, 7, 23, 59)]), { fromDate: '2026-11-01', toDate: '2026-11-07' }));
test('same-day date selection is valid', () => assert.deepEqual(payload(['2026-11-01', '2026-11-01']), { fromDate: '2026-11-01', toDate: '2026-11-01' }));
test('invalid and reversed ranges cannot become API date filters', () => {
  for (const invalid of [undefined, [], ['2026-11-01'], ['bad', 'bad'], ['2026-02-31', '2026-03-02'], later.toReversed()]) assert.equal(normalize(invalid), null);
});
test('normalization never mutates caller dates', () => {
  const original = [new Date(2026, 10, 1), new Date(2026, 10, 7)];
  const normalized = normalize(original);
  normalized[0].setDate(12);
  assert.equal(original[0].getDate(), 1);
});
function pageDateFixture(current = null) {
  const changes = [];
  const context = {
    normalizeRecommendationDateRange: normalize, recommendationDateRangePayload: payload,
    datePayload: payload(current), listRequestRef: { current: 0 }, initialDetailRequestRef: { current: 0 },
  };
  for (const name of ['setItemLoadingId', 'setModalLoading', 'setRecommendations', 'setRecommendationDateRange']) context[name] = value => changes.push([name, value]);
  return { run: callback('Recommandation.js', 'handleRecommendationDateChange', context), changes, context };
}
test('clearing an already-unset date filter does not erase the list', () => {
  const f = pageDateFixture(); f.run(null);
  assert.equal(f.changes.length, 0); assert.equal(f.context.listRequestRef.current, 0);
});
test('applying the same effective date range is a no-op', () => {
  const f = pageDateFixture(range); f.run(normalize(range));
  assert.equal(f.changes.length, 0);
});
test('partial date selection does not reset a valid override', () => {
  const f = pageDateFixture(range); f.run([new Date(2026, 10, 2), null]);
  assert.equal(f.changes.length, 0);
});
test('date override invalidates prior requests and reset returns to rule defaults', () => {
  const f = pageDateFixture(range); f.run(null);
  assert.equal(f.context.listRequestRef.current, 1);
  assert.equal(f.context.initialDetailRequestRef.current, 1);
  assert.equal(f.changes.at(-1)[0], 'setRecommendationDateRange');
  assert.equal(f.changes.at(-1)[1], null);
});
function listFixture() {
  const old = deferred(), oldCalls = [], newCalls = [], commits = [];
  const refs = { listRequestRef: { current: 0 }, requestScopeRef: { current: 'old' } };
  const baseContext = {
    ...refs, dispatch() {}, handleLoader: v => v, t: v => v, console,
    setLoading() {}, setRecommendations: rows => commits.push(rows), setTagOptions() {}, setAppliedTagIds() {},
    listPage: 1, listPerPage: 25, appliedGridNames: [], appliedActions: [], appliedTagIds: [],
    setListPagination() {}, setListPage() {},
    ApiGetRecommendationTags: async () => ({ isSuccess: true, data: [] }), Toast: { error: text => { throw Error(text); } },
  };
  const first = callback('Recommandation.js', 'fetchRecommendations', { ...baseContext,
    selectedCampaign: { profileSendID: 1 }, requestScope: 'old', datePayload,
    ApiGetRecommendation: body => { oldCalls.push(body); return old.promise; },
  });
  const second = callback('Recommandation.js', 'fetchRecommendations', { ...baseContext,
    selectedCampaign: { profileSendID: 2 }, requestScope: 'new', datePayload: payload(later),
    ApiGetRecommendation: async body => { newCalls.push(body); return { isSuccess: true, data: ['new rows'] }; },
  });
  return { old, refs, first, second, oldCalls, newCalls, commits };
}
test('list sends selected range and a stale profile/date response cannot replace newer rows', async () => {
  const f = listFixture(); const oldRequest = f.first();
  f.refs.requestScopeRef.current = 'new'; await f.second();
  f.old.resolve({ isSuccess: true, data: ['old rows'] }); await oldRequest;
  assert.equal(f.oldCalls[0].fromDate, range[0]); assert.equal(f.newCalls[0].fromDate, later[0]);
  assert.equal(f.commits.length, 1); assert.equal(f.commits[0][0], 'new rows');
});
test('detail prefetch inherits selected dates and ignores a stale response', async () => {
  const pending = deferred(), calls = [], snapshots = [];
  const context = {
    itemLoadingId: null, initialDetailRequestRef: { current: 0 }, requestScopeRef: { current: 'current' }, requestScope: 'current',
    selectedCampaign: { profileSendID: 1 }, datePayload, recommendationDateRange: normalize(range),
    getInitialRecommendationDetailParams: () => ({ page: 1, perPage: 25 }),
    setItemLoadingId() {}, setModalLoading() {}, setModalData: data => snapshots.push(data), setShowModal() {},
    ApiGetRecommendationData: (_id, body) => { calls.push(body); return pending.promise; }, Toast: { error() {} }, console, t: v => v,
  };
  const run = callback('Recommandation.js', 'fetchRecommendationData', context)({ _id: 'rule' });
  assert.equal(calls[0].fromDate, range[0]); assert.equal(calls[0].toDate, range[1]);
  context.requestScopeRef.current = 'different'; pending.resolve({ isSuccess: true, rule: {}, data: ['old'] }); await run;
  assert.equal(snapshots.length, 0);
});
test('modal date change clears old data and propagates the exact same range to parent and API', async () => {
  const calls = [];
  const context = {
    normalizeRecommendationDateRange: normalize, effectiveDateRangeRef: { current: null }, selectAllRequestRef: { current: 0 }, allFetchedDataRef: { current: ['old'] },
    perPage: 25, historyFilter: 'all', onDateRangeChange: range => calls.push(['parent', payload(range)]),
    fetchData: (_page, _size, range) => calls.push(['api', payload(range)]),
  };
  for (const name of ['setDateRange','setHasDateOverride','setSelectAllLoading','setSelectedRows','setCurrentPage','setInternalData','setTotalAllRecords','setTotalRecords','setLatestNewCount']) context[name] = value => calls.push([name, value]);
  await callback('RecommendationModal.js', 'handleDateChange', context)(normalize(later));
  assert.deepEqual(calls.find(c => c[0] === 'parent')[1], payload(later));
  assert.deepEqual(calls.find(c => c[0] === 'api')[1], payload(later));
  assert.equal(context.allFetchedDataRef.current, null);
  assert.equal(calls.find(c => c[0] === 'setTotalRecords')[1], 0);
});
test('select-all response for an old date range cannot repopulate selection', async () => {
  const pending = deferred(), selected = [];
  const context = {
    totalCount: 99, isAllTotalSelected: false, allFetchedDataRef: { current: null }, transformedData: [],
    snapshot: { rule: { _id: 'rule' } }, internalRule: {}, profileId: 1, gridName: 'Campaign', targetingServerPaginated: false, perPage: 25, dateRange: normalize(range), effectiveDateRangeRef: { current: normalize(range) }, historyFilter: 'all',
    selectAllRequestRef: { current: 0 }, detailRequestRef: { current: 1 }, selectionScopeRef: { current: 'old' },
    viewKeyRef: { current: 'view' }, viewKey: 'view', setSelectAllLoading() {},
    toYMD: date => payload([date, date]).fromDate, ApiGetRecommendationData: () => pending.promise,
    setSelectedRows: rows => selected.push(rows), refreshCheckboxCells() {}, Toast: { error() {} }, console, t: v => v,
  };
  const run = callback('RecommendationModal.js', 'handleSelectAllPagesToggle', context)();
  await tick(); context.selectionScopeRef.current = 'new';
  pending.resolve({ isSuccess: true, data: [{ campaignId: 1 }] }); await run;
  assert.equal(selected.length, 0);
});

function modalFetchFixture({ override = null, pending = null } = {}) {
  const calls = [], loading = [], selected = [], dates = [];
  const context = {
    snapshot: { rule: { _id: 'rule', reportDate: 'LIFETIME' } }, internalRule: {}, profileId: 1,
    gridName: 'Campaign', targetingServerPaginated: false, targetingFilters: {},
    perPage: 25, dateRange: normalize(range), historyFilter: 'all', viewKey: 'view', viewKeyRef: { current: 'view' },
    effectiveDateRangeRef: { current: normalize(override) }, detailRequestRef: { current: 0 }, selectAllRequestRef: { current: 0 },
    detailQueryRef: { current: null }, lastRequestedTargetingFilterRef: { current: null }, allFetchedDataRef: { current: null },
    normalizeRecommendationDateRange: normalize, toYMD: date => payload([date, date]).fromDate,
    setSelectAllLoading: value => loading.push(value), setSelectedRows: rows => selected.push(rows),
    setDateRange: value => dates.push(value),
    ApiGetRecommendationData: (_id, body) => {
      calls.push(body);
      return pending ? pending.promise : Promise.resolve({ isSuccess: true, data: [], totalRecords: 0, newCount: 0,
        rule: { _id: 'rule', reportDate: 'LIFETIME', fromDate: '2026-11-23', toDate: '2026-11-23' } });
    },
    Toast: { error() {} }, console, t: value => value,
  };
  for (const name of ['setDateLoading','setInternalData','setTotalAllRecords','setLatestNewCount','setTotalRecords','setCurrentPage','setPerPage','setInternalRule','setLoadedTargetingFilterKey']) context[name] = () => {};
  return { context, calls, loading, selected, dates, run: callback('RecommendationModal.js', 'fetchData', context) };
}
test('default lifetime refresh and pagination omit dates despite displayed rule dates', async () => {
  const f = modalFetchFixture();
  await f.run(1, 25, normalize(range), 'all');
  await f.run(2, 25, normalize(range), 'all');
  for (const body of f.calls) {
    assert.equal(Object.hasOwn(body, 'fromDate'), false);
    assert.equal(Object.hasOwn(body, 'toDate'), false);
  }
  assert.equal(f.dates.length, 2);
  assert.equal(f.dates[0][0], null);
  assert.equal(f.dates[0][1], null);
});
test('lifetime explicit override sends dates and reset returns requests to unbounded rule defaults', async () => {
  const f = modalFetchFixture({ override: later });
  await f.run();
  assert.equal(f.calls[0].fromDate, later[0]);
  assert.equal(f.calls[0].toDate, later[1]);
  f.context.effectiveDateRangeRef.current = null;
  await f.run();
  assert.equal(Object.hasOwn(f.calls[1], 'fromDate'), false);
  assert.equal(Object.hasOwn(f.calls[1], 'toDate'), false);
});
test('default lifetime select-all omits dates', async () => {
  const f = modalFetchFixture();
  const pending = deferred();
  Object.assign(f.context, { totalCount: 30, isAllTotalSelected: false, transformedData: [],
    selectionScopeRef: { current: 'scope' }, refreshCheckboxCells() {},
    ApiGetRecommendationData: (_id, body) => { f.calls.push(body); return pending.promise; } });
  const selecting = callback('RecommendationModal.js', 'handleSelectAllPagesToggle', f.context)();
  assert.equal(Object.hasOwn(f.calls[0], 'fromDate'), false);
  assert.equal(Object.hasOwn(f.calls[0], 'toDate'), false);
  f.context.selectAllRequestRef.current++;
  pending.resolve({ isSuccess: true, data: [] }); await selecting;
});
test('pagination or refresh cancels pending select-all, clears its spinner, and rejects its stale rows', async () => {
  const f = modalFetchFixture();
  const old = deferred();
  let request = 0;
  Object.assign(f.context, { totalCount: 30, isAllTotalSelected: false, transformedData: [],
    selectionScopeRef: { current: 'scope' }, refreshCheckboxCells() {},
    ApiGetRecommendationData: (_id, body) => {
      f.calls.push(body);
      return ++request === 1 ? old.promise : Promise.resolve({ isSuccess: true, data: [], totalRecords: 0 });
    } });
  const selecting = callback('RecommendationModal.js', 'handleSelectAllPagesToggle', f.context)();
  assert.equal(f.loading.at(-1), true);
  await f.run(2);
  assert.equal(f.loading.at(-1), false);
  old.resolve({ isSuccess: true, data: [{ campaignId: 1 }] }); await selecting;
  assert.equal(f.selected.length, 0);
  assert.equal(f.loading.at(-1), false);
});
test('modal Reset clears effective override before request and propagates default mode to the page', async () => {
  const calls = [];
  const context = {
    normalizeRecommendationDateRange: normalize, effectiveDateRangeRef: { current: normalize(later) },
    selectAllRequestRef: { current: 0 }, allFetchedDataRef: { current: [] }, perPage: 25, historyFilter: 'all',
    onDateRangeChange: range => calls.push(['parent', range]),
    fetchData: () => calls.push(['api', context.effectiveDateRangeRef.current]),
  };
  for (const name of ['setDateRange','setHasDateOverride','setSelectAllLoading','setSelectedRows','setCurrentPage','setInternalData','setTotalAllRecords','setTotalRecords','setLatestNewCount']) context[name] = () => {};
  await callback('RecommendationModal.js', 'handleDateChange', context)(null);
  assert.equal(calls[0][1], null);
  assert.equal(calls[1][1], null);
});
test('missing profile releases the list loader instead of retaining a canceled scope', async () => {
  const loading = [], dispatched = [];
  const fn = callback('Recommandation.js', 'fetchRecommendations', {
    selectedCampaign: {}, setLoading: value => loading.push(value),
    dispatch: value => dispatched.push(value), handleLoader: value => ({ loading: value }),
  });
  await fn();
  assert.equal(loading.at(-1), false);
  assert.equal(dispatched.at(-1).loading, false);
});
