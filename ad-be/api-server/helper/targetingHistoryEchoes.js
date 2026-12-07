const ECHO_WINDOW_MS = 60_000;
const PRIMARY_SOURCES = new Set(["Manual", "Recommendation", "Rule", "Dayparting"]);
const isStream = row => /^(Amazon (Marketing )?Stream|AMAZON_SQS)$/i.test(row.source || "");
const isApiEcho = row => row.changeSource === "Amazon API" && !isStream(row);

function bidTransition(row) {
    const targetId = String(row.targetId || "").replace(/^[TK]-/i, "");
    if (!row.campaignId || !row.adGroupId || !targetId ||
        !/^(Update Targeting Bid|Update Target Bid)$/i.test(row.changeType || "")) return null;
    const time = +new Date(row.lastChangeDate);
    if (!Number.isFinite(time) || !Number.isFinite(row.previousValue) ||
        !Number.isFinite(row.updatedValue) || row.previousValue === row.updatedValue) return null;
    return {
        row,
        time,
        target: JSON.stringify([String(row.campaignId), String(row.adGroupId), targetId]),
        transition: JSON.stringify([row.previousValue, row.updatedValue]),
    };
}

// One source row can explain one API echo. A change between two matching values
// is evidence of separate actions, so preserve both rows in that case.
function suppressTargetingHistoryEchoes(rows) {
    const targets = new Map();
    const hidden = new Set();
    for (const row of rows) {
        const record = bidTransition(row);
        if (!record) continue;
        const group = targets.get(record.target) || [];
        group.push(record);
        targets.set(record.target, group);
    }
    for (const group of targets.values()) {
        if (!group.some(r => isApiEcho(r.row))) continue;
        group.sort((a, b) => a.time - b.time);
        const used = new Set();
        for (const [index, api] of group.entries()) {
            if (!isApiEcho(api.row)) continue;
            let match;
            for (const direction of [-1, 1]) {
                for (let i = index + direction; i >= 0 && i < group.length; i += direction) {
                    const candidate = group[i];
                    if (Math.abs(candidate.time - api.time) > ECHO_WINDOW_MS ||
                        candidate.transition !== api.transition) break;
                    if (!used.has(candidate) && (PRIMARY_SOURCES.has(candidate.row.changeSource) || isStream(candidate.row))) {
                        if (!match || Math.abs(candidate.time - api.time) < Math.abs(match.time - api.time)) match = candidate;
                        break;
                    }
                }
            }
            if (!match) continue;
            used.add(match);
            hidden.add(api.row);
        }
    }
    return rows.filter(row => !hidden.has(row));
}

module.exports = { suppressTargetingHistoryEchoes };
