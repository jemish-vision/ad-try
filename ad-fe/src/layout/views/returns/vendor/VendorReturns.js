import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from "react-i18next";
import moment from "moment";
import { FiSearch } from "react-icons/fi";
import { MdOutlineClose } from "react-icons/md";
import Toast from "../../../../common/helper/toast/Toast";
import { ShadcnDateRangePicker as DateRangePicker } from "../../../../components/ui/date-range-picker";
import { predefinedRanges } from "../../../../common/helper/calendarValues/calendarValues";
import { exportGridToExcel } from "../../../../utility/exportExcel";
import {
  ApiVendorReturnsFilterDropdowns,
  ApiVendorReturnsGraph,
  ApiVendorReturnsGrid,
  ApiSyncVendorReturns,
} from "../../../../api-wrapper/returns/ApiVendorReturns";
import VendorReturnsCharts from "./VendorReturnsCharts";
import VendorReturnsGrid from "./VendorReturnsGrid";
import VendorDeductions from "./VendorDeductions";
import { clampRangeToDays } from "./vendorRange";
import "../ReturnTracking.css";

const MAX_RANGE_DAYS = 400;      // backend hard limit for vendor-returns-*
const EXPORT_PAGE_SIZE = 200;    // backend caps perPage at 200
const EXPORT_MAX_PAGES = 50;

const getColors = (isDark) => ({
  primary: "#1A9FD4",
  neutral200: isDark ? "rgba(255, 255, 255, 0.08)" : "#E2E8F0",
  neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
  neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
  danger: "#E74C3C",
});

const defaultDateRange = () => [
  moment().subtract(30, "days").toDate(),
  moment().subtract(1, "days").toDate(),
];

/**
 * Clamp the picked range to the backend window (never more than 400 days) and
 * always resolve to YYYY-MM-DD strings so it can be used as a stable effect dep.
 */
const resolveRange = (dateRange) => clampRangeToDays(dateRange, { defaultDays: 30, maxDays: MAX_RANGE_DAYS });

const TABS = [
  { id: "units", label: "Customer Returns (Units)" },
  { id: "deductions", label: "Vendor Returns & Deductions" },
];

