"use strict";

const { parsePhoneNumberFromString } = require("libphonenumber-js/max");

const ALLOWED_MOBILE_TYPES = new Set(["MOBILE", "FIXED_LINE_OR_MOBILE"]);

/**
 * Normalizes international dialing prefixes ("00" -> "+") while preserving valid characters.
 * @param {string|number} rawInput
 * @returns {string}
 */
function normalizeDialingPrefix(rawInput) {
  if (rawInput === null || rawInput === undefined) return "";
  let cleaned = String(rawInput).trim().replace(/[\s().-]+/g, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("00")) {
    cleaned = `+${cleaned.slice(2)}`;
  }
  return cleaned;
}

/**
 * Parses and validates a local or international mobile number using libphonenumber-js.
 * Supports explicit "+" / "00" international prefixes as well as national numbers paired
 * with an ISO 3166-1 alpha-2 country code.
 *
 * @param {string|number} rawInput
 * @param {string} [countryCode="IN"]
 * @returns {{ isValid: boolean, e164: string|null, countryCode: string|null, message: string|null }}
 */
function parseAndValidatePhone(rawInput, countryCode = "IN") {
  const normalized = normalizeDialingPrefix(rawInput);
  if (!normalized) {
    return { isValid: false, e164: null, countryCode: null, message: "Mobile number is required." };
  }

  // Reject characters outside optional leading '+' and digits after separator stripping
  if (!/^\+?\d+$/.test(normalized)) {
    return {
      isValid: false,
      e164: null,
      countryCode: null,
      message: "Please enter a valid mobile number.",
    };
  }

  const defaultCountry =
    !normalized.startsWith("+") && countryCode
      ? String(countryCode).trim().toUpperCase()
      : undefined;

  const parsed = parsePhoneNumberFromString(normalized, defaultCountry);
  const e164Digits = parsed?.number ? parsed.number.replace(/\D/g, "").length : 0;
  const numberType = parsed?.getType?.();
  if (!parsed || !parsed.isValid() || e164Digits > 15 || !ALLOWED_MOBILE_TYPES.has(numberType)) {
    return {
      isValid: false,
      e164: null,
      countryCode: parsed?.country || defaultCountry || null,
      message: "Please enter a valid mobile number for the selected country.",
    };
  }

  return {
    isValid: true,
    e164: parsed.number, // Standardized E.164 format (e.g. "+919876543210")
    countryCode: parsed.country || defaultCountry || null,
    message: null,
  };
}

module.exports = {
  normalizeDialingPrefix,
  parseAndValidatePhone,
};
