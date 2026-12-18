const mongoose = require("mongoose");
const { verifyVendorBulkWriteResult } = require("./vendorDataValidation.helper");

const VENDOR_SALES_ENTITY = "vendorSales";
const VENDOR_PURCHASE_ORDERS_ENTITY = "vendorPurchaseOrders";
const VENDOR_STAGED_ENTITIES = Object.freeze([
  VENDOR_SALES_ENTITY,
  VENDOR_PURCHASE_ORDERS_ENTITY,
]);

const isVendorStagedEntity = (entity) => VENDOR_STAGED_ENTITIES.includes(entity);

const vendorIdentity = (entity, row) => {
  if (entity === VENDOR_SALES_ENTITY) {
    return { asin: row.asin, reportDate: row.reportDate };
  }
  if (entity === VENDOR_PURCHASE_ORDERS_ENTITY) {
    return { purchaseOrderNumber: row.purchaseOrderNumber };
  }
  throw new Error(`Unsupported Vendor staged entity: ${entity}`);
};

const vendorRowKey = (entity, row) => {
  const identity = vendorIdentity(entity, row);
  if (Object.values(identity).some((value) => !String(value || "").trim())) {
    throw new Error(`[Vendor Import Validation Failure] ${entity} row has an incomplete identity.`);
  }
  return `v2:${JSON.stringify(Object.entries(identity))}`;
};

const objectIdOrValue = (value) =>
  mongoose.Types.ObjectId.isValid(String(value))
    ? new mongoose.Types.ObjectId(String(value))
    : value;

const guardedUpdate = (fields, sourceVersion, runId) => {
  const shouldUpdate = {
    $lte: [
      { $ifNull: ["$vendorImportSourceVersion", 0] },
      Number(sourceVersion),
    ],
  };
  const guardedFields = {
    ...fields,
    vendorImportRunId: runId,
    vendorImportSourceVersion: Number(sourceVersion),
  };
  return [{
    $set: Object.fromEntries(
      Object.entries(guardedFields).map(([field, value]) => [
        field,
        { $cond: [shouldUpdate, { $literal: value }, `$${field}`] },
      ])
    ),
  }];
};

const dateOrNull = (value) => {
  if (value === undefined || value === null || value === "") return value ?? null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("[Vendor Import Validation Failure] Invalid persisted order date.");
  }
  return date;
};

const buildVendorSalesUpsertOp = (row, sourceVersion, runId) => {
  const configId = objectIdOrValue(row.configId);
  const identity = vendorIdentity(VENDOR_SALES_ENTITY, row);
  const fields = {
    configId,
    profileId: Number(row.profileId),
    vendorId: String(row.vendorId),
    ...identity,
    orderedRevenue: Number(row.orderedRevenue),
    orderedUnits: Number(row.orderedUnits),
    shippedRevenue: Number(row.shippedRevenue),
    shippedUnits: Number(row.shippedUnits),
    shippedCogs: Number(row.shippedCogs),
    customerReturns: Number(row.customerReturns),
    currencyCode: row.currencyCode || "INR",
  };
  return {
    updateOne: {
      filter: {
        configId,
        profileId: Number(row.profileId),
        vendorId: String(row.vendorId),
        ...identity,
      },
      update: guardedUpdate(fields, sourceVersion, runId),
      upsert: true,
    },
  };
};

const buildVendorPurchaseOrderOps = (row, sourceVersion, runId) => {
  const configId = objectIdOrValue(row.configId);
  const profileId = Number(row.profileId);
  const vendorId = String(row.vendorId);
  const purchaseOrderNumber = String(row.purchaseOrderNumber);
  const details = {
    ...row.details,
    configId,
    profileId,
    accountType: "VENDOR",
    vendorId,
    orderId: purchaseOrderNumber,
    purchaseOrderNumber,
  };
  const order = {
    ...row.order,
    configId,
    profileId,
    accountType: "VENDOR",
    vendorId,
    amazonOrderId: purchaseOrderNumber,
    purchaseOrderNumber,
  };
  details.orderCreatedTime = dateOrNull(details.orderCreatedTime);
  details.orderLastUpdatedTime = dateOrNull(details.orderLastUpdatedTime);
  if (details.vendorDetails && typeof details.vendorDetails === "object") {
    details.vendorDetails = {
      ...details.vendorDetails,
      purchaseOrderDate: dateOrNull(details.vendorDetails.purchaseOrderDate),
      purchaseOrderChangedDate: dateOrNull(details.vendorDetails.purchaseOrderChangedDate),
    };
  }
  order.purchaseDate = dateOrNull(order.purchaseDate);
  order.purchaseOrderChangedDate = dateOrNull(order.purchaseOrderChangedDate);
  order.deliveryDate = dateOrNull(order.deliveryDate);

  const identityFilter = {
    configId,
    profileId,
    accountType: "VENDOR",
    vendorId,
  };
  return {
    details: {
      updateOne: {
        filter: { ...identityFilter, orderId: purchaseOrderNumber },
        update: guardedUpdate(details, sourceVersion, runId),
        upsert: true,
      },
    },
    order: {
      updateOne: {
        filter: { ...identityFilter, amazonOrderId: purchaseOrderNumber },
        update: guardedUpdate(order, sourceVersion, runId),
        upsert: true,
      },
    },
  };
};

