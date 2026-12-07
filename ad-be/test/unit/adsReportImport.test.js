const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { gzipSync } = require("node:zlib");
const { withDownloadedReportFile } = require("../../api-server/helper/reportFile.helper");

function loadModule(name, overrides) {
  const file = require.resolve(`../../api-server/services/${name}.service`);
  const localRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, "utf8"), {
    module, Buffer, setInterval, clearInterval,
    require: name => Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name),
  }, { filename: file });
  return module.exports;
}

function fixture({ stage } = {}) {
  const record = { _id: "record", status: "PENDING" };
  let lock = false;
  const attempts = [];
  const staged = [];
  const states = [];
  const logs = [];
  const matches = filter => Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return value.some(matches);
    return value === null ? record[key] == null : record[key] === value;
  });
  const { stageDownloadedAdsReport } = loadModule("adsReportImport", {
    "../models/report.model": {
      findById: () => ({ select: () => ({ lean: async () => ({ ...record }) }) }),
      updateOne: async (filter, update) => {
        if (!matches(filter)) return { matchedCount: 0 };
        Object.assign(record, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete record[key];
        states.push(record.status);
        return { matchedCount: 1 };
      },
    },
    "./reportStaging.service": {
      acquireImportLock: async () => {
        if (lock) return null;
        lock = true;
        return "token";
      },
      checkImportLock: async () => lock,
      renewImportLock: async () => lock,
      releaseImportLock: async () => { lock = false; },
    },
    "./reportFileStager.service": {
      stageReportFileInRedis: async input => {
        staged.push(input);
        return stage ? stage(input, record) : input.beforeReady();
      },
    },
    "../../winston/utility/logger": { write_logs: entry => logs.push(entry) },
  });
  const run = (bytes, beforeDownload = async () => {}, overrides = {}) => stageDownloadedAdsReport({
    report: { _id: "record", reportId: "same-report" },
    url: "https://example.invalid/report", entity: "productAd", runPrefix: "run_productad",
    meta: { configId: "config", profileId: 123, reportId: "same-report" }, retryOnFailure: true,
    downloadFile: async (_url, file) => {
      attempts.push(file);
      await beforeDownload();
      await fs.promises.writeFile(file, bytes);
    },
    ...overrides,
  });
  return { run, record, attempts, staged, states, logs };
}

test("two workers staging the same provider report perform one download and publish one run", async () => {
  let release;
  let started;
  const begin = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const h = fixture({ stage: async ({ filePath, beforeReady }, record) => {
    assert.deepEqual(JSON.parse(await fs.promises.readFile(filePath, "utf8")), [{ id: 1 }]);
    assert.equal(record.status, "PENDING");
    await beforeReady();
    assert.equal(record.status, "STAGED");
  } });
  const pending = h.run(gzipSync('[{"id":1}]'), async () => { started(); await wait; });
  await begin;
  assert.equal(await h.run(gzipSync('[{"id":1}]')), "PENDING");
  release();
  assert.equal(await pending, "STAGED");
  assert.equal(await h.run(gzipSync('[{"id":1}]')), "STAGED");
  assert.equal(h.attempts.length, 1);
  assert.equal(h.staged.length, 1);
  assert.deepEqual(h.states, ["STAGED"]);
  assert.equal(fs.existsSync(path.dirname(h.attempts[0])), false);
});

test("truncated gzip fails before parsing and a retry uses a fresh temporary file", async () => {
  const h = fixture();
  await assert.rejects(h.run(gzipSync("[{}]").subarray(0, -5)), /unexpected end of file/i);
  assert.equal(h.record.status, "PENDING");
  assert.equal(h.staged.length, 0);
  assert.match(h.record.errorMessage, /Staging failed/);
  // Logged once here, so failures stay visible when a caller only keeps the status.
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].log_type, "error");
  assert.match(h.logs[0].message, /productAd report same-report \(profile 123\) failed: .*unexpected end of file/i);
  assert.equal(await h.run(Buffer.from("[{}]")), "STAGED");
  assert.notEqual(h.attempts[0], h.attempts[1]);
  assert.ok(h.attempts.every(file => !fs.existsSync(path.dirname(file))));
  assert.equal(h.record.errorMessage, undefined);
});

test("overlapping direct imports keep their files separate until processing finishes", async () => {
  const files = [];
  let unblock;
  let startReading;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const reading = new Promise(resolve => { startReading = resolve; });
  const reportUrl = "https://example.invalid/same-report";
  const download = text => (_url, file) => fs.promises.writeFile(file, gzipSync(text));
  const first = withDownloadedReportFile(reportUrl, download("first TSV"), async file => {
    files.push(file);
    startReading();
    await blocked;
    return fs.promises.readFile(file, "utf8");
  });
  await Promise.race([reading, first]);
  try {
    const second = await withDownloadedReportFile(reportUrl, download("second TSV"), async file => {
      files.push(file);
      return fs.promises.readFile(file, "utf8");
    });
    assert.equal(second, "second TSV");
    assert.notEqual(path.dirname(files[0]), path.dirname(files[1]));
    assert.ok(fs.existsSync(files[0]));
    assert.equal(fs.existsSync(files[1]), false);
  } finally {
    unblock();
    assert.equal(await first, "first TSV");
  }
  assert.ok(files.every(file => !fs.existsSync(file)));
});

