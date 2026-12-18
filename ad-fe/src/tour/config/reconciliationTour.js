import { tourRegistry } from '../TourRegistry';
import {
    MagnifyingGlass, Calendar, Table, CheckCircle, Gear, HandCoins, ListBullets, X
} from '@phosphor-icons/react';

export const reconciliationTourConfig = {
    id: "reconciliation",
    title: "Reconciliation & Reimbursement Tour",
    steps: [
        { target: "#recon-tab-0", icon: HandCoins, title: "Reconciliation Tab", vendorTitle: "PO Shortage Reconciliation", content: "Switch to this tab to track missing units and damaged inventory.", vendorContent: "Switch to this tab to compare PO ordered quantities against Amazon Net Received quantities and spot receiving shortages.", requireClick: true },
        { target: "#recon-search", icon: MagnifyingGlass, title: "Search Shipments", vendorTitle: "Search Purchase Orders", content: "Search for specific shipments using their name or ID.", vendorContent: "Search Purchase Orders by PO number, ASIN, or Vendor code.", blockTargetInteraction: true },
        { target: "#recon-status", icon: CheckCircle, title: "Status Filter", content: "Filter shipments by their current status.", vendorContent: "Filter Purchase Orders by Shortage, Matched, or Over-Received status.", blockTargetInteraction: true },
        { target: "#recon-date-picker", icon: Calendar, title: "Date Range", content: "Select a date range to filter your shipments.", vendorContent: "Select a date range to filter your Purchase Orders.", blockTargetInteraction: true },
        { target: "#recon-settings", icon: Gear, title: "Settings", content: "Click here to open the global reconciliation settings.", requireClick: true },
        { target: "#recon-settings-drawer", icon: Gear, title: "Settings Drawer", content: "Configure notifications and alerts for reimbursement activities.", blockTargetInteraction: true },
        { target: "#recon-settings-close", icon: X, title: "Close Settings", content: "Close the settings drawer to continue.", requireClick: true },
        { target: "#reconciliation-table", icon: Table, title: "Reconciliation Grid", vendorTitle: "PO Shortage Grid", content: "View all your shipments and identify any discrepancies between shipped and received units.", vendorContent: "View Purchase Orders and identify discrepancies between ordered and Net Received units.", blockTargetInteraction: true },
        
        { target: "#recon-tab-1", icon: HandCoins, title: "Reimbursement Tab", vendorTitle: "Deductions & Remittance", content: "Click this tab to monitor your reimbursement claims and recovered amounts.", vendorContent: "Click this tab to track Vendor invoice deductions, chargebacks, and remittance claims.", requireClick: true },
        { target: "#reimbursement-search", icon: MagnifyingGlass, title: "Search Reimbursements", vendorTitle: "Search Remittances", content: "Search for specific reimbursements.", vendorContent: "Search by invoice number, payment number, PO, or deduction description.", blockTargetInteraction: true },
        { target: "#reimbursement-reason", icon: ListBullets, title: "Reason Filter", vendorTitle: "Category Filter", content: "Filter reimbursements by specific reasons.", vendorContent: "Filter by deduction, chargeback, shortage claim, or invoice category.", blockTargetInteraction: true },
        { target: "#reimbursement-date-picker", icon: Calendar, title: "Date Selection", content: "Filter reimbursements by approval date.", vendorContent: "Filter remittance lines by payment date.", blockTargetInteraction: true },
        { target: "#reimbursement-table", icon: Table, title: "Reimbursement Grid", vendorTitle: "Remittance & Deductions Grid", content: "View detailed information about your reimbursed quantities and amounts.", vendorContent: "View detailed information about invoice deductions, chargebacks, and remittance payments.", blockTargetInteraction: true }
    ]
};

tourRegistry.register(reconciliationTourConfig);
