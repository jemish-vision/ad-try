const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const models = require("../../ams-v2/models.cjs");
const { declaredIndexes } = require("../../ams-v2/indexPlan.cjs");
const decimal = require("../../ams-v2/decimal.cjs");
const { memoryFile, openParquet, readRowGroup } = require("../../ams-v2/parquetSource.cjs");
const { proposeMapping, checkSchema } = require("../../ams-v2/mapping.cjs");
const { decodeRows } = require("../../ams-v2/decoder.cjs");
const { createRouter } = require("../../ams-v2/routing.cjs");
const { processFile, processNextTask } = require("../../ams-v2/processor.cjs");
const inbox = require("../../ams-v2/inbox.cjs");
const { createFakeModel } = require("../helpers/fakeMongoModel");

// ---------------------------------------------------------------- fixtures: real Parquet files

const ACCOUNT = "amzn1.ads-account.g.abc123";
const OTHER_ACCOUNT = "amzn1.ads-account.g.notmapped";
const BASE_SCHEMA = [
    { name: "streamBatch", repetition_type: "OPTIONAL", num_children: 1 },
    { name: "version", type: "INT64", repetition_type: "OPTIONAL" },
    { name: "advertiserAccountId", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" },
    { name: "marketplaceId", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" },
    { name: "adProduct", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" },
    { name: "timeWindowStart", type: "INT64", converted_type: "TIMESTAMP_MILLIS", repetition_type: "OPTIONAL" },
    { name: "campaignId", type: "INT64", repetition_type: "OPTIONAL" },
    { name: "adGroupId", type: "INT64", repetition_type: "OPTIONAL" },
    { name: "targetId", type: "INT64", repetition_type: "OPTIONAL" },
    { name: "placement", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" },
    { name: "impressions", type: "INT64", repetition_type: "OPTIONAL" },
    { name: "clicks", type: "INT64", repetition_type: "OPTIONAL" },
    { name: "cost", type: "INT64", converted_type: "DECIMAL", scale: 8, precision: 18, repetition_type: "OPTIONAL" },
    { name: "sales", type: "INT64", converted_type: "DECIMAL", scale: 8, precision: 18, repetition_type: "OPTIONAL" },
];

function row(overrides = {}) {
    return {
        version: 100n,
        advertiserAccountId: ACCOUNT,
        marketplaceId: "A1PA6795UKMFR9",
        adProduct: "SPONSORED_PRODUCTS",
        timeWindowStart: new Date("2026-11-30T10:00:00Z"),
        campaignId: 111n,
        adGroupId: 222n,
        targetId: 333n,
        placement: "TOP_OF_SEARCH",
        impressions: 100n,
        clicks: 10n,
        cost: 1234567812345678n, // 12345678.12345678
        sales: 999999999999999999n, // 9999999999.99999999 (a double would round this)
        ...overrides,
    };
}

async function parquetFile(rows, { extraColumn = null, rowGroupSize } = {}) {
    const { parquetWriteBuffer } = await import("hyparquet-writer");
    const schema = [...BASE_SCHEMA];
    if (extraColumn) schema.push({ name: extraColumn, type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" });
    const topLevel = schema.filter((e) => e.name !== "version");
    const columnData = topLevel.map((element) => ({
        name: element.name,
        data: rows.map((r) => (element.name === "streamBatch" ? { version: r.version } : (r[element.name] ?? null))),
    }));
    const buffer = parquetWriteBuffer({ schema: [{ name: "root", num_children: topLevel.length }, ...schema], columnData, rowGroupSize });
    return memoryFile(buffer);
}

async function confirmedMapping(file) {
    const opened = await openParquet(file);
    return { ...proposeMapping("ads-performance-v1", opened.columns), confirmed: true };
}

// ---------------------------------------------------------------- exact decimals

test("decimal helpers are exact", () => {
    assert.equal(decimal.fromUnscaled(1234567812345678n, 8), "12345678.12345678");
    assert.equal(decimal.fromUnscaled(-5n, 8), "-0.00000005");
    assert.equal(decimal.fromUnscaled(42n, 0), "42");
    assert.equal(decimal.bytesToBigInt(Uint8Array.from([0xff, 0xff])), -1n);
    assert.equal(decimal.bytesToBigInt(Uint8Array.from([0x01, 0x00])), 256n);
    assert.equal(decimal.numberToDecimalString(1.2e-7), "0.00000012");
    assert.equal(decimal.sumDecimals(["0.1", "0.2", null, "9999999999.99999999"]), "10000000000.29999999");
    assert.equal(decimal.sumDecimals(["0E-8", mongoose.Types.Decimal128.fromString("1E-8"), "1.5"]), "1.50000001");
    assert.equal(decimal.toDecimalText(mongoose.Types.Decimal128.fromString("1.23E+5")), "123000");
    assert.equal(decimal.sumDecimals([]), "0");
});

// ---------------------------------------------------------------- reading Parquet

test("Parquet files are read exactly: nested version, 64-bit integers, decimals, timestamps, row groups", async () => {
    const file = await parquetFile([row({ version: 9007199254740993n }), row({ campaignId: 2n ** 62n }), row()], { rowGroupSize: 2 });
    const opened = await openParquet(file);
    assert.equal(opened.rowGroups.length, 2);
    assert.equal(opened.numRows, 3);
    const names = opened.columns.map((c) => c.name);
    assert.ok(names.includes("streamBatch.version"));
    assert.equal(opened.columns.find((c) => c.name === "cost").logicalType, "DECIMAL(18,8)");

    const first = await readRowGroup(file, opened, 0);
    assert.equal(first.length, 2);
    assert.equal(first[0]["streamBatch.version"], 9007199254740993n);
    assert.equal(first[0].cost, "12345678.12345678");
    assert.equal(first[0].sales, "9999999999.99999999");
    assert.equal(first[1].campaignId, 2n ** 62n);
    assert.equal(first[0].timeWindowStart.toISOString(), "2026-11-30T10:00:00.000Z");
    assert.equal((await readRowGroup(file, opened, 1)).length, 1);
});

// ---------------------------------------------------------------- mapping

test("the proposed mapping finds the key fields and keeps ids out of the metrics", async () => {
    const opened = await openParquet(await parquetFile([row()]));
    const mapping = proposeMapping("ads-performance-v1", opened.columns);
    assert.equal(mapping.confirmed, false);
    assert.deepEqual(mapping.fields, {
        version: "streamBatch.version",
        advertiserAccountId: "advertiserAccountId",
        hourStart: "timeWindowStart",
        date: null,
        adProduct: "adProduct",
        marketplace: "marketplaceId",
        currency: null,
    });
    assert.deepEqual(mapping.metrics.sort(), ["clicks", "cost", "impressions", "sales"]);
    assert.ok(mapping.dimensions.includes("campaignId") && mapping.dimensions.includes("timeWindowStart"));
    assert.ok(!mapping.dimensions.includes("streamBatch.version"), "the version is never part of the identity");
    assert.equal(mapping.report.cost, "cost");
    assert.equal(mapping.report.targetId, "targetId");
});

test("files are only processed with a confirmed mapping that matches their columns exactly", async () => {
    const opened = await openParquet(await parquetFile([row()]));
    const proposal = proposeMapping("ads-performance-v1", opened.columns);
    assert.match(checkSchema(proposal, opened.columns).join(), /not confirmed/);
    const mapping = { ...proposal, confirmed: true };
    assert.deepEqual(checkSchema(mapping, opened.columns), []);

    const withExtra = await openParquet(await parquetFile([row()], { extraColumn: "newDimension" }));
    assert.match(checkSchema(mapping, withExtra.columns).join(), /columns the mapping does not know: newDimension/);
    const fewer = opened.columns.filter((c) => c.name !== "sales");
    assert.match(checkSchema(mapping, fewer).join(), /missing mapped columns: sales/);
    const retyped = opened.columns.map((c) => (c.name === "clicks" ? { ...c, physicalType: "DOUBLE" } : c));
    assert.match(checkSchema(mapping, retyped).join(), /column types changed: clicks INT64 -> DOUBLE/);
});

test("delivered performance columns keep the local hour in the key and map exact click metrics", async () => {
    const row = {
        "streamBatch.version": 179627035929937944n,
        "streamSubscription.id": "subscription",
        "streamDataset.id": "ads-performance-v1",
        "advertiserAccount.id": ACCOUNT,
        "advertiserAccountAlternateProfileId.value": "7",
        "date.value": "2026-11-29",
        "hour.value": 15n,
        "timeZone.value": "Asia/Kolkata",
        "adProduct.value": "Sponsored Products",
        "adGroupTarget.id": "42",
        "metric.addToCartFromClicks": 1n,
        "metric.clicks": 10n,
    };
    const columns = Object.entries(row).map(([name, value]) => ({ name, physicalType: typeof value === "bigint" ? "INT64" : "BYTE_ARRAY" }));
    const mapping = { ...proposeMapping("ads-performance-v1", columns), confirmed: true };
    assert.deepEqual(checkSchema(mapping, columns), []);
    assert.equal(mapping.report.clicks, "metric.clicks");
    assert.equal(proposeMapping("ads-performance-v1", columns.filter((column) => column.name !== "metric.clicks")).report.clicks, null);
    assert.equal(mapping.report.targetId, "adGroupTarget.id");
    assert.ok(mapping.dimensions.includes("hour.value"));
    assert.ok(!mapping.dimensions.includes("streamSubscription.id"));

    const { records, stats } = await decodeRows([
        row,
        { ...row, "hour.value": 24n },
        { ...row, "hour.value": null },
    ], {
        mapping,
        datasetId: mapping.datasetId,
        route: async (accountId, marketplace, alternateProfileId) => {
            assert.deepEqual([accountId, marketplace, alternateProfileId], [ACCOUNT, null, "7"]);
            return [{ profileId: 7, timezone: "Asia/Kolkata" }];
        },
    });
    assert.equal(stats.invalid, 1);
    assert.equal(records[0].version, "179627035929937944");
    assert.equal(records[0].adProduct, "SP");
    assert.equal(records[0].reportStartTime, "15:00");
    assert.equal(records[0].metrics[mapping.report.clicks], "10");
    assert.equal(records[1].reportDate, "2026-11-29");
    assert.equal(records[1].reportHour, null);
});

// ---------------------------------------------------------------- routing and decoding

const CONFIG_A = new mongoose.Types.ObjectId();
const CONFIG_B = new mongoose.Types.ObjectId();

function makeRouterModels(mappings, profiles) {
    const AccountMapping = createFakeModel("amsv2accountmappings");
    const Profile = createFakeModel("profiles");
    AccountMapping.docs.push(...mappings.map((m) => ({ _id: new mongoose.Types.ObjectId(), status: "ACTIVE", v2Allowed: true, marketplaceId: null, ...m })));
    Profile.docs.push(...profiles.map((p) => ({ _id: new mongoose.Types.ObjectId(), ...p })));
    return { AccountMapping, Profile };
}

test("rows go only to allowed profiles, in each profile's timezone; other accounts are skipped", async () => {
    const router = createRouter(makeRouterModels(
        [
            { advertiserAccountId: ACCOUNT, configId: CONFIG_A, profileId: 1 },
            { advertiserAccountId: ACCOUNT, configId: CONFIG_B, profileId: 2 },
            { advertiserAccountId: ACCOUNT, configId: CONFIG_B, profileId: 3, v2Allowed: false },
        ],
        [
            { configId: CONFIG_A, profileId: 1, timezone: "Asia/Kolkata" },
            { configId: CONFIG_B, profileId: 2, timezone: "America/Los_Angeles" },
            { configId: CONFIG_B, profileId: 3, timezone: "UTC" },
        ],
    ));
    const file = await parquetFile([row(), row({ advertiserAccountId: OTHER_ACCOUNT }), row({ version: null }), row({ adProduct: "DSP" })]);
    const opened = await openParquet(file);
    const mapping = { ...proposeMapping("ads-performance-v1", opened.columns), confirmed: true };
    const rows = await readRowGroup(file, opened, 0);
    const { records, stats } = await decodeRows(rows, { mapping, datasetId: "ads-performance-v1", route: router.resolve });

    assert.deepEqual({ unrouted: stats.unrouted, invalid: stats.invalid, other: stats.otherProducts }, { unrouted: 1, invalid: 1, other: 1 });
    const india = records.find((r) => r.profileId === 1 && r.adProduct === "SP");
    assert.deepEqual([india.reportDate, india.reportHour, india.reportStartTime], ["2026-11-30", 15, "15:30"]);
    const la = records.find((r) => r.profileId === 2 && r.adProduct === "SP");
    assert.deepEqual([la.reportDate, la.reportHour, la.reportStartTime], ["2026-11-30", 2, "02:00"]);
    assert.equal(records.filter((r) => r.profileId === 3).length, 0, "not allowed into V2");
    assert.equal(india.metrics.cost, "12345678.12345678");
    assert.equal(india.dimensions.campaignId, "111");
    assert.equal(india.version, "100");
    assert.equal(records.find((r) => r.adProduct === null).dimensions.adProduct, "DSP");
});

test("a configuration mapping one account and marketplace to two profiles is ambiguous and skipped", async () => {
    const router = createRouter(makeRouterModels(
        [
            { advertiserAccountId: ACCOUNT, configId: CONFIG_A, profileId: 1 },
            { advertiserAccountId: ACCOUNT, configId: CONFIG_A, profileId: 2 },
            { advertiserAccountId: ACCOUNT, configId: CONFIG_B, profileId: 3, marketplaceId: "ATVPDKIKX0DER" },
            { advertiserAccountId: ACCOUNT, configId: CONFIG_B, profileId: 4, marketplaceId: "A1PA6795UKMFR9" },
        ],
        [1, 2, 3, 4].map((profileId) => ({ configId: profileId <= 2 ? CONFIG_A : CONFIG_B, profileId, timezone: "UTC" })),
    ));
    const targets = await router.resolve(ACCOUNT, "A1PA6795UKMFR9");
    assert.deepEqual(targets.map((t) => t.profileId), [4]);
    assert.equal(router.stats.ambiguous, 1);
});

// ---------------------------------------------------------------- processing a file end to end

const uniqueOf = (model) => declaredIndexes(model).filter((i) => i.options.unique).map((i) => Object.keys(i.key));
function makeStore() {
    return {
        Fact: createFakeModel("amsv2facts", { unique: uniqueOf(models.amsV2Fact) }),
        FactConflict: createFakeModel("amsv2factconflicts", { unique: uniqueOf(models.amsV2FactConflict) }),
        Publication: createFakeModel("amsv2publications", { unique: uniqueOf(models.amsV2Publication) }),
        FileTask: createFakeModel("amsv2filetasks", { unique: uniqueOf(models.amsV2FileTask) }),
    };
}
const KEY = "streamDatasetId=ads-performance-v1/2026/11/30/part-1.parquet";
const singleRouter = () => createRouter(makeRouterModels(
    [{ advertiserAccountId: ACCOUNT, configId: CONFIG_A, profileId: 1 }],
    [{ configId: CONFIG_A, profileId: 1, timezone: "UTC" }],
));

async function setup(rows, fileOptions) {
    const store = makeStore();
    const file = await parquetFile(rows, fileOptions);
    const mapping = await confirmedMapping(file);
    await inbox.upsertTasks(store, { realm: "EU" }, [{ bucket: "b", key: KEY }], { datasetId: "ads-performance-v1" });
    const deps = {
        models: store,
        openFile: async () => file,
        route: singleRouter().resolve,
        mappingFor: () => mapping,
        owner: "worker-1",
        leaseMs: 60_000,
        realms: ["EU"],
        batchSize: 2,
    };
    return { store, file, mapping, deps };
}

test("processing a file stores facts, marks the days for rebuild and finishes the task", async () => {
    const rows = [
        row({ targetId: 1n }), row({ targetId: 2n }), row({ targetId: 3n }),
        row({ targetId: 4n, timeWindowStart: new Date("2026-12-01T01:00:00Z") }),
        row({ advertiserAccountId: OTHER_ACCOUNT }),
    ];
    const { store, deps } = await setup(rows, { rowGroupSize: 3 });
    const result = await processNextTask(deps);
    assert.equal(result.outcome, "DONE");
    assert.deepEqual(
        { rows: result.summary.rowsRead, applied: result.summary.applied, unrouted: result.summary.unrouted },
        { rows: 5, applied: 4, unrouted: 1 },
    );
    assert.equal(store.Fact.docs.length, 4);
    assert.equal(store.FileTask.docs[0].state, "DONE");
    const dirtyDays = store.Publication.docs.filter((d) => d.dirty).map((d) => d.reportDate).sort();
    assert.deepEqual(dirtyDays, ["2026-11-30", "2026-12-01"]);
    assert.equal(store.Fact.docs[0].metrics.sales.toString(), "9999999999.99999999");
});

test("processing the same file again changes nothing", async () => {
    const { store, deps } = await setup([row({ targetId: 1n }), row({ targetId: 2n })]);
    await processNextTask(deps);
    const before = JSON.stringify(store.Fact.docs.map((d) => [d.factKey, d.version, String(d.metrics.cost)]));
    store.FileTask.docs[0].state = "PENDING";
    const again = await processNextTask(deps);
    assert.deepEqual({ applied: again.summary.applied, duplicates: again.summary.duplicates }, { applied: 0, duplicates: 2 });
    assert.equal(JSON.stringify(store.Fact.docs.map((d) => [d.factKey, d.version, String(d.metrics.cost)])), before);
});

test("a crash halfway through a file is repaired by processing it again", async () => {
    const rows = [1n, 2n, 3n, 4n].map((targetId) => row({ targetId }));
    const { store, deps } = await setup(rows);
    store.Fact.injectFault({ method: "bulkWrite", when: (ops) => ops[0].updateOne.update.$set.dimensions.targetId === "3", error: new Error("process killed") });
    const failed = await processNextTask(deps);
    assert.equal(failed.outcome, "RETRY");
    assert.equal(store.Fact.docs.length, 2);
    store.FileTask.docs[0].nextAttemptAt = null;
    const retried = await processNextTask(deps);
    assert.equal(retried.outcome, "DONE");
    assert.equal(store.Fact.docs.length, 4);
});

test("a file whose columns do not match the mapping is quarantined and writes nothing", async () => {
    const { store, deps } = await setup([row()]);
    const changed = await parquetFile([row({ newDimension: "x" })], { extraColumn: "newDimension" });
    const result = await processNextTask({ ...deps, openFile: async () => changed });
    assert.equal(result.outcome, "QUARANTINED");
    assert.match(store.FileTask.docs[0].lastError, /columns the mapping does not know: newDimension/);
    assert.equal(store.Fact.docs.length, 0);

    const noMapping = await setup([row()]);
    const r2 = await processNextTask({ ...noMapping.deps, mappingFor: () => null });
    assert.equal(r2.outcome, "QUARANTINED");
    assert.match(noMapping.store.FileTask.docs[0].lastError, /No mapping for dataset ads-performance-v1; run: node scripts\/ams-v2-inspect\.js/);
});

test("an unconfirmed mapping quarantines the file until a person confirms it", async () => {
    const { store, deps, mapping } = await setup([row()]);
    const result = await processNextTask({ ...deps, mappingFor: () => ({ ...mapping, confirmed: false }) });
    assert.equal(result.outcome, "QUARANTINED");
    assert.match(store.FileTask.docs[0].lastError, /not confirmed/);
    await inbox.requeueTasks(store, {});
    assert.equal((await processNextTask(deps)).outcome, "DONE");
});

test("a worker that loses its lease stops without finishing the task", async () => {
    const { store, deps } = await setup([1n, 2n, 3n, 4n].map((targetId) => row({ targetId })));
    const task = await inbox.claimTask(store, { owner: "worker-1", now: new Date(), leaseMs: 60_000 });
    store.FileTask.docs[0].leaseOwner = "someone-else"; // another worker took over after expiry
    await assert.rejects(processFile(task, deps), /lease lost/);
});

test("a file with any invalid row is quarantined and nothing from it is written", async () => {
    const { store, deps } = await setup([row({ targetId: 1n }), row({ targetId: 2n, version: null })]);
    const result = await processNextTask(deps);
    assert.equal(result.outcome, "QUARANTINED");
    assert.match(store.FileTask.docs[0].lastError, /1 of 2 row\(s\) .* are invalid .*nothing from this file was written/);
    assert.equal(store.Fact.docs.length, 0);
    assert.equal(store.Publication.docs.length, 0, "no day is marked for rebuild");
});
