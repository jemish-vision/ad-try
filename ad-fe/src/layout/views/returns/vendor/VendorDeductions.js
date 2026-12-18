import React, { useRef, useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import moment from "moment";
import { FiSearch, FiRefreshCw } from "react-icons/fi";
import { MdOutlineClose } from "react-icons/md";
import { ShadcnDateRangePicker as DateRangePicker } from "../../../../components/ui/date-range-picker";
import { predefinedRanges } from "../../../../common/helper/calendarValues/calendarValues";
import {
  ApiVendorDeductionsFilterDropdowns,
  ApiVendorDeductionsGraph,
  ApiVendorDeductionsGrid,
  ApiSyncVendorReturns,
} from "../../../../api-wrapper/returns/ApiVendorReturns";
import VendorDeductionsCharts from "./VendorDeductionsCharts";
import VendorDeductionsGrid from "./VendorDeductionsGrid";
import VendorDeductionsFilterModal from "./VendorDeductionsFilterModal";
import { clampRangeToDays, toSortType } from "./vendorRange";
import CurrencyCode from "../../../../helper/currencyCode/CurrencyCode";
import { exportGridToExcel } from "../../../../utility/exportExcel";
import { Toast, useDispatch, handleLoader } from "../../../../helper/links/Link";
import "../ReturnTracking.css";

// Vendor remittance history is capped server-side; mirror it so the picker can
// never request a range the API would silently clamp.
const MAX_RANGE_DAYS = 730;
const DEFAULT_DAYS = 90;
const GRID_PAGE_SIZE = 25;
const EXPORT_PAGE_SIZE = 200; // server caps perPage at 200
const EXPORT_MAX_PAGES = 50;

const getColors = (isDark) => ({
  primary: "#1A9FD4",
  primary50: isDark ? "rgba(26, 159, 212, 0.15)" : "#E0F4FD",
  neutral50: isDark ? "rgba(255, 255, 255, 0.03)" : "#F8FAFC",
  neutral100: isDark ? "rgba(255, 255, 255, 0.05)" : "#F1F5F9",
  neutral200: isDark ? "rgba(255, 255, 255, 0.08)" : "#E2E8F0",
  neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
  neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
  neutral800: isDark ? "rgba(255, 255, 255, 0.92)" : "#1E293B",
  danger: "#E74C3C",
  warning: "#D97706",
  success: "#16A34A",
  info: "#2563EB",
});

const CATEGORY_ACCENTS = {
  totalPaid: "#1A9FD4",
  totalDeductions: "#E74C3C",
  vendorReturns: "#DC2626",
  damageAllowances: "#D97706",
  creditAdjustments: "#16A34A",
  otherAdjustments: "#64748B",
  payments: "#0EA5E9",
};

// The page filter can hand over either the raw id or the full profile object.
const resolveProfileValue = (profileId) => {
  if (profileId && typeof profileId === "object") {
    return profileId.value ?? profileId.profileId ?? "";
  }
  return profileId ?? "";
};

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Clamp the picker selection to the API's max span, keeping the end date. */
const toRangeBounds = (range) => clampRangeToDays(range, { defaultDays: DEFAULT_DAYS, maxDays: MAX_RANGE_DAYS });

/* ── KPI card ─────────────────────────────────────────────────────────────── */

const KpiCard = ({ label, value, accent, icon, isDark, P, hint }) => (
  <div
    title={hint || undefined}
    style={{
      position: "relative",
      background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
      border: `1px solid ${P.neutral200}`,
      borderRadius: 14,
      padding: "13px 15px 13px 18px",
      display: "flex",
      flexDirection: "column",
      gap: 6,
      overflow: "hidden",
      minWidth: 0,
    }}
  >
    <span style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 3, background: accent }} />
    <div className="flex items-center justify-between" style={{ gap: 8 }}>
      <span
        style={{
          fontSize: 10.5,
          fontWeight: 700,
          letterSpacing: "0.6px",
          textTransform: "uppercase",
          color: P.neutral400,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {label}
      </span>
      <i className={`fa-solid ${icon}`} style={{ fontSize: 12, color: accent, flexShrink: 0 }} />
    </div>
    <span
      style={{
        fontSize: 19,
        fontWeight: 800,
        color: P.neutral800,
        letterSpacing: "-0.4px",
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      }}
    >
      {value}
    </span>
  </div>
);

/* ── Main component ───────────────────────────────────────────────────────── */

const VendorDeductions = ({ profileId, configId, isDark = false, isMobile = false }) => {
  const { t } = useTranslation();
  const P = getColors(isDark);
  const dispatch = useDispatch();

  const profileValue = resolveProfileValue(profileId);

  // ── Range / search ────────────────────────────────────────────────────────
  const [dateRange, setDateRange] = useState(() => [
    moment().subtract(DEFAULT_DAYS - 1, "days").toDate(),
    moment().subtract(1, "days").toDate(),
  ]);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  useEffect(() => {
    const handler = setTimeout(() => setDebouncedSearch(search), 350);
    return () => clearTimeout(handler);
  }, [search]);

  const { startDate, endDate } = toRangeBounds(dateRange);

  // ── Filters ───────────────────────────────────────────────────────────────
  const [showFilterModal, setShowFilterModal] = useState(false);
  const [selectedCategories, setSelectedCategories] = useState([]);
  const [selectedInvoiceTypes, setSelectedInvoiceTypes] = useState([]);
  const [selectedCurrencies, setSelectedCurrencies] = useState([]);

  const activeFilterCount =
    selectedCategories.length + selectedInvoiceTypes.length + selectedCurrencies.length;

  // ── Dropdowns ─────────────────────────────────────────────────────────────
  const [dropdowns, setDropdowns] = useState({ categories: [], invoiceTypes: [], currencies: [], lastPaymentDate: null });
  const [loadingDropdowns, setLoadingDropdowns] = useState(true);
  const [dropdownsLoaded, setDropdownsLoaded] = useState(false);

  // ── Charts ────────────────────────────────────────────────────────────────
  const [graphData, setGraphData] = useState(null);
  const [loadingGraph, setLoadingGraph] = useState(true);
  const [graphError, setGraphError] = useState(false);

  // ── Grid ──────────────────────────────────────────────────────────────────
  const [gridData, setGridData] = useState([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [loadingGrid, setLoadingGrid] = useState(true);
  const [gridError, setGridError] = useState(false);
  const [gridPage, setGridPage] = useState(1);
  const [gridPerPage, setGridPerPage] = useState(GRID_PAGE_SIZE);
  const [sortCol, setSortCol] = useState("paymentDate");
  const [sortOrder, setSortOrder] = useState("desc");

  // ── Sync ──────────────────────────────────────────────────────────────────
  const [syncing, setSyncing] = useState(false);
  const [financeRoleMissing, setFinanceRoleMissing] = useState(false);

  const gridRef = useRef(null);
  const lastGridSignatureRef = useRef("");
  // Drop answers from an older request so a slow call never overwrites a newer one.
  const graphRequestRef = useRef(0);
  const gridRequestRef = useRef(0);

  // ── Payload ───────────────────────────────────────────────────────────────
  const buildFilters = () => ({
    profileId: profileValue,
    configId,
    startDate,
    endDate,
    categories: selectedCategories,
    invoiceTypes: selectedInvoiceTypes,
    currencies: selectedCurrencies,
    search: debouncedSearch || "",
  });

  // ── Fetchers ──────────────────────────────────────────────────────────────
  const fetchDropdowns = async () => {
    if (!profileValue) {
      setLoadingDropdowns(false);
      return;
    }
    setLoadingDropdowns(true);
    try {
      const res = await ApiVendorDeductionsFilterDropdowns({ profileId: profileValue, configId, startDate, endDate });
      if (res?.isSuccess === false) {
        if (res?.message) Toast.error(res.message);
      } else if (res?.data) {
        setDropdowns({
          categories: res.data.categories || [],
          invoiceTypes: res.data.invoiceTypes || [],
          currencies: res.data.currencies || [],
          lastPaymentDate: res.data.lastPaymentDate || null,
        });
      }
    } catch (err) {
      console.error("Vendor Deductions Dropdowns Error:", err);
    } finally {
      setLoadingDropdowns(false);
      setDropdownsLoaded(true);
    }
  };

  const fetchGraph = async () => {
    if (!profileValue) {
      setLoadingGraph(false);
      return;
    }
    const requestId = ++graphRequestRef.current;
    setLoadingGraph(true);
    try {
      const res = await ApiVendorDeductionsGraph(buildFilters());
      if (requestId !== graphRequestRef.current) return;
      if (res?.isSuccess === false) {
        setGraphError(true);
        setGraphData(null);
        if (res?.message) Toast.error(res.message);
      } else {
        setGraphError(false);
        setGraphData(res?.data || null);
        if (res?.data?.lastPaymentDate) {
          setDropdowns((prev) => ({ ...prev, lastPaymentDate: res.data.lastPaymentDate }));
        }
      }
    } catch (err) {
      console.error("Vendor Deductions Graph Error:", err);
      if (requestId === graphRequestRef.current) {
        setGraphError(true);
        setGraphData(null);
      }
    } finally {
      if (requestId === graphRequestRef.current) setLoadingGraph(false);
    }
  };

  const fetchGrid = async (
    page = gridPage,
    perPage = gridPerPage,
    col = sortCol,
    order = sortOrder,
    isReload = false
  ) => {
    if (!profileValue) {
      setLoadingGrid(false);
      return;
    }

    const payload = {
      ...buildFilters(),
      pageNo: page,
      perPage,
      fieldName: col || undefined,
      sortType: toSortType(order),
    };

    const signature = JSON.stringify(payload);
    if (!isReload && lastGridSignatureRef.current === signature) return;
    lastGridSignatureRef.current = signature;

    const requestId = ++gridRequestRef.current;
    setLoadingGrid(true);
    try {
      const res = await ApiVendorDeductionsGrid(payload);
      if (requestId !== gridRequestRef.current) return;
      if (res?.isSuccess === false) {
        setGridError(true);
        setGridData([]);
        setTotalRecords(0);
        if (res?.message) Toast.error(res.message);
      } else {
        setGridError(false);
        setGridData(Array.isArray(res?.data) ? res.data : []);
        setTotalRecords(toNumber(res?.totalRecords));
        setGridPage(page);
      }
    } catch (err) {
      console.error("Vendor Deductions Grid Error:", err);
      if (requestId === gridRequestRef.current) {
        setGridError(true);
        setGridData([]);
        setTotalRecords(0);
      }
    } finally {
      if (requestId === gridRequestRef.current) setLoadingGrid(false);
    }
  };

  const refreshAll = () => {
    fetchDropdowns();
    fetchGraph();
    fetchGrid(1, gridPerPage, sortCol, sortOrder, true);
  };

  // Reset the grid signature guard when the scope changes so the first load is
  // never swallowed by a previous profile's signature.
  useEffect(() => {
    lastGridSignatureRef.current = "";
    setGridPage(1);
  }, [profileValue, configId]);

  // Dropdown options follow the selected range (they are range-scoped).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { fetchDropdowns(); }, [profileValue, configId, startDate, endDate]);

  // Charts + first page of the grid follow every committed filter.
  useEffect(() => {
    fetchGraph();
    fetchGrid(1, gridPerPage, sortCol, sortOrder, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileValue, configId, startDate, endDate, debouncedSearch, selectedCategories, selectedInvoiceTypes, selectedCurrencies]);

  // ── Sorting / paging ──────────────────────────────────────────────────────
  const handleGridSort = (e) => {
    const columnState = e.api.getColumnState();
    const sorted = columnState.find((column) => column.sort !== null);
    if (sorted) {
      setSortCol(sorted.colId);
      setSortOrder(sorted.sort);
      fetchGrid(gridPage, gridPerPage, sorted.colId, sorted.sort, true);
    } else {
      setSortCol("paymentDate");
      setSortOrder("desc");
      fetchGrid(gridPage, gridPerPage, "paymentDate", "desc", true);
    }
  };

  // ── Sync ──────────────────────────────────────────────────────────────────
  const handleSync = async () => {
    if (!profileValue || syncing) return;
    setSyncing(true);
    try {
      const res = await ApiSyncVendorReturns({
        profileId: profileValue,
        configId,
        startDate,
        endDate,
        scope: "remittance",
      });
      setFinanceRoleMissing(Boolean(res?.financeRoleMissing));
      if (res?.isSuccess === false) {
        Toast.error(res?.message || t("Sync failed"));
      } else {
        Toast.success(t("Sync completed"));
      }
      refreshAll();
    } catch (err) {
      console.error("Vendor Deductions Sync Error:", err);
      Toast.error(t("Sync failed"));
    } finally {
      setSyncing(false);
    }
  };

  // ── Export ────────────────────────────────────────────────────────────────
  const handleExport = async () => {
    if (!profileValue || !gridRef.current) return;
    dispatch(handleLoader(true));
    try {
      const rows = [];
      let total = Infinity;
      for (let page = 1; page <= EXPORT_MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const res = await ApiVendorDeductionsGrid({
          ...buildFilters(),
          pageNo: page,
          perPage: EXPORT_PAGE_SIZE,
          fieldName: sortCol || undefined,
          sortType: toSortType(sortOrder),
        });
        if (res?.isSuccess === false) {
          if (res?.message) Toast.error(res.message);
          break;
        }
        const batch = Array.isArray(res?.data) ? res.data : [];
        rows.push(...batch);
        total = toNumber(res?.totalRecords);
        if (!batch.length || rows.length >= total) break;
      }
      if (rows.length) {
        exportGridToExcel(rows, gridRef.current.getColumns(), `Vendor_Deductions_${moment().format("YYYY-MM-DD")}.xlsx`);
      }
    } catch (err) {
      console.error("Vendor Deductions Export Error:", err);
    } finally {
      dispatch(handleLoader(false));
    }
  };

  // ── Filter modal handlers ─────────────────────────────────────────────────
  const handleClearFilters = () => {
    setSelectedCategories([]);
    setSelectedInvoiceTypes([]);
    setSelectedCurrencies([]);
  };

  const handleModalClose = () => setShowFilterModal(false);

  // ── Derived view state ────────────────────────────────────────────────────
  const currencyTotals = graphData?.totals?.currencies || [];
  const hasChartData =
    currencyTotals.length > 0 ||
    (graphData?.breakdown?.length || 0) > 0 ||
    (graphData?.trend?.length || 0) > 0;
  const hasAnyData = hasChartData || gridData.length > 0;

  const dropdownsEmpty =
    dropdownsLoaded &&
    !loadingDropdowns &&
    dropdowns.categories.length === 0 &&
    dropdowns.invoiceTypes.length === 0 &&
    dropdowns.currencies.length === 0;

  const showAccessBanner =
    financeRoleMissing || (dropdownsEmpty && !hasAnyData && (graphError || gridError) && !loadingGraph && !loadingGrid);

  const showEmptyState = !loadingGraph && !loadingGrid && !hasAnyData && !showAccessBanner;

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="vendor-deductions-container">
      {/* ══ TOOLBAR ══ */}
      <div
        className={`glass-sticky-header flex flex-wrap items-center gap-3 w-full max-w-full box-border ${!isMobile ? "sticky-top" : ""}`}
        style={{
          padding: isMobile ? "10px 12px" : "10px 16px",
          zIndex: 99,
          top: 0,
          marginBottom: 16,
          borderRadius: 14,
        }}
      >
        {/* Filters */}
        <div id="vendor-deductions-filters" style={{ flex: "0 0 auto" }}>
          <button
            type="button"
            className="dropdown-toggle btn m-0 flex items-center gap-2"
            onClick={() => setShowFilterModal(true)}
            style={{
              height: 40,
              background: isDark ? "rgba(255, 255, 255, 0.03)" : "#fff",
              border: `1px solid ${P.neutral200}`,
              color: P.neutral600,
              borderRadius: 10,
              padding: "0 14px",
              fontWeight: 600,
              fontSize: 13,
            }}
          >
            <i className="fa-solid fa-filter" style={{ fontSize: 12 }} />
            {t("Filters")}
            {activeFilterCount > 0 && (
              <span
                style={{
                  background: P.primary,
                  color: "#fff",
                  borderRadius: 999,
                  fontSize: 10,
                  fontWeight: 800,
                  minWidth: 18,
                  height: 18,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: "0 5px",
                }}
              >
                {activeFilterCount}
              </span>
            )}
          </button>
        </div>

        {/* Search */}
        <div
          id="vendor-deductions-search"
          className="search_option m-0 flex items-center relative min-w-0"
          style={{ height: 40, flex: "1 1 240px", maxWidth: 420 }}
        >
          <span style={{ padding: "0 10px", color: P.neutral400, display: "flex", alignItems: "center" }}>
            <FiSearch style={{ fontSize: 17 }} />
          </span>
          <input
            type="text"
            value={search}
            placeholder={t("Search by Invoice, Type or Description...")}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && setDebouncedSearch(search)}
            className="w-full min-w-0 h-full border-none outline-none bg-transparent shadow-none"
            style={{ paddingRight: search ? 30 : 10, fontSize: 13 }}
          />
          {search && (
            <MdOutlineClose
              onClick={() => setSearch("")}
              style={{
                position: "absolute",
                right: 10,
                cursor: "pointer",
                color: P.neutral400,
                fontSize: 18,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            />
          )}
        </div>

        {/* Date range */}
        <div id="vendor-deductions-date-picker" style={{ flex: "0 0 auto" }}>
          <DateRangePicker
            className="w-full"
            ranges={predefinedRanges}
            value={dateRange}
            placeholder={t("Select Date Range")}
            onChange={setDateRange}
            align="end"
          />
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2" style={{ marginLeft: "auto", flex: "0 0 auto" }}>
          <button
            id="vendor-deductions-sync"
            type="button"
            onClick={handleSync}
            disabled={syncing}
            style={{
              height: 40,
              padding: "0 16px",
              borderRadius: 10,
              border: "none",
              background: "linear-gradient(135deg, #1A9FD4 0%, #2374F2 100%)",
              color: "#fff",
              fontWeight: 700,
              fontSize: 13,
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              cursor: syncing ? "not-allowed" : "pointer",
              opacity: syncing ? 0.75 : 1,
              boxShadow: "0 4px 12px rgba(2, 70, 139, 0.15)",
              whiteSpace: "nowrap",
            }}
          >
            <i className={`fa-solid ${syncing ? "fa-circle-notch fa-spin" : "fa-rotate"}`} style={{ fontSize: 12 }} />
            {syncing ? t("Syncing...") : t("Sync Now")}
          </button>

          <button
            type="button"
            onClick={refreshAll}
            className="customize-button m-0 flex items-center gap-2"
            style={{ height: 40, whiteSpace: "nowrap" }}
          >
            <FiRefreshCw style={{ fontSize: 14 }} />
            {t("Refresh")}
          </button>

          <button
            type="button"
            onClick={handleExport}
            className="customize-button m-0 flex items-center gap-2"
            style={{ height: 40, whiteSpace: "nowrap" }}
          >
            <i className="fa-solid fa-file-excel" style={{ fontSize: 13 }} />
            {t("Export")}
          </button>
        </div>
      </div>

      {/* ══ LAST PAYMENT + SCOPE NOTE ══ */}
      <div
        className="flex flex-wrap items-center justify-between"
        style={{ gap: 8, marginBottom: 16, padding: "0 2px" }}
      >
        <div className="flex items-start gap-2" style={{ color: P.neutral400, fontSize: 12, maxWidth: 760 }}>
          <i className="fa-solid fa-circle-info" style={{ fontSize: 12, marginTop: 2, flexShrink: 0 }} />
          <span>
            {t(
              "Vendor remittance lines are invoice level. Amazon does not expose ASIN-level deduction data for vendor accounts."
            )}
          </span>
        </div>
        {dropdowns.lastPaymentDate && (
          <span style={{ fontSize: 12, color: P.neutral400, whiteSpace: "nowrap" }}>
            <i className="fa-regular fa-calendar-check" style={{ marginRight: 6 }} />
            {t("Last payment synced")}:{" "}
            <strong style={{ color: P.neutral600, fontWeight: 700 }}>
              {moment(dropdowns.lastPaymentDate).format("DD MMM YYYY")}
            </strong>
          </span>
        )}
      </div>

      {/* ══ ACCESS BANNER ══ */}
      {showAccessBanner && (
        <div
          role="alert"
          className="flex items-start gap-3"
          style={{
            background: isDark ? "rgba(245, 158, 11, 0.12)" : "#FFFBEB",
            border: `1px solid ${isDark ? "rgba(245, 158, 11, 0.35)" : "#FDE68A"}`,
            borderRadius: 12,
            padding: "14px 16px",
            marginBottom: 18,
            color: isDark ? "#fbbf24" : "#92400E",
            fontSize: 13,
            fontWeight: 600,
            lineHeight: 1.5,
          }}
        >
          <i className="fa-solid fa-triangle-exclamation" style={{ fontSize: 15, marginTop: 1, flexShrink: 0 }} />
          <span>
            {t(
              "Finance Remittance access is not granted for this account. Enable the Finance and Accounting role in the SP-API application to load vendor deductions."
            )}
          </span>
        </div>
      )}

      {/* ══ KPI CARDS (per currency — never summed across currencies) ══ */}
      {currencyTotals.length > 0 && (
        <div className="flex flex-col" style={{ gap: 16, marginBottom: 20 }}>
          {currencyTotals.map((bucket) => {
            const currency = bucket.currencyCode || "";
            const paid = toNumber(bucket.netAmountPaid) || toNumber(bucket.paymentAmount);
            const otherAdjustments =
              toNumber(bucket.shortageDeductions) + toNumber(bucket.advertising) + toNumber(bucket.other);
            const otherHint = `${t("Shortage Deductions")}: ${CurrencyCode(
              toNumber(bucket.shortageDeductions),
              currency
            )} · ${t("Advertising")}: ${CurrencyCode(toNumber(bucket.advertising), currency)} · ${t("Other")}: ${CurrencyCode(
              toNumber(bucket.other),
              currency
            )}`;

            return (
              <div key={currency || "unknown"}>
                <div className="flex items-center" style={{ gap: 8, marginBottom: 8 }}>
                  <span className="rt-grid-badge rt-badge-neutral">{currency || "—"}</span>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: `repeat(auto-fit, minmax(${isMobile ? 140 : 175}px, 1fr))`,
                    gap: 12,
                  }}
                >
                  <KpiCard
                    label={t("Total Paid")}
                    value={CurrencyCode(paid, currency)}
                    accent={CATEGORY_ACCENTS.totalPaid}
                    icon="fa-sack-dollar"
                    isDark={isDark}
                    P={P}
                  />
                  <KpiCard
                    label={t("Total Deductions")}
                    value={CurrencyCode(toNumber(bucket.deductionAmount), currency)}
                    accent={CATEGORY_ACCENTS.totalDeductions}
                    icon="fa-arrow-trend-down"
                    isDark={isDark}
                    P={P}
                  />
                  <KpiCard
                    label={t("Vendor Returns")}
                    value={CurrencyCode(toNumber(bucket.vendorReturns), currency)}
                    accent={CATEGORY_ACCENTS.vendorReturns}
                    icon="fa-rotate-left"
                    isDark={isDark}
                    P={P}
                  />
                  <KpiCard
                    label={t("Damage Allowances")}
                    value={CurrencyCode(toNumber(bucket.damageAllowances), currency)}
                    accent={CATEGORY_ACCENTS.damageAllowances}
                    icon="fa-box-open"
                    isDark={isDark}
                    P={P}
                  />
                  <KpiCard
                    label={t("Credit / Adjustments")}
                    value={CurrencyCode(toNumber(bucket.creditAdjustments), currency)}
                    accent={CATEGORY_ACCENTS.creditAdjustments}
                    icon="fa-receipt"
                    isDark={isDark}
                    P={P}
                  />
                  <KpiCard
                    label={t("Other Adjustments")}
                    value={CurrencyCode(otherAdjustments, currency)}
                    accent={CATEGORY_ACCENTS.otherAdjustments}
                    icon="fa-ellipsis"
                    isDark={isDark}
                    P={P}
                    hint={otherHint}
                  />
                  <KpiCard
                    label={t("Payments")}
                    value={toNumber(bucket.payments).toLocaleString()}
                    accent={CATEGORY_ACCENTS.payments}
                    icon="fa-hashtag"
                    isDark={isDark}
                    P={P}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ══ CHARTS + GRID ══ */}
      {showEmptyState ? (
        <div
          style={{
            background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
            border: `1px solid ${P.neutral200}`,
            borderRadius: 14,
            padding: "56px 24px",
            textAlign: "center",
          }}
        >
          <i className="fa-solid fa-file-invoice-dollar" style={{ fontSize: 34, color: P.neutral400, marginBottom: 12 }} />
          <div style={{ fontSize: 14, fontWeight: 600, color: P.neutral600 }}>
            {t("No remittance data found for the selected range.")}
          </div>
        </div>
      ) : (
        <>
          <div id="vendor-deductions-charts">
            <VendorDeductionsCharts data={graphData} loading={loadingGraph} isDark={isDark} />
          </div>

          <div id="vendor-deductions-grid">
            <VendorDeductionsGrid
              ref={gridRef}
              rowData={gridData}
              totalRecords={totalRecords}
              loading={loadingGrid}
              currentPage={gridPage}
              rowsPerPage={gridPerPage}
              onPageChange={(page) => fetchGrid(page)}
              onPerPageChange={(perPage) => {
                setGridPerPage(perPage);
                fetchGrid(1, perPage, sortCol, sortOrder, true);
              }}
              onSortChanged={handleGridSort}
              onRefresh={refreshAll}
              isDark={isDark}
            />
          </div>
        </>
      )}

      {/* ══ FILTER MODAL ══ */}
      <VendorDeductionsFilterModal
        open={showFilterModal}
        onClose={handleModalClose}
        categories={dropdowns.categories}
        invoiceTypes={dropdowns.invoiceTypes}
        currencies={dropdowns.currencies}
        selectedCategories={selectedCategories}
        setSelectedCategories={setSelectedCategories}
        selectedInvoiceTypes={selectedInvoiceTypes}
        setSelectedInvoiceTypes={setSelectedInvoiceTypes}
        selectedCurrencies={selectedCurrencies}
        setSelectedCurrencies={setSelectedCurrencies}
        onApply={handleModalClose}
        onClear={handleClearFilters}
        isDark={isDark}
      />
    </div>
  );
};

export default VendorDeductions;
