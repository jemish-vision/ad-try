import React from 'react';
import { useTranslation } from "react-i18next";
import {
    ComposedChart, BarChart, Bar, Line, Cell, XAxis, YAxis, CartesianGrid,
    Tooltip as ReTooltip, Legend, ResponsiveContainer, LabelList
} from 'recharts';
import moment from 'moment';
import CurrencyCode from '../../../../helper/currencyCode/CurrencyCode';

const getColors = (isDark) => ({
    primary: "#1A9FD4",
    accent: "#E8845A",
    neutral100: isDark ? "rgba(255, 255, 255, 0.05)" : "#F1F5F9",
    neutral200: isDark ? "rgba(255, 255, 255, 0.08)" : "#E2E8F0",
    neutral300: isDark ? "rgba(255, 255, 255, 0.15)" : "#D0D7E2",
    neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
    neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
    neutral800: isDark ? "rgba(255, 255, 255, 0.9)" : "#1E293B",
    danger: "#E74C3C",
});

const BAR_COLORS = [
    "#1A9FD4", "#1A6FC4", "#3B8FDD", "#63AEF0", "#1A9FD499",
    "#E8845A", "#F59E0B", "#16A34A", "#0EA5E9", "#8B5CF6"
];

// Trend buckets arrive as YYYY-MM-DD (day), YYYY-Www (week) or YYYY-MM (month).
const formatBucket = (bucket) => {
    const value = String(bucket || "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return moment(value, "YYYY-MM-DD").format("MMM DD");
    if (/^\d{4}-\d{2}$/.test(value)) return moment(value, "YYYY-MM").format("MMM YY");
    return value;
};

const truncate = (text, max = 26) => {
    const value = String(text || "");
    return value.length > max ? `${value.slice(0, max)}…` : value;
};

const ChartCard = ({ title, subtitle, children, P, isDark }) => (
    <div style={{
        background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
        borderRadius: 14,
        border: `1px solid ${P.neutral200}`, overflow: "visible",
        height: "100%", display: "flex", flexDirection: "column"
    }}>
        <div style={{
            display: "flex", flexDirection: "column", gap: 2,
            padding: "16px 22px", borderBottom: `1px solid ${P.neutral100}`
        }}>
            <span style={{ fontWeight: 800, fontSize: 17, color: P.neutral800, letterSpacing: "-0.4px" }}>{title}</span>
            <span style={{ color: P.neutral400, fontSize: 12, fontWeight: 600 }}>{subtitle}</span>
        </div>
        <div style={{ padding: "14px 0 4px", flex: 1, minHeight: 0 }}>
            {children}
        </div>
    </div>
);

const KpiCard = ({ label, value, P, isDark }) => (
    <div style={{
        background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
        border: `1px solid ${P.neutral200}`,
        borderRadius: 12,
        padding: "14px 16px",
        display: "flex", flexDirection: "column", gap: 6,
        minWidth: 0
    }}>
        <span style={{
            fontSize: 10, fontWeight: 800, letterSpacing: "0.4px", textTransform: "uppercase",
            color: P.neutral400, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis"
        }}>
            {label}
        </span>
        <span style={{ fontSize: 20, fontWeight: 800, color: P.neutral800, lineHeight: 1.15 }}>
            {value}
        </span>
    </div>
);

const VendorReturnsCharts = ({ data, loading, isDark }) => {
    const { t } = useTranslation();
    const P = getColors(isDark);

    const TrendCustomTooltip = ({ active, payload, label }) => {
        if (!active || !payload || !payload.length) return null;
        const row = payload[0]?.payload || {};
        return (
            <div style={{
                background: isDark ? "#0f172a" : "#fff",
                border: `1px solid ${P.neutral200}`,
                borderRadius: 12, padding: "12px 16px",
                boxShadow: "0 8px 32px rgba(0,0,0,0.30)",
                fontSize: 13, minWidth: 210
            }}>
                <div style={{ fontWeight: 800, color: P.neutral800, marginBottom: 8, borderBottom: `1px solid ${P.neutral100}`, paddingBottom: 6, fontSize: 12 }}>
                    {label}
                </div>
                <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: P.neutral600 }}>{t("Shipped Units")}</span>
                    <span style={{ fontWeight: 700, color: P.primary }}>{row.shippedUnits ?? 0}</span>
                </div>
                <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: P.neutral600 }}>{t("Customer Returns")}</span>
                    <span style={{ fontWeight: 700, color: P.danger }}>{row.customerReturns ?? 0}</span>
                </div>
                <div className="flex justify-between">
                    <span style={{ color: P.neutral600 }}>{t("Return Rate")}</span>
                    <span style={{ fontWeight: 700, color: P.accent }}>{row.returnRate ?? 0}%</span>
                </div>
            </div>
        );
    };

    const TopAsinCustomTooltip = ({ active, payload }) => {
        if (!active || !payload || !payload.length) return null;
        const row = payload[0]?.payload || {};
        return (
            <div style={{
                background: isDark ? "#0f172a" : "#fff",
                border: `1px solid ${P.neutral200}`,
                borderRadius: 12, padding: "12px 16px",
                boxShadow: "0 8px 32px rgba(0,0,0,0.30)",
                fontSize: 13, minWidth: 240
            }}>
                <div style={{ fontWeight: 800, color: P.neutral800, marginBottom: 8, borderBottom: `1px solid ${P.neutral100}`, paddingBottom: 6, fontSize: 12 }}>
                    {truncate(row.productName || row.asin, 60)}
                </div>
                <div style={{ marginBottom: 6, fontSize: 11, color: P.neutral400 }}>{t("ASIN")}: {row.asin}</div>
                <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: P.neutral600 }}>{t("Customer Returns")}</span>
                    <span style={{ fontWeight: 700, color: P.danger }}>{row.customerReturns ?? 0}</span>
                </div>
                <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: P.neutral600 }}>{t("Shipped Units")}</span>
                    <span style={{ fontWeight: 700, color: P.primary }}>{row.shippedUnits ?? 0}</span>
                </div>
                <div className="flex justify-between" style={{ marginBottom: 4 }}>
                    <span style={{ color: P.neutral600 }}>{t("Return Rate")}</span>
                    <span style={{ fontWeight: 700, color: P.accent }}>{row.returnRate ?? 0}%</span>
                </div>
                <div className="flex justify-between">
                    <span style={{ color: P.neutral600 }}>{t("Est. Returned COGS")}</span>
                    <span style={{ fontWeight: 700, color: P.neutral800 }}>
                        {CurrencyCode(row.estReturnedCogs || 0, row.currencyCode)}
                    </span>
                </div>
            </div>
        );
    };

    const trend = Array.isArray(data?.trend) ? data.trend : [];
    const topAsins = Array.isArray(data?.topAsins) ? data.topAsins : [];
    const totals = data?.totals || {};
    const currencies = Array.isArray(totals.currencies) ? totals.currencies : [];

    const kpis = [
        { key: "returns", label: t("Total Customer Returns"), value: totals.customerReturns ?? 0 },
        { key: "shipped", label: t("Total Shipped Units"), value: totals.shippedUnits ?? 0 },
        { key: "rate", label: t("Return Rate"), value: `${totals.returnRate ?? 0}%` },
        { key: "asins", label: t("ASINs"), value: totals.asins ?? 0 },
    ];

    const estReturnedCogsValue = () => {
        if (currencies.length > 1) {
            return (
                <span style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 14 }}>
                    {currencies.map((row) => (
                        <span key={row.currencyCode || "none"}>
                            {CurrencyCode(row.estReturnedCogs || 0, row.currencyCode)}
                        </span>
                    ))}
                </span>
            );
        }
        const code = currencies[0]?.currencyCode;
        return CurrencyCode(totals.estReturnedCogs || 0, code);
    };

    const trendRows = trend.map((row) => ({
        ...row,
        bucketLabel: formatBucket(row.bucket),
    }));

    const topRows = topAsins.map((row, index) => ({
        ...row,
        label: truncate(row.productName || row.asin, 24),
        barColor: BAR_COLORS[index % BAR_COLORS.length],
    }));

    const hasChartsData = trendRows.length > 0 || topRows.length > 0;

    return (
        <div className="w-full" style={{ display: "flex", flexDirection: "column", gap: 18 }}>

            {/* ── KPI strip ── */}
            <div id="vendor-returns-kpis" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 12 }}>
                {kpis.map((kpi) => (
                    <KpiCard
                        key={kpi.key}
                        label={kpi.label}
                        value={loading ? t("Loading...") : kpi.value}
                        P={P}
                        isDark={isDark}
                    />
                ))}
                <KpiCard
                    label={t("Est. Returned COGS")}
                    value={loading ? t("Loading...") : estReturnedCogsValue()}
                    P={P}
                    isDark={isDark}
                />
            </div>

            {loading ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 w-full">
                    <div id="vendor-returns-trend-chart" className="w-full">
                        <ChartCard title={t("Returns Trend")} subtitle={t("Returns vs Shipped Units")} P={P} isDark={isDark}>
                            <div className="flex flex-col items-center justify-center py-16 gap-3" style={{ height: 300 }}>
                                <i className="fa-solid fa-circle-notch fa-spin text-3xl text-[#1A9FD4]" />
                                <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">{t("Loading...")}</span>
                            </div>
                        </ChartCard>
                    </div>
                    <div id="vendor-returns-top-asins-chart" className="w-full">
                        <ChartCard title={t("Top ASINs by Returns")} subtitle={t("Customer Returns")} P={P} isDark={isDark}>
                            <div className="flex flex-col items-center justify-center py-16 gap-3" style={{ height: 300 }}>
                                <i className="fa-solid fa-circle-notch fa-spin text-3xl text-[#1A9FD4]" />
                                <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">{t("Loading...")}</span>
                            </div>
                        </ChartCard>
                    </div>
                </div>
            ) : !hasChartsData ? (
                <div style={{
                    background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
                    borderRadius: 14,
                    border: `1px solid ${P.neutral200}`,
                    padding: "48px 24px",
                    textAlign: "center"
                }}>
                    <i className="fa-solid fa-chart-column" style={{ fontSize: 34, color: P.neutral300, marginBottom: 12 }} />
                    <div style={{ fontSize: 15, fontWeight: 600, color: P.neutral600 }}>
                        {t("No customer returns in the selected range.")}
                    </div>
                </div>
            ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 w-full">

                    {/* ── Returns Trend ── */}
                    <div id="vendor-returns-trend-chart" className="w-full">
                        <ChartCard
                            title={t("Returns Trend")}
                            subtitle={t("Returns vs Shipped Units")}
                            P={P}
                            isDark={isDark}
                        >
                            <div style={{ width: '100%', height: 320 }}>
                                <ResponsiveContainer>
                                    <ComposedChart data={trendRows} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
                                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={P.neutral200} />
                                        <XAxis
                                            dataKey="bucketLabel"
                                            tick={{ fontSize: 11, fill: P.neutral400, fontWeight: 600 }}
                                            axisLine={false}
                                            tickLine={false}
                                            interval="preserveStartEnd"
                                            minTickGap={14}
                                        />
                                        <YAxis
                                            yAxisId="units"
                                            tick={{ fontSize: 11, fill: P.neutral400, fontWeight: 600 }}
                                            axisLine={false}
                                            tickLine={false}
                                            width={44}
                                            allowDecimals={false}
                                        />
                                        <YAxis
                                            yAxisId="rate"
                                            orientation="right"
                                            tick={{ fontSize: 11, fill: P.accent, fontWeight: 600 }}
                                            axisLine={false}
                                            tickLine={false}
                                            width={46}
                                            tickFormatter={(value) => `${value}%`}
                                        />
                                        <ReTooltip content={<TrendCustomTooltip />} cursor={{ fill: P.neutral100 }} />
                                        <Legend wrapperStyle={{ fontSize: 11, fontWeight: 600, paddingTop: 6 }} iconType="circle" iconSize={8} />
                                        <Bar
                                            yAxisId="units"
                                            dataKey="shippedUnits"
                                            name={t("Shipped Units")}
                                            fill={P.primary}
                                            radius={[4, 4, 0, 0]}
                                            maxBarSize={22}
                                        />
                                        <Bar
                                            yAxisId="units"
                                            dataKey="customerReturns"
                                            name={t("Customer Returns")}
                                            fill={P.danger}
                                            radius={[4, 4, 0, 0]}
                                            maxBarSize={22}
                                        />
                                        <Line
                                            yAxisId="rate"
                                            type="monotone"
                                            dataKey="returnRate"
                                            name={t("Return Rate")}
                                            stroke={P.accent}
                                            strokeWidth={2}
                                            dot={false}
                                            activeDot={{ r: 4 }}
                                        />
                                    </ComposedChart>
                                </ResponsiveContainer>
                            </div>
                        </ChartCard>
                    </div>

                    {/* ── Top ASINs by Returns ── */}
                    <div id="vendor-returns-top-asins-chart" className="w-full">
                        <ChartCard
                            title={t("Top ASINs by Returns")}
                            subtitle={t("Customer Returns")}
                            P={P}
                            isDark={isDark}
                        >
                            {topRows.length === 0 ? (
                                <div className="flex flex-col items-center justify-center py-16 gap-2" style={{ height: 320 }}>
                                    <i className="fa-solid fa-box-open" style={{ fontSize: 30, color: P.neutral300 }} />
                                    <span style={{ fontSize: 13, fontWeight: 600, color: P.neutral600 }}>
                                        {t("No customer returns in the selected range.")}
                                    </span>
                                </div>
                            ) : (
                                <div style={{ width: '100%', height: 320 }}>
                                    <ResponsiveContainer>
                                        <BarChart
                                            data={topRows}
                                            layout="vertical"
                                            margin={{ top: 8, right: 56, left: 10, bottom: 8 }}
                                        >
                                            <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke={P.neutral200} />
                                            <XAxis
                                                type="number"
                                                tick={{ fontSize: 11, fill: P.neutral400, fontWeight: 600 }}
                                                axisLine={false}
                                                tickLine={false}
                                                allowDecimals={false}
                                            />
                                            <YAxis
                                                type="category"
                                                dataKey="label"
                                                tick={{ fontSize: 11, fill: P.neutral600, fontWeight: 600 }}
                                                axisLine={false}
                                                tickLine={false}
                                                width={130}
                                            />
                                            <ReTooltip content={<TopAsinCustomTooltip />} cursor={{ fill: P.neutral100 }} />
                                            <Bar
                                                dataKey="customerReturns"
                                                name={t("Customer Returns")}
                                                radius={[0, 6, 6, 0]}
                                                maxBarSize={24}
                                            >
                                                {topRows.map((entry, index) => (
                                                    <Cell key={`${entry.asin}-${index}`} fill={entry.barColor} />
                                                ))}
                                                <LabelList
                                                    dataKey="customerReturns"
                                                    position="right"
                                                    style={{ fontSize: 11, fill: P.neutral600, fontWeight: 700 }}
                                                />
                                            </Bar>
                                        </BarChart>
                                    </ResponsiveContainer>
                                </div>
                            )}
                        </ChartCard>
                    </div>
                </div>
            )}

        </div>
    );
};

export default VendorReturnsCharts;