const writeVendorBatch = async (entity, rows, { sourceVersion, importRunId }) => {
  if (entity === VENDOR_SALES_ENTITY) {
    const model = require("../models/vendorSales.model");
    const operations = rows.map((row) =>
      buildVendorSalesUpsertOp(row, sourceVersion, importRunId)
    );
    if (operations.length === 0) return;
    const result = await model.bulkWrite(operations, { ordered: false });
    verifyVendorBulkWriteResult(result, operations.length, "Vendor Sales");
    return;
  }

  if (entity === VENDOR_PURCHASE_ORDERS_ENTITY) {
    const orderDetailsModel = require("../models/orderDetails.model");
    const orderModel = require("../models/order.model");
    const operations = rows.map((row) =>
      buildVendorPurchaseOrderOps(row, sourceVersion, importRunId)
    );
    if (operations.length === 0) return;
    const detailsResult = await orderDetailsModel.bulkWrite(
      operations.map((operation) => operation.details),
      { ordered: false }
    );
    verifyVendorBulkWriteResult(
      detailsResult,
      operations.length,
      "Vendor PO details"
    );
    const orderResult = await orderModel.bulkWrite(
      operations.map((operation) => operation.order),
      { ordered: false }
    );
    verifyVendorBulkWriteResult(
      orderResult,
      operations.length,
      "Vendor PO orders"
    );
    return;
  }

  throw new Error(`Unsupported Vendor staged entity: ${entity}`);
};

const parseExpectedMetrics = (value) => {
  if (!value) return {};
  return typeof value === "string" ? JSON.parse(value) : value;
};

const parseKey = (value, entity) => {
  if (!value.startsWith("v2:")) {
    throw new Error(`[Verification Failure] Invalid ${entity} expected key.`);
  }
  const identity = Object.fromEntries(JSON.parse(value.slice(3)));
  if (Object.values(identity).some((part) => typeof part !== "string" || !part)) {
    throw new Error(`[Verification Failure] Invalid ${entity} identity value.`);
  }
  return identity;
};

const sameIdentity = (document, identity) =>
  Object.entries(identity).every(([field, value]) => document[field] === value);

const assertMetric = (actual, expected, field, tolerance = 0.05) => {
  if (!Number.isFinite(Number(actual)) || !Number.isFinite(Number(expected)) ||
      Math.abs(Number(actual) - Number(expected)) > tolerance) {
    throw new Error(
      `[Verification Failure] Vendor ${field} mismatch: Mongo ${actual} vs staged ${expected}.`
    );
  }
};

async function findDocuments(model, scope, identities, selectFields) {
  const query = model.find({
    ...scope,
    $or: identities,
  });
  return query.select(selectFields.join(" ")).lean();
}

async function verifySalesRun(manifest, keys, scope, runVersion) {
  const model = require("../models/vendorSales.model");
  let exactCount = 0;
  let supersededCount = 0;
  const totals = {
    orderedRevenue: 0,
    orderedUnits: 0,
    shippedRevenue: 0,
    shippedUnits: 0,
    shippedCogs: 0,
    customerReturns: 0,
  };

  for (let offset = 0; offset < keys.length; offset += 200) {
    const identities = keys.slice(offset, offset + 200);
    const docs = await findDocuments(
      model,
      scope,
      identities,
      [
        "asin", "reportDate", "orderedRevenue", "orderedUnits",
        "shippedRevenue", "shippedUnits", "shippedCogs",
        "customerReturns", "vendorImportRunId", "vendorImportSourceVersion",
      ]
    );
    for (const identity of identities) {
      const document = docs.find((candidate) => sameIdentity(candidate, identity));
      if (!document) {
        throw new Error(`[Verification Failure] Vendor Sales missing ${JSON.stringify(identity)}.`);
      }
      if (document.vendorImportRunId === manifest.importRunId) {
        exactCount++;
        for (const field of Object.keys(totals)) totals[field] += Number(document[field] || 0);
      } else if (Number(document.vendorImportSourceVersion || 0) > runVersion) {
        supersededCount++;
      } else {
        throw new Error(`[Verification Failure] Vendor Sales stale or mismatched ${JSON.stringify(identity)}.`);
      }
    }
  }

  if (supersededCount === 0) {
    const expected = parseExpectedMetrics(manifest.expectedVendorMetrics);
    for (const [field, value] of Object.entries(expected)) {
      assertMetric(totals[field], value, field, field.endsWith("Units") || field === "customerReturns" ? 0 : 0.05);
    }
  }
  return {
    verified: true,
    actualCount: exactCount,
    supersededCount,
    totalAccounted: exactCount + supersededCount,
    verifiedMetrics: totals,
  };
}

