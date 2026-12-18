const validationError = (path, message) =>
  new Error(`[Vendor Validation Failure] ${path}: ${message}`);

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const requiredText = (value, path) => {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    (typeof value === "number" && !Number.isFinite(value))
  ) {
    throw validationError(path, "value is required");
  }
  const text = String(value).trim();
  if (!text) {
    throw validationError(path, "value is required");
  }
  return text;
};

const optionalText = (value, path) => {
  if (value === undefined || value === null) return "";
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    (typeof value === "number" && !Number.isFinite(value))
  ) {
    throw validationError(path, "value must be a string or finite number");
  }
  return String(value).trim();
};

const parseNonNegativeNumber = (value, path, { integer = false } = {}) => {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "object" ||
    (typeof value === "string" && value.trim() === "")
  ) {
    throw validationError(path, "a finite non-negative number is required");
  }
  if (
    typeof value === "string" &&
    !/^\+?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())
  ) {
    throw validationError(path, "a finite non-negative number is required");
  }

  const number = typeof value === "number" ? value : Number(value);
  if (
    !Number.isFinite(number) ||
    number > Number.MAX_SAFE_INTEGER ||
    number < 0 ||
    (integer && !Number.isInteger(number))
  ) {
    throw validationError(
      path,
      integer
        ? "a finite non-negative integer is required"
        : "a finite non-negative number is required"
    );
  }
  return number;
};

const parseFiniteNumber = (value, path, { integer = false } = {}) => {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "object" ||
    (typeof value === "string" && value.trim() === "")
  ) {
    throw validationError(path, "a finite number is required");
  }
  if (
    typeof value === "string" &&
    !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())
  ) {
    throw validationError(path, "a finite number is required");
  }

  const number = typeof value === "number" ? value : Number(value);
  if (
    !Number.isFinite(number) ||
    Math.abs(number) > Number.MAX_SAFE_INTEGER ||
    (integer && !Number.isInteger(number))
  ) {
    throw validationError(
      path,
      integer ? "a finite integer is required" : "a finite number is required"
    );
  }
  return number;
};

const validateCalendarDate = (datePart, path) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    throw validationError(path, "a valid ISO date is required");
  }
  const [year, month, day] = datePart.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw validationError(path, "a valid ISO date is required");
  }
};

const parseVendorDate = (value, path) => {
  if (!(value instanceof Date) && typeof value !== "string") {
    throw validationError(path, "a valid date is required");
  }
  if (value instanceof Date && !Number.isFinite(value.getTime())) {
    throw validationError(path, "a valid date is required");
  }
  const text = value instanceof Date ? value.toISOString() : value.trim();
  validateCalendarDate(text.slice(0, 10), path);
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(text);
  if (!Number.isFinite(date.getTime())) {
    throw validationError(path, "a valid date is required");
  }
  return date;
};

const parseVendorReportDate = (value, path) => {
  if (typeof value !== "string") {
    throw validationError(path, "a valid ISO report date is required");
  }
  const text = value.trim();
  const datePart = text.slice(0, 10);
  validateCalendarDate(datePart, path);
  if (!Number.isFinite(new Date(text).getTime())) {
    throw validationError(path, "a valid ISO report date is required");
  }
  return datePart;
};

const parseCurrencyCode = (value, path) => {
  const code = requiredText(value, path).toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw validationError(path, "a three-letter currency code is required");
  }
  return code;
};

