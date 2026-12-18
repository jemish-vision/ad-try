import React from "react";
import { useTranslation } from "react-i18next";
import moment from "moment";
import {
  PieChart,
  Pie,
  Cell,
  Tooltip as ReTooltip,
  Legend,
  ResponsiveContainer,
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";
import CurrencyCode from "../../../../helper/currencyCode/CurrencyCode";

const getColors = (isDark) => ({
  primary: "#1A9FD4",
  neutral50: isDark ? "rgba(255, 255, 255, 0.03)" : "#F8FAFC",
  neutral100: isDark ? "rgba(255, 255, 255, 0.05)" : "#F1F5F9",
  neutral200: isDark ? "rgba(255, 255, 255, 0.08)" : "#E2E8F0",
  neutral300: isDark ? "rgba(255, 255, 255, 0.15)" : "#D0D7E2",
  neutral400: isDark ? "rgba(255, 255, 255, 0.4)" : "#94A3B8",
  neutral600: isDark ? "rgba(255, 255, 255, 0.6)" : "#475569",
  neutral800: isDark ? "rgba(255, 255, 255, 0.9)" : "#1E293B",
  danger: "#E74C3C",
  success: "#16A34A",
});

// One colour per remittance category — the same mapping is used by the grid
// badges so the pie, the legend and the table read as one system.
const CATEGORY_COLORS = {
  VENDOR_RETURN: "#EF4444",
  DAMAGE_ALLOWANCE: "#F59E0B",
  SHORTAGE_DEDUCTION: "#F97316",
  ADVERTISING: "#2563EB",
  CREDIT_ADJUSTMENT: "#16A34A",
  INVOICE_PAYMENT: "#64748B",
  OTHER: "#94A3B8",
};

const CURRENCY_BAR_COLORS = ["#1A9FD4", "#8B5CF6", "#0EA5E9", "#EC4899", "#14B8A6"];
const CURRENCY_LINE_COLORS = ["#2374F2", "#E8845A", "#16A34A", "#F59E0B", "#DC2626"];

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const compactNumber = (value) => {
  const num = toNumber(value);
  if (Math.abs(num) >= 1000000) return `${Math.round(num / 100000) / 10}M`;
  if (Math.abs(num) >= 1000) return `${Math.round(num / 100) / 10}K`;
  return String(num);
};

const ChartCard = ({ title, subtitle, children, P, isDark }) => (
  <div
    style={{
      background: isDark ? "rgba(255, 255, 255, 0.02)" : "#fff",
      borderRadius: 14,
      border: `1px solid ${P.neutral200}`,
      overflow: "visible",
      height: "100%",
      display: "flex",
      flexDirection: "column",
    }}
  >
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 2,
        padding: "16px 22px",
        borderBottom: `1px solid ${P.neutral100}`,
      }}
    >
      <span style={{ fontWeight: 800, fontSize: 17, color: P.neutral800, letterSpacing: "-0.4px" }}>{title}</span>
      <span style={{ color: P.neutral400, fontSize: 12, fontWeight: 600 }}>{subtitle}</span>
    </div>
    <div style={{ padding: "14px 0 4px", flex: 1, minHeight: 0 }}>{children}</div>
  </div>
);

const TooltipShell = ({ children, P, isDark, minWidth = 200 }) => (
  <div
    style={{
      background: isDark ? "#0f172a" : "#fff",
      border: `1px solid ${P.neutral200}`,
      borderRadius: 12,
      padding: "12px 16px",
      boxShadow: "0 8px 32px rgba(0,0,0,0.30)",
      fontSize: 13,
      minWidth,
    }}
  >
    {children}
  </div>
);

