import React, { useState, useEffect, useContext, useRef, useCallback, useMemo } from "react";
import { ProfileContext } from "../../../helper/usecontext/useContext";
import { ApiGetDealsStats, ApiGetDealsList } from "../../../api-wrapper/deals/ApiDeals";
import { Toast } from "../../../helper/links/Link";
import Filter from "../../../helper/filter/Filter";
import AgTable from "../../../common/grid/AgTable";
import CurrencyCode from "../../../helper/currencyCode/CurrencyCode";
import moment from "moment";
import { ShadcnDateRangePicker as DateRangePicker } from "../../../components/ui/date-range-picker";
import subDays from "date-fns/subDays";
import addDays from "date-fns/addDays";
import { predefinedRanges } from "../../../common/helper/calendarValues/calendarValues";
import { firstPageRows } from "../../../helper/table/TableStyle";
import AgCustomHeader from "../../../common/grid/AgCustomHeader";
import { useTranslation } from "react-i18next";
import { FiSearch, FiRefreshCw, FiTrendingUp, FiBox, FiEye, FiActivity } from "react-icons/fi";
import DealsProductGrid from "./DealsProductGrid";
import "./DealsDashboard.css";
import { Input } from "../../../components/ui/input";
import { Button } from "../../../components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { ChevronDown as ExpandMoreIcon } from "lucide-react";
import { MdOutlineClose } from "react-icons/md";
import { useDispatch, handleLoader } from "../../../helper/links/Link";
import { exportGridToExcel } from "../../../utility/exportExcel";
import usePageFilter from "../../../helper/filter/usePageFilter";
import { AppTooltip } from "../../../components/ui/AppTooltip";
import { getCurrentProfileType } from "../../../helper/permission/PermissionCheck";

const STATUS_OPTIONS = [
    { value: "", label: "All Statuses" },
    { value: "Running", label: "Running" },
    { value: "Upcoming", label: "Upcoming" },
    { value: "Needs Attention", label: "Needs Attention" },
    { value: "Ended", label: "Ended" },  
    { value: "Canceled", label: "Canceled" },
    { value: "Draft", label: "Draft" }
];

const TYPE_OPTIONS = [
    { value: "", label: "All Types" },
    { value: "BEST_DEAL", label: "Best Deals" },
    { value: "LIGHTNING_DEAL", label: "Lightning Deals" },
    { value: "TOP_DEAL", label: "Top Deal" }
];

const EMPTY_STATS = {
    totalSales: 0,
    baselineSales: 0,
    salesUpliftAmount: 0,
    salesUpliftPct: 0,
    totalUnits: 0,
    baselineUnits: 0,
    unitsUpliftPct: 0,
    totalAdSpend: 0,
    baselineAdSpend: 0,
    adSpendUpliftPct: 0,
    tacos: 0,
    totalViews: 0,
    conversionRate: 0,
    window: null,
};

