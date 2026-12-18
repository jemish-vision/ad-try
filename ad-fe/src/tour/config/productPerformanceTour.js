import { Calendar, CheckCircle, Funnel, MagnifyingGlass, Table } from '@phosphor-icons/react';
import { tourRegistry } from '../TourRegistry';

export const productPerformanceTourConfig = {
    id: 'product-performance',
    title: 'Product Performance Tour',
    steps: [
        {
            target: '#product-performance-date-range',
            icon: Calendar,
            title: 'Compare Date Ranges',
            content: 'View the selected reporting period alongside the equivalent previous period.',
        },
        {
            target: '#product-performance-search',
            icon: MagnifyingGlass,
            title: 'Search Products',
            content: 'Find products by ASIN or product name.',
        },
        {
            target: '#product-performance-metric',
            icon: Funnel,
            title: 'Choose a Metric',
            content: 'Choose the metric used for product performance totals and comparisons.',
        },
        {
            target: '#product-performance-granularity',
            icon: Table,
            title: 'Choose a Time Granularity',
            content: 'Break down product performance by day, week, two-week period, or month.',
        },
        {
            target: '#product-performance-date-preset',
            icon: Calendar,
            title: 'Select a Date Preset',
            content: 'Choose a preset to update the reporting period used for performance data.',
        },
        {
            target: '#product-performance-sync-sales',
            icon: CheckCircle,
            title: 'Sync Vendor Sales',
            content: 'Refresh vendor retail sales from Amazon; Total Sales and TACoS update after the sync.',
            vendorOnly: true,
        },
        {
            target: '#product-performance-export',
            icon: Table,
            title: 'Export Performance Data',
            content: 'Download a CSV of product performance for the selected filters and date range.',
        },
        {
            target: '#product-performance-table',
            icon: Table,
            title: 'Product Performance Table',
            content: 'Review product inventory, forecasts, range totals, and performance across each time period.',
        },
    ],
};

tourRegistry.register(productPerformanceTourConfig);
