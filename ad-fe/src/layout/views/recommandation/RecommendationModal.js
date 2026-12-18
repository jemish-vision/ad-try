import React, { useContext, useEffect, useRef, useState, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { SYSTEM_PAGES, PAGE_ACTIONS } from "src/common/constants";
import { PermissionCheck } from "../../../helper/permission/PermissionCheck";
import { Dialog, DialogContent } from "../../../components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../components/ui/select";
import { ShadcnDateRangePicker as DateRangePicker } from "../../../components/ui/date-range-picker";
import { paginationRowsPerPageOptions } from "../../../helper/table/TableStyle";
import AgTable from "../../../common/grid/AgTable";
import { StyledCheckbox } from "../../../common/grid/StyledCheckbox";
import { ApiGetRecommendationData, ApiApplyRuleRecommendation } from "../../../api-wrapper/recommendation/ApiRecommendation";
import { predefinedRanges } from "../../../common/helper/calendarValues/calendarValues";
import { normalizeRecommendationDateRange } from "./recommendationDateRange.mjs";
import CurrencyCode, { getMarketplaceMinBid } from "../../../helper/currencyCode/CurrencyCode";
import { ProfileContext } from "../../../helper/usecontext/useContext";
import { getProposedBid, isBelowMarketplaceBid } from "./marketplaceBidFilter.mjs";
import TargetSearchTermsDrawer from "./TargetSearchTermsDrawer";
import RecommendationBulkSelection from "./RecommendationBulkSelection";
import { Toast } from "../../../helper/links/Link";
import moment from "moment-timezone";
import { openCampaignViewInNewTab } from "../../../utility/campaignNavigation";
import { FiClock, FiFilter, FiX, FiCalendar, FiInfo, FiSearch, FiChevronDown, FiRefreshCw } from "react-icons/fi";
import { Popover, PopoverTrigger, PopoverContent } from "../../../components/ui/popover";
import { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from "../../../components/ui/tooltip";
import CampaignHistoryModal from "./CampaignHistoryModal";
import { TagList } from "../../../components/recommendation-tags/RecommendationTags";
import RecommendationReviewModal from "./RecommendationReviewModal";
import { ApiGetLatestCampaignHistory } from "../../../api-wrapper/campaign/ApiCampaign";

const CONDITION_SYMBOLS = {
    LESS_THAN_OR_EQUAL_TO: '≤',
    GREATER_THAN_OR_EQUAL_TO: '≥',
    LESS_THAN: '<',
    GREATER_THAN: '>',
    EQUAL_TO: '=',
    NOT_EQUAL_TO: '≠',
    BETWEEN: 'Between',
    '<=': '≤',
    '>=': '≥',
    '<': '<',
    '>': '>',
    '==': '=',
    '=': '=',
    '!=': '≠',
};

const INDIVIDUAL_SCOPES = ["recommendation", "dayparting", "other"];

const DATE_FILTER_LABEL_MAP = {
    TODAY: "Today",
    YESTERDAY: "Yesterday",
    LAST_7_DAYS: "Last 7 Days",
    THIS_WEEK: "This Week",
    LAST_WEEK: "Last Week",
    LAST_30_DAYS: "Last 30 Days",
    THIS_MONTH: "This Month",
    LAST_MONTH: "Last Month",
    YEAR_TO_DATE: "Year to Date",
    LIFETIME: "Lifetime",
};

const formatConditionValue = (type, value, valueType) => {
    if (value === undefined || value === null || value === '') return '—';
    const key = String(type || '').toLowerCase();
    if (['acos', 'ctr', 'cvr', 'conversionrate', 'top of search is', 'topofsearchimpressionshare'].includes(key) || valueType === 'Percentage') {
        return `${value}%`;
    }
    if (key === 'roas') return `${value}x`;
    if (['cost', 'spend', 'sales', 'cpc', 'keywordbid', 'bid', 'budget'].includes(key)) {
        return CurrencyCode(value);
    }
    if (['orders', 'clicks', 'impressions'].includes(key)) {
        return Number(value).toLocaleString();
    }
    return String(value);
};

export const parseRuleConditions = (rule) => {
    if (!rule) return [];
    const rawList = Array.isArray(rule.conditions)
        ? rule.conditions
        : Array.isArray(rule.ruleCondition)
            ? rule.ruleCondition
            : [];

    const list = rawList.map((c) => {
        const isOob = String(c?.conditionType || '').toLowerCase().replace(/[\s_]+/g, '') === 'outofbudget';
        if (isOob) {
            return {
                type: 'Out of Budget',
                op: '',
                val: '',
                text: 'Out of Budget',
                isOob: true,
            };
        }
        let op = CONDITION_SYMBOLS[c.conditionOperator] || c.conditionOperator || '';
        let val = formatConditionValue(c.conditionType, c.conditionValue, c.conditionValueType);
        if (c.conditionOperator === 'BETWEEN') {
            const maxVal = formatConditionValue(c.conditionType, c.conditionMaxValue, c.conditionValueType);
            val = `${val} - ${maxVal}`;
        }
        if (c.conditionStatus) {
            op = c.conditionStatus === 'NOT_ARCHIVED' ? '≠' : '=';
            val = c.conditionStatus === 'NOT_ARCHIVED' ? 'ARCHIVED' : c.conditionStatus;
        }
        if (c.conditionType === 'TargetingType') {
            op = 'in';
            val = (c.targetingTypes || []).join(', ') || '—';
        }
        return {
            type: c.conditionType || 'Condition',
            op,
            val,
            text: `${c.conditionType || ''} ${op} ${val}`.trim(),
        };
    });

    if (rule.isDaysSinceCreation && rule.daysSinceCreation != null) {
        list.push({
            type: 'Days Since Creation',
            op: '≥',
            val: String(rule.daysSinceCreation),
            text: `Days Since Creation ≥ ${rule.daysSinceCreation}`,
        });
    }

    return list;
};

const getRelativeDaysText = (dateStr) => {
    if (!dateStr) return { text: "—", days: 999 };
    const dateMoment = moment(dateStr);
    const now = moment();
    const daysDiff = now.diff(dateMoment.clone().startOf("day"), "days");

    if (daysDiff <= 0) {
        return { text: "Today", days: 0 };
    } else if (daysDiff === 1) {
        return { text: "1 day ago", days: 1 };
    } else {
        return { text: `${daysDiff} days ago`, days: daysDiff };
    }
};

const isAutomaticTarget = (targeting, matchType) => {
    const label = String(targeting || "").trim().toLowerCase();
    const type = String(matchType || "").trim().toUpperCase();
    return ["close-match", "loose-match", "complements", "substitutes", "similar-product", "(_targeting_auto_)"].includes(label) ||
        type === "AUTO" || type.includes("PREDEFINED") || type.startsWith("AUTOMATIC");
};

export const getTargetHistoryKey = (cid, targeting, matchType) => {
    if (!cid || !targeting) return null;
    const cleanCid = String(cid);
    const cleanTarget = String(targeting).toLowerCase().trim();
    const isAuto =
        ["close-match", "loose-match", "complements", "substitutes", "similar-product", "(_targeting_auto_)"].includes(cleanTarget) ||
        String(matchType || "").toUpperCase().includes("PREDEFINED") ||
        String(matchType || "").toUpperCase().startsWith("AUTOMATIC");

    if (!isAuto && matchType) {
        let cleanMatch = String(matchType).toLowerCase().replace(/^(keyword|automatic|targeting|product target)\s*[-:]\s*/i, "").trim();
        if (
            cleanTarget.startsWith("keyword-group=") ||
            cleanMatch === "group" ||
            cleanMatch === "targeting_expression" ||
            cleanMatch.startsWith("keywords_related_to_")
        ) {
            cleanMatch = "group";
        }
        return `${cleanCid}_${cleanTarget}_${cleanMatch}`;
    }
    return `${cleanCid}_${cleanTarget}`;
};

const normalizeHistoryTargetId = (id) => String(id || "").replace(/^[TK]-/, "").trim();

const getTargetHistoryInfo = (history, cid, targeting, matchType, rawTargetId) => {
    const targetId = normalizeHistoryTargetId(rawTargetId);
    const exact = targetId && history[`${cid}_id_${targetId}`];
    if (exact) return exact;

    const matchKey = getTargetHistoryKey(cid, targeting, matchType);
    const textKey = `${cid}_${String(targeting).toLowerCase().trim()}`;
    return [history[matchKey], history[textKey]].find((entry) =>
        entry && (!targetId || !normalizeHistoryTargetId(entry.targetId))
    ) || null;
};

export const getPlacementHistoryKey = (cid, placement) => {
    if (!cid || !placement) return null;
    const cleanCid = String(cid);
    let normPlacement = String(placement).toLowerCase().trim();
    if (normPlacement.includes("top of search")) normPlacement = "top_of_search";
    else if (normPlacement.includes("product page")) normPlacement = "product_pages";
    else if (normPlacement.includes("rest of search")) normPlacement = "rest_of_search";
    else normPlacement = normPlacement.replace(/\s+/g, "_");
    return `${cleanCid}_placement_${normPlacement}`;
};

export const getUpdatedNumericValue = (item, actions = [], gridName = "") => {
    if (!item) return null;
    if (!actions || !actions.length) return null;

    // 1. Campaign: budget column
    if (gridName === "Campaign" || (!gridName && item?.budget != null && !item?.targeting && !item?.placement)) {
        const rawBudget = item?.budget;
        if (rawBudget == null || isNaN(parseFloat(rawBudget))) return null;
        const curr = parseFloat(rawBudget);
        const action = (actions || []).find((a) => ['SetBudget', 'IncreaseBudget', 'DecreaseBudget'].includes(a?.actionName));
        if (!action) return curr;

        const actionVal = parseFloat(action.actionValue || 0);
        let diff = actionVal;
        if (action.actionValueType === "Percentage") {
            diff = (curr * actionVal) / 100;
        }

        let next = curr;
        if (action.actionName === "IncreaseBudget") next = curr + diff;
        if (action.actionName === "DecreaseBudget") next = Math.max(1, curr - diff);
        if (action.actionName === "SetBudget") next = actionVal;
        return next;
    }

    // 2. Targeting: keyword bid column
    if (gridName === "Targeting" || (!gridName && (item?.targetingBid != null || item?.keywordBid != null || item?.targeting != null))) {
        const rawBid = item?.targetingBid != null ? item.targetingBid : (item?.keywordBid != null ? item.keywordBid : item?.bid);
        if (rawBid == null || isNaN(parseFloat(rawBid))) return null;
        const curr = parseFloat(rawBid);
        const action = (actions || []).find((a) => ['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(a?.actionName));
        if (!action) return curr;

        const actionVal = parseFloat(action.actionValue || 0);
        let diff = actionVal;
        if (action.actionValueType === "Percentage") {
            diff = (curr * actionVal) / 100;
        }

        let next = curr;
        if (action.actionName === "IncreaseBid") next = curr + diff;
        if (action.actionName === "DecreaseBid") next = Math.max(0.02, curr - diff);
        if (action.actionName === "SetBid") next = actionVal;
        return next;
    }

    // 3. Placement: placement bid column
    if (gridName === "Placement" || (!gridName && (item?.placement != null || item?.placementBid != null))) {
        const rawBid = item?.placementBid != null ? item.placementBid : item?.bid;
        if (rawBid == null || isNaN(parseFloat(rawBid))) return null;
        const curr = parseFloat(rawBid);
        const action = (actions || []).find((a) => a?.placementType === item?.placement || (!a?.placementType && ['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(a?.actionName)));
        if (!action) return curr;

        const actionVal = parseFloat(action.actionValue || 0);
        let diff = actionVal;
        if (action.actionValueType === "Percentage") {
            diff = (curr * actionVal) / 100;
        }

        let next = curr;
        if (action.actionName === "IncreaseBid") next = curr + diff;
        if (action.actionName === "DecreaseBid") next = Math.max(0, curr - diff);
        if (action.actionName === "SetBid") next = actionVal;
        return next;
    }

    return null;
};

// ─── Column Definitions for each Grid Type ─────────────────────────────────────

const TAG_COLUMN = {
    field: "isNew",
    headerName: "Tag",
    minWidth: 75,
    width: 80,
    maxWidth: 90,
    isDefault: true,
    lockVisible: true,
    cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" },
    cellRenderer: "isNewCell"
};

const CAMPAIGN_COLUMNS = [
    { field: "campaignName", headerName: "Campaign Name", minWidth: 200, flex: 2, cellRenderer: "campaignNameCell" },
    TAG_COLUMN,
    { field: "campaignStatus", headerName: "Status", minWidth: 110, maxWidth: 170, cellRenderer: "campaignStatusCell" },
    { field: "budget", headerName: "Budget", minWidth: 130, cellRenderer: "budgetChangeCell" },
    { field: "impressions", headerName: "Impressions", minWidth: 110, cellRenderer: "numberCell" },
    { field: "clicks", headerName: "Clicks", minWidth: 90, cellRenderer: "numberCell" },
    { field: "spend", headerName: "Spend", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "orders", headerName: "Purchases", minWidth: 90, cellRenderer: "numberCell" },
    { field: "sales", headerName: "Sales", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "acos", headerName: "ACoS", minWidth: 90, maxWidth: 100, cellRenderer: "acosCell" },
    { field: "roas", headerName: "ROAS", minWidth: 90, maxWidth: 100, cellRenderer: "roasCell" },
    { field: "cvr", headerName: "CVR", minWidth: 90, maxWidth: 100, cellRenderer: "cvrCell" },
    { field: "_history", headerName: "History", minWidth: 110, width: 130, maxWidth: 160, pinned: "right", suppressMovable: true, sortable: false, resizable: true, filter: false, cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" }, cellRenderer: "historyActionCell" },
];

const PLACEMENT_COLUMNS = [
    { field: "campaignName", headerName: "Campaign Name", minWidth: 200, flex: 1.5, cellRenderer: "campaignNameCell" },
    TAG_COLUMN,
    { field: "campaignStatus", headerName: "Status", minWidth: 100, maxWidth: 120, cellRenderer: "statusCell" },
    { field: "placement", headerName: "Placement", minWidth: 140 },
    { field: "placementBid", headerName: "Placement Bid", minWidth: 140, cellRenderer: "placementBidChangeCell" },
    { field: "impressions", headerName: "Impressions", minWidth: 110, cellRenderer: "numberCell" },
    { field: "clicks", headerName: "Clicks", minWidth: 90, cellRenderer: "numberCell" },
    { field: "spend", headerName: "Spend", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "orders", headerName: "Purchases", minWidth: 90, cellRenderer: "numberCell" },
    { field: "sales", headerName: "Sales", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "acos", headerName: "ACoS", minWidth: 90, maxWidth: 100, cellRenderer: "acosCell" },
    { field: "roas", headerName: "ROAS", minWidth: 90, maxWidth: 100, cellRenderer: "roasCell" },
    { field: "cvr", headerName: "CVR", minWidth: 90, maxWidth: 100, cellRenderer: "cvrCell" },
    { field: "_history", headerName: "History", minWidth: 110, width: 130, maxWidth: 160, pinned: "right", suppressMovable: true, sortable: false, resizable: true, filter: false, cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" }, cellRenderer: "historyActionCell" },
];

const TARGETING_COLUMNS = [
    { field: "campaignName", headerName: "Campaign Name", minWidth: 180, flex: 1, cellRenderer: "campaignNameCell" },
    TAG_COLUMN,
    { field: "campaignStatus", headerName: "Campaign Status", minWidth: 110, maxWidth: 130, cellRenderer: "statusCell" },
    { field: "adGroupName", headerName: "Ad Group Name", minWidth: 160, flex: 1 },
    { field: "adGroupStatus", headerName: "Ad Group Status", minWidth: 110, maxWidth: 130, cellRenderer: "statusCell" },
    { field: "targeting", headerName: "Targeting", minWidth: 180, flex: 1, cellRenderer: "targetingNameCell" },
    { field: "matchType", headerName: "Target Type", minWidth: 110, cellRenderer: "targetTypeCell" },
    { field: "targetingBid", headerName: "Keyword Bid", minWidth: 140, cellRenderer: "targetingBidChangeCell" },
    { field: "keywordStatus", headerName: "Status", minWidth: 110, maxWidth: 170, cellRenderer: "targetingStatusCell" },
    { field: "impressions", headerName: "Impressions", minWidth: 110, cellRenderer: "numberCell" },
    { field: "clicks", headerName: "Clicks", minWidth: 90, cellRenderer: "numberCell" },
    { field: "spend", headerName: "Spend", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "orders", headerName: "Purchases", minWidth: 90, cellRenderer: "numberCell" },
    { field: "sales", headerName: "Sales", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "acos", headerName: "ACoS", minWidth: 90, maxWidth: 100, cellRenderer: "acosCell" },
    { field: "roas", headerName: "ROAS", minWidth: 90, maxWidth: 100, cellRenderer: "roasCell" },
    { field: "cvr", headerName: "CVR", minWidth: 90, maxWidth: 100, cellRenderer: "cvrCell" },
    { field: "_history", headerName: "History", minWidth: 110, width: 130, maxWidth: 160, pinned: "right", suppressMovable: true, sortable: false, resizable: true, filter: false, cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" }, cellRenderer: "historyActionCell" },
];

const SEARCH_TERM_COLUMNS = [
    { field: "campaignName", headerName: "Campaign Name", minWidth: 180, flex: 1, cellRenderer: "campaignNameCell" },
    TAG_COLUMN,
    { field: "campaignStatus", headerName: "Campaign Status", minWidth: 110, maxWidth: 130, cellRenderer: "statusCell" },
    { field: "adGroupName", headerName: "Ad Group Name", minWidth: 160, flex: 1 },
    { field: "adGroupStatus", headerName: "Ad Group Status", minWidth: 110, maxWidth: 130, cellRenderer: "statusCell" },
    { field: "searchTerm", headerName: "Search Term", minWidth: 180, flex: 1.2 },
    { field: "recommendedAction", headerName: "Recommended Action", minWidth: 180, cellRenderer: "searchTermActionCell" },
    { field: "impressions", headerName: "Impressions", minWidth: 110, cellRenderer: "numberCell" },
    { field: "clicks", headerName: "Clicks", minWidth: 90, cellRenderer: "numberCell" },
    { field: "spend", headerName: "Spend", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "orders", headerName: "Purchases", minWidth: 90, cellRenderer: "numberCell" },
    { field: "sales", headerName: "Sales", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "acos", headerName: "ACoS", minWidth: 90, maxWidth: 100, cellRenderer: "acosCell" },
    { field: "roas", headerName: "ROAS", minWidth: 90, maxWidth: 100, cellRenderer: "roasCell" },
    { field: "cvr", headerName: "CVR", minWidth: 90, maxWidth: 100, cellRenderer: "cvrCell" },
    { field: "_history", headerName: "History", minWidth: 110, width: 130, maxWidth: 160, pinned: "right", suppressMovable: true, sortable: false, resizable: true, filter: false, cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" }, cellRenderer: "historyActionCell" },
];

const PRODUCTS_COLUMNS = [
    { field: "campaignName", headerName: "Campaign Name", minWidth: 180, flex: 1, cellRenderer: "campaignNameCell" },
    TAG_COLUMN,
    { field: "campaignStatus", headerName: "Campaign Status", minWidth: 110, maxWidth: 130, cellRenderer: "statusCell" },
    { field: "adGroupName", headerName: "Ad Group Name", minWidth: 160, flex: 1 },
    { field: "adGroupStatus", headerName: "Ad Group Status", minWidth: 110, maxWidth: 130, cellRenderer: "statusCell" },
    { field: "asins", headerName: "ASIN", minWidth: 120 },
    { field: "sku", headerName: "SKU", minWidth: 130 },
    { field: "productName", headerName: "Product Name", minWidth: 180, flex: 1 },
    { field: "productStatus", headerName: "Status", minWidth: 110, maxWidth: 140, cellRenderer: "statusCell" },
    { field: "impressions", headerName: "Impressions", minWidth: 110, cellRenderer: "numberCell" },
    { field: "clicks", headerName: "Clicks", minWidth: 90, cellRenderer: "numberCell" },
    { field: "spend", headerName: "Spend", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "orders", headerName: "Purchases", minWidth: 90, cellRenderer: "numberCell" },
    { field: "sales", headerName: "Sales", minWidth: 100, cellRenderer: "currencyCell" },
    { field: "acos", headerName: "ACoS", minWidth: 90, maxWidth: 100, cellRenderer: "acosCell" },
    { field: "roas", headerName: "ROAS", minWidth: 90, maxWidth: 100, cellRenderer: "roasCell" },
    { field: "cvr", headerName: "CVR", minWidth: 90, maxWidth: 100, cellRenderer: "cvrCell" },
    { field: "_history", headerName: "History", minWidth: 110, width: 130, maxWidth: 160, pinned: "right", suppressMovable: true, sortable: false, resizable: true, filter: false, cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" }, cellRenderer: "historyActionCell" },
];

// ─── Column Configurations by Grid Type ───────────────────────────────────────
const GRID_COLUMN_CONFIG = {
    Campaign: CAMPAIGN_COLUMNS,
    Placement: PLACEMENT_COLUMNS,
    Targeting: TARGETING_COLUMNS,
    "Search Term": SEARCH_TERM_COLUMNS,
    Products: PRODUCTS_COLUMNS,
};

// Default columns if grid type not found
const DEFAULT_COLUMNS = [
    { field: "campaignName", headerName: "Campaign Name", minWidth: 200, flex: 1, cellRenderer: "campaignNameCell" },
    TAG_COLUMN,
    { field: "impressions", headerName: "Impressions", cellRenderer: "numberCell" },
    { field: "clicks", headerName: "Clicks", cellRenderer: "numberCell" },
    { field: "spend", headerName: "Spend", cellRenderer: "currencyCell" },
    { field: "sales", headerName: "Sales", cellRenderer: "currencyCell" },
    { field: "acos", headerName: "ACoS", cellRenderer: "acosCell" },
    { field: "_history", headerName: "History", minWidth: 110, width: 130, maxWidth: 160, pinned: "right", suppressMovable: true, sortable: false, resizable: true, filter: false, cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" }, cellRenderer: "historyActionCell" },
];


// ─── Static Cell Renderers ────────────────────────────────────────────────────
const StatusCell = ({ value, isNewTarget = false }) => {
    const isEnabled = value === "ENABLED";
    const isOutOfBudget = value === "OUT_OF_BUDGET" || value === "out_of_budget";

    if (isOutOfBudget) {
        return (
            <span style={{
                background: "rgba(245, 158, 11, 0.15)",
                color: "#f59e0b",
                border: "1px solid rgba(245, 158, 11, 0.35)",
                padding: "2px 8px",
                borderRadius: 20,
                fontSize: 11,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                whiteSpace: "nowrap",
                boxShadow: isNewTarget ? "0 0 8px rgba(245, 158, 11, 0.25)" : "none"
            }}>
                Out Of Budget
            </span>
        );
    }

    return (
        <span style={{
            background: isEnabled ? "rgba(34, 197, 94, 0.15)" : "rgba(239, 68, 68, 0.15)",
            color: isEnabled ? "#22c55e" : "#ef4444",
            border: `1px solid ${isEnabled ? "rgba(34, 197, 94, 0.3)" : "rgba(239, 68, 68, 0.3)"}`,
            padding: "2px 8px",
            borderRadius: 20,
            fontSize: 11,
            fontWeight: 600,
            display: "inline-flex",
            alignItems: "center",
            whiteSpace: "nowrap",
            boxShadow: isNewTarget ? (isEnabled ? "0 0 8px rgba(34, 197, 94, 0.25)" : "0 0 8px rgba(239, 68, 68, 0.25)") : "none"
        }}>
            {isEnabled ? "Enabled" : "Paused"}
        </span>
    );
};

const ACoSCell = ({ value }) => {
    if (value == null || isNaN(parseFloat(value))) return <span>—</span>;
    const num = parseFloat(value);
    const v = num.toFixed(2);
    const color = num === 0 ? "inherit" : num > 50 ? "#ef4444" : num > 30 ? "#f97316" : "#22c55e";
    return <span style={{ color, fontWeight: 600 }}>{v}%</span>;
};

const RoaSCell = ({ value }) => {
    if (value == null || isNaN(parseFloat(value))) return <span>—</span>;
    const num = parseFloat(value);
    const v = num.toFixed(2);
    const color = num < 1 ? "#ef4444" : num < 2 ? "#f97316" : "#22c55e";
    return <span style={{ color, fontWeight: 600 }}>{v}x</span>;
};

const CvrCell = ({ value }) => {
    if (value == null || isNaN(parseFloat(value))) return <span>—</span>;
    const num = parseFloat(value);
    const v = num.toFixed(2);
    const color = num > 10 ? "#22c55e" : num > 5 ? "#f97316" : "#ef4444";
    return <span style={{ color, fontWeight: 600 }}>{v}%</span>;
};

const CurrencyCell = ({ value }) => (
    <span className="text-slate-700 dark:text-slate-200 font-medium">{value != null ? CurrencyCode(value) : "—"}</span>
);

const NumberCell = ({ value }) => (
    <span className="text-slate-700 dark:text-slate-200 font-medium">{value != null ? Number(value).toLocaleString() : "—"}</span>
);

const DecimalCell = ({ value }) => (
    <span className="text-slate-700 dark:text-slate-200 font-medium">{value != null ? parseFloat(value).toFixed(2) : "—"}</span>
);

const IsNewCell = ({ value, data }) => {
    const { t } = useTranslation();
    if (data?.appliedPendingSync === true) {
        return (
            <span
                title={t("Applied in Amazon. Waiting for the change to sync.")}
                className="bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/30 px-2 py-0.5 rounded-full text-[10px] font-bold inline-flex items-center justify-center whitespace-nowrap leading-tight select-none"
            >
                {t("Applied")}
            </span>
        );
    }
    const isNew = Boolean(value);
    if (isNew) {
        return (
            <span
                className="bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 px-2 py-0.5 rounded-full text-[10px] font-bold tracking-wider inline-flex items-center justify-center whitespace-nowrap leading-tight select-none shadow-sm"
            >
                NEW
            </span>
        );
    }
    return (
        <span
            className="bg-slate-100 dark:bg-white/5 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-white/10 px-2 py-0.5 rounded-full text-[10px] font-bold tracking-wider inline-flex items-center justify-center whitespace-nowrap leading-tight select-none"
        >
            OLD
        </span>
    );
};

// ─── Action label mapping ────────────────────────────────────────────────────
const ACTION_LABEL_MAP = {
    SetBudget: "Set Budget",
    IncreaseBudget: "Increase Budget",
    DecreaseBudget: "Decrease Budget",
    CampaignEnable: "Enable Campaign",
    CampaignPause: "Pause Campaign",
    IncreaseBid: "Increase Bid",
    DecreaseBid: "Decrease Bid",
    SetBid: "Set Bid",
    EnableTargeting: "Enable Targeting",
    PauseTargeting: "Pause Targeting",
    AddAsTargeting: "Add as Targeting",
    AddAsNegativeTargeting: "Add as Negative Targeting",
    EnableProduct: "Enabled Product",
    DisableProduct: "Disabled Product",
};

const PLACEMENT_LABEL_MAP = {
    "Top of Search": "Top Search",
    "Rest of Search": "Rest Search",
    "Product Page": "Product Page",
    "Product Pages": "Product Page",
};

const getActionIcon = (actionName, size = 12) => {
    if (!actionName) return null;
    if (actionName.includes("Increase")) return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5M5 12l7-7 7 7" /></svg>;
    if (actionName.includes("Decrease")) return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M19 12l-7 7-7-7" /></svg>;
    if (actionName.includes("Pause")) return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="6" y="4" width="4" height="16" /><rect x="14" y="4" width="4" height="16" /></svg>;
    if (actionName.includes("Enable")) return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="5 3 19 12 5 21 5 3" /></svg>;
    if (actionName === "AddAsNegativeTargeting") return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><line x1="8" y1="12" x2="16" y2="12" /></svg>;
    if (actionName === "AddAsTargeting") return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="16" /><line x1="8" y1="12" x2="16" y2="12" /></svg>;

    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><circle cx="12" cy="12" r="6" /><circle cx="12" cy="12" r="2" /></svg>;
};

const getActionColors = (actionName, isDark) => {
    return {
        bg: isDark ? "rgba(56, 189, 248, 0.12)" : "rgba(26, 159, 212, 0.08)",
        text: isDark ? "#38bdf8" : "#1A9FD4",
        border: isDark ? "rgba(56, 189, 248, 0.25)" : "rgba(26, 159, 212, 0.18)"
    };
};

// ─── Helper: format date to yyyy-MM-dd ───────────────────────────────────────
function toYMD(date) {
    if (!date) return null;
    const d = new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

const isPlacementMatch = (itemPlacement, targetPlacementType) => {
    if (!targetPlacementType || !itemPlacement) return false;
    const normTarget = String(targetPlacementType).toLowerCase().replace(/[^a-z0-9]/g, "");
    const normItem = String(itemPlacement).toLowerCase().replace(/[^a-z0-9]/g, "");

    if (normTarget.includes("top") && normItem.includes("top")) return true;
    if (normTarget.includes("rest") && normItem.includes("rest")) return true;
    if (normTarget.includes("product") && normItem.includes("product")) return true;

    return normTarget === normItem;
};

const formatActionDisplay = (action, gridName = "") => {
    if (!action) return "";
    const label = ACTION_LABEL_MAP[action.actionName] || action.actionName;
    let actionText = label;

    if (gridName === "Placement" && action.placementType) {
        const placementLabel = PLACEMENT_LABEL_MAP[action.placementType] || action.placementType;
        actionText = `${label} (${placementLabel})`;
    }

    if (action.actionValue && action.actionValueType) {
        const symbol = action.actionValueType === "Percentage" ? "%" : "";
        actionText = `${actionText} ${action.actionValue}${symbol}`;
    }

    if (gridName === "Search Term" && action.matchType) {
        actionText = `${actionText} - ${action.matchType}`;
    }

    return actionText;
};

const RecommendationInfoTooltip = ({ message, label }) => {
    const { t } = useTranslation();

    const tooltipMessage = message || t("These are the conditions and actions configured for this recommendation rule.");
    const tooltipLabel = label || t("View recommendation configuration details");

    return (
        <TooltipProvider delayDuration={100}>
            <Tooltip>
                <TooltipTrigger asChild>
                    <button
                        type="button"
                        className="w-5 h-5 rounded-full inline-flex items-center justify-center text-slate-400 hover:text-sky-500 hover:bg-sky-500/10 dark:hover:bg-sky-500/20 transition-all cursor-pointer border border-slate-200/80 dark:border-white/10 hover:border-sky-500/30 flex-shrink-0"
                        aria-label={tooltipLabel}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <FiInfo size={11} />
                    </button>
                </TooltipTrigger>
                <TooltipContent
                    side="bottom"
                    align="start"
                    sideOffset={6}
                    className="z-[99999] max-w-[280px] bg-slate-900/95 dark:bg-[#0c1222]/95 backdrop-blur-xl text-white border border-slate-700/80 dark:border-white/15 rounded-xl px-3 py-2 shadow-[0_12px_32px_rgba(0,0,0,0.4)] animate-in fade-in-0 zoom-in-95 pointer-events-auto"
                >
                    <div className="flex items-center gap-2 text-xs text-left">
                        <span className="p-1 rounded-md bg-sky-500/20 text-sky-400 flex items-center justify-center flex-shrink-0">
                            <FiInfo size={12} />
                        </span>
                        <span className="text-[11px] leading-relaxed text-slate-200 dark:text-slate-100 font-medium">
                            {tooltipMessage}
                        </span>
                    </div>
                </TooltipContent>
            </Tooltip>
        </TooltipProvider>
    );
};

const RecommendationHeaderCheckbox = React.memo(({ getRowId, toggleAll, headerCheckboxEvents, paginatedDataRef, selectedRowsRef }) => {
    const computeChecked = useCallback(() => {
        const visibleRows = paginatedDataRef?.current || [];
        if (!visibleRows.length || !selectedRowsRef?.current?.length) return false;
        const selIds = new Set(selectedRowsRef.current.map(getRowId));
        return visibleRows.every((r) => selIds.has(getRowId(r)));
    }, [getRowId, paginatedDataRef, selectedRowsRef]);

    const [checked, setChecked] = useState(computeChecked);

    useEffect(() => {
        const onUpdate = () => {
            setChecked(computeChecked());
        };
        headerCheckboxEvents?.addEventListener("change", onUpdate);
        onUpdate();
        return () => {
            headerCheckboxEvents?.removeEventListener("change", onUpdate);
        };
    }, [computeChecked, headerCheckboxEvents]);

    const handleToggle = (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        const nextVal = !checked;
        setChecked(nextVal);
        toggleAll(nextVal);
    };

    return (
        <div
            className="flex items-center justify-center w-full h-full cursor-pointer py-1"
            onClick={handleToggle}
            onMouseDown={(e) => e.stopPropagation()}
            title={checked ? "Deselect this page" : "Select all on this page"}
        >
            <StyledCheckbox
                checked={checked}
                onChange={handleToggle}
            />
        </div>
    );
});

function RecommendationModal({ show, onHide, snapshot, profileId, adType, loading: externalLoading, refreshGrid, onDateRangeChange }) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { currencyCode, countryCode } = useContext(ProfileContext) || {};
    const minimumBid = getMarketplaceMinBid(currencyCode, countryCode, null);
    const minimumBidLabel = minimumBid == null ? "" : CurrencyCode(minimumBid, currencyCode);
    const [searchTermsDrawer, setSearchTermsDrawer] = useState(null);

    const [isDark, setIsDark] = useState(document.documentElement.getAttribute("data-theme") === "dark");
    useEffect(() => {
        const handleTheme = () => setIsDark(document.documentElement.getAttribute("data-theme") === "dark");
        const observer = new MutationObserver(handleTheme);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        return () => observer.disconnect();
    }, []);

    const [internalRule, setInternalRule] = useState(snapshot?.rule || {});
    const [hasDateOverride, setHasDateOverride] = useState(Boolean(normalizeRecommendationDateRange(snapshot?.dateRangeOverride)));
    const rule = internalRule || snapshot?.rule || {};
    const actions = useMemo(
        () =>
            Array.isArray(rule?.actions)
                ? rule.actions.filter((a) => a && a.actionName && String(a.actionName).toLowerCase() !== "none")
                : [],
        [rule?.actions]
    );
    const gridName = rule?.gridName || "";
    const targetingServerPaginated = gridName === "Targeting" && snapshot?.serverPaginated === true;
    const ruleConditions = useMemo(() => parseRuleConditions(rule), [rule]);
    const lookbackLabel = hasDateOverride ? "Selected date range" : rule?.reportDate
        ? (DATE_FILTER_LABEL_MAP[rule.reportDate] || String(rule.reportDate).replace(/_/g, " "))
        : null;
    const gridRef = useRef(null);
    const lastFetchedKeyRef = useRef("");

    // ─── Date range & pagination state ───
    const [dateRange, setDateRange] = useState([null, null]);
    // A displayed rule window is not an explicit override (notably for LIFETIME).
    const effectiveDateRangeRef = useRef(normalizeRecommendationDateRange(snapshot?.dateRangeOverride));
    const [campaignSearch, setCampaignSearch] = useState("");
    const [internalData, setInternalData] = useState(snapshot?.data || []);
    const [totalAllRecords, setTotalAllRecords] = useState(snapshot?.totalAllRecords ?? snapshot?.totalRecords ?? snapshot?.count ?? 0);
    const [latestNewCount, setLatestNewCount] = useState(snapshot?.newCount ?? null);
    const [totalRecords, setTotalRecords] = useState(snapshot?.totalRecords ?? snapshot?.count ?? 0);
    const [loadedTargetingFilterKey, setLoadedTargetingFilterKey] = useState(null);
    const [currentPage, setCurrentPage] = useState(snapshot?.currentPage || 1);
    const [perPage, setPerPage] = useState(snapshot?.perPage || 25);
    const [dateLoading, setDateLoading] = useState(false);
    const [applyLoading, setApplyLoading] = useState(false);
    const [selectAllLoading, setSelectAllLoading] = useState(false);
    const allFetchedDataRef = useRef(null);
    const detailRequestRef = useRef(0);
    const selectAllRequestRef = useRef(0);
    const detailQueryRef = useRef(null);
    const lastRequestedTargetingFilterRef = useRef(null);
    const viewKey = JSON.stringify([show, snapshot?.rule?._id || snapshot?._id, profileId || snapshot?.profileId, adType]);
    const viewKeyRef = useRef(viewKey);
    viewKeyRef.current = viewKey;
    const fromDate = toYMD(dateRange?.[0]) || undefined;
    const toDate = toYMD(dateRange?.[1]) || undefined;
    const drawerScopeKey = JSON.stringify([viewKey, fromDate, toDate]);
    const activeDrawer = show && searchTermsDrawer?.scopeKey === drawerScopeKey ? searchTermsDrawer : null;
    const closeSearchTerms = useCallback(() => {
        setSearchTermsDrawer(null);
        requestAnimationFrame(() => activeDrawer?.trigger?.focus());
    }, [activeDrawer]);
    useEffect(() => () => {
        detailRequestRef.current += 1;
        selectAllRequestRef.current += 1;
    }, []);

    // Seed date range and data whenever the snapshot or show changes
    useEffect(() => {
        detailRequestRef.current += 1;
        selectAllRequestRef.current += 1;
        detailQueryRef.current = null;
        lastRequestedTargetingFilterRef.current = null;
        setLoadedTargetingFilterKey(null);
        setDateLoading(false);
        if (!show || !snapshot) {
            setInternalData([]);
            setTotalAllRecords(0);
            setLatestNewCount(null);
            setTotalRecords(0);
            setInternalRule(null);
            setDateRange([null, null]);
            effectiveDateRangeRef.current = null;
            setHasDateOverride(false);
            setLatestHistoryMap({});
            setSelectedRows([]);
            setOutsideHistoryScopes(["all", "recommendation", "dayparting", "other"]);
            setScopePopoverOpen(false);
            setHistoryFilter("all");
            setCampaignSearch("");
            setCurrentPage(1);
            setPerPage(25);
            lastFetchedKeyRef.current = "";
            allFetchedDataRef.current = null;
            return;
        }

        const currentRule = snapshot?.rule || {};
        setInternalRule(currentRule);
        const from = currentRule?.fromDate ? moment(currentRule.fromDate).toDate() : null;
        const to = currentRule?.toDate ? moment(currentRule.toDate).toDate() : null;
        // The snapshot records the list range used by the initial detail request.
        // Parent updates from this modal must not reseed rows from an older snapshot.
        const override = normalizeRecommendationDateRange(snapshot.dateRangeOverride);
        effectiveDateRangeRef.current = override;
        setDateRange(override || (currentRule.reportDate === "LIFETIME" ? [null, null] : [from, to]));
        setHasDateOverride(Boolean(override));
        setInternalData(snapshot?.data || []);
        const total = snapshot?.totalRecords ?? snapshot?.count ?? (snapshot?.data?.length || 0);
        setTotalAllRecords(snapshot?.totalAllRecords ?? total);
        setLatestNewCount(snapshot?.newCount ?? currentRule?.newCount ?? null);
        setTotalRecords(total);
        setCurrentPage(snapshot?.currentPage || 1);
        setPerPage(snapshot?.perPage || 25);
    }, [show, snapshot?._id, snapshot?.rule?._id, snapshot?.data]);

    const transformedData = useMemo(() => {
        let list = (internalData || []).map((item, index) => ({
            ...item,
            id: item._id || `${item.campaignId}-${index}`,
            placementBid: item.placementBid || item.bid || null,
            keywordBid: item.keywordBid || item.bid || null,
            targetType: item.targetType || (item.targeting ? "Keyword" : null),
            keywordStatus: item.keywordStatus || item.status || "ENABLED",
            cvr: item.cvr || (item.orders && item.clicks ? (item.orders / item.clicks) * 100 : 0),
            placement: item.placement || item.placementType || null,
        }));

        if (gridName === "Placement" && actions.length > 0) {
            const placementTypes = actions.map((a) => a.placementType).filter(Boolean);
            if (placementTypes.length > 0) {
                list = list.filter((item) => {
                    if (!item.placement) return false;
                    return placementTypes.some((pt) => isPlacementMatch(item.placement, pt));
                });
            }
        }

        return list;
    }, [internalData, gridName, actions]);

    const displayNewCount = useMemo(() => {
        const fromData = (transformedData || []).filter((item) => Boolean(item.isNew)).length;
        return latestNewCount != null ? Number(latestNewCount) : fromData;
    }, [transformedData, latestNewCount]);

    const [selectedRows, setSelectedRows] = useState([]);
    const [showReviewModal, setShowReviewModal] = useState(false);
    const [showHistoryModal, setShowHistoryModal] = useState(false);
    const [selectedHistoryCampaign, setSelectedHistoryCampaign] = useState(null);
    const [latestHistoryMap, setLatestHistoryMap] = useState({});
    const latestHistoryMapRef = useRef(latestHistoryMap);
    useEffect(() => { latestHistoryMapRef.current = latestHistoryMap; }, [latestHistoryMap]);
    const [outsideHistoryScopes, setOutsideHistoryScopes] = useState(["all", "recommendation", "dayparting", "other"]);
    const [scopePopoverOpen, setScopePopoverOpen] = useState(false);
    const scopeOptions = useMemo(() => [
        { value: "all", label: t("All History") },
        { value: "recommendation", label: t("Recommendation History") },
        { value: "dayparting", label: t("Dayparting History") },
        { value: "other", label: t("Other History") },
    ], [t]);

    const isAllScope = outsideHistoryScopes.includes("all") || INDIVIDUAL_SCOPES.every((s) => outsideHistoryScopes.includes(s)) || outsideHistoryScopes.length === 0;
    const apiHistoryScope = useMemo(() => {
        return isAllScope ? "all" : outsideHistoryScopes.filter((s) => s !== "all");
    }, [isAllScope, outsideHistoryScopes]);
    const [historyFilter, setHistoryFilter] = useState("all"); // "all" | "unchanged" | "before_days"
    const [filterDays, setFilterDays] = useState(7);
    const targetingHistoryFilter = ["unchanged", "before_days", "exact_days"].includes(historyFilter);
    const targetingFilters = {
        targetingModal: true,
        filterType: historyFilter,
        filterDays: historyFilter === "exact_days" ? Math.max(0, parseInt(filterDays, 10) || 0)
            : historyFilter === "before_days" ? Math.max(1, Number(filterDays) || 7) : undefined,
        campaignSearch: campaignSearch.trim().toLowerCase(),
        historyScope: targetingHistoryFilter ? apiHistoryScope : "all",
        minimumBid,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    const targetingFilterKey = JSON.stringify(targetingFilters);
    const targetingFilterPending = targetingServerPaginated && loadedTargetingFilterKey !== null
        && loadedTargetingFilterKey !== targetingFilterKey;
    const targetingFiltersRef = useRef(null);
    targetingFiltersRef.current = { key: targetingFilterKey, payload: targetingFilters };
    const selectionScope = JSON.stringify([viewKey, dateRange?.map(toYMD), targetingServerPaginated ? targetingFilterKey : historyFilter]);
    const selectionScopeRef = useRef(selectionScope);
    selectionScopeRef.current = selectionScope;
    useEffect(() => {
        selectAllRequestRef.current += 1;
        setSelectAllLoading(false);
    }, [selectionScope]);
    const selectedRowsRef = useRef([]);

    // ─── Filtered Data based on History Filter & Bid/Budget Threshold ───
    const filteredData = useMemo(() => {
        if (targetingServerPaginated) return transformedData;
        let list = transformedData || [];

        if (campaignSearch && campaignSearch.trim()) {
            const q = campaignSearch.toLowerCase().trim();
            list = list.filter((item) => {
                const cName = String(item?.campaignName || item?.campaignDetails?.name || "").toLowerCase();
                const cId = String(item?.campaignId || item?.campaignID || item?.campaign_id || "");
                const tName = String(item?.targeting || item?.keywordText || item?.searchTerm || "").toLowerCase();
                const agName = String(item?.adGroupName || item?.adGroupDetails?.name || "").toLowerCase();
                return cName.includes(q) || cId.includes(q) || tName.includes(q) || agName.includes(q);
            });
        }

        const isBelow = (item) => {
            if (gridName === "Targeting") return isBelowMarketplaceBid(item, actions, minimumBid);
            const val = getUpdatedNumericValue(item, actions, gridName);
            return val !== null && Number(val.toFixed(2)) < 1;
        };
        if (historyFilter === "less_than_one") return list.filter(isBelow);
        const nonLessThanOneList = list.filter((item) => !isBelow(item));

        const getRowHistoryInfo = (item) => {
            const cid = item?.campaignId || item?.campaignID || item?.campaign_id;
            if (!cid) return null;

            // 1. Placement Grid / Row
            if (gridName === "Placement" || item?.placement) {
                if (item?.placement) {
                    const pKey = getPlacementHistoryKey(cid, item.placement);
                    if (latestHistoryMap[pKey]) return latestHistoryMap[pKey];
                }
                return latestHistoryMap[`${cid}_placement`] || null;
            }

            // 2. Targeting / Search Term Grid / Row
            const targeting = item?.targeting || item?.keywordText || item?.keyword || item?.targetName || item?.searchTerm;
            const matchType = item?.matchType || item?.targetType;
            if (targeting) {
                return getTargetHistoryInfo(latestHistoryMap, cid, targeting, matchType, item?.targetId || item?._id?.targetId);
            }

            // 3. Campaign Grid / Row (Campaign budget/status)
            return latestHistoryMap[String(cid)] || latestHistoryMap[Number(cid)] || null;
        };

        if (historyFilter === "all") return nonLessThanOneList;

        if (historyFilter === "new_only") {
            return nonLessThanOneList.filter((item) => Boolean(item.isNew));
        }

        if (historyFilter === "unchanged") {
            return nonLessThanOneList.filter((item) => {
                const historyInfo = getRowHistoryInfo(item);
                return !historyInfo?.latestCreatedAt;
            });
        }

        if (historyFilter === "before_days") {
            const daysThreshold = Math.max(1, Number(filterDays) || 7);
            return nonLessThanOneList.filter((item) => {
                const historyInfo = getRowHistoryInfo(item);
                if (!historyInfo?.latestCreatedAt) return false;
                const relative = getRelativeDaysText(historyInfo.latestCreatedAt);
                return relative.days >= daysThreshold;
            });
        }

        if (historyFilter === "exact_days") {
            const targetDay = Math.max(0, parseInt(filterDays, 10) || 0);
            return nonLessThanOneList.filter((item) => {
                const historyInfo = getRowHistoryInfo(item);
                if (!historyInfo?.latestCreatedAt) return false;
                const relative = getRelativeDaysText(historyInfo.latestCreatedAt);
                return relative.days === targetDay;
            });
        }

        return nonLessThanOneList;
    }, [transformedData, historyFilter, filterDays, latestHistoryMap, actions, gridName, campaignSearch, minimumBid, targetingServerPaginated]);

    // ─── Data slice / view for current page ───
    // If backend returned paginated data (totalRecords > internalData.length),
    // internalData is already the sliced page from backend. Otherwise fallback to client slice.
    const isServerPaginated = targetingServerPaginated || (gridName !== "Targeting" && Boolean(totalRecords && totalRecords > internalData.length));
    const displayData = useMemo(() => {
        if (targetingFilterPending) return [];
        if (isServerPaginated) {
            return filteredData;
        }
        const start = (currentPage - 1) * perPage;
        return (filteredData || []).slice(start, start + perPage);
    }, [filteredData, isServerPaginated, currentPage, perPage, targetingFilterPending]);

    const paginatedDataRef = useRef(displayData);
    paginatedDataRef.current = displayData;
    selectedRowsRef.current = selectedRows;

    const rowDataRef = useRef(filteredData);
    rowDataRef.current = filteredData;

    const headerCheckboxEvents = useMemo(() => new EventTarget(), []);

    useEffect(() => {
        headerCheckboxEvents.dispatchEvent(new Event("change"));
    }, [selectedRows, displayData, headerCheckboxEvents]);

    // Ensure currentPage does not exceed total pages
    useEffect(() => {
        const total = targetingServerPaginated ? totalRecords : totalRecords || filteredData?.length || 0;
        const maxPage = Math.max(1, Math.ceil(total / perPage));
        if (!targetingServerPaginated && currentPage > maxPage) {
            setCurrentPage(maxPage);
        }
    }, [totalRecords, filteredData?.length, perPage, currentPage, targetingServerPaginated]);

    const uniqueCampaignIds = useMemo(() => {
        const set = new Set();
        const rows = targetingServerPaginated ? [...transformedData, ...selectedRows] : transformedData;
        rows.forEach((row) => {
            const cid = row?.campaignId || row?.campaignID || row?.campaign_id;
            if (cid) set.add(String(cid));
        });
        return Array.from(set).sort();
    }, [transformedData, selectedRows, targetingServerPaginated]);

    const campaignIdsKey = useMemo(() => {
        return uniqueCampaignIds.join(",");
    }, [uniqueCampaignIds]);

    useEffect(() => {
        if (!show) {
            lastFetchedKeyRef.current = "";
            return;
        }

        const activeProfileId = profileId || snapshot?.profileId;
        if (!campaignIdsKey || !activeProfileId) return;

        const scopesKey = Array.isArray(apiHistoryScope) ? apiHistoryScope.slice().sort().join(",") : apiHistoryScope;
        const requestKey = `${activeProfileId}_${campaignIdsKey}_${scopesKey}`;
        if (lastFetchedKeyRef.current === requestKey) {
            return;
        }

        let isMounted = true;
        lastFetchedKeyRef.current = requestKey;

        ApiGetLatestCampaignHistory({
            profileId: activeProfileId,
            campaignIds: campaignIdsKey.split(","),
            historyScope: apiHistoryScope,
        }).then((res) => {
            if (isMounted && res?.isSuccess) {
                const mapData = res?.data || {};
                setLatestHistoryMap(mapData);
                latestHistoryMapRef.current = mapData;
                if (gridRef.current?.api) {
                    if (typeof gridRef.current.api.refreshCells === "function") {
                        gridRef.current.api.refreshCells({ columns: ["_history"], force: true });
                    }
                    if (typeof gridRef.current.api.redrawRows === "function") {
                        gridRef.current.api.redrawRows();
                    }
                }
            }
        }).catch((err) => {
            console.error("Failed to load latest campaign history:", err);
            if (lastFetchedKeyRef.current === requestKey) {
                lastFetchedKeyRef.current = "";
            }
        });

        return () => { isMounted = false; };
    }, [show, campaignIdsKey, profileId, snapshot?.profileId, apiHistoryScope]);

    useEffect(() => {
        setSelectedRows([]);
        setHistoryFilter("all");
        setCurrentPage(1);
    }, [show, snapshot?._id, adType]);

    const fetchData = useCallback(async (targetPage = 1, targetPerPage = perPage, targetDateRange = dateRange, targetFilter = historyFilter, keepRowsVisible = false) => {
        const ruleId = snapshot?.rule?._id || snapshot?._id || internalRule?._id;
        if (!ruleId) return;
        // Refresh/pagination supersedes pending select-all even if dates stay equal.
        selectAllRequestRef.current += 1;
        setSelectAllLoading(false);

        const activeProfileId = profileId || snapshot?.profileId;
        const isTargeting = (internalRule?.gridName || snapshot?.rule?.gridName) === "Targeting";
        const activeTargetingFilters = targetingServerPaginated ? targetingFiltersRef.current : null;
        const payload = {
            profileId: activeProfileId,
            ...(isTargeting && !activeTargetingFilters ? { filterType: "raw_all" } : {
                page: targetPage,
                perPage: targetPerPage,
                filterType: targetFilter || "all",
                ...activeTargetingFilters?.payload,
            }),
        };

        const requestDateRange = effectiveDateRangeRef.current;
        if (requestDateRange?.[0] && requestDateRange?.[1]) {
            payload.fromDate = toYMD(requestDateRange[0]);
            payload.toDate = toYMD(requestDateRange[1]);
        }

        const request = ++detailRequestRef.current;
        detailQueryRef.current = { viewKey, page: targetPage, perPage: targetPerPage, dateRange: targetDateRange, filter: targetFilter };
        if (activeTargetingFilters) lastRequestedTargetingFilterRef.current = activeTargetingFilters.key;
        const isCurrentRequest = () => request === detailRequestRef.current && viewKeyRef.current === viewKey
            && (!activeTargetingFilters || activeTargetingFilters.key === targetingFiltersRef.current.key);
        const clearFailedTargetingPage = () => {
            if (!activeTargetingFilters) return;
            setInternalData([]);
            setTotalRecords(0);
            setLoadedTargetingFilterKey(activeTargetingFilters.key);
        };
        setDateLoading(!keepRowsVisible);
        try {
            const res = await ApiGetRecommendationData(ruleId, payload);
            if (!isCurrentRequest()) return;
            if (res?.isSuccess) {
                setInternalData(res.data || []);
                if (activeTargetingFilters) setLoadedTargetingFilterKey(activeTargetingFilters.key);
                const total = res?.totalRecords ?? res?.count ?? (res.data ? res.data.length : 0);
                setTotalAllRecords(res.totalAllRecords ?? total);
                setLatestNewCount(res?.newCount ?? res?.rule?.newCount ?? null);
                setTotalRecords(total);
                setCurrentPage(isTargeting && !activeTargetingFilters ? targetPage : res?.currentPage || targetPage);
                setPerPage(isTargeting && !activeTargetingFilters ? targetPerPage : res?.perPage || targetPerPage);
                if (res?.rule) setInternalRule(res.rule);
                if (!requestDateRange && res?.rule) {
                    setDateRange(res.rule.reportDate === "LIFETIME" ? [null, null]
                        : normalizeRecommendationDateRange([res.rule.fromDate, res.rule.toDate]) || [null, null]);
                }
                allFetchedDataRef.current = null;
            } else {
                clearFailedTargetingPage();
                Toast.error(res?.message || t("Failed to load recommendation data"));
            }
        } catch (err) {
            if (!isCurrentRequest()) return;
            clearFailedTargetingPage();
            console.error("Failed to load recommendation data:", err);
            Toast.error(t("Failed to load recommendation data"));
        } finally {
            if (isCurrentRequest()) setDateLoading(false);
        }
    }, [snapshot, internalRule, profileId, perPage, dateRange, historyFilter, viewKey, t, targetingServerPaginated]);

    useEffect(() => {
        if (!show || !targetingServerPaginated) return;
        if (lastRequestedTargetingFilterRef.current === null) {
            lastRequestedTargetingFilterRef.current = targetingFilterKey;
            setLoadedTargetingFilterKey(targetingFilterKey);
            return;
        }
        if (lastRequestedTargetingFilterRef.current === targetingFilterKey) return;
        setSelectedRows([]);
        allFetchedDataRef.current = null;
        const timer = setTimeout(() => fetchData(1, perPage, dateRange, historyFilter), 250);
        return () => clearTimeout(timer);
    }, [show, targetingServerPaginated, targetingFilterKey, fetchData, perPage, dateRange, historyFilter]);

    const handleRefreshModal = useCallback(async () => {
        lastFetchedKeyRef.current = "";
        allFetchedDataRef.current = null;
        await fetchData(currentPage, perPage, dateRange, historyFilter);
    }, [fetchData, currentPage, perPage, dateRange, historyFilter]);

    const handleDateChange = useCallback(async (value) => {
        const nextRange = normalizeRecommendationDateRange(value);
        if (value !== null && !nextRange) return;
        // Set synchronously before fetchData; React state updates are asynchronous.
        effectiveDateRangeRef.current = nextRange;
        setDateRange(nextRange);
        setHasDateOverride(Boolean(nextRange));
        selectAllRequestRef.current += 1;
        setSelectAllLoading(false);
        allFetchedDataRef.current = null;
        setSelectedRows([]);
        setCurrentPage(1);
        setInternalData([]);
        setTotalAllRecords(0);
        setTotalRecords(0);
        setLatestNewCount(0);
        onDateRangeChange?.(nextRange);
        fetchData(1, perPage, nextRange, historyFilter);
    }, [fetchData, perPage, historyFilter, onDateRangeChange]);

    const handlePageChange = useCallback((newPage) => {
        setCurrentPage(newPage);
        if (gridName !== "Targeting" || targetingServerPaginated) fetchData(newPage, perPage, dateRange, historyFilter);
    }, [fetchData, perPage, dateRange, historyFilter, gridName, targetingServerPaginated]);

    const handlePerPageChange = useCallback((newSize) => {
        setPerPage(newSize);
        setCurrentPage(1);
        if (gridName !== "Targeting" || targetingServerPaginated) fetchData(1, newSize, dateRange, historyFilter);
    }, [fetchData, dateRange, historyFilter, gridName, targetingServerPaginated]);

    const handleRefresh = useCallback(() => {
        allFetchedDataRef.current = null;
        fetchData(currentPage, perPage, dateRange, historyFilter);
        if (typeof refreshGrid === "function") {
            refreshGrid();
        }
    }, [fetchData, currentPage, perPage, dateRange, historyFilter, refreshGrid]);

    const loading = externalLoading || dateLoading;
    const rowData = transformedData;

    const getRowId = useCallback((row) => {
        if (!row) return "";
        if (gridName === "Campaign") return String(row.campaignId || row.campaignName || "");
        if (gridName === "Placement") return `${row.campaignId}-${row.placement || row.placementType}`;
        if (gridName === "Targeting") return `${row.campaignId}-${row.adGroupId}-${row.targetId || row.keywordId || row._id?.targetId || row._id?.keywordId || row.targeting || ""}`;
        if (gridName === "Search Term") return `${row.campaignId}-${row.adGroupId}-${row.searchTerm}`;
        if (gridName === "Products") return `${row.campaignId}-${row.adGroupId}-${row.adId || row.asins || row.sku || ""}`;
        return String(row._id || `${row.campaignId}-${row.targetId || row.placement || ""}`);
    }, [gridName]);
    const getGridRowId = useCallback(({ data }) => getRowId(data), [getRowId]);

    const refreshCheckboxCells = useCallback(() => {
        if (gridRef.current?.api) {
            gridRef.current.api.refreshCells({ columns: ["_checkbox"], force: true });
        }
    }, []);

    const toggleRow = useCallback((row) => {
        const rowId = getRowId(row);
        const already = selectedRowsRef.current.some((r) => getRowId(r) === rowId);

        if (already) {
            setSelectedRows((prev) => prev.filter((r) => getRowId(r) !== rowId));
        } else {
            setSelectedRows((prev) => [...prev, row]);
        }
        setTimeout(refreshCheckboxCells, 0);
    }, [refreshCheckboxCells, getRowId]);

    const toggleAll = useCallback((checked) => {
        const pageItems = paginatedDataRef.current || [];
        if (checked) {
            setSelectedRows((prev) => {
                const prevIds = new Set(prev.map(getRowId));
                const newItems = pageItems.filter((r) => !prevIds.has(getRowId(r)));
                return [...prev, ...newItems];
            });
        } else {
            const pageIds = new Set(pageItems.map(getRowId));
            setSelectedRows((prev) => prev.filter((r) => !pageIds.has(getRowId(r))));
        }
        setTimeout(refreshCheckboxCells, 0);
    }, [refreshCheckboxCells, getRowId]);

    const totalCount = gridName === "Targeting" && !targetingServerPaginated ? filteredData.length : totalRecords ?? filteredData?.length ?? 0;

    const isAllTotalSelected = useMemo(() => {
        if (!totalCount || totalCount === 0 || selectedRows.length === 0) return false;
        return selectedRows.length >= totalCount;
    }, [selectedRows.length, totalCount]);


    const handleSelectAllPagesToggle = useCallback(async () => {
        if (!totalCount || totalCount === 0) return;

        if (isAllTotalSelected) {
            setSelectedRows([]);
            setTimeout(refreshCheckboxCells, 0);
            return;
        }

        if (gridName === "Targeting" && !targetingServerPaginated) {
            setSelectedRows(filteredData);
            setTimeout(refreshCheckboxCells, 0);
            return;
        }

        // If we already cached the all-rows list in memory:
        if (allFetchedDataRef.current && allFetchedDataRef.current.length >= totalCount) {
            setSelectedRows(allFetchedDataRef.current);
            setTimeout(refreshCheckboxCells, 0);
            return;
        }

        // If transformedData already has all records:
        if (transformedData && transformedData.length >= totalCount) {
            setSelectedRows(transformedData);
            allFetchedDataRef.current = transformedData;
            setTimeout(refreshCheckboxCells, 0);
            return;
        }

        // Otherwise fetch all items from API
        const ruleId = snapshot?.rule?._id || snapshot?._id || internalRule?._id;
        if (!ruleId) return;

        const activeProfileId = profileId || snapshot?.profileId;
        const payload = {
            profileId: activeProfileId,
            page: 1,
            perPage: targetingServerPaginated ? perPage : totalCount,
            filterType: historyFilter || "all",
            ...(targetingServerPaginated ? { ...targetingFiltersRef.current.payload, selectAll: true } : {}),
        };

        const requestDateRange = effectiveDateRangeRef.current;
        if (requestDateRange?.[0] && requestDateRange?.[1]) {
            payload.fromDate = toYMD(requestDateRange[0]);
            payload.toDate = toYMD(requestDateRange[1]);
        }

        const selectionRequest = ++selectAllRequestRef.current;
        const detailVersion = detailRequestRef.current;
        const activeScope = selectionScopeRef.current;
        const isCurrentSelection = () => selectionRequest === selectAllRequestRef.current
            && detailVersion === detailRequestRef.current && activeScope === selectionScopeRef.current
            && viewKeyRef.current === viewKey;
        setSelectAllLoading(true);
        try {
            const res = await ApiGetRecommendationData(ruleId, payload);
            if (!isCurrentSelection()) return;
            if (res?.isSuccess && Array.isArray(res?.data)) {
                let allList = (res.data || []).map((item, index) => ({
                    ...item,
                    id: item._id || `${item.campaignId}-${index}`,
                    placementBid: item.placementBid || item.bid || null,
                    keywordBid: item.keywordBid || item.bid || null,
                    targetType: item.targetType || (item.targeting ? "Keyword" : null),
                    keywordStatus: item.keywordStatus || item.status || "ENABLED",
                    cvr: item.cvr || (item.orders && item.clicks ? (item.orders / item.clicks) * 100 : 0),
                    placement: item.placement || item.placementType || null,
                }));

                if (gridName === "Placement" && actions.length > 0) {
                    const placementTypes = actions.map((a) => a.placementType).filter(Boolean);
                    if (placementTypes.length > 0) {
                        allList = allList.filter((item) => {
                            if (!item.placement) return false;
                            return placementTypes.some((pt) => isPlacementMatch(item.placement, pt));
                        });
                    }
                }

                if (!targetingServerPaginated && historyFilter === "less_than_one") {
                    allList = allList.filter((item) => {
                        const val = getUpdatedNumericValue(item, actions, gridName);
                        return val !== null && Number(val.toFixed(2)) < 1;
                    });
                } else if (!targetingServerPaginated) {
                    allList = allList.filter((item) => {
                        const val = getUpdatedNumericValue(item, actions, gridName);
                        if (val === null) return true;
                        return !(Number(val.toFixed(2)) < 1);
                    });
                }

                allFetchedDataRef.current = allList;
                setSelectedRows(allList);
                setTimeout(refreshCheckboxCells, 0);
            } else {
                Toast.error(res?.message || t("Failed to select all records"));
            }
        } catch (err) {
            if (!isCurrentSelection()) return;
            console.error("Failed to fetch all recommendation records:", err);
            Toast.error(t("Failed to select all records"));
        } finally {
            if (isCurrentSelection()) setSelectAllLoading(false);
        }
    }, [totalCount, isAllTotalSelected, filteredData, transformedData, snapshot, internalRule, profileId, gridName, actions, historyFilter, refreshCheckboxCells, viewKey, t, targetingServerPaginated, perPage]);

    const handleApplyDaysFilter = useCallback(() => {
        const minVal = historyFilter === "exact_days" ? 0 : 1;
        const val = Math.max(minVal, Number(filterDays) || (historyFilter === "exact_days" ? 0 : 7));
        setFilterDays(val);
        setCurrentPage(1);
        setTimeout(refreshCheckboxCells, 0);
    }, [filterDays, historyFilter, refreshCheckboxCells]);

    const handleFilterChange = useCallback((newFilter) => {
        const prevFilter = historyFilter;
        setHistoryFilter(newFilter);
        setCurrentPage(1);
        setSelectedRows([]);
        allFetchedDataRef.current = null;
        if (newFilter === "before_days" || newFilter === "exact_days") {
            const minVal = newFilter === "exact_days" ? 0 : 1;
            const val = Math.max(minVal, Number(filterDays) || (newFilter === "exact_days" ? 0 : 7));
            setFilterDays(val);
        }
        if (gridName !== "Targeting" && (newFilter === "less_than_one" || prevFilter === "less_than_one")) {
            fetchData(1, perPage, dateRange, newFilter);
        }
        setTimeout(refreshCheckboxCells, 0);
    }, [historyFilter, filterDays, perPage, dateRange, fetchData, refreshCheckboxCells, gridName]);

    const handleResetFilter = useCallback(() => {
        const prevFilter = historyFilter;
        setHistoryFilter("all");
        setFilterDays(7);
        setCurrentPage(1);
        setSelectedRows([]);
        allFetchedDataRef.current = null;
        if (gridName !== "Targeting" && prevFilter === "less_than_one") {
            fetchData(1, perPage, dateRange, "all");
        }
        setTimeout(refreshCheckboxCells, 0);
    }, [historyFilter, perPage, dateRange, fetchData, refreshCheckboxCells, gridName]);

    const toggleScope = useCallback((scopeVal) => {
        setOutsideHistoryScopes((prev) => {
            if (scopeVal === "all") {
                if (prev.includes("all") || INDIVIDUAL_SCOPES.every((s) => prev.includes(s))) {
                    return [];
                } else {
                    return ["all", ...INDIVIDUAL_SCOPES];
                }
            }

            const isSelected = prev.includes(scopeVal);
            let next;
            if (isSelected) {
                next = prev.filter((s) => s !== scopeVal && s !== "all");
            } else {
                const withoutAll = prev.filter((s) => s !== "all");
                next = [...withoutAll, scopeVal];
                if (INDIVIDUAL_SCOPES.every((s) => next.includes(s))) {
                    next.push("all");
                }
            }
            return next;
        });
        setCurrentPage(1);
        setTimeout(refreshCheckboxCells, 0);
    }, [refreshCheckboxCells]);

    // ─── Dynamic Cell Renderers with Recommended Changes & Navigation ───────────
    const cellRendererMap = useMemo(() => ({
        statusCell: StatusCell,
        acosCell: ACoSCell,
        roasCell: RoaSCell,
        cvrCell: CvrCell,
        currencyCell: CurrencyCell,
        numberCell: NumberCell,
        decimalCell: DecimalCell,
        isNewCell: IsNewCell,
        targetTypeCell: ({ value, data }) => {
            const type = String(value || "").trim().replace(/^keyword\s*[-:]\s*/i, "").toLowerCase();
            if (["broad", "phrase", "exact"].includes(type)) {
                return type[0].toUpperCase() + type.slice(1);
            }
            return isAutomaticTarget(data?.targeting, value) || isAutomaticTarget("", data?.keywordType)
                ? "Auto"
                : value;
        },
        targetingNameCell: ({ value, data }) => {
            const adGroupName = data?.adGroupName || data?.adGroupDetails?.name;
            return (
                <div className="flex h-full min-w-0 flex-col justify-center leading-tight">
                    <span className="truncate" title={value}>{value || "—"}</span>
                    {adGroupName && (
                        <span className="truncate text-xs text-slate-600 dark:text-slate-400" title={adGroupName}>
                            <strong>Ad Group:</strong> {adGroupName}
                        </span>
                    )}
                </div>
            );
        },

        // Clickable Campaign Name navigation - Opens Campaign View in a new tab
        campaignNameCell: ({ value, data }) => {
            const campaignName = value || data?.campaignName || data?.name;
            const campaignId = data?.campaignId || data?.campaignID || data?.campaign_id;
            if (!campaignName && !campaignId) return <span>—</span>;

            const handleCampaignClick = (e) => {
                e.stopPropagation();
                e.preventDefault();
                openCampaignViewInNewTab(data, campaignName, {
                    campaignId,
                    fromDate: rule?.reportDate === "LIFETIME" && !hasDateOverride ? undefined : toYMD(dateRange?.[0]),
                    toDate: rule?.reportDate === "LIFETIME" && !hasDateOverride ? undefined : toYMD(dateRange?.[1]),
                });
            };

            return (
                <span
                    onClick={handleCampaignClick}
                    title={t("Open Campaign View: {{name}}", { name: campaignName || campaignId })}
                    className="text-sky-600 dark:text-[#38bdf8] hover:text-sky-700 dark:hover:text-sky-300 font-medium hover:underline cursor-pointer inline-flex items-center gap-1.5 max-w-full truncate group transition-colors"
                >
                    <span className="truncate">{campaignName || campaignId}</span>
                    <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="opacity-40 group-hover:opacity-100 transition-opacity flex-shrink-0 text-sky-500"
                    >
                        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                        <polyline points="15 3 21 3 21 9" />
                        <line x1="10" y1="14" x2="21" y2="3" />
                    </svg>
                </span>
            );
        },

        // Campaign Status Change: e.g. [Enabled] → [Paused]
        campaignStatusCell: ({ value, data }) => {
            const action = actions.find((a) => ['CampaignEnable', 'CampaignPause'].includes(a.actionName));
            const isOob = data?.isOutOfBudget || value === "OUT_OF_BUDGET" || data?.campaignStatus === "OUT_OF_BUDGET" || data?.status === "OUT_OF_BUDGET";
            const currentStatus = isOob ? "OUT_OF_BUDGET" : (value || data?.campaignStatus || data?.status || "ENABLED");
            if (!action) {
                return <StatusCell value={currentStatus} />;
            }
            const targetStatus = action.actionName === "CampaignEnable" ? "ENABLED" : "PAUSED";
            if (currentStatus === targetStatus) {
                return <StatusCell value={currentStatus} />;
            }
            return (
                <div className="flex items-center gap-1.5 flex-nowrap">
                    <StatusCell value={currentStatus} />
                    <span className="text-slate-400 dark:text-slate-500 font-bold text-xs select-none">→</span>
                    <StatusCell value={targetStatus} isNewTarget />
                </div>
            );
        },

        // Budget Change: e.g. $30 → $40 (Positive Green / Negative Red)
        budgetChangeCell: ({ value, data }) => {
            const rawBudget = value != null ? value : data?.budget;
            if (rawBudget == null || isNaN(parseFloat(rawBudget))) return <span>—</span>;
            const currBudget = parseFloat(rawBudget);

            const action = actions.find((a) => ['SetBudget', 'IncreaseBudget', 'DecreaseBudget'].includes(a.actionName));
            if (!action) {
                return <span>{CurrencyCode(currBudget)}</span>;
            }

            const actionVal = parseFloat(action.actionValue || 0);
            let diff = actionVal;
            if (action.actionValueType === "Percentage") {
                diff = (currBudget * actionVal) / 100;
            }

            let newBudget = currBudget;
            if (action.actionName === "IncreaseBudget") newBudget = currBudget + diff;
            if (action.actionName === "DecreaseBudget") newBudget = Math.max(1, currBudget - diff);
            if (action.actionName === "SetBudget") newBudget = actionVal;

            const isPositive = newBudget > currBudget;
            const isNegative = newBudget < currBudget;
            const badgeClass = isPositive
                ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-500/15 border-emerald-500/20"
                : isNegative
                    ? "text-rose-600 dark:text-rose-400 bg-rose-500/10 dark:bg-rose-500/15 border-rose-500/20"
                    : "text-sky-600 dark:text-sky-400 bg-sky-500/10 dark:bg-sky-500/15 border-sky-500/20";

            return (
                <div className="flex items-center gap-1.5 whitespace-nowrap font-medium text-xs">
                    <span className="text-slate-700 dark:text-slate-200 font-semibold">{CurrencyCode(currBudget)}</span>
                    <span className="text-slate-400 dark:text-slate-500 font-bold select-none">→</span>
                    <span className={`font-bold border px-1.5 py-0.5 rounded ${badgeClass}`}>
                        {CurrencyCode(newBudget)}
                    </span>
                </div>
            );
        },

        // Placement Bid Change: e.g. 20% → 40% or $1.50 → $2.00 (Positive Green / Negative Red)
        placementBidChangeCell: ({ value, data }) => {
            const rawBid = value != null ? value : data?.placementBid;
            const currBid = rawBid != null ? parseFloat(rawBid) : 0;
            const action = actions.find((a) => a.placementType === data?.placement || (!a.placementType && ['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(a.actionName)));

            const isPercentage = action?.actionValueType === "Percentage" || typeof value === "number" || (data?.placement && !String(value).includes("$"));

            if (!action) {
                return <span>{isPercentage ? `${parseFloat(currBid).toFixed(0)}%` : CurrencyCode(currBid)}</span>;
            }

            const actionVal = parseFloat(action.actionValue || 0);
            let diff = actionVal;
            if (action.actionValueType === "Percentage") {
                diff = currBid === 0 ? actionVal : (currBid * actionVal) / 100;
            }

            let newBid = currBid;
            if (action.actionName === "IncreaseBid") newBid = currBid + diff;
            if (action.actionName === "DecreaseBid") newBid = Math.max(0, currBid - diff);
            if (action.actionName === "SetBid") newBid = actionVal;

            const isPositive = newBid > currBid;
            const isNegative = newBid < currBid;
            const badgeClass = isPositive
                ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-500/15 border-emerald-500/20"
                : isNegative
                    ? "text-rose-600 dark:text-rose-400 bg-rose-500/10 dark:bg-rose-500/15 border-rose-500/20"
                    : "text-sky-600 dark:text-sky-400 bg-sky-500/10 dark:bg-sky-500/15 border-sky-500/20";

            return (
                <div className="flex items-center gap-1.5 whitespace-nowrap font-medium text-xs">
                    <span className="text-slate-700 dark:text-slate-200 font-semibold">
                        {isPercentage ? `${parseFloat(currBid).toFixed(0)}%` : CurrencyCode(currBid)}
                    </span>
                    <span className="text-slate-400 dark:text-slate-500 font-bold select-none">→</span>
                    <span className={`font-bold border px-1.5 py-0.5 rounded ${badgeClass}`}>
                        {isPercentage ? `${parseFloat(newBid).toFixed(0)}%` : CurrencyCode(newBid)}
                    </span>
                </div>
            );
        },

        // Keyword/Targeting Bid Change: e.g. $1.50 → $1.80 (Positive Green / Negative Red)
        targetingBidChangeCell: ({ value, data }) => {
            const rawBid = value != null ? value : (data?.targetingBid != null ? data.targetingBid : data?.keywordBid);
            if (rawBid == null || isNaN(parseFloat(rawBid))) return <span>—</span>;
            const currBid = parseFloat(rawBid);

            const action = actions.find((a) => ['IncreaseBid', 'DecreaseBid', 'SetBid'].includes(a.actionName));
            if (!action) {
                return <span>{CurrencyCode(currBid, currencyCode)}</span>;
            }

            const newBid = getProposedBid(currBid, action) ?? currBid;

            const isPositive = newBid > currBid;
            const isNegative = newBid < currBid;
            const badgeClass = isPositive
                ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-500/15 border-emerald-500/20"
                : isNegative
                    ? "text-rose-600 dark:text-rose-400 bg-rose-500/10 dark:bg-rose-500/15 border-rose-500/20"
                    : "text-sky-600 dark:text-sky-400 bg-sky-500/10 dark:bg-sky-500/15 border-sky-500/20";

            return (
                <div className="flex items-center gap-1.5 whitespace-nowrap font-medium text-xs">
                    <span className="text-slate-700 dark:text-slate-200 font-semibold">{CurrencyCode(currBid, currencyCode)}</span>
                    <span className="text-slate-400 dark:text-slate-500 font-bold select-none">→</span>
                    <span className={`font-bold border px-1.5 py-0.5 rounded ${badgeClass}`}>
                        {CurrencyCode(newBid, currencyCode)}
                    </span>
                </div>
            );
        },

        // Targeting Status Change: e.g. [Enabled] → [Paused]
        targetingStatusCell: ({ value, data }) => {
            const action = actions.find((a) => ['EnableTargeting', 'PauseTargeting'].includes(a.actionName));
            const currentStatus = value || data?.keywordStatus || data?.status || "ENABLED";
            if (!action) {
                return <StatusCell value={currentStatus} />;
            }
            const targetStatus = action.actionName === "EnableTargeting" ? "ENABLED" : "PAUSED";
            if (currentStatus === targetStatus) {
                return <StatusCell value={currentStatus} />;
            }
            return (
                <div className="flex items-center gap-1.5 flex-nowrap">
                    <StatusCell value={currentStatus} />
                    <span className="text-slate-400 dark:text-slate-500 font-bold text-xs select-none">→</span>
                    <StatusCell value={targetStatus} isNewTarget />
                </div>
            );
        },

        // Search Term Action: e.g. + Add Target (Exact)
        searchTermActionCell: () => {
            const action = actions.find((a) => ['AddAsTargeting', 'AddAsNegativeTargeting'].includes(a.actionName));
            if (!action) return <span className="text-slate-400">—</span>;

            const isNegative = action.actionName === "AddAsNegativeTargeting";
            const matchType = action.matchType || "Exact";

            return (
                <span
                    style={{
                        background: isNegative ? "rgba(239, 68, 68, 0.12)" : "rgba(34, 197, 94, 0.12)",
                        color: isNegative ? "#ef4444" : "#22c55e",
                        border: `1px solid ${isNegative ? "rgba(239, 68, 68, 0.25)" : "rgba(34, 197, 94, 0.25)"}`,
                        padding: "2px 8px",
                        borderRadius: 20,
                        fontSize: 11,
                        fontWeight: 600,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        whiteSpace: "nowrap"
                    }}
                >
                    {isNegative ? "− Add Negative" : "+ Add Target"} ({matchType})
                </span>
            );
        },

        // Sticky Campaign History Action Cell - Shows latest updated days (Click opens Campaign History Modal)
        historyActionCell: ({ data }) => {
            const cid = data?.campaignId || data?.campaignID || data?.campaign_id;
            const cname = data?.campaignName || data?.name || "";
            if (!cid) return <span className="text-slate-400">—</span>;

            const targeting = data?.targeting || data?.keywordText || data?.keyword || data?.targetName || data?.searchTerm;
            const matchType = data?.matchType || data?.targetType;
            const historyMap = latestHistoryMapRef.current || {};
            let historyInfo = null;

            if (gridName === "Placement" || data?.placement) {
                if (data?.placement) {
                    const pKey = getPlacementHistoryKey(cid, data.placement);
                    historyInfo = historyMap[pKey] || null;
                }
                if (!historyInfo) {
                    historyInfo = historyMap[`${cid}_placement`] || null;
                }
            } else if (targeting) {
                historyInfo = getTargetHistoryInfo(historyMap, cid, targeting, matchType, data?.targetId || data?._id?.targetId);
            } else {
                historyInfo = historyMap[String(cid)] || historyMap[Number(cid)] || null;
            }
            const latestDate = historyInfo?.latestCreatedAt;

            const isAuto =
                ["close-match", "loose-match", "complements", "substitutes", "similar-product", "(_targeting_auto_)"].includes(String(targeting || "").toLowerCase().trim()) ||
                String(matchType || "").toUpperCase().includes("PREDEFINED") ||
                String(matchType || "").toUpperCase().startsWith("AUTOMATIC");

            const handleHistoryClick = (e) => {
                e.stopPropagation();
                e.preventDefault();
                setScopePopoverOpen(false);
                setSelectedHistoryCampaign({
                    campaignId: cid,
                    campaignName: cname,
                    profileId: data?.profileId || data?.profileSendID || profileId || snapshot?.profileId,
                    adType: data?.adType || adType || "SP",
                    gridName: gridName,
                    targetId: data?.targetId || data?._id?.targetId,
                    targeting: targeting,
                    matchType: isAuto ? undefined : matchType,
                    placement: data?.placement,
                    ruleName: rule?.ruleName || snapshot?.ruleName,
                    actions: actions,
                    rowData: data,
                    latestCreatedAt: latestDate,
                });
                setShowHistoryModal(true);
            };

            if (!latestDate) {
                return (
                    <button
                        type="button"
                        onClick={handleHistoryClick}
                        title={t("No change history found (Click to view)")}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium text-slate-400 dark:text-slate-400 hover:text-slate-200 border border-slate-300 dark:border-slate-700/60 hover:border-slate-500 bg-slate-100 dark:bg-slate-800/40 transition-all hover:scale-105 active:scale-95 cursor-pointer shadow-sm"
                    >
                        <FiClock size={11} className="opacity-50 flex-shrink-0" />
                        <span>—</span>
                    </button>
                );
            }

            const relative = getRelativeDaysText(latestDate);
            const days = relative.days;
            const badgeColor =
                days <= 3
                    ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800/60 hover:border-emerald-300 dark:hover:border-emerald-700"
                    : days <= 14
                        ? "bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-400 border-sky-200 dark:border-sky-800/60 hover:border-sky-300 dark:hover:border-sky-700"
                        : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600";

            return (
                <button
                    type="button"
                    onClick={handleHistoryClick}
                    title={t("Last updated: {{date}} (Click to view history)", { date: moment(latestDate).format("DD/MM/YYYY, hh:mm A") })}
                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full font-semibold text-[11px] border transition-all hover:scale-105 active:scale-95 shadow-sm cursor-pointer whitespace-nowrap ${badgeColor}`}
                >
                    <FiClock size={11} className="opacity-70 flex-shrink-0" />
                    <span>{relative.text}</span>
                </button>
            );
        },
    }), [actions, navigate, onHide, t, adType, profileId, snapshot, dateRange, rule?.reportDate, hasDateOverride, currencyCode]);

    const canUpdate = PermissionCheck(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE);

    const columnDefs = useMemo(() => {
        const columns = GRID_COLUMN_CONFIG[gridName] || DEFAULT_COLUMNS;

        const checkboxColumn = {
            headerName: "",
            field: "_checkbox",
            minWidth: 46,
            width: 46,
            maxWidth: 50,
            pinned: "left",
            lockPinned: true,
            suppressMovable: true,
            sortable: false,
            resizable: false,
            filter: false,
            headerComponent: () => (
                <RecommendationHeaderCheckbox
                    getRowId={getRowId}
                    toggleAll={toggleAll}
                    headerCheckboxEvents={headerCheckboxEvents}
                    paginatedDataRef={paginatedDataRef}
                    selectedRowsRef={selectedRowsRef}
                />
            ),
            cellStyle: { display: "flex", alignItems: "center", justifyContent: "center" },
            cellRenderer: (params) => {
                const row = params.data;
                if (!row) return null;
                const checked = selectedRowsRef.current.some((r) => getRowId(r) === getRowId(row));
                return (
                    <StyledCheckbox
                        checked={checked}
                        onChange={() => toggleRow(row)}
                    />
                );
            },
        };

        const mappedColumns = columns.map((col) => {
            const base = {
                field: col.field,
                headerName: col.headerName,
                title: col.title || col.headerName,
                sortable: col.sortable !== undefined ? col.sortable : true,
                resizable: col.resizable !== undefined ? col.resizable : true,
                minWidth: col.minWidth || 100,
                width: col.width || null,
                flex: col.flex || null,
                maxWidth: col.maxWidth || null,
                pinned: col.pinned || undefined,
                suppressMovable: col.suppressMovable || (col.pinned ? true : undefined),
                lockPinned: col.lockPinned || (col.pinned ? true : undefined),
                lockPosition: col.lockPosition || (col.pinned === "right" ? "right" : col.pinned === "left" ? "left" : undefined),
                cellStyle: col.cellStyle || undefined,
                lockVisible: col.lockVisible || undefined,
                isDefault: col.isDefault || undefined,
            };

            if (col.wrapText) base.wrapText = true;
            if (col.autoHeight) base.autoHeight = true;

            if (col.cellRenderer && cellRendererMap[col.cellRenderer]) {
                base.cellRenderer = cellRendererMap[col.cellRenderer];
            }

            return base;
        });

        // Under the combined "All" view, items span ad types — surface each
        // row's type so SP/SB/SD items stay distinguishable.
        const adTypeColumn = {
            field: "adType",
            headerName: "Type",
            minWidth: 80,
            width: 85,
            maxWidth: 100,
            sortable: true,
            filter: false,
            cellStyle: { display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 600 },
            valueFormatter: (p) => String(p.value || "").toUpperCase(),
        };

        const hasActions = actions && actions.length > 0;
        const firstTwo = mappedColumns.slice(0, 2);
        const rest = mappedColumns.slice(2);
        const searchTermsColumn = {
            field: "targetSearchTerms",
            headerName: t("Search Terms"),
            minWidth: 142,
            sortable: false,
            filter: false,
            cellRenderer: ({ data }) => {
                const rowAdType = String(data?.adType || rule?.adType || adType || "").toUpperCase();
                const targetId = data?.targetId || data?.keywordId || data?._id?.targetId || data?._id?.keywordId;
                const campaignId = data?.campaignId || data?._id?.campaignId;
                const adGroupId = data?.adGroupId || data?._id?.adGroupId;
                if (!["SP", "SB"].includes(rowAdType) || !targetId || !campaignId || !adGroupId) return null;
                const isFloorBleed = (Number(data?.targetingBid || data?.keywordBid || 0) <= (minimumBid || 1)) && Number(data?.acos || 0) > 40;
                return (
                    <div className="flex items-center h-full">
                        <button
                            type="button"
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold shadow-sm transition-all focus-visible:ring-2 focus-visible:ring-sky-500 cursor-pointer ${isFloorBleed
                                ? "border border-amber-400/80 dark:border-amber-600/70 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50"
                                : "border border-sky-300/80 dark:border-sky-700/60 bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-[#38bdf8] hover:bg-sky-100 dark:hover:bg-sky-900/50"}`}
                            title={isFloorBleed ? t("Floor bid reached with high ACoS — check search terms") : t("View Search Terms")}
                            onClick={(event) => {
                                event.stopPropagation();
                                setSearchTermsDrawer({
                                    scopeKey: drawerScopeKey,
                                    trigger: event.currentTarget,
                                    target: { ...data, targetId, campaignId, adGroupId },
                                    scope: { configId: rule?.configId, profileId: profileId || snapshot?.profileId, adType: rowAdType, fromDate, toDate },
                                });
                            }}
                        >
                            <FiSearch size={12} className={isFloorBleed ? "text-amber-600 dark:text-amber-400" : "text-sky-600 dark:text-[#38bdf8]"} aria-hidden="true" />
                            {t("Search Terms")}
                        </button>
                    </div>
                );
            },
        };
        return [
            ...(canUpdate && hasActions ? [checkboxColumn] : []),
            ...firstTwo,
            ...(adType === "All" ? [adTypeColumn] : []),
            ...(gridName === "Targeting" && historyFilter === "less_than_one" ? [searchTermsColumn] : []),
            ...rest
        ];
    }, [gridName, cellRendererMap, canUpdate, getRowId, toggleAll, headerCheckboxEvents, toggleRow, actions, adType, rule?.adType, rule?.configId, profileId, snapshot?.profileId, fromDate, toDate, drawerScopeKey, historyFilter, t]);

    const defaultColDef = useMemo(() => ({
        flex: 0,
        minWidth: 100,
        resizable: true,
        sortable: true,
    }), []);

    const formatAction = (action) => formatActionDisplay(action, gridName);

    const getGridTitle = () => {
        switch (gridName) {
            case "Campaign": return "Campaign Performance Data";
            case "Placement": return "Placement Performance Data";
            case "Targeting": return "Targeting Performance Data";
            case "Search Term": return "Search Term Performance Data";
            case "Products": return "Products Performance Data";
            default: return "Performance Data";
        }
    };

    const isApplyingRef = useRef(false);
    const applyOperationRef = useRef(null);

    const handleApplyClick = () => {
        if (applyLoading || isApplyingRef.current) return;
        if (selectedRows.length === 0) {
            Toast.error(t("Please select at least one campaign to apply."));
            return;
        }
        applyOperationRef.current = null;
        setShowReviewModal(true);
    };

    const handleRemoveReviewItem = (itemToRemove) => {
        const removeId = getRowId(itemToRemove);
        setSelectedRows((prev) => prev.filter((r) => getRowId(r) !== removeId));
        setTimeout(refreshCheckboxCells, 0);
    };

    const handleApplyConfirm = async () => {
        if (applyLoading || isApplyingRef.current) return;
        isApplyingRef.current = true;
        const ruleId = snapshot?.rule?._id || snapshot?._id;

        if (!ruleId) {
            Toast.error(t("Rule ID not found"));
            isApplyingRef.current = false;
            return;
        }

        setApplyLoading(true);

        try {
            const signature = JSON.stringify([ruleId, profileId, adType, selectedRows]);
            if (applyOperationRef.current?.signature !== signature) {
                applyOperationRef.current = { signature, operationId: crypto.randomUUID() };
            }
            const { operationId } = applyOperationRef.current;
            const applyOne = (items, headerType) =>
                ApiApplyRuleRecommendation(
                    ruleId,
                    { profileId, items, operationId },
                    headerType && ["SP", "SB", "SD"].includes(headerType) ? { headers: { adType: headerType } } : {}
                );

            // The apply endpoint accepts one ad type per request.
            const rowAdType = (row) => adType === "All"
                ? (["SP", "SB", "SD"].includes(row.adType) ? row.adType : "SP")
                : adType;
            const groups = new Map();
            for (const row of selectedRows) {
                const type = rowAdType(row);
                if (!groups.has(type)) groups.set(type, []);
                groups.get(type).push(row);
            }
            const rowKey = (row, type = rowAdType(row)) => `${type}:${getRowId(row)}`;
            const entries = [...groups.entries()];
            const responses = await Promise.allSettled(entries.map(([type, items]) => applyOne(items, type)));
            const confirmed = new Set();
            const completed = new Set();
            let errorMessage;
            let successMessage;
            responses.forEach((response, index) => {
                const [type, rows] = entries[index];
                const result = response.status === "fulfilled" ? response.value : null;
                const outcome = result?.data;
                if (Array.isArray(outcome?.appliedItems)) {
                    const requested = new Set(rows.map((row) => rowKey(row)));
                    for (const item of outcome.appliedItems) {
                        const key = rowKey(item, type);
                        if (!requested.has(key)) continue;
                        confirmed.add(key);
                        completed.add(key);
                    }
                } else if (result?.isSuccess && outcome?.isSuccess) {
                    // Older responses cannot identify which rows should show a tag.
                    for (const row of rows) completed.add(rowKey(row));
                }
                if (result?.isSuccess && outcome?.isSuccess) successMessage = outcome.message || result.message;
                else errorMessage ??= outcome?.message || result?.message;
            });

            if (viewKeyRef.current !== viewKey) return;
            if (completed.size > 0) {
                applyOperationRef.current = null;
                setShowReviewModal(false);
                setSelectedRows((previous) => previous.filter((row) => !completed.has(rowKey(row))));
                setInternalData((previous) => previous.map((row) => confirmed.has(rowKey(row))
                    ? { ...row, appliedPendingSync: true } : row));
                setTimeout(refreshCheckboxCells, 0);
                if (completed.size < selectedRows.length) {
                    Toast.warning(t("Some recommendations were applied. Check the remaining selected items."));
                } else {
                    Toast.success(successMessage || t("Recommendation applied successfully"));
                }
            } else {
                Toast.error(errorMessage || t("Failed to apply recommendation"));
            }

            allFetchedDataRef.current = null;
            lastFetchedKeyRef.current = "";
            const latestQuery = detailQueryRef.current;
            if (latestQuery?.viewKey === viewKey) {
                await fetchData(latestQuery.page, latestQuery.perPage, latestQuery.dateRange, latestQuery.filter, true);
            } else {
                await fetchData(currentPage, perPage, dateRange, historyFilter, true);
            }
            if (completed.size > 0 && typeof refreshGrid === "function") {
                refreshGrid();
            }
        } catch (error) {
            console.error("Error applying recommendation:", error);
            Toast.error(t("Failed to apply recommendation"));
        } finally {
            setApplyLoading(false);
            isApplyingRef.current = false;
        }
    };

    return (
        <>
            <Dialog open={show} onOpenChange={(open) => !open && onHide()}>
                <DialogContent
                    className="max-w-[1240px] w-[95vw] p-6 rounded-[24px] bg-white text-slate-900 border border-slate-200/80 shadow-[0_20px_50px_rgba(0,0,0,0.1)] dark:bg-[#0c1222]/90 dark:backdrop-blur-[24px] dark:border-white/10 dark:shadow-[0_36px_100px_rgba(0,0,0,0.62)] overflow-hidden dark:text-white flex flex-col max-h-[92vh] [&>button]:border [&>button]:border-slate-200 dark:[&>button]:border-white/10 [&>button]:bg-slate-50 dark:[&>button]:bg-white/5 [&>button]:text-slate-500 dark:[&>button]:text-white/70 hover:[&>button]:text-slate-900 dark:hover:[&>button]:text-white [&>button]:rounded-full [&>button]:p-1.5 [&>button]:transition-all"
                    onInteractOutside={(e) => e.preventDefault()}
                    onOpenAutoFocus={(e) => e.preventDefault()}
                >
                    {/* Circuit top glow line indicator */}
                    <div
                        className="absolute top-0 left-0 right-0 h-[1.5px] pointer-events-none"
                        style={{
                            background: "linear-gradient(90deg, transparent 0%, #2374F2 25%, #3ECFA8 60%, #7c64ff 80%, transparent 100%)",
                            opacity: 0.8
                        }}
                    />

                    {/* ── Header ── */}
                    <div className="flex flex-col w-full pb-4 border-b border-slate-100 dark:border-white/10 pr-8">
                        {/* Row 1: Rule name */}
                        <div className="flex items-center gap-2.5 flex-wrap" style={{ marginBottom: 10 }}>
                            <div style={{ fontSize: 18, fontWeight: 700, color: isDark ? "#ffffff" : "#1e293b", lineHeight: 1.3 }}>
                                {rule?.ruleName || "Recommendation"}
                            </div>
                            {/* Tags are read-only here; they are edited in Recommendation Configuration */}
                            <TagList tags={rule?.tags} max={6} isDark={isDark} />
                        </div>

                        {/* Row 2: Badges LEFT | Date picker RIGHT */}
                        <div className="flex items-center justify-between gap-3 flex-wrap">
                            {/* Left: badges */}
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="bg-sky-500/10 dark:bg-sky-500/12 text-sky-600 dark:text-[#38bdf8] border border-sky-500/20 dark:border-sky-500/25 px-3 py-1 rounded-full text-xs font-semibold">
                                    {gridName || "Unknown"}
                                </span>
                                <span className="bg-slate-100 dark:bg-white/5 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-white/8 px-3 py-1 rounded-full text-xs font-semibold">
                                    Total: {targetingServerPaginated ? totalAllRecords : totalRecords || transformedData.length} items
                                </span>
                                {displayNewCount > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => handleFilterChange(historyFilter === "new_only" ? "all" : "new_only")}
                                        title={historyFilter === "new_only" ? t("Show all recommendations") : t("Filter to show only new recommendations")}
                                        className={`px-3 py-1 rounded-full text-xs font-semibold cursor-pointer transition-all flex items-center gap-1 ${historyFilter === "new_only"
                                                ? "bg-emerald-600 text-white shadow-sm ring-2 ring-emerald-500/40"
                                                : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500/25"
                                            }`}
                                    >
                                        <span>+{displayNewCount} {t("new")}</span>
                                        {historyFilter === "new_only" && <span className="text-[10px] opacity-80">✕</span>}
                                    </button>
                                )}
                                {selectedRows.length > 0 && (
                                    <span className="bg-emerald-500/10 dark:bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 dark:border-emerald-500/25 px-3 py-1 rounded-full text-xs font-semibold">
                                        Selected: {selectedRows.length}
                                    </span>
                                )}
                            </div>

                            {/* Right: date picker + spinner */}
                            <div className="flex items-center gap-2 flex-shrink-0">
                                {dateLoading && (
                                    <div className="w-4 h-4 border-2 border-slate-200 border-t-sky-500 dark:border-white/10 dark:border-t-[#38bdf8] rounded-full animate-spin" />
                                )}
                                <DateRangePicker
                                    id="recommendation-modal-date-range"
                                    ariaLabel={t("Recommendation detail date range")}
                                    className="w-full sm:w-[260px]"
                                    style={{ minWidth: 210, height: 34 }}
                                    ranges={predefinedRanges}
                                    value={dateRange}
                                    placeholder={t("Select Date")}
                                    onChange={handleDateChange}
                                    persistGlobalDate={false}
                                    placement="bottomEnd"
                                    format="yyyy-MM-dd"
                                    cleanable={false}
                                />
                            </div>
                        </div>

                        {/* Row 3: Configured Conditions */}
                        {(ruleConditions.length > 0 || lookbackLabel) && (
                            <div className="flex flex-wrap items-center gap-2 mt-3.5">
                                <div className="inline-flex items-center gap-1.5">
                                    <span className="bg-slate-100 dark:bg-white/5 text-slate-500 dark:text-white/40 border border-slate-200/50 dark:border-white/8 px-2 py-0.5 rounded-md text-[10px] uppercase font-bold tracking-wider">
                                        {t("Conditions")}
                                    </span>
                                    <RecommendationInfoTooltip
                                        message={t("These are the conditions configured for this recommendation rule.")}
                                        label={t("View recommendation configuration conditions")}
                                    />
                                </div>
                                {lookbackLabel && (
                                    <span
                                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/20 shadow-sm"
                                        title={hasDateOverride ? t("Performance filtered by the selected date range") : t("Configured lookback period: {{val}}", { val: lookbackLabel })}
                                    >
                                        <FiCalendar size={11} className="text-indigo-500 flex-shrink-0" />
                                        <span>{t(lookbackLabel)}</span>
                                    </span>
                                )}
                                {ruleConditions.map((cond, idx) => (
                                    <div key={idx} className="inline-flex items-center gap-1.5">
                                        {(idx > 0 || lookbackLabel) && (
                                            <span className="text-[10px] font-extrabold text-slate-400 dark:text-slate-500 uppercase tracking-wider select-none">
                                                AND
                                            </span>
                                        )}
                                        {cond.isOob ? (
                                            <span
                                                className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25 shadow-sm"
                                                title={cond.text}
                                            >
                                                <span className="font-bold">{cond.type}</span>
                                            </span>
                                        ) : (
                                            <span
                                                className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-sky-500/10 text-sky-700 dark:text-[#38bdf8] border border-sky-500/25 shadow-sm"
                                                title={cond.text}
                                            >
                                                <span className="font-bold">{cond.type}</span>
                                                <span className="font-mono text-slate-500 dark:text-slate-400 font-bold">{cond.op}</span>
                                                <span className="font-mono font-bold text-sky-600 dark:text-sky-300">{cond.val}</span>
                                            </span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}

                        {/* Note when no actions are configured or Out of Budget rule */}
                        {actions.length === 0 && (
                            <div className="flex flex-wrap items-center gap-2 mt-2.5">
                                <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs shadow-sm">
                                    <FiInfo className="text-amber-500 flex-shrink-0" size={14} />
                                    <span className="font-medium">
                                        {t("Note: It was show only for out of budget")}
                                    </span>
                                </div>
                            </div>
                        )}

                        {/* Row 4: Action pills */}
                        {actions.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 mt-2.5">
                                <div className="inline-flex items-center gap-1.5">
                                    <span className="bg-slate-100 dark:bg-white/5 text-slate-500 dark:text-white/40 border border-slate-200/50 dark:border-white/8 px-2 py-0.5 rounded-md text-[10px] uppercase font-bold tracking-wider">
                                        Action
                                    </span>
                                    <RecommendationInfoTooltip
                                        message={t("These are the actions configured for this recommendation rule.")}
                                        label={t("View recommendation configuration actions")}
                                    />
                                </div>
                                {actions.map((action, idx) => {
                                    const actionText = formatAction(action);
                                    const colors = getActionColors(action.actionName, isDark);
                                    return (
                                        <div key={idx} className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border" style={{
                                            background: colors.bg,
                                            borderColor: colors.border,
                                            color: colors.text
                                        }}>
                                            <span className="flex items-center justify-center">
                                                {getActionIcon(action.actionName, 12)}
                                            </span>
                                            <span className="font-bold text-xs">
                                                {actionText}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    {/* ── Section Title & History Filter (Above and outside table container) ── */}
                    <div className="pt-4 pb-2 flex items-center justify-between gap-3 flex-wrap">
                        <div className="flex items-center gap-2.5 flex-wrap">
                            <span className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                                {getGridTitle()}
                            </span>
                            {historyFilter !== "all" && historyFilter !== "less_than_one" && (
                                <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-sky-500/10 text-sky-600 dark:text-[#38bdf8] border border-sky-500/20">
                                    {t("Filtered: {{count}} of {{total}}", { count: totalCount, total: targetingServerPaginated ? totalAllRecords : transformedData.length })}
                                </span>
                            )}
                            {canUpdate && actions && actions.length > 0 && displayData.length > 0 && (
                                <RecommendationBulkSelection
                                    id="recommendation-select-all-total-btn"
                                    allSelected={isAllTotalSelected}
                                    selectedCount={selectedRows.length}
                                    totalCount={totalCount}
                                    loading={selectAllLoading}
                                    onToggle={handleSelectAllPagesToggle}
                                />
                            )}
                        </div>

                        {/* Filter controls right where red box is */}
                        <div className="flex items-center gap-2 flex-wrap">
                            <button
                                type="button"
                                id="recommendation-modal-refresh-btn"
                                onClick={handleRefreshModal}
                                disabled={dateLoading}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-200/90 dark:border-white/10 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-sky-500/50 hover:bg-sky-50/50 dark:hover:bg-white/5 transition-all duration-150 cursor-pointer shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-wait"
                                title={t("Refresh recommendations")}
                            >
                                <FiRefreshCw className={`text-slate-500 dark:text-slate-400 ${dateLoading ? "animate-spin" : ""}`} size={12} />
                                <span>{t("Refresh")}</span>
                            </button>

                            {/* Campaign Search Filter */}
                            <div className="relative min-w-[200px] max-w-[260px]">
                                <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={13} />
                                <input
                                    type="text"
                                    placeholder={t("Search campaign...")}
                                    value={campaignSearch}
                                    onChange={(e) => {
                                        setCampaignSearch(e.target.value);
                                        setCurrentPage(1);
                                    }}
                                    className="w-full h-[34px] pl-8 pr-7 text-xs bg-white dark:bg-[#1e293b]/70 border border-slate-200 dark:border-white/10 rounded-lg text-slate-700 dark:text-slate-200 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-sky-500 shadow-sm"
                                />
                                {campaignSearch && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setCampaignSearch("");
                                            setCurrentPage(1);
                                        }}
                                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                                    >
                                        <FiX size={12} />
                                    </button>
                                )}
                            </div>

                            {/* History Scope Multi-Select Dropdown */}
                            <Popover
                                open={scopePopoverOpen && !showHistoryModal && !showReviewModal}
                                onOpenChange={setScopePopoverOpen}
                            >
                                <PopoverTrigger asChild>
                                    <button
                                        id="recommendation-outside-history-scope"
                                        type="button"
                                        className="w-auto min-w-[195px] h-[34px] px-3 text-xs font-medium bg-white dark:bg-[#1e293b]/70 border border-slate-200 dark:border-white/10 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1e293b] focus:outline-none focus:ring-1 focus:ring-sky-500 shadow-sm cursor-pointer gap-2 transition-colors flex items-center justify-between"
                                    >
                                        <div className="flex items-center gap-1.5 truncate">
                                            <FiClock size={13} className="text-slate-400 dark:text-slate-400 shrink-0" />
                                            <span className="truncate">
                                                {outsideHistoryScopes.includes("all") || INDIVIDUAL_SCOPES.every((s) => outsideHistoryScopes.includes(s))
                                                    ? t("All History")
                                                    : outsideHistoryScopes.length === 0
                                                        ? t("Select History")
                                                        : outsideHistoryScopes.length === 1
                                                            ? scopeOptions.find((o) => o.value === outsideHistoryScopes[0])?.label || t("History")
                                                            : t("{{count}} Selected", { count: outsideHistoryScopes.filter((s) => s !== "all").length })}
                                            </span>
                                        </div>
                                        <FiChevronDown size={14} className="shrink-0 opacity-70" />
                                    </button>
                                </PopoverTrigger>
                                <PopoverContent className="w-56 p-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl rounded-xl z-[1050]">
                                    <div className="space-y-0.5">
                                        {/* All History option */}
                                        <div
                                            onClick={() => toggleScope("all")}
                                            className={`flex items-center justify-between px-2.5 py-2 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${outsideHistoryScopes.includes("all") || INDIVIDUAL_SCOPES.every((s) => outsideHistoryScopes.includes(s))
                                                ? "bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300"
                                                : "text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                                                }`}
                                        >
                                            <span>{t("All History")}</span>
                                            <StyledCheckbox
                                                checked={outsideHistoryScopes.includes("all") || INDIVIDUAL_SCOPES.every((s) => outsideHistoryScopes.includes(s))}
                                                onChange={() => toggleScope("all")}
                                            />
                                        </div>
                                        <div className="h-px bg-slate-200 dark:bg-slate-800 my-1" />
                                        {/* Individual scopes */}
                                        {INDIVIDUAL_SCOPES.map((scopeVal) => {
                                            const opt = scopeOptions.find((o) => o.value === scopeVal);
                                            const isChecked = outsideHistoryScopes.includes(scopeVal);
                                            return (
                                                <div
                                                    key={scopeVal}
                                                    onClick={() => toggleScope(scopeVal)}
                                                    className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${isChecked
                                                        ? "bg-sky-50/50 dark:bg-sky-950/20 text-sky-700 dark:text-sky-300"
                                                        : "text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                                                        }`}
                                                >
                                                    <span>{opt?.label}</span>
                                                    <StyledCheckbox
                                                        checked={isChecked}
                                                        onChange={() => toggleScope(scopeVal)}
                                                    />
                                                </div>
                                            );
                                        })}
                                    </div>
                                </PopoverContent>
                            </Popover>

                            {/* Campaign / History Filter */}
                            <Select
                                value={historyFilter === "new_only" ? "all" : historyFilter}
                                onValueChange={(val) => handleFilterChange(val)}
                            >
                                <SelectTrigger
                                    id="recommendation-history-filter"
                                    className="w-auto min-w-[195px] h-[34px] px-3 text-xs font-medium bg-white dark:bg-[#1e293b]/70 border border-slate-200 dark:border-white/10 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1e293b] focus:outline-none focus:ring-1 focus:ring-sky-500 shadow-sm cursor-pointer gap-2 transition-colors"
                                >
                                    <div className="flex items-center gap-2 truncate">
                                        <FiFilter size={13} className="text-slate-400 dark:text-slate-400 shrink-0" />
                                        <SelectValue>
                                            {historyFilter === "all" || historyFilter === "new_only"
                                                ? t("All Campaigns")
                                                : historyFilter === "less_than_one"
                                                    ? t("Bids Below Marketplace Minimum")
                                                    : historyFilter === "unchanged"
                                                        ? t("Unchanged Campaigns (No History)")
                                                        : historyFilter === "before_days"
                                                            ? t("Changed Before")
                                                            : historyFilter === "exact_days"
                                                                ? t("Exact Match")
                                                                : t("Filter")}
                                        </SelectValue>
                                    </div>
                                </SelectTrigger>
                                <SelectContent className="z-[100000]">
                                    <SelectItem value="all" className="text-xs font-medium cursor-pointer">
                                        {t("All Campaigns")}
                                    </SelectItem>
                                    {gridName === "Targeting" && minimumBid != null && (
                                        <SelectItem value="less_than_one" className="text-xs font-medium cursor-pointer">
                                            {t("Bids Below Marketplace Minimum")}
                                        </SelectItem>
                                    )}
                                    <SelectItem value="unchanged" className="text-xs font-medium cursor-pointer">
                                        {t("Unchanged Campaigns (No History)")}
                                    </SelectItem>
                                    <SelectItem value="before_days" className="text-xs font-medium cursor-pointer">
                                        {t("Changed Before")}
                                    </SelectItem>
                                    <SelectItem value="exact_days" className="text-xs font-medium cursor-pointer">
                                        {t("Exact Match")}
                                    </SelectItem>
                                </SelectContent>
                            </Select>

                            {(historyFilter === "before_days" || historyFilter === "exact_days") && (
                                <div className="flex items-center gap-1.5 animate-in fade-in duration-200">
                                    <input
                                        id="recommendation-history-filter-days"
                                        type="number"
                                        min={historyFilter === "exact_days" ? "0" : "1"}
                                        max="365"
                                        value={filterDays}
                                        onChange={(e) => setFilterDays(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                                e.preventDefault();
                                                handleApplyDaysFilter();
                                            }
                                        }}
                                        placeholder={t("Days")}
                                        className="w-[60px] h-[34px] px-2 text-xs font-bold text-center bg-white dark:bg-[#1e293b]/70 border border-slate-200 dark:border-white/10 rounded-lg text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-sky-500 shadow-sm"
                                    />
                                    <span className="text-[11px] text-slate-400 dark:text-slate-500 font-medium">
                                        {t("Days")}
                                    </span>
                                </div>
                            )}

                            {historyFilter !== "all" && (
                                <button
                                    type="button"
                                    onClick={handleResetFilter}
                                    title={t("Reset filter")}
                                    className="h-[34px] w-[34px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-[#1e293b]/70 text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors shadow-sm"
                                >
                                    <FiX size={14} />
                                </button>
                            )}
                        </div>
                    </div>

                    {/* ── Body ── */}
                    <div className="flex-1 overflow-hidden py-1 flex flex-col min-h-0">
                        {historyFilter === "less_than_one" && (
                            <div className="mb-2 px-3.5 py-2.5 rounded-xl bg-amber-500/10 dark:bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs flex items-center gap-2.5 shadow-sm animate-in fade-in duration-200 shrink-0">
                                <FiInfo className="text-amber-500 shrink-0" size={16} />
                                <span className="font-medium">
                                    {minimumBid == null
                                        ? t("Minimum bid is unavailable for this marketplace.")
                                        : t("The minimum bid for this marketplace is {{minimum}}.", { minimum: minimumBidLabel })}
                                </span>
                            </div>
                        )}
                        {(externalLoading || targetingFilterPending || (dateLoading && displayData.length === 0)) ? (
                            <div className="text-center py-12 flex flex-col items-center justify-center">
                                <div className="w-8 h-8 border-3 border-slate-100 border-t-sky-500 dark:border-white/5 dark:border-t-[#38bdf8] rounded-full animate-spin mb-3" />
                                <span className="text-sm font-medium text-slate-500 dark:text-white/50">{t("Loading data...")}</span>
                            </div>
                        ) : (displayData.length === 0 && !dateLoading) ? (
                            <div className="text-center py-10 text-slate-400 dark:text-white/40 flex flex-col items-center justify-center">
                                <span className="text-4xl mb-3">🔍</span>
                                <span className="text-sm">{historyFilter !== "all" ? t("No campaigns match the selected filter criteria.") : t("No data available for this recommendation.")}</span>
                                {historyFilter !== "all" && (
                                    <button
                                        type="button"
                                        onClick={handleResetFilter}
                                        className="mt-3 text-xs text-sky-600 dark:text-[#38bdf8] underline cursor-pointer font-semibold"
                                    >
                                        {t("Reset Filter")}
                                    </button>
                                )}
                            </div>
                        ) : (
                            <div className="data_table flex flex-col flex-1 min-h-0 [&_.glass-grid-container]:!rounded-2xl [&_.iq-ag-table]:!rounded-t-2xl [&_.ag-root-wrapper]:!rounded-t-2xl [&_.iq-pagination]:!rounded-b-2xl [&_.iq-pagination]:!flex-shrink-0" id="recommandation-modal-grid">
                                <AgTable
                                    onRefresh={handleRefresh}
                                    ref={gridRef}
                                    tableId={`recommendation-table-${gridName}`}
                                    height={"calc(86vh - 430px)"}
                                    minHeight={"240px"}
                                    rowData={displayData}
                                    getRowId={getGridRowId}
                                    columnDefs={columnDefs}
                                    defaultColDef={defaultColDef}
                                    totalRecords={totalCount}
                                    perPage={perPage}
                                    currentPage={currentPage}
                                    onPageChange={handlePageChange}
                                    onPerPageChange={handlePerPageChange}
                                    paginationOptions={[25, 50, 100, 200]}
                                    isCustomSaveColumns={true}
                                    customSaveColumnName={`Recommendation_${gridName || "grid"}`}
                                    loading={dateLoading}
                                />
                            </div>
                        )}
                    </div>

                    {/* ── Footer ── */}
                    <div className="flex items-center justify-end pt-4 border-t border-slate-100 dark:border-white/10 gap-3">
                        <button
                            id="recommandation-modal-close"
                            onClick={onHide}
                            className="h-[40px] px-6 rounded-xl flex items-center justify-center font-bold text-xs uppercase tracking-wider transition-all duration-200 border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white active:scale-[0.98]"
                            type="button"
                        >
                            Close
                        </button>
                        {PermissionCheck(SYSTEM_PAGES.RECOMMENDATION, PAGE_ACTIONS.UPDATE) && actions && actions.length > 0 && (
                            <button
                                id="recommandation-review"
                                onClick={handleApplyClick}
                                disabled={selectedRows.length === 0 || loading || applyLoading}
                                className="auth-btn-primary h-[40px] px-6 flex items-center justify-center !py-0 !leading-none active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
                                style={{
                                    width: "auto",
                                    marginBottom: 0,
                                    opacity: selectedRows.length === 0 ? 0.6 : 1,
                                    background: selectedRows.length === 0 ? (isDark ? "rgba(255,255,255,0.08)" : "#cbd5e1") : undefined,
                                    color: selectedRows.length === 0 ? (isDark ? "rgba(255,255,255,0.3)" : "#94a3b8") : undefined,
                                    border: selectedRows.length === 0 ? "none" : undefined
                                }}
                                type="button"
                            >
                                {applyLoading ? t("Loading...") : `Review ${selectedRows.length > 0 ? `(${selectedRows.length})` : ""}`}
                            </button>
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {activeDrawer && (
                <TargetSearchTermsDrawer
                    target={activeDrawer.target}
                    scope={activeDrawer.scope}
                    currencyCode={currencyCode}
                    onClose={closeSearchTerms}
                />
            )}

            {/* Campaign History Modal (Last 30 Days) */}
            {showHistoryModal && selectedHistoryCampaign && (
                <CampaignHistoryModal
                    show={showHistoryModal}
                    setShow={setShowHistoryModal}
                    campaignId={selectedHistoryCampaign.campaignId}
                    campaignName={selectedHistoryCampaign.campaignName}
                    profileId={selectedHistoryCampaign.profileId || profileId || snapshot?.profileId}
                    adType={selectedHistoryCampaign.adType || adType || "SP"}
                    gridName={selectedHistoryCampaign.gridName || gridName}
                    targeting={selectedHistoryCampaign.targeting}
                    matchType={selectedHistoryCampaign.matchType}
                    placement={selectedHistoryCampaign.placement}
                    ruleName={selectedHistoryCampaign.ruleName || rule?.ruleName || snapshot?.ruleName}
                    actions={selectedHistoryCampaign.actions || actions}
                    recommendationData={selectedHistoryCampaign.rowData}
                    initialHistoryScope={isAllScope ? "all" : apiHistoryScope}
                    latestCreatedAt={selectedHistoryCampaign.latestCreatedAt}
                />
            )}

            {/* Recommendation Review & Confirmation Modal */}
            {showReviewModal && (
                <RecommendationReviewModal
                    show={showReviewModal}
                    onHide={() => setShowReviewModal(false)}
                    rule={rule}
                    actions={actions}
                    gridName={gridName}
                    selectedItems={selectedRows}
                    onRemoveItem={handleRemoveReviewItem}
                    onConfirmApply={handleApplyConfirm}
                    applyLoading={applyLoading}
                    latestHistoryMap={latestHistoryMap}
                    filterType={historyFilter}
                    filterDays={filterDays}
                    getRowId={getRowId}
                    minimumBid={minimumBid}
                    minimumBidLabel={minimumBidLabel}
                />
            )}
        </>
    );
}

export default RecommendationModal;