const DealsDashboard = () => {
    const { t } = useTranslation();
    const isVendor = getCurrentProfileType() === "vendor";
    const { profileId, selectedConfig, selectedAdType, currencyCode, selectedDate, setSelectedDate } = useContext(ProfileContext);
    const gridRef = useRef(null);
    const activeProfileScope = `${selectedConfig?.config?.configId || ""}:${profileId?.value || ""}`;
    const activeProfileScopeRef = useRef(activeProfileScope);
    activeProfileScopeRef.current = activeProfileScope;
    const statsRequestIdRef = useRef(0);
    const dealsRequestIdRef = useRef(0);

    const [date, setDate] = useState(null);

    useEffect(() => {
        if (selectedDate && Array.isArray(selectedDate) && selectedDate.length >= 2) {
            setDate([moment(selectedDate[0]).toDate(), moment(selectedDate[1]).toDate()]);
        } else {
            let storeData;
            try {
                storeData = JSON.parse(localStorage.getItem('profile'));
            } catch (err) { }
            if (storeData?.date && Array.isArray(storeData.date) && storeData.date.length >= 2) {
                setSelectedDate(storeData.date);
            } else {
                const firstDate = moment().startOf("month").format("YYYY-MM-DD");
                const lastDate = moment().format("YYYY-MM-DD");
                setSelectedDate([firstDate, lastDate]);
            }
        }
    }, [selectedDate, setSelectedDate]);

    const handleDateChange = (val) => {
        setDate(val);
        if (val && Array.isArray(val) && val.length >= 2) {
            const arr = [moment(val[0]).format("YYYY-MM-DD"), moment(val[1]).format("YYYY-MM-DD")];
            setSelectedDate(arr);
            try {
                let storeData = JSON.parse(localStorage.getItem('profile')) || {};
                storeData.date = arr;
                localStorage.setItem('profile', JSON.stringify(storeData));
            } catch (err) { }
        }
    };
    const [search, setSearch] = useState("");
    const [debouncedSearch, setDebouncedSearch] = useState("");

    useEffect(() => {
        const handler = setTimeout(() => {
            setDebouncedSearch(search);
        }, 350);
        return () => clearTimeout(handler);
    }, [search]);

    const [status, setStatus] = useState("");
    const [type, setType] = useState("");
    const dispatch = useDispatch();

    const [stats, setStats] = useState(EMPTY_STATS);
    const [deals, setDeals] = useState([]);
    const [totalRecords, setTotalRecords] = useState(0);
    const [pageNo, setPageNo] = useState(1);
    const [perPage, setPerPage] = useState(firstPageRows);
    const [sortColumn, setSortColumn] = useState(isVendor ? "dealSales" : "startDateTime");
    const [sortOrder, setSortOrder] = useState("desc");

    const [isMobile, setIsMobile] = useState(window.innerWidth < 1400);
    const [isNarrow, setIsNarrow] = useState(window.innerWidth < 500);
    const [isDark, setIsDark] = useState(document.documentElement.getAttribute("data-theme") === "dark");

    useEffect(() => {
        const handle = () => setIsDark(document.documentElement.getAttribute("data-theme") === "dark");
        const observer = new MutationObserver(handle);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const handleResize = () => {
            setIsMobile(window.innerWidth < 1400);
            setIsNarrow(window.innerWidth < 500);
        };
        window.addEventListener("resize", handleResize);
        return () => window.removeEventListener("resize", handleResize);
    }, []);

    const appliedFiltersObj = useMemo(() => ({
        status,
        type
    }), [status, type]);

    const { isFilterReady } = usePageFilter({
        pageName: "DealsDashboard",
        profileId: profileId?.value,
        selectedAdType,
        appliedFilters: appliedFiltersObj,
        setAppliedFilters: (saved) => {
            if (saved && !Array.isArray(saved) && typeof saved === "object") {
                setStatus(saved.status || "");
                setType(saved.type || "");
            }
        }
    });

    const lastStatsParamsRef = useRef("");

    const loadStats = useCallback(async () => {
        if (!profileId?.value) return;
        const requestScope = activeProfileScope;
        try {
            const params = { profileId: profileId.value };
            if (date && date.length === 2) {
                params.startDate = moment(date[0]).format("YYYY-MM-DD");
                params.endDate = moment(date[1]).format("YYYY-MM-DD");
            }
            
            const requestSignature = JSON.stringify({ scope: requestScope, params });
            if (lastStatsParamsRef.current === requestSignature) {
                return;
            }
            lastStatsParamsRef.current = requestSignature;

            const requestId = ++statsRequestIdRef.current;
            const res = await ApiGetDealsStats(params);
            if (requestId !== statsRequestIdRef.current || activeProfileScopeRef.current !== requestScope) return;
            if (res?.isSuccess) setStats(res.data);
        } catch (error) {
            console.error("Stats Error", error);
        }
    }, [activeProfileScope, date, profileId?.value]);

    const [loading, setLoading] = useState(true);
    const lastFetchParamsRef = useRef("");

    const loadDeals = useCallback(async (isReload = false) => {
        if (!profileId?.value) return;
        const requestScope = activeProfileScope;

        const params = {
            profileId: profileId.value,
            pageNo,
            perPage,
            search: debouncedSearch || "",
            status: status || "",
            type: type || "",
            ...(date && date.length === 2 ? {
                startDate: moment(date[0]).format("YYYY-MM-DD"),
                endDate: moment(date[1]).format("YYYY-MM-DD")
            } : {}),
            sortColumn: sortColumn || "",
            sortOrder: sortOrder || ""
        };

        const requestSignature = JSON.stringify({ scope: requestScope, params });
        if (!isReload && lastFetchParamsRef.current === requestSignature) {
            return;
        }

        lastFetchParamsRef.current = requestSignature;
        const requestId = ++dealsRequestIdRef.current;
        setLoading(true);

        try {
            const res = await ApiGetDealsList(params);
            if (requestId !== dealsRequestIdRef.current || activeProfileScopeRef.current !== requestScope) return;
            if (res?.isSuccess) {
                setDeals(res.data);
                setTotalRecords(res.totalRecords);
            }
        } catch (error) {
            console.error("List Error", error);
        } finally {
            if (requestId === dealsRequestIdRef.current && activeProfileScopeRef.current === requestScope) {
                setLoading(false);
            }
        }
    }, [
        activeProfileScope,
        date,
        debouncedSearch,
        pageNo,
        perPage,
        profileId?.value,
        sortColumn,
        sortOrder,
        status,
        type,
    ]);

    const handleExport = async () => {
        if (!profileId?.value) return;
        const requestScope = activeProfileScope;
        dispatch(handleLoader(true));
        try {
            const params = {
                profileId: profileId.value,
                pageNo: 1,
                perPage: 100000,
                search,
                status,
                type,
                ...(date && date.length === 2 ? {
                    startDate: moment(date[0]).format("YYYY-MM-DD"),
                    endDate: moment(date[1]).format("YYYY-MM-DD")
                } : {}),
                sortColumn,
                sortOrder
            };

            if (gridRef.current?.api) {
                const columnState = gridRef.current.api.getColumnState();
                const sorted = columnState.find((s) => s.sort !== null && s.sort !== undefined);
                if (sorted) {
                    params.sortColumn = sorted.colId;
                    params.sortOrder = sorted.sort === "asc" ? "ASC" : "DESC";
                }
            }

            const res = await ApiGetDealsList(params);
            if (activeProfileScopeRef.current !== requestScope) return;
            if (res?.isSuccess && res.data?.length > 0) {
                exportGridToExcel(res.data, isVendor ? vendorColumnDefs : columnDefs, `Deals_${moment().format("YYYY-MM-DD")}.xlsx`);
            }
        } catch (error) {
            console.error("Export Error", error);
        } finally {
            dispatch(handleLoader(false));
        }
    };

    useEffect(() => {
        lastFetchParamsRef.current = "";
        lastStatsParamsRef.current = "";
        statsRequestIdRef.current += 1;
        dealsRequestIdRef.current += 1;
        setDeals([]);
        setTotalRecords(0);
        setStats(EMPTY_STATS);
        setPageNo(1);
        setLoading(Boolean(profileId?.value));
    }, [activeProfileScope, profileId?.value]);

    useEffect(() => {
        if (isFilterReady) {
            loadStats();
            loadDeals();
        }
    }, [isFilterReady, loadDeals, loadStats]);

    const handleSearch = (e) => {
        if (e.key === "Enter") {
            setPageNo(1);
            setDebouncedSearch(search);
        }
    };

    const handleStatusChange = (e) => {
        const newStatus = e.target.value;
        setStatus(newStatus);

        // Auto-switch calendar to Next 60 days if 'Upcoming' is selected
        if (newStatus === "Upcoming") {
            const newDate = [new Date(), addDays(new Date(), 60)];
            setDate(newDate);
            const arr = [moment(newDate[0]).format("YYYY-MM-DD"), moment(newDate[1]).format("YYYY-MM-DD")];
            setSelectedDate(arr);
            try {
                let storeData = JSON.parse(localStorage.getItem('profile')) || {};
                storeData.date = arr;
                localStorage.setItem('profile', JSON.stringify(storeData));
            } catch (err) { }
        } else if (status === "Upcoming" && newStatus !== "Upcoming") {
            // Revert to all data (null) if navigating away from Upcoming
            setDate(null);
            setSelectedDate(null);
            try {
                let storeData = JSON.parse(localStorage.getItem('profile')) || {};
                delete storeData.date;
                localStorage.setItem('profile', JSON.stringify(storeData));
            } catch (err) { }
        }
    };


    const statusOptions = useMemo(() => [
        { value: "", label: t("All Statuses") },
        { value: "Running", label: t("Running") },
        { value: "Upcoming", label: t("Upcoming") },
        { value: "Needs Attention", label: t("Needs Attention") },
        { value: "Ended", label: t("Ended") },
        { value: "Canceled", label: t("Canceled") },
        { value: "Draft", label: t("Draft") }
    ], [t]);

    const typeOptions = useMemo(() => [
        { value: "", label: t("All Types") },
        { value: "BEST_DEAL", label: t("Best Deals") },
        { value: "LIGHTNING_DEAL", label: t("Lightning Deals") },
        { value: "TOP_DEAL", label: t("Top Deal") }
    ], [t]);

    const vendorColumnDefs = useMemo(() => [
        {
            headerName: t("Product / ASIN"),
            field: "productName",
            minWidth: 280,
            flex: 1,
            sortable: true,
            pinned: "left",
            wrapText: true,
            autoHeight: true,
            cellRenderer: (params) => {
                const row = params.data || {};
                return (
                    <div id={"deals-first-target-" + params.node.rowIndex} className="deal-title-cell">
                        <div className="deal-name">{row.productName || row.asin}</div>
                        <div className="deal-meta">
                            <span>ASIN: {row.asin}</span>
                            {row.sku && (
                                <>
                                    <span className="dot"></span>
                                    <span>SKU: {row.sku}</span>
                                </>
                            )}
                        </div>
                    </div>
                );
            }
        },
        {
            headerName: t("Deal Sales"),
            field: "dealSales",
            width: 140,
            sortable: true,
            cellRenderer: (params) => (
                <span className="font-semibold">{CurrencyCode(params.value || 0, currencyCode)}</span>
            ),
        },
        {
            headerName: t("Baseline Sales"),
            field: "baselineSales",
            width: 140,
            sortable: true,
            cellRenderer: (params) => (
                <span style={{ color: "var(--text-secondary)" }}>{CurrencyCode(params.value || 0, currencyCode)}</span>
            ),
        },
        {
            headerName: t("Sales Uplift"),
            field: "salesUpliftPct",
            width: 140,
            sortable: true,
            cellRenderer: (params) => {
                if (params.value === null || params.value === undefined) {
                    return (
                        <span
                            title={t("No sales in baseline period")}
                            style={{
                                display: "inline-block",
                                padding: "2px 8px",
                                borderRadius: 6,
                                fontSize: 12,
                                fontWeight: 600,
                                background: "rgba(100, 116, 139, 0.12)",
                                color: "var(--text-secondary)",
                            }}
                        >
                            {t("New")}
                        </span>
                    );
                }
                const pct = Number(params.value || 0);
                const color = pct > 0 ? "#16a34a" : pct < 0 ? "#dc2626" : "var(--text-secondary)";
                return (
                    <span style={{ fontWeight: 700, color }}>
                        {pct > 0 ? `+${pct}%` : `${pct}%`}
                    </span>
                );
            },
        },
        {
            headerName: t("Units Sold"),
            field: "dealUnits",
            width: 120,
            sortable: true,
            cellRenderer: (params) => Number(params.value || 0).toLocaleString(),
        },
        {
            headerName: t("Ad Spend"),
            field: "dealAdSpend",
            width: 130,
            sortable: true,
            cellRenderer: (params) => CurrencyCode(params.value || 0, currencyCode),
        },
        {
            headerName: t("Ad Spend Uplift"),
            field: "adSpendUpliftPct",
            width: 145,
            sortable: true,
            cellRenderer: (params) => {
                if (params.value === null || params.value === undefined) {
                    return (
                        <span
                            title={t("No ad spend in baseline period")}
                            style={{
                                display: "inline-block",
                                padding: "2px 8px",
                                borderRadius: 6,
                                fontSize: 12,
                                fontWeight: 600,
                                background: "rgba(100, 116, 139, 0.12)",
                                color: "var(--text-secondary)",
                            }}
                        >
                            {t("New")}
                        </span>
                    );
                }
                const pct = Number(params.value || 0);
                const color = pct > 0 ? "#d97706" : pct < 0 ? "#16a34a" : "var(--text-secondary)";
                return (
                    <span style={{ fontWeight: 600, color }}>
                        {pct > 0 ? `+${pct}%` : `${pct}%`}
                    </span>
                );
            },
        },
        {
            headerName: t("TACoS"),
            field: "tacos",
            width: 110,
            sortable: true,
            cellRenderer: (params) => `${Number(params.value || 0).toFixed(2)}%`,
        },
    ], [currencyCode, t]);

    const columnDefs = useMemo(() => [
        {
            headerName: "",
            field: "expand",
            maxWidth: 50,
            pinned: "left",
            lockPinned: true,
            suppressMovable: true,
            sortable: false,
            resizable: false,
            cellRenderer: "agGroupCellRenderer",
            cellRendererParams: {
                suppressCount: true,
                innerRenderer: () => null,
            },
        },
        {
            headerName: t("Deal Title"),
            field: "promotionName",
            minWidth: 300,
            sortable: true,
            pinned: "left",
            wrapText: true,
            autoHeight: true,
            cellRenderer: (params) => {
                const row = params.data;
                const productsCount = row?.includedProducts?.length || 0;
                const typeMap = {
                    "BEST_DEAL": t("Best Deals"),
                    "LIGHTNING_DEAL": t("Lightning Deals"),
                    "TOP_DEAL": t("Top Deal")
                };
                const displayType = typeMap[row.type] || row.type;
                return (
                    <div id={"deals-first-target-" + params.node.rowIndex} className="deal-title-cell">
                        <div className="deal-name">{row.promotionName}</div>
                        <div className="deal-meta">
                            <span>ID: {row.promotionId}</span>
                            <span className="dot"></span>
                            <span>{productsCount} {t("SKUs")}</span>
                            <span className="dot"></span>
                            <span className="deal-type-tag">{displayType}</span>
                        </div>
                    </div>
                );
            }
        },
        {
            headerName: t("Amazon Store"),
            field: "marketplaceId",
            width: 140,
            cellRenderer: (params) => {
                const marketplaceMap = {
                    "ATVPDKIKX0DER": "USA",
                    "A2EUQ1WTGCTBG2": "Canada",
                    "A1AM78C64UM0Y8": "Mexico",
                    "A1PA6795UKMFR9": "Germany",
                    "A1RKKUPIHCS9HS": "Spain",
                    "A13V1IB3VIYZZH": "France",
                    "A1F8U5G5G5EBQO": "Italy",
                    "A1VC38T7YXB528": "Japan",
                    "A1805IZSGTT6HS": "Netherlands",
                    "A2NODRK31TCZ7C": "Sweden",
                    "A1VBF7S9A6C32S": "UAE",
                    "A1C3O6O3B9U9TR": "UK",
                    "A21TJRUUN4KGV": "IN",
                    "A39IBJ97X76CQR": "Australia",
                    "A2Q3Y263D00KWC": "Brazil",
                    "A1X6Q59KS3A307": "Saudi Arabia",
                    "A33AVAJ2PDY3EV": "Turkey"
                };
                return (
                    <div className="store-cell">
                        <span className="country-code">{marketplaceMap[params.value] || params.value}</span>
                    </div>
                );
            }
        },
        {
            headerName: t("Status"),
            field: "status",
            width: 130,
            cellRenderer: (params) => {
                const row = params.data;
                const now = new Date();
                let displayStatus = row.status;
                let cssClass = row.status.toLowerCase();

                if (row.status === "APPROVED") {
                    const start = new Date(row.startDateTime);
                    const end = new Date(row.endDateTime);
                    if (now >= start && now <= end) {
                        displayStatus = t("Running");
                        cssClass = "running";
                    } else if (now < start) {
                        displayStatus = t("Upcoming");
                        cssClass = "upcoming";
                    } else if (now > end) {
                        displayStatus = t("Ended");
                        cssClass = "expired";
                    }
                } else if (row.status === "EXPIRED") {
                    displayStatus = t("Ended");
                    cssClass = "expired";
                } else if (row.status === "CANCELLED") {
                    displayStatus = t("Canceled");
                    cssClass = "cancelled";
                }

                return <span className={`status-badge ${cssClass}`}>{t(displayStatus)}</span>;
            }
        },
        {
            headerName: t("Start Date"),
            field: "startDateTime",
            width: 160,
            sortable: true,
            cellRenderer: (params) => moment(params.value).format("YYYY-MM-DD HH:mm")
        },
        {
            headerName: t("End Date"),
            field: "endDateTime",
            width: 160,
            cellRenderer: (params) => moment(params.value).format("YYYY-MM-DD HH:mm")
        },
        {
            headerName: t("Glance Views"),
            field: "glanceViews",
            width: 130,
            sortable: true,
            cellRenderer: (params) => (params.value || 0).toLocaleString()
        },
        {
            headerName: t("Units Sold"),
            field: "unitsSold",
            width: 120,
            sortable: true,
            cellRenderer: (params) => (params.value || 0).toLocaleString()
        },
        {
            headerName: t("Conv. Rate"),
            field: "conversionRate",
            width: 120,
            sortable: true,
            cellRenderer: (params) => `${params.value || 0}%`
        },
        {
            headerName: t("Sales"),
            field: "revenue",
            width: 140,
            flex: 1,
            sortable: true,
            cellRenderer: (params) => CurrencyCode(params.value || 0, currencyCode)
        }
    ], [currencyCode, t]);

    const detailCellRenderer = useCallback(
        (params) => (
            <div style={{
                padding: "16px 20px",
                background: isDark ? "rgba(20, 24, 33, 0.5)" : "#f8f9fa",
                borderLeft: "3px solid #1A9FD4",
                borderTop: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid #e2e8f0",
                borderRight: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid #e2e8f0",
                borderBottom: isDark ? "1px solid rgba(255, 255, 255, 0.08)" : "1px solid #e2e8f0",
                borderRadius: "0 0 12px 12px",
                marginTop: "-1px"
            }}>
                <h6 className="mb-3 font-semibold" style={{ color: isDark ? "rgba(255, 255, 255, 0.7)" : "#6c757d" }}>Products in Deal: {params.data.promotionName}</h6>
                <DealsProductGrid data={params?.data?.includedProducts} />
            </div>
        ),
        [isDark]
    );
    const detailCellRendererParams = { detailGridOptions: {} };

    return (
        <div className="deals-dashboard-container">
            <Filter nameShow={false} dateShow={false} profileShow={true} />

            <div className="middle_container">

                {/* ── GLOBAL FILTERS: Sticky Header ── */}
                <div
                    className={`glass-sticky-header ${!isMobile ? "sticky-top" : ""}`}
                    style={{
                        padding: isMobile ? "12px 14px" : "10px 24px",
                        zIndex: 90,
                        position: isMobile ? "relative" : "sticky",
                        top: 0,
                        marginLeft: 0,
                        marginRight: 0,
                        marginTop: "-10px",
                        marginBottom: "20px",
                        width: "100%"
                    }}
                >
                    {/* Grid Container for responsive layout */}
                    <div className="flex flex-wrap items-center gap-[12px] w-full">
                        {/* Search Option */}
                        <div
                            id="deals-search"
                            className="search_option m-0 flex items-center relative"
                            style={{
                                flex: isMobile ? "1 1 100%" : "1 1 260px",
                                maxWidth: isMobile ? "100%" : "280px",
                                height: "40px",
                                border: `1px solid ${isDark ? "rgba(255,255,255,0.08)" : "#e2e8f0"}`,
                                background: isDark ? "rgba(255, 255, 255, 0.04)" : "#F1F5F9",
                                borderRadius: 6,
                                paddingLeft: 12
                            }}
                        >
                            <Input
                                type="text"
                                placeholder={isVendor ? t("Search ASIN, SKU, or product...") : t("Search deals, IDs, ASINs...")}
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                onKeyDown={handleSearch}
                                className="flex-grow w-full h-[40px] border-0 focus-visible:ring-0 focus-visible:ring-offset-0 bg-transparent shadow-none px-0"
                                style={{ paddingRight: search ? "30px" : "10px" }}
                            />
                            {search && (
                                <MdOutlineClose
                                    onClick={() => setSearch("")}
                                    style={{
                                        position: "absolute",
                                        right: "10px",
                                        cursor: "pointer",
                                        color: "var(--text-secondary)",
                                        fontSize: "18px",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        opacity: 0.7,
                                        transition: "opacity 0.2s"
                                    }}
                                    onMouseEnter={(e) => e.target.style.opacity = 1}
                                    onMouseLeave={(e) => e.target.style.opacity = 0.7}
                                />
                            )}
                        </div>

                        {/* Right-aligned filters group */}
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginLeft: isMobile ? "0" : "auto", justifyContent: isMobile ? "flex-start" : "flex-end", flex: isMobile ? "1 1 100%" : "1 1 auto", width: isMobile ? "100%" : "auto" }}>
                            {/* Date Picker */}
                            <div id="deals-date-picker" style={{ flex: isMobile ? "1 1 100%" : "0 0 240px", width: isMobile ? "100%" : "240px" }}>
                                <DateRangePicker
                                    className="w-full"
                                    style={{ width: "100%", height: "40px" }}
                                    ranges={predefinedRanges}
                                    value={date || []}
                                    placeholder={t("Select Date")}
                                    onChange={handleDateChange}
                                    placement={isMobile ? "bottomStart" : "bottomEnd"}
                                    format="yyyy-MM-dd"
                                    cleanable={true}
                                />
                            </div>

                            {!isVendor && (
                            <>
                            {/* Status Dropdown */}
                            <div id="deals-status" style={{ flex: isMobile ? "1 1 100%" : "0 0 150px", width: isMobile ? "100%" : "150px" }}>
                                <Select
                                    value={status === "" || status === undefined ? "__all_status" : status}
                                    onValueChange={(val) => handleStatusChange({ target: { value: val === "__all_status" ? "" : val } })}
                                >
                                    <SelectTrigger className="h-10 text-[13px] font-medium bg-white dark:bg-transparent border-slate-300 dark:border-slate-700 rounded-md shadow-sm w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {statusOptions.map((opt) => (
                                            <SelectItem key={opt.value || "__all_status"} value={opt.value || "__all_status"}>
                                                {opt.label}
                                            </SelectItem>
                                        ))}
                                     </SelectContent>
                                </Select>
                            </div>

                            {/* Type Dropdown */}
                            <div id="deals-type" style={{ flex: isMobile ? "1 1 100%" : "0 0 150px", width: isMobile ? "100%" : "150px" }}>
                                <Select
                                    value={type === "" || type === undefined ? "__all_type" : type}
                                    onValueChange={(val) => setType(val === "__all_type" ? "" : val)}
                                >
                                    <SelectTrigger className="h-10 text-[13px] font-medium bg-white dark:bg-transparent border-slate-300 dark:border-slate-700 rounded-md shadow-sm w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {typeOptions.map((opt) => (
                                            <SelectItem key={opt.value || "__all_type"} value={opt.value || "__all_type"}>
                                                {opt.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                            </>
                            )}
                        </div>
                    </div>
                </div>

                {isVendor && (
                    <div
                        className="mb-3 px-4 py-2.5 rounded-lg text-xs font-medium"
                        style={{
                            background: isDark ? "rgba(26, 159, 212, 0.12)" : "#E0F4FD",
                            color: isDark ? "#7dd3fc" : "#0369a1",
                            border: isDark ? "1px solid rgba(26, 159, 212, 0.25)" : "1px solid #bae6fd",
                        }}
                    >
                        {t("Vendor Deal Window Analysis: Comparing Vendor sales and ad spend over your selected deal dates against the immediately preceding baseline period.")}
                        {stats?.window?.baselineStartStr && stats?.window?.baselineEndStr && (
                            <span className="ml-1.5 font-semibold">
                                ({t("Baseline")}: {stats.window.baselineStartStr} – {stats.window.baselineEndStr})
                            </span>
                        )}
                    </div>
                )}

                <div id="deals-stats" className="deals-stats-row">
                    {isVendor ? (
                        <>
                            <div className="stat-card sales">
                                <div className="stat-icon-wrapper">
                                    <FiTrendingUp className="stat-icon" />
                                </div>
                                <div className="stat-content">
                                    <div className="stat-label">{t("Deal Window Sales")}</div>
                                    <div className="stat-value">{CurrencyCode(stats.totalSales || 0, currencyCode)}</div>
                                </div>
                            </div>
                            <div className="stat-card units">
                                <div className="stat-icon-wrapper">
                                    <FiBox className="stat-icon" />
                                </div>
                                <div className="stat-content">
                                    <div className="stat-label">{t("Units Sold")}</div>
                                    <div className="stat-value">{Number(stats.totalUnits || 0).toLocaleString()}</div>
                                </div>
                            </div>
                            <div className="stat-card views">
                                <div className="stat-icon-wrapper">
                                    <FiActivity className="stat-icon" />
                                </div>
                                <div className="stat-content">
                                    <div className="stat-label">{t("Deal Ad Spend")}</div>
                                    <div className="stat-value">{CurrencyCode(stats.totalAdSpend || 0, currencyCode)}</div>
                                </div>
                            </div>
                            <div className="stat-card conversion">
                                <div className="stat-icon-wrapper">
                                    <FiTrendingUp className="stat-icon" />
                                </div>
                                <div className="stat-content">
                                    <div className="stat-label">{t("Sales Uplift")}</div>
                                    <div
                                        className="stat-value"
                                        title={stats.salesUpliftPct === null || stats.salesUpliftPct === undefined ? t("No sales in baseline period") : undefined}
                                    >
                                        {stats.salesUpliftPct === null || stats.salesUpliftPct === undefined
                                            ? t("New")
                                            : Number(stats.salesUpliftPct || 0) > 0
                                                ? `+${stats.salesUpliftPct}%`
                                                : `${stats.salesUpliftPct || 0}%`}
                                    </div>
                                    <div style={{ fontSize: 11, color: "var(--text-secondary)", marginTop: 2 }}>
                                        {t("Baseline")}: {CurrencyCode(stats.baselineSales || 0, currencyCode)}
                                    </div>
                                </div>
                            </div>
                        </>
                    ) : (
                        <>
                    <div className="stat-card sales">
                        <div className="stat-icon-wrapper">
                            <FiTrendingUp className="stat-icon" />
                        </div>
                        <div className="stat-content">
                            <div className="stat-label">{t("Total Sales")}</div>
                            <div className="stat-value">{CurrencyCode(stats.totalSales, currencyCode)}</div>
                        </div>
                    </div>
                    <div className="stat-card units">
                        <div className="stat-icon-wrapper">
                            <FiBox className="stat-icon" />
                        </div>
                        <div className="stat-content">
                            <div className="stat-label">{t("Units Sold")}</div>
                            <div className="stat-value">{stats.totalUnits.toLocaleString()}</div>
                        </div>
                    </div>
                    <div className="stat-card views">
                        <div className="stat-icon-wrapper">
                            <FiEye className="stat-icon" />
                        </div>
                        <div className="stat-content">
                            <div className="stat-label">{t("Glance Views")}</div>
                            <div className="stat-value">{stats.totalViews.toLocaleString()}</div>
                        </div>
                    </div>
                    <div className="stat-card conversion">
                        <div className="stat-icon-wrapper">
                            <FiActivity className="stat-icon" />
                        </div>
                        <div className="stat-content">
                            <div className="stat-label">{t("Avg. Conv. Rate")}</div>
                            <div className="stat-value">{stats.conversionRate}%</div>
                        </div>
                    </div>
                        </>
                    )}
                </div>

                {/* Glass Grid Container with rounded table */}
                <div className="glass-grid-container overflow-hidden">
                    {/* Grid Header */}
                    <div className="flex items-center justify-between px-4 py-3 border-bottom">
                        <div className="flex items-center gap-2">
                            <h5 className="m-0 font-bold">
                                {t("Deals")}
                            </h5>
                            {totalRecords > 0 && (
                                <span style={{
                                    fontSize: 11, fontWeight: 600,
                                    background: "#E0F4FD", color: "#1A9FD4",
                                    padding: "2px 8px", borderRadius: 20,
                                }}>
                                    {totalRecords} {t("deals")}
                                </span>
                            )}
                        </div>

                        {/* Export Button */}
                        <div style={{ flex: "0 0 auto" }}>
                            <AppTooltip text={t("Export to Excel")} arrow placement="top">
                                <Button
                                    variant="outline"
                                    onClick={handleExport}
                                    className="h-[36px] bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 dark:bg-transparent dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 px-4 font-medium rounded-md shadow-sm"
                                    style={{ flexGrow: isMobile ? 1 : 0 }}
                                >
                                    {t("Export")}
                                </Button>
                            </AppTooltip>
                        </div>
                    </div>

                    {/* Grid Table */}
                    <div id="deals-main-table" className="data_table position-relative" style={{ padding: "0 14px 14px 14px" }}>
                        <AgTable gridRef={gridRef}
                            loading={!isFilterReady || loading}
                            onRefresh={() => loadDeals(true)}
                            columnDefs={isVendor ? vendorColumnDefs : columnDefs}
                            rowData={deals}
                            totalRecords={totalRecords}
                            currentPage={pageNo}
                            perPage={perPage}
                            onPageChange={setPageNo}
                            onPerPageChange={setPerPage}
                            onSortChanged={(params) => {
                                const sortModel = params.api.getColumnState().filter(s => s.sort !== null);
                                if (sortModel.length > 0) {
                                    setSortColumn(sortModel[0].colId);
                                    setSortOrder(sortModel[0].sort);
                                }
                            }}
                            masterDetail={!isVendor}
                            detailCellRenderer={detailCellRenderer}
                            detailCellRendererParams={detailCellRendererParams}
                            isRowMaster={(row) => !isVendor && Boolean(row?.includedProducts?.length > 0)}
                            getRowHeight={(params) => {
                                // Automatically adjust the height of the expanded accordion row
                                if (params.node && params.node.detail) {
                                    const productsCount = params.data?.includedProducts?.length || 1;
                                    // 40px Header + 50px per product + 80px extra combined frame padding/margins
                                    return (productsCount * 50) + 120;
                                }
                                return undefined; // use standard rowHeight for normal rows
                            }}
                        />
                    </div>
                </div>
            </div>
        </div>
    );
};

export default DealsDashboard;
