const crypto = require("crypto");
const { redisClient } = require("./redis.service");
const {
  MANIFEST_KEY_PREFIX,
  RUN_STATUS,
  saveRunManifest,
  stageBatchInRedis,
} = require("./reportStaging.service");
const {
  isVendorStagedEntity,
  vendorRowKey,
} = require("../helper/vendorStagedImport.helper");

const BATCH_SIZE = 500;

const setReportStatus = async (record, importRunId, status, extra = {}) => {
  const reportsSchema = require("../models/report.model");
  const filter = {
    _id: record.id,
    status: status === "COMPLETED" ? "IN_PROGRESS" : { $nin: ["COMPLETED", "SUCCESS"] },
  };
  if (importRunId) filter.importRunId = importRunId;
  const update = await reportsSchema.updateOne(filter, {
    $set: { status, ...extra },
    ...(status === "COMPLETED"
      ? { $unset: { errorMessage: "", failedAt: "" } }
      : {}),
  });
  if (update?.matchedCount === 0) {
    throw new Error(`Vendor import report ${record.id} could not be updated to ${status}.`);
  }
};

const completeEmptyVendorReports = async (reportRecords) => {
  for (const record of reportRecords) {
    await setReportStatus(record, null, "COMPLETED", {
      verifiedRows: Number(record.verifiedRows || 0),
      completedAt: new Date(),
    });
  }
};

const stageVendorImport = async ({
  entity,
  configId,
  profileId,
  vendorId,
  startDate,
  endDate,
  rows,
  reportRecords = [],
  expectedVendorMetrics = {},
}) => {
  if (!isVendorStagedEntity(entity)) {
    throw new Error(`Unsupported Vendor staged entity: ${entity}`);
  }
  if (!configId || !Number.isFinite(Number(profileId)) || !String(vendorId || "").trim()) {
    throw new Error("Vendor import requires configId, profileId, and vendorId.");
  }
  if (!Array.isArray(rows)) {
    throw new Error("Vendor import rows must be an array.");
  }
  if (rows.length === 0) {
    await completeEmptyVendorReports(reportRecords);
    return { importRunId: null, status: RUN_STATUS.COMPLETED, expectedRows: 0 };
  }

  const expectedKeys = rows.map((row) => vendorRowKey(entity, row));
  if (new Set(expectedKeys).size !== expectedKeys.length) {
    throw new Error(`[Vendor Import Validation Failure] ${entity} contains duplicate row identities.`);
  }
  const normalizedVendorId = String(vendorId);
  if (rows.some((row) =>
    String(row.configId) !== String(configId) ||
    Number(row.profileId) !== Number(profileId) ||
    String(row.vendorId) !== normalizedVendorId
  )) {
    throw new Error("[Vendor Import Validation Failure] Staged rows do not match the import account.");
  }
  if (Object.values(expectedVendorMetrics).some((value) => !Number.isFinite(Number(value)))) {
    throw new Error("[Vendor Import Validation Failure] Expected Vendor metrics must be finite numbers.");
  }

  const importRunId = crypto.randomUUID();
  const sourceVersion = Date.now();
  let resolvedReportRecords = reportRecords;
  const expectedBatches = Math.ceil(rows.length / BATCH_SIZE);
  const manifest = {
    importRunId,
    entity,
    configId: String(configId),
    profileId: Number(profileId),
    vendorId: normalizedVendorId,
    startDate: startDate || "",
    endDate: endDate || "",
    sourceVersion,
    expectedRows: rows.length,
    expectedUniqueKeys: expectedKeys.length,
    expectedBatches,
    ...(entity === "vendorPurchaseOrders"
      ? { reportId: `vendor-po-${importRunId}` }
      : {}),
    stagedBatches: 0,
    processedBatches: 0,
    failedBatches: 0,
    expectedVendorMetrics,
    vendorReportRecords: resolvedReportRecords.map((record) => ({
      id: String(record.id),
      verifiedRows: Number(record.verifiedRows || 0),
    })),
    status: RUN_STATUS.STAGING,
    createdAt: new Date().toISOString(),
  };

  try {
    await saveRunManifest(importRunId, manifest);
    const keysKey = `${MANIFEST_KEY_PREFIX}${importRunId}:keys`;
    await redisClient.sAdd(keysKey, expectedKeys);
    await redisClient.expire(keysKey, 7 * 24 * 3600);

    for (let offset = 0, batchIndex = 0; offset < rows.length; offset += BATCH_SIZE, batchIndex++) {
      await stageBatchInRedis(
        importRunId,
        entity,
        batchIndex,
        rows.slice(offset, offset + BATCH_SIZE)
      );
      await saveRunManifest(importRunId, { stagedBatches: batchIndex + 1 });
    }

    const reportsSchema = require("../models/report.model");
    if (entity === "vendorPurchaseOrders") {
      await reportsSchema.create({
        configId,
        profileId: Number(profileId),
        reportId: manifest.reportId,
        reportName: "Vendor Purchase Orders",
        reportTypeId: "VENDOR_PO_SYNC",
        adProduct: normalizedVendorId,
        startDate: startDate || "",
        endDate: endDate || "",
        status: "STAGED",
        importRunId,
      });
    }
    for (const record of manifest.vendorReportRecords) {
      const update = await reportsSchema.updateOne(
        { _id: record.id, status: "IN_PROGRESS" },
        { $set: { status: "STAGED", importRunId } }
      );
      if (update?.matchedCount === 0) {
        throw new Error(`Vendor import report ${record.id} changed state before staging.`);
      }
    }

    await saveRunManifest(importRunId, {
      status: RUN_STATUS.READY,
      readyAt: new Date().toISOString(),
    });
    return { importRunId, status: RUN_STATUS.READY, expectedRows: rows.length };
  } catch (error) {
    await saveRunManifest(importRunId, {
      status: RUN_STATUS.VALIDATION_FAILED,
      lastError: error.message,
    });
    const reportsSchema = require("../models/report.model");
    if (entity === "vendorPurchaseOrders") {
      await reportsSchema.updateOne(
        {
          reportId: manifest.reportId,
          profileId: Number(profileId),
          configId,
          importRunId,
          status: { $nin: ["COMPLETED", "SUCCESS"] },
        },
        {
          $set: {
            status: "FAILED",
            errorMessage: `Vendor import staging failed: ${error.message}`,
            failedAt: new Date(),
          },
        }
      );
    }
    for (const record of manifest.vendorReportRecords) {
      await reportsSchema.updateOne(
        {
          _id: record.id,
          importRunId,
          status: { $nin: ["COMPLETED", "SUCCESS"] },
        },
        {
          $set: {
            status: "FAILED",
            errorMessage: `Vendor import staging failed: ${error.message}`,
            failedAt: new Date(),
          },
        }
      );
    }
    throw error;
  }
};

module.exports = {
  BATCH_SIZE,
  stageVendorImport,
};
