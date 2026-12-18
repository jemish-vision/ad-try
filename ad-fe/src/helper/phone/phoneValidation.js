import {
  getCountries,
  getCountryCallingCode,
  parsePhoneNumberFromString,
} from "libphonenumber-js/max";

const ALLOWED_MOBILE_TYPES = new Set(["MOBILE", "FIXED_LINE_OR_MOBILE"]);

const regionNames =
  typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function"
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

export function countryCodeToFlag(iso2) {
  if (!iso2 || iso2.length !== 2) return "🌐";
  return iso2
    .toUpperCase()
    .replace(/./g, (char) => String.fromCodePoint(127397 + char.charCodeAt(0)));
}

let cachedCountries = null;
export function getCountryOptions() {
  if (cachedCountries) return cachedCountries;
  cachedCountries = getCountries()
    .map((code) => {
      let name = code;
      try {
        name = regionNames?.of(code) || code;
      } catch {
        name = code;
      }
      return {
        code,
        name,
        dialCode: `+${getCountryCallingCode(code)}`,
        flag: countryCodeToFlag(code),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return cachedCountries;
}

export function normalizePhonePrefix(rawInput) {
  if (rawInput === null || rawInput === undefined) return "";
  let cleaned = String(rawInput).trim().replace(/[\s().-]+/g, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("00")) {
    cleaned = `+${cleaned.slice(2)}`;
  }
  return cleaned;
}

export function validateInternationalPhone(rawInput, countryCode = "IN") {
  const normalized = normalizePhonePrefix(rawInput);
  if (!normalized) {
    return {
      isValid: false,
      e164: null,
      detectedCountry: null,
      message: "Mobile number is required",
    };
  }

  if (!/^\+?\d+$/.test(normalized)) {
    return {
      isValid: false,
      e164: null,
      detectedCountry: null,
      message: "Please enter a valid mobile number",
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
      detectedCountry: parsed?.country || defaultCountry || null,
      message: "Please enter a valid mobile number for the selected country",
    };
  }

  return {
    isValid: true,
    e164: parsed.number,
    detectedCountry: parsed.country || defaultCountry || null,
    message: null,
  };
}
