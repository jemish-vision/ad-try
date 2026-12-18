import React, { useRef, useMemo, forwardRef, useImperativeHandle } from "react";
import { useTranslation } from "react-i18next";
import moment from "moment";
import AgTable from "../../../../common/grid/AgTable";
import { AppTooltip } from "../../../../components/ui/AppTooltip";
import CurrencyCode from "../../../../helper/currencyCode/CurrencyCode";

const getColors = (isDark) => ({
  primary: "#1A9FD4",
  primary50: isDark ? "rgba(26, 159, 212, 0.15)" : "#E0F4FD",
  neutral100: isDark ? "rgba(255, 255, 255, 0.05)" : "#F1F5F9",
  neutral200: isDark ? "rgba(255, 255, 255, 0.08)" : "#E2E8F0",
  neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
  neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
  neutral800: isDark ? "rgba(255, 255, 255, 0.9)" : "#1E293B",
  danger: "#E74C3C",
  success: "#16A34A",
});

// Badge palette shared with the Deduction Mix chart, so a category keeps the
// same colour everywhere on the tab.
const CATEGORY_BADGES = {
  VENDOR_RETURN: { light: "#dc2626", dark: "#f87171", bg: "rgba(239, 68, 68, 0.10)", border: "rgba(239, 68, 68, 0.25)", icon: "fa-rotate-left" },
  DAMAGE_ALLOWANCE: { light: "#b45309", dark: "#fbbf24", bg: "rgba(245, 158, 11, 0.10)", border: "rgba(245, 158, 11, 0.25)", icon: "fa-box-open" },
  SHORTAGE_DEDUCTION: { light: "#c2410c", dark: "#fb923c", bg: "rgba(249, 115, 22, 0.10)", border: "rgba(249, 115, 22, 0.25)", icon: "fa-triangle-exclamation" },
  ADVERTISING: { light: "#1d4ed8", dark: "#60a5fa", bg: "rgba(37, 99, 235, 0.10)", border: "rgba(37, 99, 235, 0.25)", icon: "fa-bullhorn" },
  CREDIT_ADJUSTMENT: { light: "#15803d", dark: "#4ade80", bg: "rgba(22, 163, 74, 0.10)", border: "rgba(22, 163, 74, 0.25)", icon: "fa-receipt" },
  INVOICE_PAYMENT: { light: "#475569", dark: "rgba(255, 255, 255, 0.65)", bg: "rgba(100, 116, 139, 0.12)", border: "rgba(100, 116, 139, 0.25)", icon: "fa-file-invoice" },
  OTHER: { light: "#64748b", dark: "rgba(255, 255, 255, 0.6)", bg: "rgba(148, 163, 184, 0.14)", border: "rgba(148, 163, 184, 0.30)", icon: "fa-ellipsis" },
};

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const formatDate = (value, fallback) => {
  const raw = value || fallback;
  if (!raw) return "—";
  const parsed = moment(raw);
  return parsed.isValid() ? parsed.format("DD MMM YYYY") : "—";
};

// Custom sortable header (same pattern as ReturnTrackingGrid)
const CustomHeader = (props) => {
  const { displayName, tooltipText, enableSorting, progressSort } = props;
  const [currentSort, setCurrentSort] = React.useState(props.column.getSort());

  React.useEffect(() => {
    const onSortChanged = () => setCurrentSort(props.column.getSort());
    props.column.addEventListener("sortChanged", onSortChanged);
    return () => props.column.removeEventListener("sortChanged", onSortChanged);
  }, [props.column]);

  const handleClick = (e) => {
    if (enableSorting) progressSort(e.shiftKey);
  };

  return (
    <div className="flex items-center gap-1" style={{ cursor: "pointer" }} onClick={handleClick}>
      <span className="ag-header-cell-text">{displayName}</span>
      {currentSort === "asc" && <i className="fa-solid fa-arrow-up ml-1" style={{ fontSize: 11, color: "#fff" }} />}
      {currentSort === "desc" && <i className="fa-solid fa-arrow-down ml-1" style={{ fontSize: 11, color: "#fff" }} />}
      {tooltipText && (
        <AppTooltip text={<div style={{ fontSize: 12, padding: "4px" }}>{tooltipText}</div>} placement="top" arrow>
          <i
            className="fa-solid fa-circle-info ml-1"
            style={{ fontSize: 13, color: "#fff", cursor: "help" }}
            onClick={(e) => e.stopPropagation()}
          />
        </AppTooltip>
      )}
    </div>
  );
};

