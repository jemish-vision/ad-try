"use strict";

/**
 * Exact decimal text helpers. Values travel as plain decimal strings ("12.50000000") and are
 * added with BigInt arithmetic, so money is never rounded through JavaScript floats.
 */

const mongoose = require("mongoose");

/** Unscaled integer + scale -> "123.45678900". */
function fromUnscaled(unscaled, scale) {
    const value = BigInt(unscaled);
    if (!scale) return value.toString();
    const negative = value < 0n;
    const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
    const text = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
    return negative ? `-${text}` : text;
}

/** Big-endian two's complement bytes (Parquet FIXED_LEN_BYTE_ARRAY decimals) -> BigInt. */
function bytesToBigInt(bytes) {
    if (!bytes || !bytes.length) return 0n;
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) + BigInt(byte);
    const bits = BigInt(bytes.length * 8);
    if (value >= 1n << (bits - 1n)) value -= 1n << bits;
    return value;
}

/** Finite JavaScript number -> plain decimal text without exponent. */
function numberToDecimalString(number) {
    if (!Number.isFinite(number)) throw new Error(`Not a finite number: ${number}`);
    if (Number.isInteger(number)) return BigInt(number).toString();
    const text = String(number);
    if (!/e/i.test(text)) return text;
    return number.toFixed(20).replace(/\.?0+$/, "");
}

/** Any metric value -> exact decimal text or null. */
function toDecimalText(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number") return numberToDecimalString(value);
    if (value instanceof mongoose.Types.Decimal128) value = value.toString();
    if (typeof value === "string") {
        const text = value.trim();
        if (/^-?\d+(\.\d+)?$/.test(text)) return text;
        const scientific = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d{1,4})$/i.exec(text);
        if (!scientific) throw new Error(`Not a decimal number: "${value}"`);
        const [, sign, whole, fraction = "", exponent] = scientific;
        const scale = fraction.length - Number(exponent);
        const digits = BigInt(sign + whole + fraction);
        return scale < 0 ? (digits * 10n ** BigInt(-scale)).toString() : fromUnscaled(digits, scale);
    }
    if (typeof value === "boolean") return value ? "1" : "0";
    throw new Error(`Unsupported metric value type ${typeof value}`);
}

function parse(text) {
    const negative = text.startsWith("-");
    const [whole, fraction = ""] = (negative ? text.slice(1) : text).split(".");
    const unscaled = BigInt(`${whole}${fraction}` || "0");
    return { unscaled: negative ? -unscaled : unscaled, scale: fraction.length };
}

/** Exact sum of decimal texts (null values are skipped). Returns "0" for no values. */
function sumDecimals(values) {
    let total = 0n;
    let scale = 0;
    for (const value of values) {
        if (value === null || value === undefined) continue;
        const { unscaled, scale: s } = parse(toDecimalText(value));
        if (s > scale) {
            total *= 10n ** BigInt(s - scale);
            scale = s;
            total += unscaled;
        } else {
            total += unscaled * 10n ** BigInt(scale - s);
        }
    }
    return fromUnscaled(total, scale);
}

module.exports = { fromUnscaled, bytesToBigInt, numberToDecimalString, toDecimalText, sumDecimals };
