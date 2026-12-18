const mongoose = require("mongoose");
const moment = require("moment-timezone");

const orderSchema = require("../models/order.model");
const orderDetailsSchema = require("../models/orderDetails.model");
const vendorInventorySchema = require("../models/vendorInventory.model");
const vendorRemittanceSchema = require("../models/vendorRemittance.model");
const vendorRemittanceLineSchema = require("../models/vendorRemittanceLine.model");
const vendorConfigSchema = require("../models/vendorConfig.model");
const ProductListing = require("../models/productListing.model");
const { resolveVendorInventoryContext } = require("../controllers/inventory.controller");
const { getVendorAccessToken } = require("../helper/common");
const { isDeductionCategory } = require("../helper/vendorRemittance.helper");

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getObjectId(id) {
  if (!id) return null;
  return mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id;
}

async function resolveVendorScope(configId, profileId) {
  const cfgObjId = getObjectId(configId);
  const numProfileId = Number(profileId);
  const [vendorCfg, tokenCfg] = await Promise.all([
    vendorConfigSchema
      .findOne({ configId: cfgObjId, profileId: numProfileId, isActive: true })
      .sort({ updatedAt: -1 })
      .lean(),
    getVendorAccessToken(configId, numProfileId).catch(() => null),
  ]);

  const isolation = await resolveVendorInventoryContext(configId, numProfileId).catch(() => ({
    vendorId: vendorCfg?.vendorId || null,
    allowedAsins: null,
  }));

  return {
    cfgObjId,
    numProfileId,
    vendorId: isolation?.vendorId || vendorCfg?.vendorId || tokenCfg?.vendorId || null,
    allowedAsins: Array.isArray(isolation?.allowedAsins) ? isolation.allowedAsins : null,
    hasVendorTokens: Boolean(tokenCfg?.vendorAccessToken || vendorCfg?.isActive),
  };
}

function computePoShortageStatus(orderedQty, receivedQty) {
  if (orderedQty > 0 && receivedQty < orderedQty) return "SHORTAGE";
  if (orderedQty > 0 && receivedQty > orderedQty) return "OVER_RECEIVED";
  return "MATCHED";
}

// ─── Field readers (pure, exported for tests) ───────────────────────────────
// Vendor PO rows (written by vendorOrder.service) live in orderDetails with
// orderId / purchaseOrderNumber / orderCreatedTime / vendorId / shipToParty and
// line items shaped as { quantityOrdered, product: { asin, sellerSku, title }, netCost }.
// Older/seller documents use amazonOrderId / purchaseDate / shipToPartyId and flat
// item fields, so every reader accepts both shapes.

function readVendorPoItem(item = {}) {
  const product = item.product || {};
  const asin = String(item.asin || product.asin || "").trim();
  const sku = String(item.sku || product.sellerSku || product.sku || "").trim();
  const title = String(item.title || product.title || product.itemName || asin || sku || "").trim();
  const orderedQty = Number(
    item.orderedQuantity ?? item.quantityOrdered ?? item.orderedQuantityDetails?.amount ?? 0
  );
  const acceptedQty = Number(
    item.acknowledgedQuantity ??
      item.acceptedQuantity ??
      item.orderedQuantityDetails?.acceptedQuantity ??
      orderedQty
  );
  const unitCost = Number(
    item.netCost?.amount ?? item.price?.unitPrice ?? item.itemPrice?.amount ?? item.itemPrice?.unitPrice ?? 0
  );
  const listPrice = Number(item.listPrice?.amount ?? item.price?.listPrice ?? 0);
  const lineTotal = Number(
    item.proceeds?.proceedsTotal ?? item.price?.itemPrice ?? (orderedQty * unitCost)
  );
  const unitOfMeasure = String(item.orderedQuantityDetails?.unitOfMeasure || "Eaches");
  const currencyCode = String(item.netCost?.currencyCode || item.listPrice?.currencyCode || "");
  return {
    asin,
    sku,
    title,
    orderedQty: Number.isFinite(orderedQty) ? orderedQty : 0,
    acceptedQty: Number.isFinite(acceptedQty) ? acceptedQty : 0,
    unitCost: Number.isFinite(unitCost) ? unitCost : 0,
    listPrice: Number.isFinite(listPrice) ? listPrice : 0,
    lineTotal: Number.isFinite(lineTotal) ? lineTotal : 0,
    unitOfMeasure,
    currencyCode,
  };
}