const CategoryBadge = ({ category, label, isDark }) => {
  const style = CATEGORY_BADGES[category] || CATEGORY_BADGES.OTHER;
  return (
    <div className="flex items-center h-full">
      <span
        className="rt-grid-badge"
        style={{
          background: style.bg,
          color: isDark ? style.dark : style.light,
          border: `1px solid ${style.border}`,
          textTransform: "none",
          letterSpacing: "0.2px",
          fontSize: 11,
          whiteSpace: "nowrap",
        }}
      >
        <i className={`fa-solid ${style.icon}`} style={{ fontSize: 9 }} />
        {label}
      </span>
    </div>
  );
};

const VendorDeductionsGrid = forwardRef(({
  rowData,
  totalRecords,
  loading,
  currentPage,
  rowsPerPage,
  onPageChange,
  onPerPageChange,
  onSortChanged,
  onRefresh,
  isDark,
}, ref) => {
  const { t } = useTranslation();
  const gridRef = useRef(null);
  const P = getColors(isDark);

  const columns = useMemo(() => [
    // ── 1. Payment Date + payment number ─────────────────────────────────────
    {
      headerName: t("Payment Date"),
      field: "paymentDate",
      title: "Payment Date",
      width: 155,
      headerComponent: CustomHeader,
      headerComponentParams: {
        tooltipText: t("Payment #"),
      },
      cellRenderer: (params) => {
        const row = params.data;
        if (!row) return null;
        return (
          <div className="flex flex-col justify-center h-full">
            <span style={{ fontSize: 12, fontWeight: 700, color: P.neutral800 }}>
              {formatDate(row.paymentDate)}
            </span>
            <span style={{ fontSize: 10, color: P.neutral400, fontFamily: "monospace" }}>
              {row.paymentNumber || "—"}
            </span>
          </div>
        );
      },
    },

    // ── 2. Invoice # ─────────────────────────────────────────────────────────
    {
      headerName: t("Invoice #"),
      field: "invoiceNumber",
      title: "Invoice #",
      width: 150,
      headerComponent: CustomHeader,
      cellRenderer: (params) => (
        <div className="flex items-center h-full">
          <span
            style={{
              fontSize: 12,
              fontFamily: "monospace",
              fontWeight: 600,
              color: P.primary,
              letterSpacing: "0.3px",
            }}
            title={params.value || ""}
          >
            {params.value || "—"}
          </span>
        </div>
      ),
    },

    // ── 3. Invoice Date ──────────────────────────────────────────────────────
    {
      headerName: t("Invoice Date"),
      field: "invoiceIssueDate",
      title: "Invoice Date",
      width: 130,
      headerComponent: CustomHeader,
      cellRenderer: (params) => {
        const row = params.data;
        if (!row) return null;
        return (
          <div className="flex items-center h-full">
            <span style={{ fontSize: 12, fontWeight: 600, color: P.neutral600 }}>
              {formatDate(row.invoiceIssueDate, row.invoiceIssueDateRaw)}
            </span>
          </div>
        );
      },
    },

    // ── 4. Invoice Type ──────────────────────────────────────────────────────
    {
      headerName: t("Invoice Type"),
      field: "invoiceType",
      title: "Invoice Type",
      width: 175,
      headerComponent: CustomHeader,
      cellRenderer: (params) => {
        const value = params.value;
        if (!value) {
          return (
            <div className="flex items-center h-full" style={{ color: P.neutral400, fontSize: 12 }}>
              —
            </div>
          );
        }
        return (
          <div className="flex items-center h-full">
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: P.neutral600,
                background: P.neutral100,
                border: isDark ? "1px solid rgba(255,255,255,0.05)" : "1px solid #eef2f7",
                borderRadius: 5,
                padding: "3px 7px",
                maxWidth: "100%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={value}
            >
              {value}
            </span>
          </div>
        );
      },
    },

    // ── 5. Description ───────────────────────────────────────────────────────
    {
      headerName: t("Description"),
      field: "description",
      title: "Description",
      minWidth: 240,
      flex: 2,
      sortable: false,
      cellRenderer: (params) => {
        const value = params.value;
        if (!value) {
          return (
            <div className="flex items-center h-full" style={{ color: P.neutral400, fontSize: 12 }}>
              —
            </div>
          );
        }
        const truncated = value.length > 58 ? `${value.slice(0, 58)}...` : value;
        return (
          <div className="flex items-center h-full" style={{ minWidth: 0 }}>
            <AppTooltip text={<div style={{ fontSize: 12, padding: "4px", maxWidth: 320 }}>{value}</div>} placement="top" arrow>
              <span
                style={{
                  fontSize: 12,
                  color: P.neutral600,
                  cursor: "help",
                  maxWidth: "100%",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {truncated}
              </span>
            </AppTooltip>
          </div>
        );
      },
    },

    // ── 6. Category ──────────────────────────────────────────────────────────
    {
      headerName: t("Category"),
      field: "category",
      title: "Category",
      width: 175,
      headerComponent: CustomHeader,
      cellRenderer: (params) => {
        const row = params.data;
        if (!row) return null;
        return <CategoryBadge category={row.category} label={t(row.label || row.category || "Other")} isDark={isDark} />;
      },
    },

    // ── 7. Total Amount ──────────────────────────────────────────────────────
    {
      headerName: t("Total Amount"),
      field: "totalAmount",
      title: "Total Amount",
      width: 140,
      headerComponent: CustomHeader,
      cellRenderer: (params) => {
        const row = params.data;
        if (!row) return null;
        return (
          <div className="flex items-center h-full">
            <span style={{ fontSize: 12, fontWeight: 600, color: P.neutral800 }}>
              {CurrencyCode(toNumber(row.totalAmount), row.currencyCode)}
            </span>
          </div>
        );
      },
    },

    // ── 8. Net Paid ──────────────────────────────────────────────────────────
    {
      headerName: t("Net Paid"),
      field: "netAmountPaid",
      title: "Net Paid",
      width: 140,
      headerComponent: CustomHeader,
      cellRenderer: (params) => {
        const row = params.data;
        if (!row) return null;
        return (
          <div className="flex items-center h-full">
            <span style={{ fontSize: 12, fontWeight: 700, color: P.neutral800 }}>
              {CurrencyCode(toNumber(row.netAmountPaid), row.currencyCode)}
            </span>
          </div>
        );
      },
    },

    // ── 9. Deduction (positive withheld, negative credited) ──────────────────
    {
      headerName: t("Deduction"),
      field: "deductionAmount",
      title: "Deduction",
      width: 145,
      headerComponent: CustomHeader,
      cellRenderer: (params) => {
        const row = params.data;
        if (!row) return null;
        const deduction = toNumber(row.deductionAmount);
        const color = deduction > 0 ? P.danger : deduction < 0 ? P.success : P.neutral400;
        return (
          <div className="flex items-center h-full">
            <span style={{ fontSize: 12, fontWeight: 700, color }}>
              {CurrencyCode(deduction, row.currencyCode)}
            </span>
          </div>
        );
      },
    },

    // ── 10. Currency ─────────────────────────────────────────────────────────
    {
      headerName: t("Currency"),
      field: "currencyCode",
      title: "Currency",
      width: 100,
      headerComponent: CustomHeader,
      cellRenderer: (params) => (
        <div className="flex items-center h-full">
          <span style={{ fontSize: 11, fontWeight: 700, color: P.neutral600, letterSpacing: "0.4px" }}>
            {params.value || "—"}
          </span>
        </div>
      ),
    },
  ], [t, P, isDark]);

  useImperativeHandle(ref, () => ({
    getColumns: () => columns,
    getGridRef: () => gridRef.current,
  }), [columns]);

  return (
    <div className="glass-grid-container overflow-hidden" style={{ marginTop: 24 }}>
      {/* Grid header */}
      <div
        className="data_model_btn camapgin_btn flex flex-col md:flex-row md:items-center justify-between gap-3"
        style={{ padding: "12px 24px", width: "100%" }}
      >
        <div className="flex items-center gap-2">
          <h5 className="m-0 font-bold" style={{ color: P.neutral800 }}>
            {t("Lines")}
          </h5>
        </div>
        <div style={{ flex: "0 0 auto", fontSize: 12, fontWeight: 600, color: P.neutral400 }}>
          {t("Total")}: <span style={{ color: P.neutral800, fontWeight: 800 }}>{toNumber(totalRecords).toLocaleString()}</span>
        </div>
      </div>

      <div className="data_table position-relative" style={{ padding: "0 24px 24px 24px" }}>
        <AgTable
          ref={gridRef}
          onRefresh={onRefresh}
          tableId="vendor-deductions-grid-table"
          height="520px"
          rowHeight={62}
          rowData={rowData}
          columnDefs={columns}
          totalRecords={totalRecords}
          perPage={rowsPerPage}
          currentPage={currentPage}
          onPageChange={onPageChange}
          onPerPageChange={onPerPageChange}
          onSortChanged={onSortChanged}
          loading={loading}
          isCustomSaveColumns={true}
          customSaveColumnName="Vendor Deductions Grid"
        />
      </div>
    </div>
  );
});

export default VendorDeductionsGrid;
