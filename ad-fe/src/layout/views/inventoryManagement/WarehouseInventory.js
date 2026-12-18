import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
    ApiGetWarehouseInventorySummary,
    ApiGetWarehouseInventoryLedger,
    ApiSyncWarehouseInventory,
    ApiSyncVendorInventory
} from "../../../api-wrapper/inventoryManagement/ApiInventoryManagement";
import useSpConnection from "../../../helper/hooks/useSpConnection";
import Toast from "../../../common/helper/toast/Toast";
import {
    Warehouse,
    Building2,
    RefreshCw,
    Search,
    CheckCircle2,
    AlertTriangle,
    Clock,
    History,
    Boxes,
    X,
    Layers,
    ShieldCheck,
    TrendingUp,
    Info
} from "lucide-react";
import moment from "moment";

export default function WarehouseInventory() {
    const { t } = useTranslation();
    const { isVendor, profileId } = useSpConnection();

    // Data States
    const [loading, setLoading] = useState(false);
    const [stockData, setStockData] = useState([]);
    const [searchQuery, setSearchQuery] = useState("");
    const [selectedFC, setSelectedFC] = useState("ALL");
    const [selectedState, setSelectedState] = useState("ALL");
    const [selectedDisposition, setSelectedDisposition] = useState("ALL");
    const [selectedStatus, setSelectedStatus] = useState("ALL");

    // History Modal State
    const [selectedItemForHistory, setSelectedItemForHistory] = useState(null);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [historyLedger, setHistoryLedger] = useState([]);
    const [autoSyncMessage, setAutoSyncMessage] = useState("");
    const autoSyncRef = useRef({ tries: 0, timer: null });

    // Sync Modal State
    const [isSyncModalOpen, setIsSyncModalOpen] = useState(false);
    const [syncing, setSyncing] = useState(false);
    const [syncStartDate, setSyncStartDate] = useState(moment().subtract(6, "months").format("YYYY-MM-DD"));
    const [vendorReportPeriod, setVendorReportPeriod] = useState("DAY");
    const [vendorPeriodDate, setVendorPeriodDate] = useState(moment().subtract(1, "day").format("YYYY-MM-DD"));

    // Fetch warehouse stock summary
    const fetchWarehouseSummary = useCallback(async () => {
        if (!profileId) return;
        setLoading(true);
        try {
            const res = await ApiGetWarehouseInventorySummary({
                profileId: Number(profileId),
                ...(isVendor ? { reportPeriod: "DAY" } : {})
            });
            if (res && res.isSuccess && res.syncInProgress && isVendor) {
                // Amazon report is being built. Check again in a short while.
                if (autoSyncRef.current.tries < 12 && !autoSyncRef.current.timer) {
                    autoSyncRef.current.tries += 1;
                    setAutoSyncMessage(t("Vendor Central sync started. Data will appear here shortly."));
                    autoSyncRef.current.timer = setTimeout(() => {
                        autoSyncRef.current.timer = null;
                        fetchWarehouseSummary();
                    }, 20000);
                }
                setStockData([]);
            } else if (res && (res.isSuccess === true || res.success === true)) {
                autoSyncRef.current.tries = 0;
                setAutoSyncMessage("");
                setStockData(res.data || []);
            } else {
                if (isVendor && res?.message) {
                    setAutoSyncMessage(res.message);
                }
                setStockData([]);
            }
        } catch (err) {
            console.error("Error fetching warehouse summary:", err);
            Toast.error(t("Failed to load warehouse inventory summary"));
        } finally {
            setLoading(false);
        }
    }, [isVendor, profileId, t]);

    useEffect(() => {
        const autoSyncState = autoSyncRef.current;
        autoSyncState.tries = 0;
        setAutoSyncMessage("");
        setStockData([]);
        setSelectedFC("ALL");
        setSelectedState("ALL");
        setSelectedDisposition("ALL");
        setSelectedStatus("ALL");
        setSearchQuery("");
        if (autoSyncState.timer) {
            clearTimeout(autoSyncState.timer);
            autoSyncState.timer = null;
        }
        if (profileId) {
            fetchWarehouseSummary();
        }
        return () => {
            if (autoSyncState.timer) {
                clearTimeout(autoSyncState.timer);
                autoSyncState.timer = null;
            }
        };
    }, [fetchWarehouseSummary, profileId]);

    // Fetch chronological ledger for a specific product & warehouse
    const openLedgerModal = async (item) => {
        setSelectedItemForHistory(item);
        setHistoryLoading(true);
        try {
            const res = await ApiGetWarehouseInventoryLedger({
                profileId: Number(profileId),
                asin: item.asin,
                fnsku: item.fnsku,
                sku: item.sku,
                fulfillmentCenter: item.fulfillmentCenter,
                disposition: item.disposition
            });
            if (res && (res.isSuccess === true || res.success === true)) {
                setHistoryLedger(res.data || []);
            } else {
                setHistoryLedger([]);
            }
        } catch (err) {
            console.error("Error fetching ledger history:", err);
            Toast.error(t("Failed to load warehouse ledger history"));
        } finally {
            setHistoryLoading(false);
        }
    };

    // Trigger on-demand sync or recalculation
    const handleTriggerSync = async (recalculateOnly = false) => {
        setSyncing(true);
        try {
            const payload = isVendor
                ? {
                    profileId: Number(profileId),
                    reportPeriod: vendorReportPeriod,
                    ...(vendorReportPeriod === "DAY" ? {} : { periodDate: vendorPeriodDate })
                }
                : {
                    profileId: Number(profileId),
                    recalculateOnly: Boolean(recalculateOnly),
                    ...(recalculateOnly ? {} : { startDate: syncStartDate })
                };
            const res = isVendor
                ? await ApiSyncVendorInventory(payload)
                : await ApiSyncWarehouseInventory(payload);
            if (res && (res.isSuccess === true || res.success === true)) {
                Toast.success(res.message || t("Sync operation started successfully"));
                setIsSyncModalOpen(false);
                await fetchWarehouseSummary();
            } else {
                Toast.error(res?.message || t("Sync operation failed"));
            }
        } catch (err) {
            console.error("Sync trigger error:", err);
            Toast.error(t("Failed to trigger warehouse sync"));
        } finally {
            setSyncing(false);
        }
    };

    // Filter Options
    const uniqueFCs = useMemo(() => {
        const set = new Set(stockData.map(d => (isVendor ? d.warehouse : d.fulfillmentCenter)).filter(Boolean));
        return Array.from(set).sort();
    }, [stockData, isVendor]);

    const uniqueStates = useMemo(() => {
        const set = new Set(stockData.map(d => d.state).filter(Boolean));
        return Array.from(set).sort();
    }, [stockData]);

    const uniqueDispositions = useMemo(() => {
        const set = new Set(stockData.map(d => d.disposition).filter(Boolean));
        return Array.from(set).sort();
    }, [stockData]);

    // Filtered Table Data
    const filteredData = useMemo(() => {
        return stockData.filter(item => {
            const q = searchQuery.toLowerCase().trim();
            const matchesSearch =
                !q ||
                (item.title && item.title.toLowerCase().includes(q)) ||
                (item.sku && item.sku.toLowerCase().includes(q)) ||
                (item.asin && item.asin.toLowerCase().includes(q)) ||
                (item.fnsku && item.fnsku.toLowerCase().includes(q)) ||
                (item.fulfillmentCenter && item.fulfillmentCenter.toLowerCase().includes(q)) ||
                (item.warehouse && item.warehouse.toLowerCase().includes(q)) ||
                (item.city && item.city.toLowerCase().includes(q)) ||
                (item.state && item.state.toLowerCase().includes(q));

            const matchesFC = selectedFC === "ALL" || (isVendor ? item.warehouse : item.fulfillmentCenter) === selectedFC;
            const matchesState = selectedState === "ALL" || item.state === selectedState;
            const matchesDisposition = selectedDisposition === "ALL" || item.disposition === selectedDisposition;
            const matchesStatus =
                selectedStatus === "ALL" ||
                (isVendor
                    ? selectedStatus === "LOW"
                        ? item.status === "LOW" || item.status === "MEDIUM"
                        : item.status === selectedStatus
                    : item.reconciliationStatus === selectedStatus);

            return matchesSearch && matchesFC && matchesState && matchesDisposition && matchesStatus;
        });
    }, [stockData, searchQuery, selectedFC, selectedState, selectedDisposition, selectedStatus, isVendor]);

    // Vendor warehouse metrics (Amazon does not give a per-FC breakdown)
    const vendorMetrics = useMemo(() => {
        const total = (key) => stockData.reduce((acc, curr) => acc + (Number(curr?.[key]) || 0), 0);
        return {
            sellableOnHand: total("sellableOnHand"),
            openPOInbound: total("openPOInbound"),
            unsellableOnHand: total("unsellableOnHand"),
            netReceived: total("netReceived"),
            skuCount: stockData.length,
            currencyCode: stockData.find(d => d.currencyCode)?.currencyCode || "INR",
        };
    }, [stockData]);

    // Aggregate Summary Cards Metrics
    const metrics = useMemo(() => {
        const totalUnits = stockData.reduce((acc, curr) => acc + (curr.calculatedEndingBalance || 0), 0);
        const uniqueProducts = new Set(stockData.map(d => d.fnsku)).size;
        const activeFCs = new Set(stockData.map(d => d.fulfillmentCenter)).size;
        const matchedCount = stockData.filter(d => d.reconciliationStatus === "MATCHED").length;
        const matchedRate = stockData.length > 0 ? Math.round((matchedCount / stockData.length) * 100) : 100;

        return {
            totalUnits,
            uniqueProducts,
            activeFCs,
            matchedRate
        };
    }, [stockData]);

    return (
        <div className="space-y-6 max-w-full overflow-x-hidden font-sans">
            {/* Page Header */}
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 bg-white dark:bg-zinc-900 p-5 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-sm">
                <div>
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 bg-blue-50 dark:bg-blue-950/50 rounded-xl text-blue-600 dark:text-blue-400">
                            <Warehouse className="w-6 h-6" />
                        </div>
                        <div>
                            <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                                {t("Warehouse Inventory & Reconciliation")}
                            </h1>
                            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                                {isVendor
                                    ? t("Vendor Central stock per ASIN: sellable, open PO inbound, unsellable, net received and aged units.")
                                    : t("Amazon-reconciled inventory breakdown across fulfillment centers with chronological movement auditing.")}
                            </p>
                        </div>
                    </div>
                </div>

                <div className="flex items-center gap-2.5">
                    <button
                        onClick={() => fetchWarehouseSummary()}
                        disabled={loading}
                        className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-zinc-300 bg-slate-100 hover:bg-slate-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 rounded-xl transition shadow-xs"
                    >
                        <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
                        {t("Refresh")}
                    </button>

                    <button
                        onClick={() => setIsSyncModalOpen(true)}
                        className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition shadow-xs"
                    >
                        <Layers className="w-3.5 h-3.5" />
                        {t("Sync / Recalculate")}
                    </button>
                </div>
            </div>

            {isVendor && autoSyncMessage && (
                <div className="flex items-center gap-2 p-3 rounded-xl border border-blue-200 dark:border-blue-900/50 bg-blue-50 dark:bg-blue-950/30 text-blue-800 dark:text-blue-300 text-xs">
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    {autoSyncMessage}
                </div>
            )}

            {/* Metrics Overview Cards */}
            <div id="warehouse-kpi-cards" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-xs flex items-center justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                            {isVendor ? t("Sellable On Hand") : t("Total Warehouse Stock")}
                        </p>
                        <h3 className="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">
                            {(isVendor ? vendorMetrics.sellableOnHand : metrics.totalUnits).toLocaleString()}
                        </h3>
                        <p className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1 mt-0.5">
                            <TrendingUp className="w-3 h-3" />
                            {isVendor ? t("Units Amazon can sell now") : t("Across all Amazon fulfillment centers")}
                        </p>
                    </div>
                    <div className="p-3 bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-400 rounded-xl">
                        <Boxes className="w-6 h-6" />
                    </div>
                </div>

                <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-xs flex items-center justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                            {isVendor ? t("Open PO Inbound") : t("Active Fulfillment Centers")}
                        </p>
                        <h3 className="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">
                            {isVendor
                                ? vendorMetrics.openPOInbound.toLocaleString()
                                : <>{metrics.activeFCs} <span className="text-xs font-normal text-slate-400">{t("FCs")}</span></>}
                        </h3>
                        <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                            {isVendor ? t("Units on open purchase orders") : t("Mapped to cities & states")}
                        </p>
                    </div>
                    <div className="p-3 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 rounded-xl">
                        <Building2 className="w-6 h-6" />
                    </div>
                </div>

                <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-xs flex items-center justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                            {isVendor ? t("Unsellable On Hand") : t("Tracked Products / FNSKUs")}
                        </p>
                        <h3 className="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">
                            {isVendor ? vendorMetrics.unsellableOnHand.toLocaleString() : metrics.uniqueProducts}
                        </h3>
                        <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                            {isVendor ? t("Units Amazon cannot sell") : t("Unique catalog identities")}
                        </p>
                    </div>
                    <div className="p-3 bg-violet-50 dark:bg-violet-950/40 text-violet-600 dark:text-violet-400 rounded-xl">
                        <Layers className="w-6 h-6" />
                    </div>
                </div>

                <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-xs flex items-center justify-between">
                    <div>
                        <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                            {isVendor ? t("Net Received") : t("Reconciliation Rate")}
                        </p>
                        <h3 className="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">
                            {isVendor ? vendorMetrics.netReceived.toLocaleString() : <>{metrics.matchedRate}%</>}
                        </h3>
                        <p className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1 mt-0.5">
                            <ShieldCheck className="w-3 h-3" />
                            {isVendor ? t("Units received in the report period") : t("Amazon Ledger Verified")}
                        </p>
                    </div>
                    <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 rounded-xl">
                        <CheckCircle2 className="w-6 h-6" />
                    </div>
                </div>
            </div>

            {/* Filter & Search Bar */}
            <div id="warehouse-filters" className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-xs space-y-3">
                <div className="flex flex-col md:flex-row gap-3 items-center justify-between">
                    {/* Search Input */}
                    <div className="relative w-full md:w-80">
                        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                            type="text"
                            placeholder={t("Search Product, SKU, ASIN, FC...")}
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            className="w-full pl-9 pr-4 py-2 text-xs rounded-xl bg-slate-50 dark:bg-zinc-800/80 border border-slate-200 dark:border-zinc-700/80 focus:outline-hidden focus:ring-2 focus:ring-blue-500 text-slate-900 dark:text-white"
                        />
                        {searchQuery && (
                            <button onClick={() => setSearchQuery("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                                <X className="w-3.5 h-3.5" />
                            </button>
                        )}
                    </div>

                    {/* Filter Selects */}
                    <div className="flex flex-wrap gap-2.5 items-center w-full md:w-auto">
                        {/* FC / Warehouse Filter (Seller always; Vendor only when multiple warehouses e.g. Direct Fulfillment exist) */}
                        {(!isVendor || uniqueFCs.length > 1) && (
                            <select
                                value={selectedFC}
                                onChange={(e) => setSelectedFC(e.target.value)}
                                className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                            >
                                <option value="ALL">{t("All Warehouses")} ({uniqueFCs.length})</option>
                                {uniqueFCs.map(fc => (
                                    <option key={fc} value={fc}>{fc}</option>
                                ))}
                            </select>
                        )}

                        {/* State Filter (Seller FBA only) */}
                        {!isVendor && (
                            <select
                                value={selectedState}
                                onChange={(e) => setSelectedState(e.target.value)}
                                className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                            >
                                <option value="ALL">{t("All States")} ({uniqueStates.length})</option>
                                {uniqueStates.map(st => (
                                    <option key={st} value={st}>{st}</option>
                                ))}
                            </select>
                        )}

                        {/* Disposition Filter (Seller FBA only) */}
                        {!isVendor && (
                            <select
                                value={selectedDisposition}
                                onChange={(e) => setSelectedDisposition(e.target.value)}
                                className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                            >
                                <option value="ALL">{t("All Dispositions")}</option>
                                {uniqueDispositions.map(disp => (
                                    <option key={disp} value={disp}>{disp}</option>
                                ))}
                            </select>
                        )}

                        {/* Status Filter */}
                        <select
                            value={selectedStatus}
                            onChange={(e) => setSelectedStatus(e.target.value)}
                            className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                        >
                            <option value="ALL">{t("All Statuses")}</option>
                            {isVendor ? (
                                <>
                                    <option value="HEALTHY">{t("Healthy")}</option>
                                    <option value="LOW">{t("Low")}</option>
                                    <option value="OUT_OF_STOCK">{t("Out of Stock")}</option>
                                </>
                            ) : (
                                <>
                                    <option value="MATCHED">{t("Matched")}</option>
                                    <option value="MISMATCH">{t("Discrepancy")}</option>
                                    <option value="PENDING_RECONCILIATION">{t("Pending")}</option>
                                </>
                            )}
                        </select>

                        {(selectedFC !== "ALL" || selectedState !== "ALL" || selectedDisposition !== "ALL" || selectedStatus !== "ALL" || searchQuery) && (
                            <button
                                onClick={() => {
                                    setSelectedFC("ALL");
                                    setSelectedState("ALL");
                                    setSelectedDisposition("ALL");
                                    setSelectedStatus("ALL");
                                    setSearchQuery("");
                                }}
                                className="px-2.5 py-2 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-xl transition"
                            >
                                {t("Reset")}
                            </button>
                        )}
                    </div>
                </div>
            </div>

            {/* Main Warehouse Inventory Table */}
            <div id="warehouse-main-grid" className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-xs overflow-hidden">
                <div className="overflow-x-auto">
                    {isVendor ? (
                    <table className="w-full text-left text-xs text-slate-700 dark:text-zinc-300">
                        <thead className="text-[11px] uppercase tracking-wider bg-slate-50 dark:bg-zinc-800/60 text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                            <tr>
                                <th className="px-4 py-3 font-semibold">{t("Product & Identifier")}</th>
                                <th className="px-4 py-3 font-semibold">{t("Warehouse")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Sellable On Hand")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Open PO Inbound")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Unsellable On Hand")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Net Received")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Aged 90+ Days")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Unfilled Orders")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Total Available")}</th>
                                <th className="px-4 py-3 font-semibold text-center">{t("Status")}</th>
                                <th className="px-4 py-3 font-semibold text-center">{t("Audit")}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/60 font-medium">
                            {loading ? (
                                <tr>
                                    <td colSpan="11" className="px-4 py-12 text-center text-slate-400">
                                        <div className="flex flex-col items-center justify-center gap-2">
                                            <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
                                            <span>{t("Loading vendor warehouse data...")}</span>
                                        </div>
                                    </td>
                                </tr>
                            ) : filteredData.length === 0 ? (
                                <tr>
                                    <td colSpan="11" className="px-4 py-12 text-center text-slate-400">
                                        <div className="flex flex-col items-center justify-center gap-2">
                                            <Boxes className="w-8 h-8 text-slate-300 dark:text-zinc-600" />
                                            <p className="text-sm font-semibold text-slate-600 dark:text-zinc-300">{t("No vendor warehouse records found")}</p>
                                            <p className="text-xs text-slate-400">{t("Run a sync to load Vendor Central inventory.")}</p>
                                        </div>
                                    </td>
                                </tr>
                            ) : (
                                filteredData.map((row, idx) => (
                                    <tr key={`${row.asin}_${idx}`} className="hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition">
                                        <td className="px-4 py-3 max-w-xs">
                                            <div className="font-semibold text-slate-900 dark:text-white truncate" title={row.title}>
                                                {row.title || row.sku}
                                            </div>
                                            <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                                                {row.asin && (
                                                    <span className="bg-slate-100 dark:bg-zinc-800 px-1.5 py-0.5 rounded font-mono font-bold text-slate-700 dark:text-zinc-300">
                                                        {row.asin}
                                                    </span>
                                                )}
                                                <span>·</span>
                                                <span className="font-mono text-[10px]">{row.sku}</span>
                                            </div>
                                        </td>

                                        <td className="px-4 py-3">
                                            <div className="flex items-center gap-1.5">
                                                <span className="px-2 py-0.5 rounded-lg bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-bold font-mono text-xs">
                                                    {row.warehouse}
                                                </span>
                                                <span className="text-[11px] text-slate-400 dark:text-zinc-500 font-normal">
                                                    {row.fulfillmentType !== "VENDOR" && `(${row.fulfillmentType})`}
                                                </span>
                                            </div>
                                            {row.reportDate && (
                                                <div className="text-[10px] text-slate-400 dark:text-zinc-500 mt-0.5">{row.reportDate}</div>
                                            )}
                                        </td>

                                        <td className="px-3 py-3 text-right">
                                            <div className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{Number(row.sellableOnHand || 0).toLocaleString()}</div>
                                            {Number(row.sellableOnHandCost || 0) > 0 && (
                                                <div className="text-[10px] text-slate-400">{Number(row.sellableOnHandCost).toLocaleString()} {row.currencyCode}</div>
                                            )}
                                        </td>

                                        <td className="px-3 py-3 text-right">
                                            <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">{Number(row.openPOInbound || 0).toLocaleString()}</span>
                                        </td>

                                        <td className="px-3 py-3 text-right">
                                            <div className="font-mono font-bold text-amber-600 dark:text-amber-400">{Number(row.unsellableOnHand || 0).toLocaleString()}</div>
                                            {Number(row.unsellableOnHandCost || 0) > 0 && (
                                                <div className="text-[10px] text-slate-400">{Number(row.unsellableOnHandCost).toLocaleString()} {row.currencyCode}</div>
                                            )}
                                        </td>

                                        <td className="px-3 py-3 text-right">
                                            <div className="font-mono font-bold text-slate-800 dark:text-zinc-200">{Number(row.netReceived || 0).toLocaleString()}</div>
                                            {Number(row.netReceivedCost || 0) > 0 && (
                                                <div className="text-[10px] text-slate-400">{Number(row.netReceivedCost).toLocaleString()} {row.currencyCode}</div>
                                            )}
                                        </td>

                                        <td className="px-3 py-3 text-right">
                                            <div className="font-mono font-bold text-rose-600 dark:text-rose-400">{Number(row.aged90Plus || 0).toLocaleString()}</div>
                                            {Number(row.aged90PlusCost || 0) > 0 && (
                                                <div className="text-[10px] text-slate-400">{Number(row.aged90PlusCost).toLocaleString()} {row.currencyCode}</div>
                                            )}
                                        </td>

                                        <td className="px-3 py-3 text-right font-mono font-bold text-slate-700 dark:text-zinc-300">
                                            {Number(row.unfilledOrders || 0).toLocaleString()}
                                        </td>

                                        <td className="px-3 py-3 text-right">
                                            <span className="font-bold font-mono text-sm px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-900 dark:text-white">
                                                {Number(row.totalStock || 0).toLocaleString()}
                                            </span>
                                        </td>

                                        <td className="px-4 py-3 text-center">
                                            {row.status === "OUT_OF_STOCK" ? (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/40">
                                                    <AlertTriangle className="w-3 h-3" /> {t("OUT OF STOCK")}
                                                </span>
                                            ) : row.status === "LOW" || row.status === "MEDIUM" ? (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/40">
                                                    <Clock className="w-3 h-3" /> {t("LOW")}
                                                </span>
                                            ) : (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/40">
                                                    <CheckCircle2 className="w-3 h-3" /> {t("HEALTHY")}
                                                </span>
                                            )}
                                        </td>

                                        <td className="px-4 py-3 text-center">
                                            <button
                                                onClick={() => openLedgerModal(row)}
                                                className="p-1.5 text-slate-500 hover:text-blue-600 dark:text-zinc-400 dark:hover:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/50 rounded-lg transition"
                                                title={t("View Vendor Stock History")}
                                            >
                                                <History className="w-4 h-4" />
                                            </button>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                    ) : (
                    <table className="w-full text-left text-xs text-slate-700 dark:text-zinc-300">
                        <thead className="text-[11px] uppercase tracking-wider bg-slate-50 dark:bg-zinc-800/60 text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                            <tr>
                                <th className="px-4 py-3 font-semibold">{t("Product & Identifier")}</th>
                                <th className="px-4 py-3 font-semibold">{t("Warehouse (FC)")}</th>
                                <th className="px-4 py-3 font-semibold">{t("Location")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Opening")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Inbound (+)")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Purchases (-)")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Returns (+)")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Transfers")}</th>
                                <th className="px-3 py-3 font-semibold text-right">{t("Ending Qty")}</th>
                                <th className="px-4 py-3 font-semibold text-center">{t("Status")}</th>
                                <th className="px-4 py-3 font-semibold text-center">{t("Confidence")}</th>
                                <th className="px-4 py-3 font-semibold text-center">{t("Audit")}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/60 font-medium">
                            {loading ? (
                                <tr>
                                    <td colSpan="12" className="px-4 py-12 text-center text-slate-400">
                                        <div className="flex flex-col items-center justify-center gap-2">
                                            <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
                                            <span>{t("Loading warehouse inventory data...")}</span>
                                        </div>
                                    </td>
                                </tr>
                            ) : filteredData.length === 0 ? (
                                <tr>
                                    <td colSpan="12" className="px-4 py-12 text-center text-slate-400">
                                        <div className="flex flex-col items-center justify-center gap-2">
                                            <Boxes className="w-8 h-8 text-slate-300 dark:text-zinc-600" />
                                            <p className="text-sm font-semibold text-slate-600 dark:text-zinc-300">{t("No warehouse inventory records found")}</p>
                                            <p className="text-xs text-slate-400">{t("Try adjusting your filters or run a backfill sync.")}</p>
                                        </div>
                                    </td>
                                </tr>
                            ) : (
                                filteredData.map((row, idx) => (
                                    <tr key={`${row.fnsku}_${row.fulfillmentCenter}_${row.disposition}_${idx}`} className="hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition">
                                        {/* Product Info */}
                                        <td className="px-4 py-3 max-w-xs">
                                            <div className="font-semibold text-slate-900 dark:text-white truncate" title={row.title}>
                                                {row.title || row.sku}
                                            </div>
                                            <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                                                <span className="bg-slate-100 dark:bg-zinc-800 px-1.5 py-0.5 rounded font-mono font-bold text-slate-700 dark:text-zinc-300">
                                                    {row.fnsku}
                                                </span>
                                                <span>·</span>
                                                <span className="font-mono text-[10px]">{row.sku}</span>
                                            </div>
                                        </td>

                                        {/* FC */}
                                        <td className="px-4 py-3">
                                            <div className="flex items-center gap-1.5">
                                                <span className="px-2 py-0.5 rounded-lg bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-bold font-mono text-xs">
                                                    {row.fulfillmentCenter}
                                                </span>
                                                <span className="text-[11px] text-slate-400 dark:text-zinc-500 font-normal">
                                                    {row.disposition !== "SELLABLE" && `(${row.disposition})`}
                                                </span>
                                            </div>
                                        </td>

                                        {/* Location */}
                                        <td className="px-4 py-3">
                                            <div className="text-slate-800 dark:text-zinc-200 font-medium">{row.city}</div>
                                            <div className="text-[11px] text-slate-400 dark:text-zinc-500">{row.state}, {row.country}</div>
                                        </td>

                                        {/* Opening */}
                                        <td className="px-3 py-3 text-right font-mono text-slate-600 dark:text-zinc-400">
                                            {row.openingBalance}
                                        </td>

                                        {/* Inbound */}
                                        <td className="px-3 py-3 text-right font-mono text-emerald-600 dark:text-emerald-400">
                                            {row.receipts > 0 ? `+${row.receipts}` : "0"}
                                        </td>

                                        {/* Orders / Shipments */}
                                        <td className="px-3 py-3 text-right font-mono text-rose-600 dark:text-rose-400">
                                            {row.shipments !== 0 ? row.shipments : "0"}
                                        </td>

                                        {/* Returns */}
                                        <td className="px-3 py-3 text-right font-mono text-amber-600 dark:text-amber-400">
                                            {row.customerReturns > 0 ? `+${row.customerReturns}` : "0"}
                                        </td>

                                        {/* Transfers */}
                                        <td className="px-3 py-3 text-right font-mono text-indigo-600 dark:text-indigo-400">
                                            {row.transfersIn + row.transfersOut !== 0 ? (row.transfersIn + row.transfersOut) : "0"}
                                        </td>

                                        {/* Ending Qty */}
                                        <td className="px-3 py-3 text-right">
                                            <span className={`font-bold font-mono text-sm px-2 py-0.5 rounded-lg ${
                                                row.calculatedEndingBalance > 0
                                                    ? "text-slate-900 dark:text-white bg-slate-100 dark:bg-zinc-800"
                                                    : row.calculatedEndingBalance < 0
                                                    ? "text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/50"
                                                    : "text-slate-400 bg-slate-50 dark:bg-zinc-800/40"
                                            }`}>
                                                {row.calculatedEndingBalance}
                                            </span>
                                        </td>

                                        {/* Status */}
                                        <td className="px-4 py-3 text-center">
                                            {row.reconciliationStatus === "MATCHED" ? (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/40">
                                                    <CheckCircle2 className="w-3 h-3" /> {t("MATCHED")}
                                                </span>
                                            ) : row.reconciliationStatus === "MISMATCH" ? (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/40">
                                                    <AlertTriangle className="w-3 h-3" /> {t("DIFF")} ({row.difference})
                                                </span>
                                            ) : (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400">
                                                    <Clock className="w-3 h-3" /> {t("PENDING")}
                                                </span>
                                            )}
                                        </td>

                                        {/* Confidence */}
                                        <td className="px-4 py-3 text-center">
                                            <span className={`inline-block px-2 py-0.5 rounded-md text-[10px] font-medium font-mono ${
                                                row.baselineConfidence === "AMAZON_VERIFIED"
                                                    ? "bg-emerald-100/80 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300"
                                                    : "bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300"
                                            }`}>
                                                {row.baselineConfidence}
                                            </span>
                                        </td>

                                        {/* Action Audit */}
                                        <td className="px-4 py-3 text-center">
                                            <button
                                                onClick={() => openLedgerModal(row)}
                                                className="p-1.5 text-slate-500 hover:text-blue-600 dark:text-zinc-400 dark:hover:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/50 rounded-lg transition"
                                                title={t("View Historical Ledger")}
                                            >
                                                <History className="w-4 h-4" />
                                            </button>
                                        </td>
                                    </tr>
                                ))
                            )}
                        </tbody>
                    </table>
                    )}
                </div>
            </div>

            {/* Historical Ledger Audit Drawer / Modal */}
            {selectedItemForHistory && createPortal(
                <div
                    className="fixed inset-0 z-[1000] flex items-center justify-center bg-[#0D1B3E]/50 dark:bg-[#0D1B3E]/70 backdrop-blur-sm p-4"
                    onClick={() => setSelectedItemForHistory(null)}
                >
                    <div
                        className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-2xl max-w-4xl w-full max-h-[85vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {/* Modal Header */}
                        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-zinc-800">
                            <div>
                                <div className="flex items-center gap-2">
                                    <History className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                                    <h2 className="text-base font-bold text-slate-900 dark:text-white">
                                        {t("Warehouse Movement Ledger History")}
                                    </h2>
                                </div>
                                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                                    {isVendor ? (
                                        <>
                                            {t("Product")}: <span className="font-semibold text-slate-700 dark:text-zinc-300">{selectedItemForHistory.title || selectedItemForHistory.sku}</span> · ASIN: <span className="font-mono font-bold text-blue-600">{selectedItemForHistory.asin}</span> ({selectedItemForHistory.warehouse})
                                        </>
                                    ) : (
                                        <>
                                            {t("Product")}: <span className="font-semibold text-slate-700 dark:text-zinc-300">{selectedItemForHistory.title || selectedItemForHistory.sku}</span> · FC: <span className="font-mono font-bold text-blue-600">{selectedItemForHistory.fulfillmentCenter}</span> ({selectedItemForHistory.city})
                                        </>
                                    )}
                                </p>
                            </div>
                            <button
                                onClick={() => setSelectedItemForHistory(null)}
                                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 rounded-lg hover:bg-slate-100 dark:hover:bg-zinc-800 transition"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        {/* Modal Body */}
                        <div className="overflow-y-auto p-6 flex-1">
                            {historyLoading ? (
                                <div className="flex flex-col items-center justify-center py-12 gap-2 text-slate-400">
                                    <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
                                    <span className="text-xs">{t("Loading historical movements...")}</span>
                                </div>
                            ) : historyLedger.length === 0 ? (
                                <div className="text-center py-12 text-slate-400 text-xs">
                                    {isVendor
                                        ? t("No vendor stock history recorded for this ASIN yet.")
                                        : t("No transaction movements recorded for this warehouse yet.")}
                                </div>
                            ) : isVendor ? (
                                <table className="w-full text-left text-xs text-slate-700 dark:text-zinc-300">
                                    <thead className="text-[11px] uppercase bg-slate-50 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-700">
                                        <tr>
                                            <th className="px-3 py-2.5 font-semibold">{t("Date")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Sellable")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Open PO Inbound")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Unsellable")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Net Received")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Aged 90+")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Unfilled")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Total")}</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 font-mono">
                                        {historyLedger.map((row, hIdx) => (
                                            <tr key={`hv_${row.date}_${hIdx}`} className="hover:bg-slate-50 dark:hover:bg-zinc-800/50">
                                                <td className="px-3 py-2.5 font-sans font-medium text-slate-800 dark:text-zinc-200">{row.date}</td>
                                                <td className="px-3 py-2.5 text-right text-emerald-600">{Number(row.sellableOnHand || 0).toLocaleString()}</td>
                                                <td className="px-3 py-2.5 text-right text-indigo-600">{Number(row.openPOInbound || 0).toLocaleString()}</td>
                                                <td className="px-3 py-2.5 text-right text-amber-600">{Number(row.unsellableOnHand || 0).toLocaleString()}</td>
                                                <td className="px-3 py-2.5 text-right text-slate-600 dark:text-zinc-300">{Number(row.netReceived || 0).toLocaleString()}</td>
                                                <td className="px-3 py-2.5 text-right text-rose-600">{Number(row.aged90Plus || 0).toLocaleString()}</td>
                                                <td className="px-3 py-2.5 text-right text-slate-600 dark:text-zinc-300">{Number(row.unfilledOrders || 0).toLocaleString()}</td>
                                                <td className="px-3 py-2.5 text-right font-bold text-slate-900 dark:text-white">{Number(row.totalStock || 0).toLocaleString()}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            ) : (
                                <table className="w-full text-left text-xs text-slate-700 dark:text-zinc-300">
                                    <thead className="text-[11px] uppercase bg-slate-50 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-700">
                                        <tr>
                                            <th className="px-3 py-2.5 font-semibold">{t("Date")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Opening")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Receipts (+)")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Purchases (-)")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Returns (+)")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Transfers")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Adjustments")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-right">{t("Ending Balance")}</th>
                                            <th className="px-3 py-2.5 font-semibold text-center">{t("Confidence")}</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 font-mono">
                                        {historyLedger.map((row, hIdx) => (
                                            <tr key={`h_${row.date}_${hIdx}`} className="hover:bg-slate-50 dark:hover:bg-zinc-800/50">
                                                <td className="px-3 py-2.5 font-sans font-medium text-slate-800 dark:text-zinc-200">
                                                    {row.date}
                                                </td>
                                                <td className="px-3 py-2.5 text-right text-slate-500">
                                                    {row.openingBalance}
                                                </td>
                                                <td className="px-3 py-2.5 text-right text-emerald-600">
                                                    {row.receipts > 0 ? `+${row.receipts}` : "0"}
                                                </td>
                                                <td className="px-3 py-2.5 text-right text-rose-600">
                                                    {row.shipments !== 0 ? row.shipments : "0"}
                                                </td>
                                                <td className="px-3 py-2.5 text-right text-amber-600">
                                                    {row.customerReturns > 0 ? `+${row.customerReturns}` : "0"}
                                                </td>
                                                <td className="px-3 py-2.5 text-right text-indigo-600">
                                                    {row.transfersIn + row.transfersOut !== 0 ? (row.transfersIn + row.transfersOut) : "0"}
                                                </td>
                                                <td className="px-3 py-2.5 text-right text-slate-600">
                                                    {row.adjustments !== 0 ? row.adjustments : "0"}
                                                </td>
                                                <td className="px-3 py-2.5 text-right font-bold text-slate-900 dark:text-white">
                                                    {row.calculatedEndingBalance}
                                                </td>
                                                <td className="px-3 py-2.5 text-center font-sans">
                                                    <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                                                        {row.baselineConfidence}
                                                    </span>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>

                        {/* Modal Footer */}
                        <div className="px-6 py-3 bg-slate-50 dark:bg-zinc-800/50 border-t border-slate-200 dark:border-zinc-800 flex justify-end">
                            <button
                                onClick={() => setSelectedItemForHistory(null)}
                                className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-zinc-300 bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 rounded-xl hover:bg-slate-100 transition"
                            >
                                {t("Close")}
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}

            {/* Sync & Recalculate Modal */}
            {isSyncModalOpen && createPortal(
                <div
                    className="fixed inset-0 z-[1000] flex items-center justify-center bg-[#0D1B3E]/50 dark:bg-[#0D1B3E]/70 backdrop-blur-sm p-4"
                    onClick={() => { if (!syncing) setIsSyncModalOpen(false); }}
                >
                    <div
                        className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-2xl max-w-lg w-full p-5 sm:p-6 animate-in fade-in zoom-in-95 duration-150"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-start justify-between gap-3 pb-4 border-b border-slate-200 dark:border-zinc-800">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 shrink-0">
                                    <Layers className="w-5 h-5" />
                                </div>
                                <div>
                                    <h3 className="font-bold text-slate-900 dark:text-white text-base leading-tight">
                                        {t("Sync Warehouse Inventory")}
                                    </h3>
                                    <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                                        {t("Fetch latest stock snapshot from Amazon")}
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                disabled={syncing}
                                onClick={() => setIsSyncModalOpen(false)}
                                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 rounded-lg hover:bg-slate-100 dark:hover:bg-zinc-800 transition disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        <div className="py-5 space-y-4 text-xs text-slate-600 dark:text-zinc-300">
                            {isVendor ? (
                                <>
                                    <div>
                                        <label className="block font-semibold text-slate-700 dark:text-zinc-200 mb-2">
                                            {t("Report Period")}
                                        </label>
                                        <div className="grid grid-cols-4 gap-1.5 p-1 rounded-xl bg-slate-100 dark:bg-zinc-800/80 border border-slate-200/80 dark:border-zinc-700/80">
                                            {[
                                                { value: "DAY", label: t("Day") },
                                                { value: "WEEK", label: t("Week") },
                                                { value: "MONTH", label: t("Month") },
                                                { value: "YEAR", label: t("Year") },
                                            ].map((opt) => {
                                                const active = vendorReportPeriod === opt.value;
                                                return (
                                                    <button
                                                        key={opt.value}
                                                        type="button"
                                                        disabled={syncing}
                                                        onClick={() => setVendorReportPeriod(opt.value)}
                                                        className={`py-2 px-2 rounded-lg text-xs font-semibold transition ${
                                                            active
                                                                ? "bg-white dark:bg-zinc-900 text-blue-600 dark:text-blue-400 shadow-xs"
                                                                : "text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200"
                                                        } disabled:opacity-60`}
                                                    >
                                                        {opt.label}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                        {vendorReportPeriod === "DAY" && (
                                            <p className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1.5">
                                                {t("Latest daily snapshot")}
                                            </p>
                                        )}
                                    </div>

                                    {vendorReportPeriod !== "DAY" && (
                                        <div>
                                            <label className="block font-semibold text-slate-700 dark:text-zinc-200 mb-1.5">
                                                {t("Period Date")}
                                            </label>
                                            <input
                                                type="date"
                                                disabled={syncing}
                                                value={vendorPeriodDate}
                                                onChange={(e) => setVendorPeriodDate(e.target.value)}
                                                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                                            />
                                        </div>
                                    )}

                                    <div className="flex items-start gap-2.5 p-3.5 bg-blue-50/80 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-900/40 rounded-xl">
                                        <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                                        <div className="space-y-0.5">
                                            <p className="font-semibold text-blue-900 dark:text-blue-300">{t("Vendor Central Report")}</p>
                                            <p className="text-[11px] leading-relaxed text-blue-700 dark:text-blue-400">
                                                {t("Amazon builds the inventory report per ASIN. It can take a few minutes.")}
                                            </p>
                                        </div>
                                    </div>
                                </>
                            ) : (
                                <>
                                    <div>
                                        <label className="block font-semibold text-slate-700 dark:text-zinc-200 mb-1.5">{t("Historical Backfill Start Date")}</label>
                                        <input
                                            type="date"
                                            disabled={syncing}
                                            value={syncStartDate}
                                            onChange={(e) => setSyncStartDate(e.target.value)}
                                            className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 focus:outline-hidden focus:ring-2 focus:ring-blue-500"
                                        />
                                        <p className="text-[11px] text-slate-400 mt-1.5">
                                            {t("Amazon SP-API retains detailed ledger data for up to 18 months.")}
                                        </p>
                                    </div>

                                    <div className="flex items-start gap-2.5 p-3.5 bg-blue-50/80 dark:bg-blue-950/40 border border-blue-100 dark:border-blue-900/40 rounded-xl">
                                        <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5" />
                                        <div className="space-y-0.5">
                                            <p className="font-semibold text-blue-900 dark:text-blue-300">{t("Fast Recalculation")}</p>
                                            <p className="text-[11px] leading-relaxed text-blue-700 dark:text-blue-400">
                                                {t("If raw events are already in MongoDB, recalculate balances instantly without calling Amazon SP-API.")}
                                            </p>
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>

                        <div className="flex items-center justify-end gap-2.5 pt-4 border-t border-slate-200 dark:border-zinc-800">
                            <button
                                type="button"
                                onClick={() => setIsSyncModalOpen(false)}
                                disabled={syncing}
                                className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-zinc-300 bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-700/70 rounded-xl transition disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {t("Cancel")}
                            </button>
                            {!isVendor && (
                                <button
                                    type="button"
                                    onClick={() => handleTriggerSync(true)}
                                    disabled={syncing}
                                    className="px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-zinc-300 bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 rounded-xl transition disabled:opacity-60 disabled:cursor-not-allowed"
                                >
                                    {t("Recalculate Only")}
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => handleTriggerSync(false)}
                                disabled={syncing}
                                className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition shadow-xs disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                                <RefreshCw className={`w-3.5 h-3.5 ${syncing ? "animate-spin" : ""}`} />
                                {syncing ? t("Syncing...") : (isVendor ? t("Start Vendor Sync") : t("Start Amazon Sync"))}
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </div>
    );
}