async function verifyPurchaseOrderRun(manifest, keys, scope, runVersion) {
  const orderDetailsModel = require("../models/orderDetails.model");
  const orderModel = require("../models/order.model");
  let exactCount = 0;
  let supersededCount = 0;
  let totalAmount = 0;
  let totalQuantity = 0;

  for (let offset = 0; offset < keys.length; offset += 200) {
    const orderKeys = keys.slice(offset, offset + 200);
    const detailIdentities = orderKeys.map(({ purchaseOrderNumber }) => ({
      orderId: purchaseOrderNumber,
    }));
    const orderIdentities = orderKeys.map(({ purchaseOrderNumber }) => ({
      amazonOrderId: purchaseOrderNumber,
    }));
    const [details, orders] = await Promise.all([
      findDocuments(
        orderDetailsModel,
        { ...scope, accountType: "VENDOR" },
        detailIdentities,
        [
          "orderId", "totalAmount", "totalQuantity",
          "vendorImportRunId", "vendorImportSourceVersion",
        ]
      ),
      findDocuments(
        orderModel,
        { ...scope, accountType: "VENDOR" },
        orderIdentities,
        [
          "amazonOrderId", "itemPrice", "quantityOrdered",
          "vendorImportRunId", "vendorImportSourceVersion",
        ]
      ),
    ]);

    for (const { purchaseOrderNumber } of orderKeys) {
      const detailsDoc = details.find((document) => document.orderId === purchaseOrderNumber);
      const orderDoc = orders.find((document) => document.amazonOrderId === purchaseOrderNumber);
      if (!detailsDoc || !orderDoc) {
        throw new Error(`[Verification Failure] Vendor PO ${purchaseOrderNumber} missing from one or both collections.`);
      }
      const detailsExact = detailsDoc.vendorImportRunId === manifest.importRunId;
      const orderExact = orderDoc.vendorImportRunId === manifest.importRunId;
      const detailsSuperseded = Number(detailsDoc.vendorImportSourceVersion || 0) > runVersion;
      const orderSuperseded = Number(orderDoc.vendorImportSourceVersion || 0) > runVersion;
      if (detailsExact && orderExact) {
        exactCount++;
        totalAmount += Number(detailsDoc.totalAmount || 0);
        totalQuantity += Number(detailsDoc.totalQuantity || 0);
        if (Number(orderDoc.vendorImportSourceVersion) !== Number(detailsDoc.vendorImportSourceVersion)) {
          throw new Error(`[Verification Failure] Vendor PO ${purchaseOrderNumber} has mismatched collection versions.`);
        }
      } else if (detailsSuperseded && orderSuperseded &&
          Number(detailsDoc.vendorImportSourceVersion) === Number(orderDoc.vendorImportSourceVersion)) {
        supersededCount++;
      } else {
        throw new Error(`[Verification Failure] Vendor PO ${purchaseOrderNumber} has incomplete or stale collection writes.`);
      }
    }
  }

  if (supersededCount === 0) {
    const expected = parseExpectedMetrics(manifest.expectedVendorMetrics);
    assertMetric(totalAmount, expected.totalAmount, "purchase-order amount");
    assertMetric(totalQuantity, expected.totalQuantity, "purchase-order quantity", 0);
  }
  return {
    verified: true,
    actualCount: exactCount,
    supersededCount,
    totalAccounted: exactCount + supersededCount,
    verifiedMetrics: { totalAmount, totalQuantity },
  };
}

const verifyVendorImportRun = async (manifest) => {
  const {
    importRunId,
    entity,
    configId,
    profileId,
    vendorId,
    expectedUniqueKeys,
  } = manifest;
  const rawKeys = await require("../services/redis.service").redisClient.sMembers(
    `import_manifest:${importRunId}:keys`
  );
  if (rawKeys.length !== Number(expectedUniqueKeys || 0)) {
    throw new Error(
      `[Verification Failure] ${entity} expected ${expectedUniqueKeys} Redis keys, found ${rawKeys.length}.`
    );
  }
  const keys = rawKeys.map((key) => parseKey(key, entity));
  const scope = {
    configId: objectIdOrValue(configId),
    profileId: Number(profileId),
    vendorId: String(vendorId),
  };
  const runVersion = Number(manifest.sourceVersion || 0);

  if (entity === VENDOR_SALES_ENTITY) {
    return verifySalesRun(manifest, keys, scope, runVersion);
  }
  if (entity === VENDOR_PURCHASE_ORDERS_ENTITY) {
    return verifyPurchaseOrderRun(manifest, keys, scope, runVersion);
  }
  throw new Error(`Unsupported Vendor staged entity: ${entity}`);
};

module.exports = {
  VENDOR_SALES_ENTITY,
  VENDOR_PURCHASE_ORDERS_ENTITY,
  VENDOR_STAGED_ENTITIES,
  isVendorStagedEntity,
  vendorIdentity,
  vendorRowKey,
  buildVendorSalesUpsertOp,
  buildVendorPurchaseOrderOps,
  writeVendorBatch,
  verifyVendorImportRun,
  // Shared source-version guard so non-staged Vendor writers (Remittance) use
  // the exact same "newer run wins" semantics as the staged importers.
  guardedUpdate,
};