test("a staging run waits for a stream batch before publishing READY", async () => {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "advertiseiq-report-stage-test-"));
  try {
    const filePath = path.join(folder, "report.json");
    await fs.promises.writeFile(filePath, JSON.stringify(Array.from({ length: 500 }, (_, id) => ({ id }))));
    const transitions = [];
    let batchStarted;
    let failBatch;
    const started = new Promise(resolve => { batchStarted = resolve; });
    const gate = new Promise((_, reject) => { failBatch = reject; });
    const { stageReportFileInRedis } = loadModule("reportFileStager", {
      "stream-chain": { chain: streams => require("stream-chain").chain(Array.from(streams)) },
      "../helper/reportNormalization.helper": {
        normalizeReportRow: row => ({ campaignId: row.id, reportDate: "2026-11-27", metrics: {} }),
      },
      "../helper/reportExtendedEntities.helper": { isExtendedEntity: () => false },
      "./redis.service": { redisClient: { async sAdd() {}, async expire() {} } },
      "./reportStaging.service": {
        getFileChecksum: async () => "checksum",
        saveRunManifest: async (_id, update) => transitions.push(update.status),
        stageBatchInRedis: async (_run, _entity, _index, rows) => {
          assert.equal(rows.length, 500);
          batchStarted();
          await gate;
        },
        RUN_STATUS: { STAGING: "STAGING", READY: "READY", VALIDATION_FAILED: "VALIDATION_FAILED" },
        MANIFEST_KEY_PREFIX: "test:",
      },
      "../../winston/utility/logger": { write_logs() {} },
    });
    const run = stageReportFileInRedis({
      filePath, entity: "campaign", importRunId: "run",
      meta: { reportId: "report", profileId: 123, configId: "config" },
      beforeReady: async () => transitions.push("MONGO_STAGED"),
    });
    const rejection = assert.rejects(run, /redis batch fixture/);
    await Promise.race([started, run]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(transitions, ["STAGING"]);
    failBatch(new Error("redis batch fixture"));
    await rejection;
    assert.deepEqual(transitions, ["STAGING", "VALIDATION_FAILED"]);
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
});

test("a rejected row is reported with its number and a short sample", async () => {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "advertiseiq-report-row-test-"));
  try {
    const filePath = path.join(folder, "report.json");
    const rows = [{ id: 1 }, { id: 2 }, { id: 3, bad: "x".repeat(2000) }];
    await fs.promises.writeFile(filePath, JSON.stringify(rows));
    const manifests = [];
    const logs = [];
    const { stageReportFileInRedis } = loadModule("reportFileStager", {
      "stream-chain": { chain: streams => require("stream-chain").chain(Array.from(streams)) },
      "../helper/reportNormalization.helper": {
        normalizeReportRow: row => {
          if (row.bad) throw new Error("Missing campaignId");
          return { campaignId: row.id, reportDate: "2026-11-27", metrics: {} };
        },
      },
      "../helper/reportExtendedEntities.helper": { isExtendedEntity: () => false },
      "./redis.service": { redisClient: { async sAdd() {}, async expire() {} } },
      "./reportStaging.service": {
        getFileChecksum: async () => "checksum",
        saveRunManifest: async (_id, update) => manifests.push(update),
        stageBatchInRedis: async () => {},
        RUN_STATUS: { STAGING: "STAGING", READY: "READY", VALIDATION_FAILED: "VALIDATION_FAILED" },
        MANIFEST_KEY_PREFIX: "test:",
      },
      "../../winston/utility/logger": { write_logs: entry => logs.push(entry) },
    });
    await assert.rejects(stageReportFileInRedis({
      filePath, entity: "campaign", importRunId: "run",
      meta: { reportId: "report", profileId: 123, configId: "config" },
    }), /^Error: Missing campaignId$/);
    const failed = manifests.at(-1);
    assert.equal(failed.status, "VALIDATION_FAILED");
    assert.equal(failed.error, "Row #3: Missing campaignId");
    const entry = logs.find(l => l.log_type === "error");
    assert.match(entry.message, /campaign run run \(report report\) failed at row #3: Missing campaignId \| row: \{"id":3,"bad":"x+…$/);
    assert.ok(entry.message.length < 800, "row sample is truncated");
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
});

// Reporting v1 (ADS-02): the importer is routed by the record's provider, and a v1 report goes through the same
// staging lock, status guard and retry as v3. Synthetic fixture mapping; no Amazon call.
const router = require("../../api-server/services/adsReportRouter.service");
const v1Fixture = require("../fixtures/reportingV1/mapping");
const v1Record = { _id: "record", reportId: "same-report", adsReportingApi: "v1", adsReportingFlow: "sd-adgroups" };
const v1Fields = () => [...new Set(require("../../api-server/helper/reportingV1Definitions").consumedColumns(
  require("../../api-server/helper/reportingV1Definitions").FLOWS.find(f => f.id === "sd-adgroups"), "seller").map(v1Fixture.v1FieldFor))];