const normalizeVendorOrder = (po, index = 0) => {
  const context = `purchaseOrders[${index}]`;
  if (!isRecord(po)) {
    throw validationError(context, "an order object is required");
  }

  const purchaseOrderNumber = requiredText(
    po.purchaseOrderNumber,
    `${context}.purchaseOrderNumber`
  );
  const orderDetails = po.orderDetails;
  if (!isRecord(orderDetails)) {
    throw validationError(`${context}.orderDetails`, "an order details object is required");
  }

  const purchaseOrderDate = parseVendorDate(
    orderDetails.purchaseOrderDate,
    `${context}.orderDetails.purchaseOrderDate`
  );
  const purchaseOrderChangedDate = orderDetails.purchaseOrderChangedDate
    ? parseVendorDate(
        orderDetails.purchaseOrderChangedDate,
        `${context}.orderDetails.purchaseOrderChangedDate`
      )
    : purchaseOrderDate;

  if (!Array.isArray(orderDetails.items) || orderDetails.items.length === 0) {
    throw validationError(`${context}.orderDetails.items`, "at least one line item is required");
  }

  const seenItemIds = new Set();
  let currencyCode = null;
  const items = orderDetails.items.map((item, itemIndex) => {
    const itemPath = `${context}.orderDetails.items[${itemIndex}]`;
    if (!isRecord(item)) {
      throw validationError(itemPath, "a line item object is required");
    }

    const asin = optionalText(
      item.amazonProductIdentifier,
      `${itemPath}.amazonProductIdentifier`
    ).toUpperCase();
    const sku = optionalText(
      item.vendorProductIdentifier,
      `${itemPath}.vendorProductIdentifier`
    );
    if (!asin && !sku) {
      throw validationError(
        itemPath,
        "amazonProductIdentifier or vendorProductIdentifier is required"
      );
    }

    const sequence = requiredText(
      item.itemSequenceNumber === undefined || item.itemSequenceNumber === null
        ? itemIndex + 1
        : item.itemSequenceNumber,
      `${itemPath}.itemSequenceNumber`
    );
    if (seenItemIds.has(sequence)) {
      throw validationError(`${itemPath}.itemSequenceNumber`, "duplicate line item identity");
    }
    seenItemIds.add(sequence);

    if (!isRecord(item.netCost)) {
      throw validationError(`${itemPath}.netCost`, "a net cost object is required");
    }
    const unitCost = parseNonNegativeNumber(
      item.netCost.amount,
      `${itemPath}.netCost.amount`
    );
    const itemCurrency = parseCurrencyCode(
      item.netCost.currencyCode,
      `${itemPath}.netCost.currencyCode`
    );
    if (currencyCode && currencyCode !== itemCurrency) {
      throw validationError(`${itemPath}.netCost.currencyCode`, "currency differs within the purchase order");
    }
    currencyCode = itemCurrency;

    const quantity = item.orderedQuantity;
    if (!isRecord(quantity)) {
      throw validationError(`${itemPath}.orderedQuantity`, "an ordered quantity object is required");
    }
    // Amazon can send signed PO line adjustments. Preserve the adjustment
    // and still reject fractional, missing, or malformed quantities.
    const orderedUnits = parseFiniteNumber(
      quantity.amount,
      `${itemPath}.orderedQuantity.amount`,
      { integer: true }
    );

    let listPrice = 0;
    let listPriceCurrencyCode = itemCurrency;
    if (item.listPrice !== undefined && item.listPrice !== null) {
      if (!isRecord(item.listPrice)) {
        throw validationError(`${itemPath}.listPrice`, "a list price object is required");
      }
      listPrice = parseNonNegativeNumber(
        item.listPrice.amount,
        `${itemPath}.listPrice.amount`
      );
      if (item.listPrice.currencyCode) {
        listPriceCurrencyCode = parseCurrencyCode(
          item.listPrice.currencyCode,
          `${itemPath}.listPrice.currencyCode`
        );
      }
      if (listPriceCurrencyCode !== itemCurrency) {
        throw validationError(`${itemPath}.listPrice.currencyCode`, "currency differs from net cost");
      }
    }

    return {
      source: item,
      asin,
      sku: sku || asin,
      sequence,
      unitCost,
      listPrice,
      listPriceCurrencyCode,
      orderedUnits,
      currencyCode: itemCurrency,
    };
  });

  return {
    purchaseOrderNumber,
    purchaseOrderDate,
    purchaseOrderChangedDate,
    items,
    currencyCode,
  };
};

const normalizeVendorSalesRow = (row, index = 0) => {
  const context = `salesRows[${index}]`;
  if (!isRecord(row)) {
    throw validationError(context, "a sales row object is required");
  }
  const asin = requiredText(row.asin, `${context}.asin`).toUpperCase();
  const reportDate = parseVendorReportDate(row.startDate, `${context}.startDate`);

  const amountValue = (value, path) => {
    if (value === undefined || value === null) return 0;
    if (!isRecord(value)) {
      throw validationError(path, "an amount object is required");
    }
    return parseFiniteNumber(value.amount, `${path}.amount`);
  };
  const countValue = (value, path) =>
    value === undefined || value === null
      ? 0
      : parseFiniteNumber(value, path, { integer: true });

  const currencyCodes = [
    row.orderedRevenue?.currencyCode,
    row.shippedRevenue?.currencyCode,
    row.shippedCogs?.currencyCode,
  ]
    .filter((code) => code !== undefined && code !== null && String(code).trim() !== "")
    .map((code, currencyIndex) =>
      parseCurrencyCode(code, `${context}.currencyCode[${currencyIndex}]`)
    );
  if (new Set(currencyCodes).size > 1) {
    throw validationError(`${context}.currencyCode`, "currency differs within the sales row");
  }

  const currencyCode = currencyCodes[0] || null;
  const normalizeAmount = (value, path) => ({
    ...(isRecord(value) ? value : {}),
    amount: amountValue(value, path),
    ...(currencyCode ? { currencyCode } : {}),
  });

  return {
    ...row,
    asin,
    startDate: reportDate,
    orderedRevenue: normalizeAmount(row.orderedRevenue, `${context}.orderedRevenue`),
    orderedUnits: countValue(row.orderedUnits, `${context}.orderedUnits`),
    shippedRevenue: normalizeAmount(row.shippedRevenue, `${context}.shippedRevenue`),
    shippedUnits: countValue(row.shippedUnits, `${context}.shippedUnits`),
    shippedCogs: normalizeAmount(row.shippedCogs, `${context}.shippedCogs`),
    customerReturns: countValue(row.customerReturns, `${context}.customerReturns`),
    currencyCode,
  };
};

const verifyVendorBulkWriteResult = (result, expectedOperations, context) => {
  const matchedCount = result?.matchedCount ?? result?.nMatched;
  const upsertedCount =
    result?.upsertedCount ??
    result?.nUpserted ??
    (result?.upsertedIds ? Object.keys(result.upsertedIds).length : undefined);

  if (!Number.isFinite(matchedCount) || !Number.isFinite(upsertedCount)) {
    throw new Error(`[Vendor Import Verification Failure] ${context}: database write result is incomplete.`);
  }

  const appliedOperations = matchedCount + upsertedCount;
  if (appliedOperations !== expectedOperations) {
    throw new Error(
      `[Vendor Import Verification Failure] ${context}: expected ${expectedOperations} applied operation(s), got ${appliedOperations}.`
    );
  }
};

module.exports = {
  normalizeVendorOrder,
  normalizeVendorSalesRow,
  parseVendorReportDate,
  verifyVendorBulkWriteResult,
};
