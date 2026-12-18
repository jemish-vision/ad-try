import { tourRegistry } from '../TourRegistry';
import {
    MagnifyingGlass, Calendar, Table, Funnel, ChartBar, WarningCircle,
    Tabs, ArrowsClockwise
} from '@phosphor-icons/react';

export const returnsTourConfig = {
    id: "returns",
    title: "Returns & Refunds Tour",
    steps: [
        { target: "#returns-filter-by", icon: Funnel, title: "Filter Returns", content: "Filter your returns data by type, reason, status, source, or policy.", blockTargetInteraction: true, sellerOnly: true },
        { target: "#returns-search", icon: MagnifyingGlass, title: "Search Returns", content: "Search for specific return requests by product, ASIN, SKU, or Order ID.", blockTargetInteraction: true, sellerOnly: true },
        { target: "#returns-date-picker", icon: Calendar, title: "Date Filter", content: "Select a date range to narrow down the returns data.", blockTargetInteraction: true, sellerOnly: true },
        { target: "#returns-applied-filters", icon: WarningCircle, title: "Applied Filters", content: "View and manage the filters you have currently applied to the returns data.", blockTargetInteraction: true, sellerOnly: true },
        { target: "#returns-charts", icon: ChartBar, title: "Return Insights", content: "Visualize your return trends, top return reasons, and overall return rates.", blockTargetInteraction: true, sellerOnly: true },
        { target: "#return-tracking-grid", icon: Table, title: "Returns Grid", content: "View detailed information about each return request, including reason, status, and refund amount.", blockTargetInteraction: true, sellerOnly: true },
        { target: "#vendor-returns-tabs", icon: Tabs, title: "Vendor Returns Tabs", content: "Vendor accounts get unit-level customer returns and Amazon payment deductions on separate tabs.", blockTargetInteraction: true, vendorOnly: true },
        { target: "#vendor-returns-date-picker", icon: Calendar, title: "Date Range", content: "Vendor returns are aggregated per ASIN per day for the selected range.", blockTargetInteraction: true, vendorOnly: true },
        { target: "#vendor-returns-sync", icon: ArrowsClockwise, title: "Sync Returns Data", content: "Pulls the latest vendor sales returns and Amazon remittance data.", blockTargetInteraction: true, vendorOnly: true },
        { target: "#vendor-returns-kpis", icon: ChartBar, title: "Returns Summary KPIs", content: "View total customer returns, total shipped units, overall return rate, impacted ASINs, and estimated returned COGS.", blockTargetInteraction: true, vendorOnly: true },
        { target: "#vendor-returns-trend-chart", icon: ChartBar, title: "Returns Trend", content: "Track daily customer return units, shipped units, and return rate trends across the selected date range.", blockTargetInteraction: true, vendorOnly: true },
        { target: "#vendor-returns-top-asins-chart", icon: ChartBar, title: "Top ASINs by Returns", content: "Identify which Vendor ASINs have the highest customer return volume so you can inspect product or listing issues.", blockTargetInteraction: true, vendorOnly: true },
        { target: "#vendor-returns-grid", icon: Table, title: "Returns by ASIN", content: "Per-ASIN returned units and return rate. Amazon does not expose per-order reasons for vendor accounts.", blockTargetInteraction: true, vendorOnly: true }
    ]
};

tourRegistry.register(returnsTourConfig);
