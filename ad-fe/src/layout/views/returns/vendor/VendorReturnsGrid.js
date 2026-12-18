import React, { useRef, useMemo, forwardRef, useImperativeHandle } from 'react';
import { useTranslation } from "react-i18next";
import AgTable from "../../../../common/grid/AgTable";
import { AppTooltip } from "../../../../components/ui/AppTooltip";
import CurrencyCode from "../../../../helper/currencyCode/CurrencyCode";

const getColors = (isDark) => ({
    primary: "#1A9FD4",
    primary50: isDark ? "rgba(26, 159, 212, 0.15)" : "#E0F4FD",
    neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
    neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
    neutral800: isDark ? "rgba(255, 255, 255, 0.9)" : "#1E293B",
    danger: "#E74C3C",
});

const formatNumber = (value) => {
    const num = Number(value);
    if (!Number.isFinite(num)) return "0";
    return num.toLocaleString();
};

// Custom sortable header (same pattern as ReturnTrackingGrid)
const CustomHeader = (props) => {
    const { displayName, tooltipText, enableSorting, progressSort } = props;
    const [currentSort, setCurrentSort] = React.useState(props.column.getSort());

    React.useEffect(() => {
        const onSortChanged = () => setCurrentSort(props.column.getSort());
        props.column.addEventListener('sortChanged', onSortChanged);
        return () => props.column.removeEventListener('sortChanged', onSortChanged);
    }, [props.column]);

    const handleClick = (e) => {
        if (enableSorting) progressSort(e.shiftKey);
    };

    return (
        <div className="flex items-center gap-1" style={{ cursor: 'pointer' }} onClick={handleClick}>
            <span className="ag-header-cell-text">{displayName}</span>
            {currentSort === 'asc' && <i className="fa-solid fa-arrow-up ml-1" style={{ fontSize: 11, color: '#fff' }} />}
            {currentSort === 'desc' && <i className="fa-solid fa-arrow-down ml-1" style={{ fontSize: 11, color: '#fff' }} />}
            {tooltipText && (
                <AppTooltip text={<div style={{ fontSize: 12, padding: '4px' }}>{tooltipText}</div>} placement="top" arrow>
                    <i
                        className="fa-solid fa-circle-info ml-1"
                        style={{ fontSize: 13, color: '#fff', cursor: 'help' }}
                        onClick={(e) => e.stopPropagation()}
                    />
                </AppTooltip>
            )}
        </div>
    );
};

// Return-rate badge thresholds — < 2% healthy, 2-5% watch, > 5% unhealthy.
const rateBadgeClass = (rate) => {
    if (rate > 5) return 'rt-badge-danger';
    if (rate >= 2) return 'rt-badge-warning';
    return 'rt-badge-success';
};

