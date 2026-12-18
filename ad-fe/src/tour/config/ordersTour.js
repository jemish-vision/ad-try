import { tourRegistry } from '../TourRegistry';
import {
    Funnel, MagnifyingGlass, Calendar, Table, CheckCircle, Sidebar, XCircle
} from '@phosphor-icons/react';

export const ordersTourConfig = {
    id: "orders",
    title: "Orders Tour",
    vendorTitle: "Purchases Tour",
    steps: [
        { target: "#orders-filters", icon: Funnel, title: "Global Filters", content: "Use these filters to refine the data shown on the Orders page.", vendorContent: "Use these filters to refine the Purchase Orders shown on the Purchases page.", blockTargetInteraction: true },
        { target: "#orders-search", icon: MagnifyingGlass, title: "Search Orders", vendorTitle: "Search Purchases", content: "Quickly find specific orders using ID, ASIN, SKU, or buyer details.", vendorContent: "Quickly find specific Purchase Orders using PO Number, ASIN, SKU, or FC details.", blockTargetInteraction: true },
        { target: "#orders-status", icon: CheckCircle, title: "Order Status", vendorTitle: "PO Status", content: "Filter orders based on their current status (e.g., Shipped, Pending).", vendorContent: "Filter Purchase Orders by their current status (e.g., Unshipped, Partially Shipped, Payment Complete).", blockTargetInteraction: true },
        { target: "#orders-applied-filter", icon: Funnel, title: "Applied Filters", content: "View and manage all currently active status filters at a glance.", blockTargetInteraction: true },
        { target: "#orders-date-picker", icon: Calendar, title: "Date Range", content: "Select a specific date range to view historical orders.", vendorContent: "Select a specific date range to view historical Purchase Orders.", blockTargetInteraction: true },
        { target: "#orders-main-table", icon: Table, title: "Orders Grid", vendorTitle: "Purchases Grid", content: "View all matching orders and their detailed metrics here.", vendorContent: "View all matching Vendor Purchase Orders, ship-to FCs, Vendor Codes, and amounts here.", blockTargetInteraction: true },
        { target: "#orders-first-target-0", icon: Sidebar, title: "Order Details", vendorTitle: "PO Details", content: "Click on any Order ID to view a detailed summary including items, fulfillment, and financial breakdown.", vendorContent: "Click on any PO Number to view a detailed summary including line items, FC destination, and cost breakdown.", requireClick: true },
        { target: "#orders-drawer", icon: Sidebar, title: "Order Details Modal", vendorTitle: "PO Details Modal", content: "This modal provides an in-depth look at the selected order's proceeds and items.", vendorContent: "This modal provides an in-depth look at the selected Purchase Order's items and cost details.", blockTargetInteraction: true },
        { target: "#orders-drawer .btn-close", icon: XCircle, title: "Close Details", content: "Click here to close the order details when you're done.", vendorContent: "Click here to close the Purchase Order details when you're done.", requireClick: true }
    ]
};

tourRegistry.register(ordersTourConfig);