const VendorReturns = ({ profileId, configId, isDark, isMobile, isSpConnected, isSpLoaded }) => {
  const { t } = useTranslation();
  const P = getColors(isDark);

  // Props may arrive either as a raw id or as the app's { value, label } option.
  const resolvedProfileId = profileId?.value ?? profileId ?? null;
  const resolvedConfigId = configId?.value ?? configId ?? null;

  const [activeTab, setActiveTab] = useState("units");

  // ── Filter bar state ──────────────────────────────────────────────────────
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [dateRange, setDateRange] = useState(defaultDateRange);
  const [selectedAsins, setSelectedAsins] = useState([]);

  useEffect(() => {
    const handler = setTimeout(() => setDebouncedSearch(search), 350);
    return () => clearTimeout(handler);
  }, [search]);

  const asinFilterKey = selectedAsins.join(",");
  const { startDate, endDate } = useMemo(() => resolveRange(dateRange), [dateRange]);

  // ── Dropdowns ─────────────────────────────────────────────────────────────
  const [asinOptions, setAsinOptions] = useState([]);

  // ── Graph ─────────────────────────────────────────────────────────────────
  const [graphData, setGraphData] = useState(null);
  const [loadingGraph, setLoadingGraph] = useState(true);
  const graphRequestRef = useRef(0);

  // ── Grid ──────────────────────────────────────────────────────────────────
  const [gridData, setGridData] = useState([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [loadingGrid, setLoadingGrid] = useState(true);
  const [gridPage, setGridPage] = useState(1);
  const [gridPerPage, setGridPerPage] = useState(25);
  const [sortCol, setSortCol] = useState("customerReturns");
  const [sortOrder, setSortOrder] = useState("desc");
  const gridRequestRef = useRef(0);
  const lastGridSignatureRef = useRef("");

  // ── Actions ───────────────────────────────────────────────────────────────
  const [isSyncing, setIsSyncing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const gridRef = useRef(null);

  const canFetch = Boolean(isSpLoaded && isSpConnected !== false && resolvedProfileId);

  const buildPayload = () => ({
    profileId: resolvedProfileId,
    configId: resolvedConfigId,
    startDate,
    endDate,
    search: debouncedSearch || undefined,
    asins: selectedAsins,
  });

  // ── Fetchers ──────────────────────────────────────────────────────────────
  const fetchDropdowns = async () => {
    if (!canFetch) return;
    try {
      const res = await ApiVendorReturnsFilterDropdowns(buildPayload());
      if (res?.isSuccess) {
        const asins = Array.isArray(res.data?.asins) ? res.data.asins : [];
        setAsinOptions(
          asins.map((row) => ({
            value: row.asin,
            label: row.productName || row.asin,
            searchLabel: `${row.asin || ""} ${row.sku || ""} ${row.productName || ""}`.trim(),
          }))
        );
      } else if (res?.message) {
        setErrorMessage(res.message);
      }
    } catch (err) {
      console.error("Vendor Returns Dropdowns Error:", err);
    }
  };

  const fetchGraph = async () => {
    if (!canFetch) {
      setLoadingGraph(false);
      return;
    }
    const requestId = ++graphRequestRef.current;
    setLoadingGraph(true);
    try {
      const res = await ApiVendorReturnsGraph(buildPayload());
      if (requestId !== graphRequestRef.current) return;
      if (res?.isSuccess) {
        setGraphData(res.data || null);
        setErrorMessage("");
      } else {
        setGraphData(null);
        setErrorMessage(res?.message || "");
      }
    } catch (err) {
      console.error("Vendor Returns Graph Error:", err);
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
    if (!canFetch) {
      setGridData([]);
      setTotalRecords(0);
      setLoadingGrid(false);
      return;
    }

    const payload = {
      ...buildPayload(),
      pageNo: page,
      perPage,
      fieldName: col || undefined,
      sortType: order === "desc" ? -1 : order === "asc" ? 1 : undefined,
    };

    const signature = JSON.stringify(payload);
    if (!isReload && lastGridSignatureRef.current === signature) return;
    lastGridSignatureRef.current = signature;

    const requestId = ++gridRequestRef.current;
    setLoadingGrid(true);
    try {
      const res = await ApiVendorReturnsGrid(payload);
      if (requestId !== gridRequestRef.current) return;
      if (res?.isSuccess) {
        setGridData(Array.isArray(res.data) ? res.data : []);
        setTotalRecords(Number(res.totalRecords) || 0);
        setGridPage(page);
        setErrorMessage("");
      } else {
        setGridData([]);
        setTotalRecords(0);
        setErrorMessage(res?.message || "");
      }
    } catch (err) {
      console.error("Vendor Returns Grid Error:", err);
    } finally {
      if (requestId === gridRequestRef.current) setLoadingGrid(false);
    }
  };

  // ── Orchestration ─────────────────────────────────────────────────────────
  useEffect(() => {
    lastGridSignatureRef.current = "";
    setSelectedAsins([]);
    setSearch("");
    setDebouncedSearch("");
    setGridPage(1);
    setSortCol("customerReturns");
    setSortOrder("desc");
  }, [resolvedProfileId, resolvedConfigId]);

  useEffect(() => {
    if (!canFetch) return;
    fetchDropdowns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canFetch, resolvedProfileId, resolvedConfigId, startDate, endDate]);

  useEffect(() => {
    if (!canFetch) return;
    fetchGraph();
    fetchGrid(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canFetch, resolvedProfileId, resolvedConfigId, startDate, endDate, debouncedSearch, asinFilterKey]);

  // Nothing to fetch (SP not connected yet) — clear the loading state so the
  // view never sits on a spinner forever.
  useEffect(() => {
    if (canFetch) return;
    setLoadingGraph(false);
    setLoadingGrid(false);
  }, [canFetch]);

  // ── Handlers ──────────────────────────────────────────────────────────────
  const handleSortChanged = (e) => {
    const columnState = e.api.getColumnState();
    const sorted = columnState.find((state) => state.sort !== null);
    if (sorted) {
      setSortCol(sorted.colId);
      setSortOrder(sorted.sort);
      fetchGrid(gridPage, gridPerPage, sorted.colId, sorted.sort, true);
    } else {
      setSortCol(null);
      setSortOrder(null);
      fetchGrid(gridPage, gridPerPage, null, null, true);
    }
  };

  const handleRefresh = () => {
    fetchDropdowns();
    fetchGraph();
    fetchGrid(1, gridPerPage, sortCol, sortOrder, true);
  };

  const handleSync = async () => {
    if (isSyncing || !resolvedProfileId) return;
    setIsSyncing(true);
    try {
      const res = await ApiSyncVendorReturns({
        profileId: resolvedProfileId,
        configId: resolvedConfigId,
        startDate,
        endDate,
        scope: "returns",
      });
      if (res?.isSuccess) {
        Toast.success(res?.message || t("Sync completed"));
        lastGridSignatureRef.current = "";
        await Promise.all([fetchDropdowns(), fetchGraph(), fetchGrid(1, gridPerPage, sortCol, sortOrder, true)]);
      } else {
        Toast.error(res?.message || t("Sync failed"));
      }
    } catch (err) {
      Toast.error(err?.message || t("Sync failed"));
    } finally {
      setIsSyncing(false);
    }
  };

  // Export walks every page because the backend caps perPage at 200.
  const fetchAllRowsForExport = async () => {
    const rows = [];
    let page = 1;
    let total = 0;
    while (page <= EXPORT_MAX_PAGES) {
      const res = await ApiVendorReturnsGrid({
        ...buildPayload(),
        pageNo: page,
        perPage: EXPORT_PAGE_SIZE,
        fieldName: sortCol || undefined,
        sortType: sortOrder === "desc" ? -1 : sortOrder === "asc" ? 1 : undefined,
      });
      if (!res?.isSuccess) throw new Error(res?.message || "");
      const pageRows = Array.isArray(res.data) ? res.data : [];
      total = Number(res.totalRecords) || 0;
      rows.push(...pageRows);
      if (!pageRows.length || rows.length >= total) break;
      page += 1;
    }
    return rows;
  };

  const handleExport = async () => {
    if (!resolvedProfileId || isExporting) return;
    setIsExporting(true);
    try {
      const rows = await fetchAllRowsForExport();
      if (!rows.length) {
        Toast.warning(t("No customer returns in the selected range."));
        return;
      }
      const columns = gridRef.current?.getColumns?.() || [];
      exportGridToExcel(rows, columns, `Vendor_Returns_${moment().format("YYYY-MM-DD")}.xlsx`);
    } catch (err) {
      console.error("Vendor Returns Export Error:", err);
      if (err?.message) Toast.error(err.message);
    } finally {
      setIsExporting(false);
    }
  };

  const handleClearAll = () => {
    setSearch("");
    setDebouncedSearch("");
    setSelectedAsins([]);
    setDateRange(defaultDateRange());
  };

  const hasActiveFilters = Boolean(search) || selectedAsins.length > 0;
  const showEmptyState = !loadingGrid && totalRecords === 0;

  // ── Loading shell (parent guards the SP connection screen) ────────────────
  if (!isSpLoaded) {
    return (
      <div className="return-tracking-container">
        <div className="middle_container">
          <div
            style={{
              display: "flex", alignItems: "center", justifyContent: "center",
              gap: 10, minHeight: 320, color: P.neutral600,
            }}
          >
            <i className="fa-solid fa-circle-notch fa-spin" style={{ fontSize: 22, color: P.primary }} />
            <span style={{ fontSize: 13, fontWeight: 600 }}>{t("Loading...")}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="return-tracking-container">
      <div className="middle_container px-0">

        {/* ══ TABS ══ */}
        <div
          id="vendor-returns-tabs"
          style={{
            display: "flex", flexWrap: "wrap", alignItems: "center",
            gap: 8, marginBottom: 16,
          }}
        >
          {TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`customize-button m-0 px-2 ${isActive ? "clicked" : ""}`}
                style={{
                  height: 38,
                  whiteSpace: "nowrap",
                  fontWeight: isActive ? 800 : 600,
                  opacity: isActive ? 1 : 0.75,
                  border: isActive ? `1px solid ${P.primary}` : `1px solid ${P.neutral200}`,
                  background: isActive
                    ? (isDark ? "rgba(26,159,212,0.16)" : "#E0F4FD")
                    : "transparent",
                  color: isActive ? P.primary : P.neutral600,
                }}
              >
                {t(tab.label)}
              </button>
            );
          })}
        </div>

        {/* ══ TAB 1 — Customer Returns (Units) ══ */}
        {activeTab === "units" ? (
          <>
            {/* ── Filter bar ── */}
            <div
              id="vendor-returns-filters"
              className={`glass-sticky-header ${!isMobile ? "sticky-top" : ""}`}
              style={{
                display: "flex", flexWrap: "wrap", alignItems: "center",
                columnGap: 12, rowGap: 10,
                padding: isMobile ? "10px 16px" : "10px 24px",
                zIndex: 99, top: 0, marginTop: "-10px", marginBottom: "16px",
              }}
            >
              {/* Search */}
              <div
                id="vendor-returns-search"
                className="search_option m-0 flex items-center relative"
                style={{ height: 40, flex: "1 1 240px", minWidth: 200, maxWidth: 420 }}
              >
                <span style={{ padding: "0 10px", color: P.neutral400, display: "flex", alignItems: "center" }}>
                  <FiSearch style={{ fontSize: 18 }} />
                </span>
                <input
                  type="text"
                  value={search}
                  placeholder={t("Search by ASIN, SKU or Product...")}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && setDebouncedSearch(search)}
                  className="w-full min-w-0 h-full border-none outline-none bg-transparent shadow-none"
                  style={{ paddingRight: search ? "30px" : "10px" }}
                />
                {search && (
                  <MdOutlineClose
                    onClick={() => setSearch("")}
                    style={{
                      position: "absolute", right: "10px", cursor: "pointer",
                      color: "var(--text-secondary)", fontSize: "18px",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      opacity: 0.7, transition: "opacity 0.2s",
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.opacity = 1; }}
                    onMouseLeave={(e) => { e.currentTarget.style.opacity = 0.7; }}
                  />
                )}
              </div>

              {/* Date range */}
              <div
                id="vendor-returns-date-picker"
                style={{ flex: "1 1 240px", minWidth: 230, maxWidth: 280 }}
              >
                <DateRangePicker
                  className="w-full"
                  ranges={predefinedRanges}
                  value={dateRange}
                  placeholder={t("Select Date Range")}
                  onChange={(value) => setDateRange(Array.isArray(value) && value[0] && value[1] ? value : defaultDateRange())}
                  align="end"
                  style={{ height: 40, width: "100%" }}
                />
              </div>

              {/* Actions */}
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                <button
                  id="vendor-returns-sync"
                  type="button"
                  onClick={handleSync}
                  disabled={isSyncing}
                  className="customize-button m-0"
                  style={{ height: 38, whiteSpace: "nowrap", opacity: isSyncing ? 0.7 : 1 }}
                >
                  <i className={`fa-solid ${isSyncing ? "fa-circle-notch fa-spin" : "fa-rotate" } mr-2`} style={{ fontSize: 12 }} />
                  {isSyncing ? t("Syncing...") : t("Sync Now")}
                </button>
                <button
                  type="button"
                  onClick={handleExport}
                  disabled={isExporting}
                  className="customize-button m-0"
                  style={{ height: 38, whiteSpace: "nowrap", opacity: isExporting ? 0.7 : 1 }}
                >
                  <i className={`fa-solid ${isExporting ? "fa-circle-notch fa-spin" : "fa-download"} mr-2`} style={{ fontSize: 12 }} />
                  {t("Export")}
                </button>
              </div>
            </div>

            {/* ── Applied filters ── */}
            {hasActiveFilters && (
              <div
                className="mb-3 flex items-center flex-wrap gap-2 p-2 rounded-xl border border-slate-100 dark:border-slate-800/80 bg-slate-50/60 dark:bg-slate-900/40 shadow-sm w-full"
                style={{ marginBottom: 12 }}
              >
                <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider select-none shrink-0 ml-1.5 mr-1">
                  {t("Filters")}
                </span>
                {selectedAsins.map((asin) => {
                  const option = asinOptions.find((row) => row.value === asin);
                  return (
                    <span
                      key={asin}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium border border-slate-200/80 dark:border-slate-700/60 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 select-none shadow-sm cursor-pointer"
                      onClick={() => setSelectedAsins((prev) => prev.filter((value) => value !== asin))}
                    >
                      <i className="fa-solid fa-box text-[10px] text-slate-400 dark:text-slate-500" />
                      {option?.value || asin}
                      <MdOutlineClose className="w-3.5 h-3.5 opacity-60 hover:opacity-100 ml-1 text-slate-400 dark:text-slate-500 hover:text-rose-500" />
                    </span>
                  );
                })}
                <span
                  className="text-[11px] font-bold text-rose-500 hover:text-rose-600 dark:text-rose-400 cursor-pointer select-none underline decoration-rose-500/30 decoration-2 underline-offset-2 ml-auto shrink-0 mr-1.5"
                  onClick={handleClearAll}
                >
                  {t("Clear All")}
                </span>
              </div>
            )}

            {/* ── Permanent vendor disclosure ── */}
            <div
              style={{
                display: "flex", alignItems: "flex-start", gap: 10,
                padding: "10px 14px", marginBottom: 16, borderRadius: 10,
                border: `1px solid ${P.neutral200}`,
                background: isDark ? "rgba(26, 159, 212, 0.10)" : "#E0F4FD",
              }}
            >
              <i className="fa-solid fa-circle-info" style={{ fontSize: 13, color: P.primary, marginTop: 2 }} />
              <span style={{ fontSize: 12, fontWeight: 600, color: P.neutral600, lineHeight: 1.5 }}>
                {t("Vendor returns are reported by Amazon at ASIN/day level. Per-order reasons, condition and disposition are not available for vendor accounts.")}
              </span>
            </div>

            {/* ── Error banner ── */}
            {errorMessage && (
              <div
                style={{
                  display: "flex", alignItems: "center", gap: 8,
                  padding: "10px 14px", marginBottom: 16, borderRadius: 10,
                  border: "1px solid rgba(231, 76, 60, 0.35)",
                  background: isDark ? "rgba(231, 76, 60, 0.12)" : "#FDECEA",
                  color: P.danger, fontSize: 12, fontWeight: 700,
                }}
              >
                <i className="fa-solid fa-triangle-exclamation" style={{ fontSize: 13 }} />
                <span>{errorMessage}</span>
              </div>
            )}

            {/* ── Charts ── */}
            <div id="vendor-returns-charts">
              <VendorReturnsCharts data={graphData} loading={loadingGraph} isDark={isDark} />
            </div>

            {/* ── Grid / empty state ── */}
            <div id="vendor-returns-grid">
              {showEmptyState ? (
                <div
                  className="glass-grid-container"
                  style={{
                    marginTop: 24, borderRadius: 14,
                    border: `1px solid ${P.neutral200}`,
                    padding: "48px 24px", textAlign: "center",
                    padding: "48px 24px", textAlign: "center",
                    background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
                  }}
                >
                  <i className="fa-solid fa-box-open" style={{ fontSize: 34, color: P.neutral400, marginBottom: 12 }} />
                  <div style={{ fontSize: 15, fontWeight: 700, color: P.neutral600 }}>
                    {t("No customer returns in the selected range.")}
                  </div>
                </div>
              ) : (
                <VendorReturnsGrid
                  ref={gridRef}
                  rowData={gridData}
                  totalRecords={totalRecords}
                  loading={loadingGrid}
                  currentPage={gridPage}
                  rowsPerPage={gridPerPage}
                  onPageChange={(page) => fetchGrid(page)}
                  onPerPageChange={(perPage) => { setGridPerPage(perPage); fetchGrid(1, perPage); }}
                  onSortChanged={handleSortChanged}
                  onRefresh={handleRefresh}
                  onExport={handleExport}
                  isDark={isDark}
                />
              )}
            </div>
          </>
        ) : (
          /* ══ TAB 2 — Vendor Returns & Deductions (owned by the deductions view) ══ */
          <VendorDeductions
            profileId={profileId}
            configId={configId}
            isDark={isDark}
            isMobile={isMobile}
          />
        )}
      </div>
    </div>
  );
};

export default VendorReturns;
