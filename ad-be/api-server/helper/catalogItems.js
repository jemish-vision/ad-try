"use strict";

/**
 * Catalog Items 2022-04-01 renamed several summary fields of the 2020-12-01 version.
 * Callers and the UI still read the old names, so each summary keeps the new fields and also
 * gets the old names. An old name is only added when Amazon returned the matching new value.
 */
const LEGACY_SUMMARY_FIELDS = {
    brandName: (summary) => summary.brand,
    browseNode: (summary) => summary.browseClassification?.classificationId,
    colorName: (summary) => summary.color,
    sizeName: (summary) => summary.size,
    styleName: (summary) => summary.style,
};

function withLegacySummary(summary) {
    if (!summary || typeof summary !== "object") return summary;
    const result = { ...summary };
    for (const [legacy, read] of Object.entries(LEGACY_SUMMARY_FIELDS)) {
        const value = read(summary);
        if (result[legacy] === undefined && value !== undefined && value !== null) result[legacy] = value;
    }
    return result;
}

function withLegacySummaries(item) {
    if (!item || !Array.isArray(item.summaries)) return item;
    return { ...item, summaries: item.summaries.map(withLegacySummary) };
}

module.exports = { withLegacySummary, withLegacySummaries, LEGACY_SUMMARY_FIELDS };
