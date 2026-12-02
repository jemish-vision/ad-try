"use strict";

/**
 * Exact identities and numbers for AMS V2 facts.
 *
 * - A fact's identity is the dataset, the Global Account and ALL of the row's dimension
 *   columns (null included). Campaign + hour alone would let different targets, ads or
 *   placements overwrite each other.
 * - streamBatch versions are unsigned 64-bit integers. JavaScript numbers lose precision
 *   above 2^53, so versions travel as decimal strings and are stored zero-padded to 20
 *   digits; string order then equals numeric order and MongoDB can compare them with $lt.
 * - Money and other metrics are stored as Decimal128, built from strings, never from
 *   JavaScript floats.
 */

const crypto = require("node:crypto");
const mongoose = require("mongoose");

const UINT64_MAX = 18446744073709551615n;
const VERSION_WIDTH = 20;

function canonicalValue(value, field) {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") return value;
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value)) throw new Error(`Dimension ${field} must be a string, bigint or safe integer`);
        return String(value);
    }
    if (typeof value === "boolean") return value ? "true" : "false";
    throw new Error(`Dimension ${field} has unsupported type ${typeof value}`);
}

/** Sorted [name, value] pairs with explicit nulls; every value is a string or null. */
function canonicalDimensions(dimensions) {
    if (!dimensions || typeof dimensions !== "object" || Array.isArray(dimensions)) {
        throw new Error("Fact dimensions must be an object");
    }
    return Object.keys(dimensions).sort().map((name) => [name, canonicalValue(dimensions[name], name)]);
}

/**
 * Stable identity of one Amazon record. Same inputs always give the same 64-character hex key.
 * It does not include the AdvertiseIQ configuration: facts are stored and written per
 * (configId, profileId, factKey), so two customers connected to one advertiser stay separate.
 */
function factKey({ datasetId, advertiserAccountId, dimensions }) {
    if (!datasetId) throw new Error("factKey needs datasetId");
    if (!advertiserAccountId) throw new Error("factKey needs advertiserAccountId");
    const payload = JSON.stringify([String(datasetId), String(advertiserAccountId), canonicalDimensions(dimensions)]);
    return crypto.createHash("sha256").update(payload).digest("hex");
}

/** Zero-padded decimal string of an unsigned 64-bit version; rejects anything inexact. */
function versionKey(version) {
    let value;
    if (typeof version === "bigint") value = version;
    else if (typeof version === "number") {
        if (!Number.isSafeInteger(version)) throw new Error("Version numbers above 2^53 must be passed as a string or bigint");
        value = BigInt(version);
    } else if (typeof version === "string" && /^\d{1,20}$/.test(version.trim())) {
        value = BigInt(version.trim());
    } else {
        throw new Error(`Invalid stream version: ${String(version)}`);
    }
    if (value < 0n || value > UINT64_MAX) throw new Error(`Stream version out of range: ${value}`);
    return value.toString().padStart(VERSION_WIDTH, "0");
}

function compareVersions(a, b) {
    const left = versionKey(a);
    const right = versionKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
}

/** Exact Decimal128 from a decimal string, bigint or safe integer; null stays null. */
function exactDecimal(value, field = "value") {
    if (value === null || value === undefined) return null;
    if (value instanceof mongoose.Types.Decimal128) return value;
    let textValue;
    if (typeof value === "string") textValue = value.trim();
    else if (typeof value === "bigint") textValue = value.toString();
    else if (typeof value === "number" && Number.isSafeInteger(value)) textValue = String(value);
    else throw new Error(`${field} must be a decimal string, bigint or safe integer, not ${typeof value} ${String(value)}`);
    if (!/^-?\d+(\.\d+)?$/.test(textValue)) throw new Error(`${field} is not a decimal number: "${textValue}"`);
    return mongoose.Types.Decimal128.fromString(textValue);
}

/** Exact metrics object: every value Decimal128 or null. A row whose metrics are all null is a deletion. */
function exactMetrics(metrics) {
    const out = {};
    for (const name of Object.keys(metrics || {}).sort()) out[name] = exactDecimal(metrics[name], `metric ${name}`);
    return out;
}

function isTombstone(metrics) {
    const values = Object.values(metrics || {});
    return values.length > 0 && values.every((value) => value === null || value === undefined);
}

/** Hash of the metric values, used to spot two different payloads sharing one version. */
function contentHash(metrics) {
    const pairs = Object.keys(metrics || {}).sort().map((name) => {
        const value = metrics[name];
        return [name, value === null || value === undefined ? null : String(value)];
    });
    return crypto.createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

module.exports = {
    UINT64_MAX,
    canonicalDimensions,
    factKey,
    versionKey,
    compareVersions,
    exactDecimal,
    exactMetrics,
    isTombstone,
    contentHash,
};
