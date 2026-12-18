const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

test('notification page uses deterministic order and counts legacy missing seen as unread', async () => {
  const source = fs.readFileSync(require.resolve('../../api-server/controllers/customer.controller'), 'utf8');
  const start = source.indexOf('exports.getadsNotification');
  const end = source.indexOf('exports.readAdsNotification', start);
  const scope = { configId: 'account', profileId: 42 };
  const counts = [];
  const page = [{ notificationTitle: 'legacy record without seen' }];
  const collection = {
    find(filter) {
      assert.deepEqual({ ...filter }, scope);
      return {
        sort(order) { assert.deepEqual({ ...order }, { createdAt: -1, _id: -1 }); return this; },
        skip(offset) { assert.equal(offset, 10); return this; },
        limit(size) { assert.equal(size, 10); return this; },
        async toArray() { return page; },
      };
    },
    async countDocuments(filter) {
      counts.push(JSON.parse(JSON.stringify(filter)));
      return filter.seen ? 4 : 11;
    },
  };
  const context = { exports: {}, adNotificationSchema: { collection } };
  vm.runInNewContext(source.slice(start, end), context);
  const res = { status(code) { assert.equal(code, 200); return this; }, send(body) { this.body = body; } };
  await context.exports.getadsNotification({ config: { configId: scope.configId }, body: { profileId: scope.profileId, pageNo: 2 } }, res);
  assert.deepEqual(counts, [scope, { ...scope, seen: { $ne: true } }]);
  assert.deepEqual(res.body.data, page);
  assert.equal(res.body.totalRecords, 11);
  assert.equal(res.body.totalUnseen, 4);
  assert.equal(res.body.totalPages, 2);
});