const VendorDeductionsCharts = ({ data, loading, isDark }) => {
  const { t } = useTranslation();
  const P = getColors(isDark);

  if (loading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 w-full">
        {[t("Deduction Mix"), t("Deductions Trend")].map((title) => (
          <div className="w-full" key={title}>
            <ChartCard title={title} subtitle={t("Loading...")} P={P} isDark={isDark}>
              <div className="flex flex-col items-center justify-center py-16 gap-3" style={{ height: 300 }}>
                <i className="fa-solid fa-circle-notch fa-spin text-3xl text-[#1A9FD4]" />
                <span className="text-sm font-semibold" style={{ color: P.neutral600 }}>
                  {t("Loading...")}
                </span>
              </div>
            </ChartCard>
          </div>
        ))}
      </div>
    );
  }

  if (!data) return null;

  const breakdown = Array.isArray(data.breakdown) ? data.breakdown : [];
  const trend = Array.isArray(data.trend) ? data.trend : [];

  /* ── Deduction Mix (category × currency, never summed across currencies) ── */
  const mixMap = new Map();
  for (const row of breakdown) {
    const category = row.category || "OTHER";
    const currencyCode = row.currencyCode || "";
    const key = `${category}__${currencyCode}`;
    if (!mixMap.has(key)) {
      mixMap.set(key, {
        key,
        category,
        currencyCode,
        label: t(row.label || category),
        amount: 0,
        lines: 0,
      });
    }
    const slice = mixMap.get(key);
    slice.amount += toNumber(row.deductionAmount);
    slice.lines += toNumber(row.lines);
  }
  const mixSlices = [...mixMap.values()]
    .filter((slice) => Math.abs(slice.amount) > 0)
    .map((slice) => ({ ...slice, absAmount: Math.abs(slice.amount) }))
    .sort((a, b) => b.absAmount - a.absAmount);
  const mixCurrencyCount = new Set(mixSlices.map((slice) => slice.currencyCode)).size;
  const mixIsMultiCurrency = mixCurrencyCount > 1;

  const mixTotalAbs = mixSlices.reduce((total, slice) => total + slice.absAmount, 0);

  /* ── Deductions Trend (pivot to one row per month, one series per currency) ── */
  const trendCurrencies = [...new Set(trend.map((row) => row.currencyCode || ""))];
  const trendMonths = [...new Set(trend.map((row) => row.month))].sort();
  const trendData = trendMonths.map((month) => {
    const point = { month };
    for (const currencyCode of trendCurrencies) {
      point[`${currencyCode}__deduction`] = 0;
      point[`${currencyCode}__net`] = 0;
    }
    return point;
  });
  const trendIndexByMonth = new Map(trendMonths.map((month, index) => [month, index]));
  for (const row of trend) {
    const index = trendIndexByMonth.get(row.month);
    if (index === undefined) continue;
    const currencyCode = row.currencyCode || "";
    trendData[index][`${currencyCode}__deduction`] = toNumber(row.deductionAmount);
    trendData[index][`${currencyCode}__net`] = toNumber(row.netAmountPaid);
  }
  const trendIsMultiCurrency = trendCurrencies.length > 1;

  const seriesCurrency = {};
  for (const currencyCode of trendCurrencies) {
    seriesCurrency[`${currencyCode}__deduction`] = currencyCode;
    seriesCurrency[`${currencyCode}__net`] = currencyCode;
  }

  const PieCustomTooltip = ({ active, payload }) => {
    if (!active || !payload || !payload.length) return null;
    const slice = payload[0].payload;
    const share = mixTotalAbs > 0 ? Math.round((slice.absAmount / mixTotalAbs) * 1000) / 10 : 0;
    return (
      <TooltipShell P={P} isDark={isDark} minWidth={210}>
        <div
          style={{
            fontWeight: 800,
            color: P.neutral800,
            marginBottom: 8,
            borderBottom: `1px solid ${P.neutral100}`,
            paddingBottom: 6,
            fontSize: 13,
          }}
        >
          {slice.label}
          {slice.currencyCode ? ` · ${slice.currencyCode}` : ""}
        </div>
        <div className="flex justify-between" style={{ marginBottom: 4 }}>
          <span style={{ color: P.neutral600 }}>{t("Deduction")}</span>
          <span style={{ fontWeight: 700, color: slice.amount < 0 ? P.success : P.danger }}>
            {CurrencyCode(slice.amount, slice.currencyCode)}
          </span>
        </div>
        <div className="flex justify-between" style={{ marginBottom: 4 }}>
          <span style={{ color: P.neutral600 }}>{t("Lines")}</span>
          <span style={{ fontWeight: 700, color: P.neutral800 }}>{slice.lines}</span>
        </div>
        <div className="flex justify-between">
          <span style={{ color: P.neutral600 }}>%</span>
          <span style={{ fontWeight: 700, color: P.neutral800 }}>{share}%</span>
        </div>
      </TooltipShell>
    );
  };

  const renderMixLegend = (props) => {
    const payload = props?.payload || [];
    return (
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "6px 16px",
          justifyContent: "center",
          padding: "0 16px 8px",
        }}
      >
        {payload.map((entry) => (
          <div className="flex items-center" key={entry.value} style={{ gap: 5, fontSize: 11 }}>
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: "50%",
                background: entry.color,
                flexShrink: 0,
                display: "inline-block",
              }}
            />
            <span style={{ color: P.neutral600, maxWidth: 190, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {entry.value}
            </span>
          </div>
        ))}
      </div>
    );
  };

  const TrendCustomTooltip = ({ active, payload, label }) => {
    if (!active || !payload || !payload.length) return null;
    return (
      <TooltipShell P={P} isDark={isDark} minWidth={230}>
        <div
          style={{
            fontWeight: 800,
            color: P.neutral800,
            marginBottom: 8,
            borderBottom: `1px solid ${P.neutral100}`,
            paddingBottom: 6,
            fontSize: 12,
          }}
        >
          {moment(label, "YYYY-MM").isValid() ? moment(label, "YYYY-MM").format("MMM YYYY") : label}
        </div>
        {payload.map((entry) => (
          <div className="flex justify-between" key={entry.dataKey} style={{ marginBottom: 4, gap: 12 }}>
            <span style={{ color: P.neutral600 }}>{entry.name}</span>
            <span style={{ fontWeight: 700, color: entry.color }}>
              {CurrencyCode(toNumber(entry.value), seriesCurrency[entry.dataKey] || "")}
            </span>
          </div>
        ))}
      </TooltipShell>
    );
  };

  const hasMix = mixSlices.length > 0;
  const hasTrend = trendData.length > 0 && trendCurrencies.length > 0;

  if (!hasMix && !hasTrend) return null;

  return (
    <div
      className={
        hasMix && hasTrend
          ? "grid grid-cols-1 md:grid-cols-2 gap-6 w-full"
          : "grid grid-cols-1 gap-6 w-full"
      }
    >
      {hasMix && (
        <div className="w-full">
          <ChartCard
            title={t("Deduction Mix")}
            subtitle={`${t("Deduction")} · ${t("Category")}`}
            P={P}
            isDark={isDark}
          >
            <div style={{ width: "100%", height: 320 }}>
              <ResponsiveContainer>
                <PieChart>
                  <Pie
                    data={mixSlices}
                    dataKey="absAmount"
                    nameKey="label"
                    cx="50%"
                    cy="45%"
                    outerRadius={100}
                    innerRadius={55}
                    paddingAngle={2}
                    stroke="none"
                  >
                    {mixSlices.map((slice) => (
                      <Cell key={slice.key} fill={CATEGORY_COLORS[slice.category] || CATEGORY_COLORS.OTHER} />
                    ))}
                  </Pie>
                  <ReTooltip content={<PieCustomTooltip />} />
                  <Legend
                    content={renderMixLegend}
                    verticalAlign="bottom"
                    payload={mixSlices.map((slice) => ({
                      value: mixIsMultiCurrency ? `${slice.label} · ${slice.currencyCode || "—"}` : slice.label,
                      color: CATEGORY_COLORS[slice.category] || CATEGORY_COLORS.OTHER,
                      type: "circle",
                    }))}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </ChartCard>
        </div>
      )}

      {hasTrend && (
        <div className="w-full">
          <ChartCard
            title={t("Deductions Trend")}
            subtitle={`${t("Deduction")} · ${t("Net Paid")}`}
            P={P}
            isDark={isDark}
          >
            <div style={{ width: "100%", height: 320 }}>
              <ResponsiveContainer>
                <ComposedChart data={trendData} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={P.neutral200} />
                  <XAxis
                    dataKey="month"
                    tick={{ fontSize: 11, fill: P.neutral400, fontWeight: 600 }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(value) =>
                      moment(value, "YYYY-MM").isValid() ? moment(value, "YYYY-MM").format("MMM YY") : value
                    }
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: P.neutral400, fontWeight: 600 }}
                    axisLine={false}
                    tickLine={false}
                    width={54}
                    tickFormatter={compactNumber}
                  />
                  <ReTooltip content={<TrendCustomTooltip />} cursor={{ fill: P.neutral100 }} />
                  <Legend wrapperStyle={{ fontSize: 11, paddingTop: 6 }} iconType="circle" />
                  {trendCurrencies.map((currencyCode, index) => (
                    <Bar
                      key={`${currencyCode}__deduction`}
                      dataKey={`${currencyCode}__deduction`}
                      name={
                        trendIsMultiCurrency
                          ? `${t("Deduction")} · ${currencyCode || "—"}`
                          : t("Deduction")
                      }
                      fill={CURRENCY_BAR_COLORS[index % CURRENCY_BAR_COLORS.length]}
                      radius={[5, 5, 0, 0]}
                      maxBarSize={38}
                    />
                  ))}
                  {trendCurrencies.map((currencyCode, index) => (
                    <Line
                      key={`${currencyCode}__net`}
                      type="monotone"
                      dataKey={`${currencyCode}__net`}
                      name={
                        trendIsMultiCurrency
                          ? `${t("Net Paid")} · ${currencyCode || "—"}`
                          : t("Net Paid")
                      }
                      stroke={CURRENCY_LINE_COLORS[index % CURRENCY_LINE_COLORS.length]}
                      strokeWidth={2}
                      dot={{ r: 2.5 }}
                      activeDot={{ r: 4 }}
                    />
                  ))}
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </ChartCard>
        </div>
      )}
    </div>
  );
};

export default VendorDeductionsCharts;
