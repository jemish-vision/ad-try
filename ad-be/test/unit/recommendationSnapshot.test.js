const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const statusModel = require("../../api-server/models/recommandationStatus.model");
const { syncRecommendationStatusIndex } = require("../../scripts/sync-recommendation-status-index");

const controller = fs.readFileSync(path.join(__dirname, "../../api-server/controllers/recommendation.controller.js"), "utf8");
const source = controller.slice(controller.indexOf("function recommendationStatusIdentity("));
const uniqueIdentity = statusModel.schema.indexes().find(([, options]) => options.unique)[0];

function fixture({ gridName = "Products", rows = [], writeError } = {}) {
    const profile = { configId: "698180fcc241e002c2b6f153", profileId: 2376610121042864, timezone: "Asia/Kolkata" };
    const rule = { ...profile, gridName, _id: "6b19479a7babee1d464ab819" };
    const writes = [];
    const history = [];
    const calls = [];
    const logs = [];
    const moment = () => ({ tz: () => ({ format: () => "07:30" }) });
    moment.tz = () => ({ format: () => "2026-12-10" });
    const exports = {
        async fetchRecommendationData(args) {
            calls.push(args);
            if (args.adType !== "SP") return { data: [] };
            if (!args.onBatch) return { data: rows };
            for (let start = 0; start < rows.length; start += args.batchSize) {
                await args.onBatch(rows.slice(start, start + args.batchSize));
            }
            return { data: [] };
        },
    };
    vm.runInNewContext(source, {
        exports, moment, AD_TYPE_COLLECTIONS: {},
        limit: callback => callback(),
        profileSchema: { find: () => ({ lean: async () => [profile] }) },
        recommendationRuleSchema: { find: () => ({ lean: async () => [rule] }) },
        recommandationStatusSchema: {
            async bulkWrite(ops) {
                writes.push(ops);
                if (writeError) throw writeError;
            },
        },
        cronJobHistorySchema: { create: async entry => { history.push(entry); } },
        cron_logs: entry => { logs.push(entry); },
    });
    return { run: exports.cronRecommendationSnapshot, writes, history, calls, logs, rule };
}

test("snapshot batches product ads and aligns every upsert with the unique index", async () => {
    const rows = Array.from({ length: 1201 }, (_, index) => ({
        campaignId: 9, adGroupId: 7, adId: index + 1, impressions: 42,
    }));
    const f = fixture({ rows });
    const result = await f.run();
    assert.equal(result.recordsCount, 1201);
    assert.deepEqual(f.writes.map(batch => batch.length), [500, 500, 201]);
    assert.deepEqual(f.calls.map(call => call.adType), ["SP", "SB", "SD"]);
    assert.ok(f.calls.every(call => call.preloadedRule === f.rule && call.includeSeenStatus === false));
    const operation = f.writes[0][0].updateOne;
    assert.deepEqual(Object.keys(operation.filter).sort(), Object.keys(uniqueIdentity).sort());
    assert.equal(operation.filter.adId, 1);
    assert.equal(f.writes[0][1].updateOne.filter.adId, 2);
    assert.equal(operation.update.$set.impression, 42);
    assert.equal(operation.update.$set.isNew, undefined);
    assert.equal(operation.update.$setOnInsert.isNew, true);
    assert.equal(f.history[0].status, "COMPLETED");
});

test("search-term identity includes the term and targeting text is mutable metadata", async () => {
    const f = fixture({ gridName: "Search Term", rows: [
        { campaignId: 9, adGroupId: 7, keywordId: 4, searchTerm: "red shoes", targeting: "shoes" },
        { campaignId: 9, adGroupId: 7, keywordId: 4, searchTerm: "blue shoes", targeting: "shoes" },
    ] });
    await f.run();
    assert.deepEqual(Array.from(f.writes[0], op => op.updateOne.filter.searchTerm), ["red shoes", "blue shoes"]);
    assert.equal(f.writes[0][0].updateOne.filter.targeting, undefined);
    assert.equal(f.writes[0][0].updateOne.update.$set.targeting, "shoes");
});

test("targeting retains the normal candidate resolver and bounds write batches", async () => {
    const f = fixture({ gridName: "Targeting", rows: Array.from({ length: 503 }, (_, id) => ({ targetId: String(id) })) });
    await f.run();
    assert.ok(f.calls.every(call => call.onBatch === undefined));
    assert.deepEqual(f.writes.map(batch => batch.length), [500, 3]);
});

test("snapshot records partial failures and attempts the remaining ad types", async () => {
    const f = fixture({ rows: [{ adId: 1 }], writeError: new Error("database write failed") });
    await assert.rejects(f.run(), /failed for 1 of 1 profiles/);
    assert.deepEqual(f.calls.map(call => call.adType), ["SP", "SB", "SD"]);
    assert.equal(f.history[0].status, "FAILED");
    assert.match(f.history[0].error, /SP Error: database write failed/);
    assert.equal(f.logs.some(log => log.message.includes("completed successfully")), false);
});

test("replacement uniqueness is created before the legacy index can be dropped", async () => {
    const legacy = "configId_1_profileId_1_ruleId_1_campaignId_1_adGroupId_1_keywordId_1_targetId_1_placement_1_searchTerm_1_reportDate_1";
    const calls = [];
    const collection = {
        async createIndex(key, options) {
            calls.push(options.name);
            assert.deepEqual(key, uniqueIdentity);
            assert.equal(options.unique, true);
            return options.name;
        },
        listIndexes: () => ({ toArray: async () => [{ name: legacy, unique: true }] }),
        async dropIndex(name) { calls.push(name); },
    };
    assert.equal((await syncRecommendationStatusIndex(collection)).droppedLegacy, true);
    assert.deepEqual(calls, ["recommendation_status_identity_v2", legacy]);

    calls.length = 0;
    collection.createIndex = async () => { throw new Error("index build failed"); };
    await assert.rejects(syncRecommendationStatusIndex(collection), /index build failed/);
    assert.deepEqual(calls, []);
});