const VendorReturnsGrid = forwardRef(({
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
    onExport,
}, ref) => {
    const { t } = useTranslation();
    const gridRef = useRef(null);
    const P = getColors(isDark);

    const columns = useMemo(() => [
        // ── 1. Product (image + name + ASIN) ──────────────────────────────────
        {
            headerName: t("Product"),
            field: "productName",
            title: "Product",
            minWidth: 360,
            flex: 2,
            pinned: true,
            wrapText: true,
            autoHeight: true,
            cellRenderer: (params) => {
                const row = params.data;
                if (!row) return null;
                return (
                    <div className="flex items-center py-2 h-full">
                        <div
                            className="rounded border flex items-center justify-center overflow-hidden mr-3"
                            style={{
                                width: 50, minWidth: 50, height: 50,
                                background: isDark ? "rgba(255,255,255,0.05)" : '#fff',
                                border: isDark ? "1px solid rgba(255,255,255,0.08)" : "1px solid #e2e8f0"
                            }}
                        >
                            {row.imageURL ? (
                                <img
                                    src={row.imageURL}
                                    alt="product"
                                    style={{ maxWidth: '90%', maxHeight: '90%', objectFit: 'contain' }}
                                />
                            ) : (
                                <i className="fa-regular fa-image text-gray-500" style={{ fontSize: 18 }} />
                            )}
                        </div>
                        <div className="flex flex-col" style={{ minWidth: 0, lineHeight: '1.4' }}>
                            <span
                                className="font-bold mb-1"
                                style={{ fontSize: 12, color: P.neutral800, whiteSpace: 'normal', wordBreak: 'break-word' }}
                                title={row.productName || row.asin}
                            >
                                {row.productName || row.asin}
                            </span>
                            <span style={{ fontSize: 11, color: P.neutral600 }}>
                                <strong style={{ color: P.neutral400 }}>{t("ASIN")}:</strong> {row.asin || '—'}
                            </span>
                        </div>
                    </div>
                );
            }
        },

        // ── 2. SKU ────────────────────────────────────────────────────────────
        {
            headerName: t("SKU"),
            field: "sku",
            title: "SKU",
            width: 150,
            cellRenderer: (params) => (
                <div className="flex items-center h-full">
                    <span style={{ fontSize: 12, color: P.neutral800, fontWeight: 600 }} title={params.value}>
                        {params.value || '—'}
                    </span>
                </div>
            ),
        },

        // ── 3. Shipped Units ──────────────────────────────────────────────────
        {
            headerName: t("Shipped Units"),
            field: "shippedUnits",
            title: "Shipped Units",
            width: 130,
            cellRenderer: (params) => (
                <div className="flex items-center h-full">
                    <span style={{ fontSize: 13, fontWeight: 700, color: P.neutral800 }}>
                        {formatNumber(params.value)}
                    </span>
                </div>
            ),
        },

        // ── 4. Customer Returns ───────────────────────────────────────────────
        {
            headerName: t("Customer Returns"),
            field: "customerReturns",
            title: "Customer Returns",
            width: 145,
            cellRenderer: (params) => {
                const value = Number(params.value) || 0;
                return (
                    <div className="flex items-center h-full">
                        <span style={{ fontSize: 14, fontWeight: 800, color: value > 0 ? P.danger : P.neutral400 }}>
                            {formatNumber(value)}
                        </span>
                    </div>
                );
            },
        },

        // ── 5. Return Rate % ──────────────────────────────────────────────────
        {
            headerName: t("Return Rate"),
            field: "returnRate",
            title: "Return Rate",
            width: 125,
            cellRenderer: (params) => {
                const rate = Number(params.value) || 0;
                return (
                    <div className="flex items-center h-full">
                        <span className={`rt-grid-badge ${rateBadgeClass(rate)}`}>
                            {rate.toFixed(2)}%
                        </span>
                    </div>
                );
            },
        },

        // ── 6. Est. Returned COGS (estimate — never an Amazon figure) ─────────
        {
            headerName: t("Est. Returned COGS"),
            field: "estReturnedCogs",
            title: "Est. Returned COGS",
            width: 175,
            headerComponent: CustomHeader,
            headerComponentParams: {
                tooltipText: t("Estimate based on shipped COGS scaled by this ASIN's return rate."),
            },
            cellRenderer: (params) => {
                const row = params.data;
                if (!row) return null;
                return (
                    <div className="flex items-center h-full">
                        <span style={{ fontSize: 13, fontWeight: 700, color: P.neutral800 }}>
                            {CurrencyCode(params.value || 0, row.currencyCode)}
                        </span>
                    </div>
                );
            },
        },

        // ── 7. Shipped COGS ───────────────────────────────────────────────────
        {
            headerName: t("Shipped COGS"),
            field: "shippedCogs",
            title: "Shipped COGS",
            width: 150,
            cellRenderer: (params) => {
                const row = params.data;
                if (!row) return null;
                return (
                    <div className="flex items-center h-full">
                        <span style={{ fontSize: 13, fontWeight: 600, color: P.neutral600 }}>
                            {CurrencyCode(params.value || 0, row.currencyCode)}
                        </span>
                    </div>
                );
            },
        },

        // ── 8. Shipped Revenue ────────────────────────────────────────────────
        {
            headerName: t("Shipped Revenue"),
            field: "shippedRevenue",
            title: "Shipped Revenue",
            width: 155,
            cellRenderer: (params) => {
                const row = params.data;
                if (!row) return null;
                return (
                    <div className="flex items-center h-full">
                        <span style={{ fontSize: 13, fontWeight: 700, color: P.primary }}>
                            {CurrencyCode(params.value || 0, row.currencyCode)}
                        </span>
                    </div>
                );
            },
        },

        // ── 9. Currency ───────────────────────────────────────────────────────
        {
            headerName: t("Currency"),
            field: "currencyCode",
            title: "Currency",
            width: 110,
            sortable: false,
            cellRenderer: (params) => (
                <div className="flex items-center h-full">
                    <span style={{
                        fontSize: 11, fontWeight: 700, color: P.neutral600,
                        background: P.primary50, borderRadius: 5,
                        padding: '3px 7px', display: 'inline-block'
                    }}>
                        {params.value || '—'}
                    </span>
                </div>
            ),
        },
    ], [t, P, isDark]);

    useImperativeHandle(ref, () => ({
        getColumns: () => columns,
    }));

    return (
        <div className="glass-grid-container overflow-hidden" style={{ marginTop: "24px" }}>

            {/* Grid Header */}
            <div
                className="data_model_btn camapgin_btn flex flex-col md:flex-row md:items-center justify-between gap-3"
                style={{ padding: "12px 24px", width: "100%" }}
            >
                <div className="flex items-center gap-2">
                    <h5 className="m-0 font-bold" style={{ color: P.neutral800 }}>{t("Customer Returns (Units)")}</h5>
                </div>

                <div className="flex items-center gap-2" style={{ flex: "0 0 auto" }}>
                    {onExport && (
                        <button
                            type="button"
                            onClick={onExport}
                            className="customize-button m-0"
                            style={{ height: "36px", whiteSpace: "nowrap" }}
                        >
                            <i className="fa-solid fa-download mr-2" style={{ fontSize: 12 }} />
                            {t("Export")}
                        </button>
                    )}
                </div>
            </div>

            <div className="data_table position-relative" style={{ padding: "0 24px 24px 24px" }}>
                <AgTable
                    ref={gridRef}
                    onRefresh={onRefresh}
                    tableId="vendor-returns-grid-table"
                    height="500px"
                    rowHeight={70}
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
                    customSaveColumnName="Vendor Returns Grid"
                />
            </div>
        </div>
    );
});

export default VendorReturnsGrid;
