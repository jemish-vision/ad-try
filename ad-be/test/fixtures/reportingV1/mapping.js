/**
 * Test-only reporting v1 mapping. Fills reportingV1Definitions with synthetic, fully "verified" entries for the
 * given flows so the v1 route can be exercised offline. The field names (`fixture.<column>`) and the source URL are
 * placeholders, not Amazon's catalogue; `restore()` puts the tables back exactly as the module defines them (the
 * documented sp-campaigns mapping included).
 */
const defs = require("../../../api-server/helper/reportingV1Definitions");

const TABLES = [defs.V1_FIELDS, defs.V1_FLOW_FIELDS, defs.V1_RESOLVED];
const ORIGINAL = TABLES.map((table) => structuredClone(table));

const FIXTURE_SOURCE = "https://advertising.amazon.com/API/docs/test-fixture-not-a-real-page";
const v1FieldFor = (column) => `fixture.${column.replace(/[^a-zA-Z0-9]/g, "")}`;

function applyFixtureMapping(flowIds, { accountType = "seller", v3Attribution = "14d", skip = [] } = {}) {
    for (const flowId of flowIds) {
        const flow = defs.FLOWS.find((f) => f.id === flowId);
        defs.V1_FLOW_FIELDS[flowId] = defs.V1_FLOW_FIELDS[flowId] || {};
        const resolve = (requirement, value) => {
            if (!skip.includes(`requirement:${requirement}`)) defs.V1_RESOLVED[`${flowId}:${requirement}`] = { value, source: FIXTURE_SOURCE };
        };
        resolve("v3Attribution", v3Attribution);
        for (const column of defs.consumedColumns(flow, accountType)) {
            if (skip.includes(column)) continue;
            const window = /^(purchases|sales|unitsSoldClicks)/.test(column) ? defs.v3AttributionWindow(flow, column) : undefined;
            defs.V1_FLOW_FIELDS[flowId][column] = { field: v1FieldFor(column), source: FIXTURE_SOURCE, adProducts: [flow.adProduct],
                ...(window ? { attributionWindow: { [accountType === "vendor" ? "vendor" : "seller"]: window } } : {}) };
        }
        resolve("account", { accountType: "advertiserAccountId", profileField: "advertiserId" });
        resolve("adProduct", { filter: { on: { field: "fixture.adProduct", comparisonOperator: "EQUALS", not: false, values: [flow.adProduct] } } });
        resolve("grain", true);
        resolve("dayBoundary", true);
        resolve("currency", { currencyOfView: null });
    }
}

function restore() {
    TABLES.forEach((table, i) => {
        for (const key of Object.keys(table)) delete table[key];
        Object.assign(table, structuredClone(ORIGINAL[i]));
    });
}

const PLACEHOLDER_REQUIREMENTS = {
    account: () => ({ accountType: "advertiserAccountId", profileField: "advertiserId" }),
    adProduct: (flow) => ({ filter: { on: { field: "fixture.adProduct", comparisonOperator: "EQUALS", not: false, values: [flow.adProduct] } } }),
    grain: () => true,
    dayBoundary: () => true,
    currency: () => ({ currencyOfView: null }),
    v3Attribution: () => "14d",
};

/**
 * Fill only what the module leaves open for `flowId` (for the given account types) with placeholders, keeping every
 * documented entry as it is. Returns what was filled, so a test can show exactly which parts are placeholders.
 */
function fillOpenItems(flowId, accountTypes = ["seller", "vendor"]) {
    const flow = defs.FLOWS.find((f) => f.id === flowId);
    const filled = [];
    for (const accountType of accountTypes) {
        for (const item of defs.readyForV1(flow, accountType).missing) {
            if (filled.includes(item)) continue;
            if (item.startsWith("requirement:")) {
                const requirement = item.slice("requirement:".length);
                defs.V1_RESOLVED[`${flowId}:${requirement}`] = { value: PLACEHOLDER_REQUIREMENTS[requirement](flow), source: FIXTURE_SOURCE };
            } else {
                const window = /^(purchases|sales|unitsSoldClicks)/.test(item) ? defs.v3AttributionWindow(flow, item) : undefined;
                defs.V1_FLOW_FIELDS[flowId] = defs.V1_FLOW_FIELDS[flowId] || {};
                defs.V1_FLOW_FIELDS[flowId][item] = { field: v1FieldFor(item), source: FIXTURE_SOURCE, adProducts: [flow.adProduct],
                    ...(window ? { attributionWindow: { seller: window, vendor: window } } : {}) };
            }
            filled.push(item);
        }
    }
    return filled;
}


/** A v1 report row for a v3 importer row: every v3 column renamed to its fixture field. */
const v1RowFor = (row) => Object.fromEntries(Object.entries(row).map(([column, value]) => [v1FieldFor(column), value]));

module.exports = { applyFixtureMapping, fillOpenItems, restore, v1FieldFor, v1RowFor, FIXTURE_SOURCE };
