const moment = require("moment-timezone");
const { loadLatestCampaignHistory } = require("./latestCampaignHistory.service");

const automaticTargets = new Set(["close-match", "loose-match", "complements", "substitutes", "similar-product", "(_targeting_auto_)"]);
const bidActions = new Set(["IncreaseBid", "DecreaseBid", "SetBid"]);
const historyFilters = new Set(["unchanged", "before_days", "exact_days"]);

const cleanTargetId = id => String(id || "").replace(/^[TK]-/, "").trim();

function getHistory(history, item) {
    const campaignId = item.campaignId;
    if (!campaignId) return null;
    const targeting = item.targeting || item.keywordText || item.keyword || item.targetName || item.searchTerm;
    if (!targeting) return history[String(campaignId)] || null;
    const targetId = cleanTargetId(item.targetId || item._id?.targetId);
    const exact = targetId && history[`${campaignId}_id_${targetId}`];
    if (exact) return exact;

    const target = String(targeting).toLowerCase().trim();
    const matchType = item.matchType || item.targetType || (item.targeting ? "Keyword" : null);
    const type = String(matchType || "").toUpperCase();
    const key = `${campaignId}_${target}`;
    let matchKey = key;
    if (matchType && !automaticTargets.has(target) && !type.includes("PREDEFINED") && !type.startsWith("AUTOMATIC")) {
        let match = String(matchType).toLowerCase().replace(/^(keyword|automatic|targeting|product target)\s*[-:]\s*/i, "").trim();
        if (target.startsWith("keyword-group=") || match === "group" || match === "targeting_expression" || match.startsWith("keywords_related_to_")) {
            match = "group";
        }
        matchKey = `${key}_${match}`;
    }
    return [history[matchKey], history[key]].find(entry => entry && (!targetId || !cleanTargetId(entry.targetId))) || null;
}

function compareTargetingRows(a, b) {
    return Number(b.isNew) - Number(a.isNew) || JSON.stringify(a._id).localeCompare(JSON.stringify(b._id));
}

function createTargetingView({ body, page, perPage, rule, observe }) {
    const filterType = body.filterType || "all";
    const needsHistory = historyFilters.has(filterType);
    const search = String(body.campaignSearch ?? "").trim().toLowerCase();
    const minimumBid = body.minimumBid == null ? null : Number(body.minimumBid);
    const action = rule.actions?.find(item => bidActions.has(item.actionName));
    const end = body.selectAll === true ? Infinity : Math.min(Number.MAX_SAFE_INTEGER, page * perPage);
    const history = Object.create(null);
    const queriedCampaigns = new Set();
    const configuredZone = [body.timeZone, rule.timezone].find(zone => typeof zone === "string" && moment.tz.zone(zone));
    const now = configuredZone ? moment.tz(configuredZone) : moment();
    const result = { totalAllRecords: 0, newCount: 0, validCount: 0, lessThanOneCount: 0, totalRecords: 0 };
    let matches = [];

    function belowMinimum(row) {
        if (!Number.isFinite(minimumBid) || !action) return false;
        const current = parseFloat(row.targetingBid ?? row.keywordBid ?? row.bid);
        const amount = Number(action.actionValue);
        if (!Number.isFinite(current) || !Number.isFinite(amount)) return false;
        const change = action.actionValueType === "Percentage" ? current * amount / 100 : amount;
        let proposed = amount;
        if (action.actionName === "IncreaseBid") proposed = current + change;
        if (action.actionName === "DecreaseBid") proposed = Math.max(0, current - change);
        return Number(proposed.toFixed(2)) < minimumBid;
    }

    function matchesHistory(row) {
        const latest = getHistory(history, row)?.latestCreatedAt;
        if (filterType === "unchanged") return !latest;
        if (!latest) return false;
        const changed = configuredZone ? moment.tz(latest, configuredZone) : moment(latest);
        const days = Math.max(0, now.diff(changed.startOf("day"), "days"));
        if (filterType === "before_days") return days >= Math.max(1, Number(body.filterDays) || 7);
        return days === Math.max(0, parseInt(body.filterDays, 10) || 0);
    }

    return {
        async append(rows) {
            const historyCandidates = [];
            for (const row of rows) {
                observe(row);
                result.totalAllRecords++;
                if (row.isNew) result.newCount++;
                const below = belowMinimum(row);
                if (below) result.lessThanOneCount++;
                else result.validCount++;
                if (filterType !== "raw_all" && (filterType === "less_than_one" ? !below : below)) continue;
                if (filterType === "new_only" && !row.isNew) continue;
                if (search && ![
                    row.campaignName || row.campaignDetails?.name,
                    row.campaignId || row.campaignID || row.campaign_id,
                    row.targeting || row.keywordText || row.searchTerm,
                    row.adGroupName || row.adGroupDetails?.name,
                ]
                    .some(value => String(value || "").toLowerCase().includes(search))) continue;
                historyCandidates.push(row);
            }

            if (needsHistory) {
                const campaignIds = [...new Set(historyCandidates.map(row => row.campaignId).filter(id => id != null && !queriedCampaigns.has(String(id))).map(String))];
                if (campaignIds.length) {
                    Object.assign(history, await loadLatestCampaignHistory({
                        configId: rule.configId, profileId: rule.profileId, campaignIds, historyScope: body.historyScope, includePlacements: false,
                    }));
                    for (const id of campaignIds) queriedCampaigns.add(id);
                }
            }
            const batch = needsHistory ? historyCandidates.filter(matchesHistory) : historyCandidates;
            result.totalRecords += batch.length;
            matches.push(...batch);
            if (matches.length > end) {
                matches.sort(compareTargetingRows);
                matches.length = end;
            }
        },
        finish() {
            const totalPages = body.selectAll === true ? 1 : Math.ceil(result.totalRecords / perPage) || 1;
            const currentPage = Math.min(page, totalPages);
            const start = body.selectAll === true ? 0 : (currentPage - 1) * perPage;
            return {
                ...result, totalPages, currentPage,
                data: matches.sort(compareTargetingRows).slice(start, body.selectAll === true ? undefined : start + perPage),
            };
        },
    };
}

module.exports = { compareTargetingRows, createTargetingView };