const v1Row = v1Fixture.v1RowFor({ campaignId: 11, adGroupId: 22, adGroupName: "AG", impressions: 10, clicks: 2, cost: 1.5, sales: 3, purchases: 1, date: "2026-11-01" });
async function v1Url(http) {
  const report = { reportId: "same-report", status: "COMPLETED", format: "GZIP_JSON", query: { fields: v1Fields() },
    completedReportParts: [{ url: "https://dl/part-1", urlExpirationDateTime: "2999-01-01T00:00:00Z", sizeInBytes: 1 }] };
  const polled = await router.retrieveReport({ flowId: "sd-adgroups", record: v1Record, http, profileId: 123, configId: "config",
    account: { amazonUrl: "https://ads.test", type: "seller" }, credentials: { adsClientId: "client" },
    request: async () => ({ status: 207, data: { success: [{ index: 0, report }] } }) }, async () => { throw new Error("no v3 poll for a v1 record"); });
  return polled.data.url;
}

test("importer routing: a v1 record only from a v1 download, a v3 or provider-less record only from a v3 URL", async () => {
  v1Fixture.applyFixtureMapping(["sd-adgroups"]);
  try {
    const h = fixture();
    let v1Downloads = 0;
    const source = await v1Url(async () => { v1Downloads++; return { data: gzipSync(JSON.stringify([v1Row])) }; });
    await assert.rejects(h.run(gzipSync("[]"), undefined, { report: v1Record }), /reporting v1 report; it is imported only through the v1 route/);
    await assert.rejects(h.run(gzipSync("[]"), undefined, { url: source }), /reporting v3 report; a v1 download cannot be imported/);
    await assert.rejects(h.run(gzipSync("[]"), undefined, { report: { ...v1Record, adsReportingApi: "v3" }, url: source }), /reporting v3 report/);
    assert.deepEqual([h.attempts.length, v1Downloads, h.staged.length, h.states.length, h.record.status], [0, 0, 0, 0, "PENDING"],
      "refused before any lock, download or status change");
    assert.equal(await h.run(gzipSync('[{"id":1}]')), "STAGED", "a provider-less record still imports through v3");
  } finally {
    v1Fixture.restore();
  }
});

test("the same v1 report imported twice is downloaded and staged once", async () => {
  v1Fixture.applyFixtureMapping(["sd-adgroups"]);
  try {
    const files = [];
    const h = fixture({ stage: async ({ filePath, beforeReady }) => {
      files.push(JSON.parse(await fs.promises.readFile(filePath, "utf8")));
      return beforeReady();
    } });
    let downloads = 0;
    const http = async () => { downloads++; return { data: gzipSync(JSON.stringify([v1Row])) }; };
    assert.equal(await h.run(null, undefined, { report: v1Record, url: await v1Url(http) }), "STAGED");
    assert.equal(await h.run(null, undefined, { report: v1Record, url: await v1Url(http) }), "STAGED");
    h.record.status = "COMPLETED";
    assert.equal(await h.run(null, undefined, { report: v1Record, url: await v1Url(http) }), "COMPLETED");
    assert.deepEqual([downloads, h.staged.length, h.states], [1, 1, ["STAGED"]]);
    assert.deepEqual(files, [[{ campaignId: 11, adGroupId: 22, adGroupName: "AG", impressions: 10, clicks: 2, cost: 1.5, sales: 3, purchases: 1, date: "2026-11-01" }]]);
  } finally {
    v1Fixture.restore();
  }
});

test("a failed v1 download leaves the record for a retry, and the retry imports it once", async () => {
  v1Fixture.applyFixtureMapping(["sd-adgroups"]);
  try {
    const h = fixture();
    const failing = async () => { throw Object.assign(new Error("HTTP 500"), { response: { status: 500 } }); };
    await assert.rejects(h.run(null, undefined, { report: v1Record, url: await v1Url(failing) }), /part 1 failed: HTTP 500/);
    assert.equal(h.record.status, "PENDING");
    assert.match(h.record.errorMessage, /Staging failed: .*HTTP 500/);
    assert.equal(h.staged.length, 0);
    const truncated = gzipSync(JSON.stringify([v1Row]));
    await assert.rejects(h.run(null, undefined, { report: v1Record, url: await v1Url(async () => ({ data: truncated.subarray(0, -4) })) }), /unexpected end of file/i);
    assert.equal(h.staged.length, 0, "a truncated part is never staged");
    assert.equal(await h.run(null, undefined, { report: v1Record, url: await v1Url(async () => ({ data: gzipSync(JSON.stringify([v1Row])) })) }), "STAGED");
    assert.deepEqual([h.staged.length, h.states.at(-1), h.record.errorMessage], [1, "STAGED", undefined]);
  } finally {
    v1Fixture.restore();
  }
});