function readVendorPo(po = {}) {
  const poNumber = String(po.amazonOrderId || po.orderId || po.purchaseOrderNumber || "").trim();
  const rawDate = po.purchaseDate || po.orderCreatedTime || po.createdAt || null;
  const poDate = rawDate ? new Date(rawDate) : null;
  const shipToCode = String(
    po.shipToPartyId || po.shipToParty?.partyId || po.recipient?.deliveryAddress?.name || ""
  ).trim();
  const items = (Array.isArray(po.orderItems) ? po.orderItems : []).map(readVendorPoItem);
  return {
    poNumber,
    poDate: poDate && Number.isFinite(poDate.getTime()) ? poDate : null,
    shipToCode,
    status: String(po.orderStatus || po.purchaseOrderState || "UNKNOWN"),
    vendorId: String(po.vendorId || "").trim(),
    currencyCode: String(po.currencyCode || "INR"),
    items,
  };
}

function roundMoney(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

/**
 * Shape a stored vendorRemittanceLine document into the row the
 * Reimbursement / Deductions grid expects.
 */
function mapVendorRemittanceLineToRow(line = {}, vendorId = "") {
  const category = String(line.category || "OTHER").toUpperCase();
  const deductionAmount = roundMoney(line.deductionAmount);
  const totalAmount = roundMoney(line.totalAmount);
  const netAmountPaid = roundMoney(line.netAmountPaid ?? line.totalAmount);
  const isDeduction = isDeductionCategory(category) || deductionAmount > 0;
  return {
    reimbursementId: line.invoiceNumber || line.lineKey || "--",
    caseId: line.paymentNumber || "--",
    amazonOrderId: line.purchaseOrderNumber || line.invoiceNumber || line.paymentNumber || "--",
    approvalDate: line.paymentDate || line.invoiceIssueDate || line.createdAt || null,
    reason: category,
    sku: line.vendorId || vendorId || "--",
    fnsku: "--",
    asin: "--",
    productName: line.description || line.invoiceType || line.invoiceNumber || "--",
    condition: line.invoiceType || "--",
    currencyUnit: line.currencyCode || "INR",
    amountPerUnit: totalAmount,
    amountTotal: netAmountPaid,
    invoiceAmount: totalAmount,
    paidAmount: netAmountPaid,
    deductionAmount,
    quantityReimbursedCash: 0,
    quantityReimbursedInventory: 0,
    quantityReimbursedTotal: 0,
    reimbursementType: category,
    reimbursementStatus: isDeduction ? "DEDUCTION" : "PAID",
    paymentDate: line.paymentDate || null,
    productData: null,
    createdAt: line.createdAt,
    isVendor: true,
  };
}

// Columns the grid can sort on, mapped to the stored field name.
const VENDOR_REMITTANCE_SORT_FIELDS = Object.freeze({
  approvalDate: "paymentDate",
  paymentDate: "paymentDate",
  invoiceDate: "invoiceIssueDate",
  invoiceIssueDate: "invoiceIssueDate",
  amountTotal: "netAmountPaid",
  amountPerUnit: "totalAmount",
  reimbursementId: "invoiceNumber",
  reason: "category",
  reimbursementType: "category",
});

function resolveRemittanceSortField(fieldName) {
  if (!fieldName) return "paymentDate";
  if (VENDOR_REMITTANCE_SORT_FIELDS[fieldName]) return VENDOR_REMITTANCE_SORT_FIELDS[fieldName];
  if (vendorRemittanceLineSchema.schema?.path(fieldName)) return fieldName;
  return "paymentDate";
}

/**
 * Latest Net Received units per ASIN from vendorInventory.
 * vendorInventory stores one row per (reportPeriod, reportDate) snapshot with a
 * numeric `netReceived` field (DAY / WEEK / MONTH / YEAR). Prefer the newest DAY
 * snapshot; fall back to the newest snapshot of any period.
 */
async function loadNetReceivedByAsin({ scope, asins, fromDate, toDate }) {
  const result = {};
  if (!Array.isArray(asins) || asins.length === 0) return result;
  const match = {
    configId: scope.cfgObjId,
    profileId: scope.numProfileId,
    ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
    asin: { $in: asins },
    ...(fromDate && toDate
      ? {
          reportDate: {
            $gte: moment(fromDate).format("YYYY-MM-DD"),
            $lte: moment(toDate).format("YYYY-MM-DD"),
          },
        }
      : {}),
  };
  const docs = await vendorInventorySchema
    .find(match, { asin: 1, reportDate: 1, reportPeriod: 1, netReceived: 1, inventoryDetails: 1 })
    .sort({ reportDate: -1, updatedAt: -1 })
    .lean();

  const picked = new Map();
  for (const doc of docs) {
    const asin = String(doc.asin || "");
    if (!asin) continue;
    const isDay = String(doc.reportPeriod || "").toUpperCase() === "DAY";
    const current = picked.get(asin);
    if (!current) {
      picked.set(asin, { doc, isDay });
    } else if (!current.isDay && isDay) {
      picked.set(asin, { doc, isDay });
    }
  }
  for (const [asin, { doc }] of picked.entries()) {
    const raw = Number(
      doc.netReceived ?? doc.inventoryDetails?.netReceivedInventoryUnits ?? 0
    );
    result[asin] = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  }
  return result;
}

/**
 * Vendor PO Shortage Reconciliation:
 * Compares ordered/accepted PO quantities (orderDetails) against Net Received quantities
 * (vendorInventory.netReceived) scoped strictly by (configId, profileId, vendorId, allowedAsins).
 */
async function getVendorPoShortageReconciliation({
  configId,
  profileId,
  pageNo = 1,
  perPage = 10,
  search,
  status,
  fromDate,
  toDate,
  sortType,
  fieldName,
}) {
  const scope = await resolveVendorScope(configId, profileId);
  const poMatch = {
    configId: scope.cfgObjId,
    profileId: scope.numProfileId,
    accountType: "VENDOR",
    ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
  };

  const andConditions = [];
  if (fromDate && toDate) {
    const gte = moment(fromDate).startOf("day").toDate();
    const lte = moment(toDate).endOf("day").toDate();
    andConditions.push({
      $or: [
        { purchaseDate: { $gte: gte, $lte: lte } },
        { orderCreatedTime: { $gte: gte, $lte: lte } },
      ],
    });
  }
  if (search && String(search).trim()) {
    const rx = new RegExp(escapeRegex(String(search).trim()), "i");
    andConditions.push({
      $or: [
        { amazonOrderId: rx },
        { orderId: rx },
        { purchaseOrderNumber: rx },
        { shipToPartyId: rx },
        { "shipToParty.partyId": rx },
        { vendorId: rx },
        { "orderItems.asin": rx },
        { "orderItems.product.asin": rx },
        { "orderItems.title": rx },
        { "orderItems.product.title": rx },
        { "orderItems.sku": rx },
        { "orderItems.product.sellerSku": rx },
      ],
    });
  }
  if (andConditions.length) poMatch.$and = andConditions;

  const pos = await orderDetailsSchema
    .find(poMatch, {
      amazonOrderId: 1,
      orderId: 1,
      purchaseOrderNumber: 1,
      purchaseDate: 1,
      orderCreatedTime: 1,
      orderStatus: 1,
      purchaseOrderState: 1,
      vendorId: 1,
      shipToPartyId: 1,
      shipToParty: 1,
      currencyCode: 1,
      orderItems: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .sort({ orderCreatedTime: -1 })
    .lean();

  if (!pos.length) {
    return {
      isSuccess: true,
      isVendor: true,
      data: [],
      summary: { totalPOs: 0, shortagePOs: 0, totalOrderedQty: 0, totalReceivedQty: 0, totalShortageQty: 0, totalShortageValue: 0 },
      currentPageNo: pageNo,
      totalRecords: 0,
      totalPages: 0,
    };
  }

  const parsedPOs = pos.map((po) => ({ raw: po, ...readVendorPo(po) }));

  const allAsins = new Set();
  for (const po of parsedPOs) {
    for (const item of po.items) {
      if (item.asin && (!scope.allowedAsins || scope.allowedAsins.includes(item.asin))) {
        allAsins.add(item.asin);
      }
    }
  }

  const asinList = [...allAsins];
  const totalNetReceivedByAsin = await loadNetReceivedByAsin({
    scope,
    asins: asinList,
    fromDate,
    toDate,
  });

  // Allocate available netReceived across POs (oldest first) without exceeding PO ordered qty
  const remainingReceivedByAsin = { ...totalNetReceivedByAsin };
  const chronologicalPOs = [...parsedPOs].sort((a, b) => {
    const ad = a.poDate ? a.poDate.getTime() : new Date(a.raw.createdAt || 0).getTime();
    const bd = b.poDate ? b.poDate.getTime() : new Date(b.raw.createdAt || 0).getTime();
    return ad - bd;
  });

  const enrichedPOs = [];
  for (const po of chronologicalPOs) {
    const items = po.items.filter(
      (it) => !scope.allowedAsins || !it.asin || scope.allowedAsins.includes(it.asin)
    );
    let poOrderedQty = 0;
    let poAcceptedQty = 0;
    let poReceivedQty = 0;
    let poShortageQty = 0;
    let poShortageValue = 0;

    for (const item of items) {
      const ordered = Number(item.orderedQty || 0);
      const accepted = Number(item.acceptedQty ?? ordered);
      const unitCost = Number(item.unitCost || 0);
      const avail = Number(remainingReceivedByAsin[item.asin] || 0);
      const received = Math.min(ordered, Math.max(0, avail));
      if (item.asin) {
        remainingReceivedByAsin[item.asin] = Math.max(0, avail - received);
      }
      const shortage = Math.max(0, ordered - received);
      poOrderedQty += ordered;
      poAcceptedQty += accepted;
      poReceivedQty += received;
      poShortageQty += shortage;
      poShortageValue += shortage * unitCost;
    }

    const shortageStatus = computePoShortageStatus(poOrderedQty, poReceivedQty);
    enrichedPOs.push({
      shipmentId: po.poNumber,
      shipmentName: po.poNumber || po.vendorId || scope.vendorId || "Vendor PO",
      vendorId: po.vendorId || scope.vendorId || "",
      shipmentStatus: shortageStatus,
      poStatus: po.status,
      destinationFulfillmentCenterId: po.shipToCode || "--",
      totalShippedUnits: poOrderedQty,
      acceptedUnits: poAcceptedQty,
      totalReceivedUnits: poReceivedQty,
      shortageQty: poShortageQty,
      shortageValue: Number(poShortageValue.toFixed(2)),
      currencyCode: po.currencyCode,
      totalSkus: items.length,
      shipmentCreatedAt: po.poDate || po.raw.createdAt,
      createdAt: po.raw.createdAt,
      updatedAt: po.raw.updatedAt,
      isVendor: true,
    });
  }

  let filtered = enrichedPOs;
  if (Array.isArray(status) && status.length > 0) {
    const statusSet = new Set(status.map((s) => String(s).toUpperCase()));
    filtered = filtered.filter((r) => statusSet.has(String(r.shipmentStatus).toUpperCase()));
  }

  const summary = filtered.reduce(
    (acc, row) => {
      acc.totalPOs += 1;
      if (row.shortageQty > 0) acc.shortagePOs += 1;
      acc.totalOrderedQty += row.totalShippedUnits;
      acc.totalReceivedQty += row.totalReceivedUnits;
      acc.totalShortageQty += row.shortageQty;
      acc.totalShortageValue += row.shortageValue;
      return acc;
    },
    { totalPOs: 0, shortagePOs: 0, totalOrderedQty: 0, totalReceivedQty: 0, totalShortageQty: 0, totalShortageValue: 0 }
  );
  summary.totalShortageValue = Number(summary.totalShortageValue.toFixed(2));

  if (sortType && fieldName) {
    const dir = String(sortType).toUpperCase() === "ASC" ? 1 : -1;
    filtered.sort((a, b) => {
      const va = a[fieldName] ?? 0;
      const vb = b[fieldName] ?? 0;
      if (typeof va === "string" && typeof vb === "string") return va.localeCompare(vb) * dir;
      return (va > vb ? 1 : va < vb ? -1 : 0) * dir;
    });
  } else {
    filtered.sort((a, b) => new Date(b.shipmentCreatedAt) - new Date(a.shipmentCreatedAt));
  }

  const totalRecords = filtered.length;
  const skip = (Math.max(1, Number(pageNo)) - 1) * Math.max(1, Number(perPage));
  const data = filtered.slice(skip, skip + Math.max(1, Number(perPage)));

  return {
    isSuccess: true,
    isVendor: true,
    data,
    summary,
    currentPageNo: Number(pageNo),
    totalRecords,
    totalPages: Math.ceil(totalRecords / Math.max(1, Number(perPage))),
  };
}

/**
 * Line-item PO shortage details for the details modal.
 */
async function getVendorPoShortageDetails({ configId, profileId, shippingId }) {
  const scope = await resolveVendorScope(configId, profileId);
  const po = await orderDetailsSchema
    .findOne({
      configId: scope.cfgObjId,
      profileId: scope.numProfileId,
      accountType: "VENDOR",
      $or: [{ amazonOrderId: shippingId }, { orderId: shippingId }, { purchaseOrderNumber: shippingId }],
      ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
    })
    .lean();

  if (!po) {
    return { isSuccess: true, isVendor: true, data: {} };
  }

  const parsed = readVendorPo(po);
  const asins = [...new Set(parsed.items.map((i) => i.asin).filter(Boolean))];
  const [listings, invMap, orderMeta] = await Promise.all([
    asins.length
      ? ProductListing.find(
          { configId: scope.cfgObjId, profileId: scope.numProfileId, asin: { $in: asins } },
          { asin: 1, sku: 1, itemName: 1, imageURL: 1, imageUrl: 1 }
        ).lean()
      : [],
    loadNetReceivedByAsin({ scope, asins }),
    orderSchema
      .findOne({
        configId: scope.cfgObjId,
        profileId: scope.numProfileId,
        accountType: "VENDOR",
        $or: [{ amazonOrderId: shippingId }, { purchaseOrderNumber: shippingId }],
      })
      .select("sellingParty shipToParty billToParty shipWindow deliveryWindow purchaseOrderState orderStatus")
      .lean(),
  ]);

  const listingMap = Object.fromEntries(listings.map((l) => [l.asin, l]));

  const items = parsed.items.map((item) => {
    const ordered = Number(item.orderedQty || 0);
    const received = Math.min(ordered, Math.max(0, Number(invMap[item.asin] || 0)));
    const shortageQty = Math.max(0, ordered - received);
    const unitCost = Number(item.unitCost || 0);
    const l = listingMap[item.asin] || {};
    return {
      asin: item.asin || "",
      sellerSKU: item.sku || item.asin || "",
      quantityShipped: ordered,
      quantityReceived: received,
      shortageQty,
      unitCost,
      listPrice: Number(item.listPrice || 0),
      lineTotal: Number((item.lineTotal || 0).toFixed(2)),
      unitOfMeasure: item.unitOfMeasure || "Eaches",
      currencyCode: item.currencyCode || parsed.currencyCode || "INR",
      shortageValue: Number((shortageQty * unitCost).toFixed(2)),
      product: {
        asin: item.asin || "",
        sku: l.sku || item.sku || item.asin || "",
        itemName: l.itemName || item.title || item.asin || item.sku || "",
        imageURL: l.imageURL || l.imageUrl || "",
      },
    };
  });

  const totalOrdered = items.reduce((s, i) => s + i.quantityShipped, 0);
  const totalReceived = items.reduce((s, i) => s + i.quantityReceived, 0);
  const totalPoValue = Number(items.reduce((s, i) => s + (i.lineTotal || 0), 0).toFixed(2));
  const vendorCode = String(po.sellingParty?.partyId || orderMeta?.sellingParty?.partyId || "").trim();
  const billToPartyId = String(po.billToParty?.partyId || orderMeta?.billToParty?.partyId || parsed.shipToCode || "").trim();
  const poState = String(orderMeta?.purchaseOrderState || orderMeta?.orderStatus || parsed.status || "").trim();
  const formatWindow = (val) => {
    if (!val) return "";
    if (typeof val === "string") return val.trim();
    if (typeof val === "object") {
      const start = val.startDate || val.start || val.from || val.earliestDeliveryDate || "";
      const end = val.endDate || val.end || val.to || val.latestDeliveryDate || "";
      if (start && end) return `${start}--${end}`;
      if (start) return String(start).trim();
      if (end) return String(end).trim();
    }
    return "";
  };
  const shipWindow = formatWindow(po.shipWindow) || formatWindow(orderMeta?.shipWindow);
  const deliveryWindow = formatWindow(po.deliveryWindow) || formatWindow(orderMeta?.deliveryWindow);

  return {
    isSuccess: true,
    isVendor: true,
    data: {
      isVendor: true,
      shipmentId: parsed.poNumber,
      shipmentName: parsed.poNumber || parsed.vendorId || scope.vendorId || "Vendor PO",
      vendorId: parsed.vendorId || scope.vendorId || "",
      vendorCode,
      billToPartyId,
      poState,
      shipWindow,
      deliveryWindow,
      currencyCode: items[0]?.currencyCode || parsed.currencyCode || "INR",
      totalPoValue,
      shipmentStatus: computePoShortageStatus(totalOrdered, totalReceived),
      destinationFulfillmentCenterId: parsed.shipToCode || "--",
      shipmentCreatedAt: parsed.poDate || po.createdAt,
      items,
    },
  };
}

/**
 * Vendor Deductions, Chargebacks & Remittance Claims:
 * Reads vendorRemittanceLine + vendorRemittance strictly scoped by (configId, profileId, vendorId).
 */
async function getVendorRemittanceClaims({
  configId,
  profileId,
  pageNo = 1,
  perPage = 10,
  search,
  status,
  fromDate,
  toDate,
  sortType,
  fieldName,
}) {
  const scope = await resolveVendorScope(configId, profileId);
  const filter = {
    configId: scope.cfgObjId,
    profileId: scope.numProfileId,
    ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
    ...(Array.isArray(status) && status.length > 0 ? { category: { $in: status } } : {}),
    ...(fromDate && toDate
      ? {
          paymentDate: {
            $gte: moment(fromDate).startOf("day").toDate(),
            $lte: moment(toDate).endOf("day").toDate(),
          },
        }
      : {}),
  };

  if (search && String(search).trim()) {
    const rx = new RegExp(escapeRegex(String(search).trim()), "i");
    filter.$or = [
      { invoiceNumber: rx },
      { paymentNumber: rx },
      { purchaseOrderNumber: rx },
      { description: rx },
      { invoiceType: rx },
      { category: rx },
    ];
  }

  const sortField = resolveRemittanceSortField(fieldName);
  const sortOrder = String(sortType).toUpperCase() === "ASC" ? 1 : -1;
  const skip = (Math.max(1, Number(pageNo)) - 1) * Math.max(1, Number(perPage));

  const [lines, totalRecords, reasonList, aggSummary, headerTotal] = await Promise.all([
    vendorRemittanceLineSchema
      .find(filter)
      .sort({ [sortField]: sortOrder })
      .skip(skip)
      .limit(Math.max(1, Number(perPage)))
      .lean(),
    vendorRemittanceLineSchema.countDocuments(filter),
    vendorRemittanceLineSchema.distinct("category", {
      configId: scope.cfgObjId,
      profileId: scope.numProfileId,
      ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
    }),
    vendorRemittanceLineSchema.aggregate([
      { $match: filter },
      {
        $group: {
          _id: "$category",
          totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
          netAmountPaid: { $sum: { $ifNull: ["$netAmountPaid", 0] } },
          deductionAmount: { $sum: { $ifNull: ["$deductionAmount", 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    vendorRemittanceSchema.aggregate([
      {
        $match: {
          configId: scope.cfgObjId,
          profileId: scope.numProfileId,
          ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
        },
      },
      { $group: { _id: null, totalPaid: { $sum: { $ifNull: ["$paymentAmount", 0] } } } },
    ]),
  ]);

  const summary = {
    totalPaid: Number((headerTotal?.[0]?.totalPaid || 0).toFixed(2)),
    totalDeductions: 0,
    chargebacks: 0,
    shortageClaims: 0,
    totalLines: totalRecords,
  };

  for (const g of aggSummary) {
    const cat = String(g._id || "").toUpperCase();
    const withheld = Math.abs(Number(g.deductionAmount || 0));
    const amount = withheld > 0 ? withheld : Math.abs(Number(g.totalAmount || 0));
    const legacyDeduction = /DEDUCTION|CHARGEBACK|COOP|ALLOWANCE/.test(cat);
    if (isDeductionCategory(cat) || legacyDeduction) summary.totalDeductions += amount;
    if (cat === "SHORTAGE_DEDUCTION" || /SHORTAGE|CLAIM/.test(cat)) summary.shortageClaims += amount;
    if (cat === "VENDOR_RETURN" || cat === "DAMAGE_ALLOWANCE" || /CHARGEBACK/.test(cat)) summary.chargebacks += amount;
  }
  summary.totalDeductions = Number(summary.totalDeductions.toFixed(2));
  summary.chargebacks = Number(summary.chargebacks.toFixed(2));
  summary.shortageClaims = Number(summary.shortageClaims.toFixed(2));

  const data = lines.map((line) => mapVendorRemittanceLineToRow(line, scope.vendorId));

  return {
    isSuccess: true,
    isVendor: true,
    data,
    reasonList,
    summary,
    currentPageNo: Number(pageNo),
    totalRecords,
    totalPages: Math.ceil(totalRecords / Math.max(1, Number(perPage))),
  };
}

module.exports = {
  computePoShortageStatus,
  readVendorPo,
  readVendorPoItem,
  mapVendorRemittanceLineToRow,
  resolveRemittanceSortField,
  getVendorPoShortageReconciliation,
  getVendorPoShortageDetails,
  getVendorRemittanceClaims,
};
