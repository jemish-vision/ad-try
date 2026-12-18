import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import {
  getCountryOptions,
  normalizePhonePrefix,
} from "../../helper/phone/phoneValidation";

function CountryFlag({ code, name, eager = false }) {
  const [imgFailed, setImgFailed] = useState(false);
  const iso = String(code || "").toLowerCase();

  if (!iso || imgFailed) {
    return (
      <span className="auth-country-flag-fallback" aria-hidden="true">
        {String(code || "").toUpperCase()}
      </span>
    );
  }

  return (
    <img
      src={`https://flagcdn.com/w20/${iso}.png`}
      srcSet={`https://flagcdn.com/w40/${iso}.png 2x`}
      alt={name || code}
      width={18}
      height={13}
      className="auth-country-flag-img"
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      onError={() => setImgFailed(true)}
    />
  );
}

function PhoneNumberInput({
  value = "",
  countryCode = "IN",
  onPhoneChange,
  onCountryChange,
  onBlur,
  placeholder = "Mobile number",
  hasError = false,
  disabled = false,
}) {
  const countries = useMemo(() => getCountryOptions(), []);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const containerRef = useRef(null);
  const searchInputRef = useRef(null);

  const selectedCountry = useMemo(
    () =>
      countries.find((c) => c.code === countryCode) ||
      countries.find((c) => c.code === "IN") ||
      countries[0],
    [countries, countryCode]
  );

  const filteredCountries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return countries;
    return countries.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.code.toLowerCase().includes(q) ||
        c.dialCode.includes(q)
    );
  }, [countries, search]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
        setSearch("");
      }
    };
    const handleEsc = (e) => {
      if (e.key === "Escape") {
        setOpen(false);
        setSearch("");
      }
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    setTimeout(() => searchInputRef.current?.focus(), 20);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open]);

  const handleInputChange = (e) => {
    const raw = e.target.value;
    const sanitized = raw.replace(/[^\d+\s()-]/g, "");
    onPhoneChange?.(sanitized);

    const normalized = normalizePhonePrefix(sanitized);
    if (normalized.startsWith("+") && normalized.length >= 3) {
      const parsed = parsePhoneNumberFromString(normalized);
      if (parsed?.country && parsed.country !== countryCode) {
        onCountryChange?.(parsed.country);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className={`auth-field auth-phone-field${hasError ? " is-error" : ""}${open ? " is-open" : ""}`}
    >
      <button
        type="button"
        className="auth-country-btn"
        onClick={() => !disabled && setOpen((prev) => !prev)}
        disabled={disabled}
        aria-label="Select country dialing code"
        aria-expanded={open}
      >
        <CountryFlag code={selectedCountry?.code} name={selectedCountry?.name} eager />
        <span className="auth-country-dial">{selectedCountry?.dialCode}</span>
        <ChevronDown size={13} className="auth-country-chevron" />
      </button>

      <input
        type="tel"
        name="phoneNumber"
        placeholder={placeholder}
        value={value}
        onChange={handleInputChange}
        onBlur={onBlur}
        className="auth-input auth-phone-input"
        autoComplete="tel"
        disabled={disabled}
      />

      {open && (
        <div className="auth-country-dropdown" role="listbox">
          <div className="auth-country-search">
            <Search size={13} className="auth-country-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search country or +code"
              className="auth-country-search-input"
            />
          </div>
          <div className="auth-country-list">
            {filteredCountries.length > 0 ? (
              filteredCountries.map((c) => (
                <button
                  key={c.code}
                  type="button"
                  role="option"
                  aria-selected={c.code === selectedCountry?.code}
                  className={`auth-country-option${c.code === selectedCountry?.code ? " is-selected" : ""}`}
                  onClick={() => {
                    onCountryChange?.(c.code);
                    setOpen(false);
                    setSearch("");
                  }}
                >
                  <CountryFlag code={c.code} name={c.name} />
                  <span className="auth-country-name">{c.name}</span>
                  <span className="auth-country-code">{c.dialCode}</span>
                </button>
              ))
            ) : (
              <div className="auth-country-empty">No countries found</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default PhoneNumberInput;
