/**
 * Finance v0 vs Finances 2024-06-19 comparison for one seller profile and date range (SP-02).
 *
 * Read-only by construction:
 *   - MongoDB: three findOne reads through the native driver (no models, no index builds, no writes).
 *     Point FINANCE_COMPARE_MONGO_URI at a read-only user or a local dump when you can.
 *   - Amazon: the refresh token is exchanged for an access token in memory. The production auth
 *     helper is not used, so no token, Redis entry or account status is written.
 *   - Output: a JSON report file. Order, item and claim IDs are replaced by short hashes unless
 *     --raw-ids is given (raw IDs stay on your machine; never share that file).
 *
 * Usage:
 *   node scripts/finance-transactions-compare.js --config <configId> --profile <profileId> --from 2026-11-01 --to 2026-11-07 [--out report.json] [--details] [--raw-ids] [--non-order-map map.json]
 *
 * --non-order-map: JSON { "<bucket>": { "v2024Types": ["..."], "statuses": ["RELEASED", ...], "aggregationEvidence": "..." } }
 *   for the buckets serviceFees, advertising, adjustments, safet. Without it every non-order bucket is unmapped and
 *   any v0 non-order money fails the window. Only list types confirmed in Amazon's documentation or a reviewed sample.
 *   Each v0 event must have its own v2024 transaction with the same amount; a different count is
 *   "coverage-unresolved". "aggregationEvidence" (optional, a non-empty string citing the documentation or reviewed
 *   sample showing that Amazon aggregates the bucket's events) lets the counts differ and compares net totals instead.
 *   "candidate": true marks an undocumented mapping under verification (only advertising, with
 *   { "v2024Types": ["ProductAdsPayment"], "candidate": true }): each v0 ads event must then pair with one v2024
 *   transaction by invoice ID with the same sign, amount, currency and posted date, or the bucket is "candidate-rejected".
 *
 * --adapter-map adapter.json (optional): a v2024 -> v0 adapter mapping (financeV2024Adapter.service.js). Each day then
 *   carries "adapter": how many transactions the adapter could turn into writer events, how many are deferred, and
 *   the unresolved ones counted by reason (no IDs). Output only; nothing is written.
 *
 * Diagnostics (output only, never change pass/fail): each day carries v2024OnlyDiagnostics (v2024-only orders by
 * status, type, posting window position, maturity date position and cause), orderDifferences (every non-matching
 * order by category and class: explained, needs-range, unexplained), nonOrder.adjustmentClassification and, for a
 * candidate, summary.candidatePairing (paired by invoice ID, without an invoice ID, unresolved). The report carries
 * "range": order coverage over all days, counting a transaction once across windows, with each remaining
 * difference classified (see reconcileRange in the service and docs/migrations/FINANCE_V2024.md).
 *
 * Exit code: 0 = every window passed, 2 = differences, empty or incomplete windows, 1 = error.
 */

require("dotenv").config();
const fs = require("node:fs");
const crypto = require("node:crypto");
const axios = require("axios");
// The MongoDB driver bundled with mongoose; no mongoose models are loaded.
const { MongoClient, ObjectId } = require("mongoose").mongo;
const moment = require("moment-timezone");
const { compareWindow, fetchTransactions, mergeV0Pages, redactReport, redactRange, reconcileRange, createReadOnlySpReader, NON_ORDER_BUCKETS, nonOrderMapProblems } = require("../api-server/services/financeTransactions.service");

function loadNonOrderMap(file) {
    if (!file) return NON_ORDER_BUCKETS;
    const given = JSON.parse(fs.readFileSync(file, "utf8"));
    const map = {};
    for (const [bucket, spec] of Object.entries(NON_ORDER_BUCKETS)) {
        const override = given[bucket] || {};
        const v2024Types = override.v2024Types ?? spec.v2024Types;
        const statuses = override.statuses ?? spec.statuses;
        if (!Array.isArray(v2024Types) || !v2024Types.every((t) => typeof t === "string" && t)) throw new Error(`--non-order-map ${bucket}.v2024Types must be a list of names`);
        if (!Array.isArray(statuses) || !statuses.every((t) => ["DEFERRED", "RELEASED", "DEFERRED_RELEASED"].includes(t))) throw new Error(`--non-order-map ${bucket}.statuses must use DEFERRED, RELEASED, DEFERRED_RELEASED`);
        map[bucket] = { ...spec, v2024Types, statuses };
        if (Object.prototype.hasOwnProperty.call(override, "aggregationEvidence")) {
            const evidence = override.aggregationEvidence;
            if (typeof evidence !== "string" || !evidence.trim()) throw new Error(`--non-order-map ${bucket}.aggregationEvidence must be a non-empty string citing the documentation or reviewed sample`);
            map[bucket].aggregationEvidence = evidence;
        }
        if (Object.prototype.hasOwnProperty.call(override, "candidate")) {
            if (typeof override.candidate !== "boolean") throw new Error(`--non-order-map ${bucket}.candidate must be true or false`);
            map[bucket].candidate = override.candidate;
        }
    }
    const unknown = Object.keys(given).filter((k) => !NON_ORDER_BUCKETS[k]);
    if (unknown.length) throw new Error(`--non-order-map has unknown buckets: ${unknown.join(", ")}`);
    const problems = nonOrderMapProblems(map);
    if (problems.length) throw new Error(`--non-order-map refused: ${problems.join("; ")}`);
    return map;
}
const { adaptTransactions, adapterMappingProblems } = require("../api-server/services/financeV2024Adapter.service");
const { decrypt } = require("../api-server/helper/crypto.helper");

function loadAdapterMap(file) {
    if (!file) return null;
    const mapping = JSON.parse(fs.readFileSync(file, "utf8"));
    const problems = adapterMappingProblems(mapping);
    if (problems.length) throw new Error(`--adapter-map refused: ${problems.join("; ")}`);
    return mapping;
}
const countBy = (list, key) => list.reduce((acc, entry) => { acc[entry[key] || "none"] = (acc[entry[key] || "none"] || 0) + 1; return acc; }, {});

const arg = (name, fallback = null) => {
    const index = process.argv.indexOf(`--${name}`);
    return index > -1 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);
const safeDecrypt = (value) => { try { return value ? decrypt(value) : value; } catch { return value; } };

async function fetchV0(request, { endpoint, postedAfter, postedBefore }) {
    const pages = [];
    const seen = new Set();
    let nextToken = null;
    do {
        const url = nextToken
            ? `${endpoint}/finances/v0/financialEvents?NextToken=${encodeURIComponent(nextToken)}`
            : `${endpoint}/finances/v0/financialEvents?PostedAfter=${encodeURIComponent(postedAfter)}&PostedBefore=${encodeURIComponent(postedBefore)}`;
        const response = await request({ method: "GET", url, headers: { "Content-Type": "application/json" } });
        const payload = response?.data?.payload;
        if (!payload?.FinancialEvents) throw new Error("financialEvents returned no FinancialEvents");
        pages.push(payload.FinancialEvents);
        nextToken = payload.NextToken || null;
        if (nextToken && seen.has(nextToken)) throw new Error("financialEvents returned a repeated NextToken");
        if (nextToken) seen.add(nextToken);
    } while (nextToken);
    return mergeV0Pages(pages);
}

async function main() {
    const configId = arg("config");
    const profileId = Number(arg("profile"));
    const from = arg("from");
    const to = arg("to", from);
    if (!configId || !ObjectId.isValid(configId) || !profileId || !/^\d{4}-\d{2}-\d{2}$/.test(from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(to || "")) {
        throw new Error("Give --config <id> --profile <id> --from YYYY-MM-DD [--to YYYY-MM-DD]");
    }
    const uri = process.env.FINANCE_COMPARE_MONGO_URI || process.env.MONGO_URI || process.env.DB_URL;
    if (!uri) throw new Error("Set FINANCE_COMPARE_MONGO_URI (preferably a read-only user) or MONGO_URI");

    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000, readPreference: "secondaryPreferred" });
    await client.connect();
    let profile, marketplace, seller;
    try {
        const db = client.db();
        const scope = { configId: new ObjectId(configId), profileId };
        profile = await db.collection("profiles").findOne(scope, { projection: { timezone: 1, marketplaceStringId: 1 } });
        if (!profile) throw new Error("Profile not found");
        marketplace = await db.collection("marketplaceconfigs").findOne({ marketPlaceId: profile.marketplaceStringId }, { projection: { endPoint: 1, marketPlaceId: 1 } });
        seller = await db.collection("sellerconfigs").findOne(scope, { projection: { spClientId: 1, spClientSecret: 1, spRefreshToken: 1, isActive: 1 } });
    } finally {
        await client.close();
    }
    if (!marketplace?.endPoint) throw new Error("Marketplace configuration not found");
    if (!seller?.spRefreshToken) throw new Error("Seller Central account is not connected");

    const reader = createReadOnlySpReader({
        http: (options) => axios({ ...options, timeout: 60_000 }),
        authUrl: process.env.AUTH_LINK || "https://api.amazon.com/auth/o2/token",
        credentials: {
            clientId: seller.spClientId || process.env.AMAZON_SP_CLIENT_ID || process.env.AMAZON_ADS_CLIENT_ID,
            clientSecret: safeDecrypt(seller.spClientSecret) || process.env.AMAZON_SP_CLIENT_SECRET || process.env.AMAZON_ADS_CLIENT_SECRET,
            refreshToken: safeDecrypt(seller.spRefreshToken),
        },
    });

    const nonOrderMap = loadNonOrderMap(arg("non-order-map"));
    const adapterMap = loadAdapterMap(arg("adapter-map"));
    const timezone = profile.timezone || "UTC";
    const days = [];
    const rawDays = []; // in memory only, for the range reconciliation; never written out
    for (let day = moment.tz(from, timezone); day.format("YYYY-MM-DD") <= to; day.add(1, "day")) {
        const reportDate = day.format("YYYY-MM-DD");
        // The same window the production writer uses for this report date.
        const postedAfter = moment.tz(reportDate, timezone).startOf("day").utc().format("YYYY-MM-DDTHH:mm:ss[Z]");
        const postedBefore = moment.tz(reportDate, timezone).endOf("day").utc().format("YYYY-MM-DDTHH:mm:ss[Z]");
        if (moment.utc(postedBefore).isAfter(moment.utc().subtract(3, "minutes"))) {
            days.push({ reportDate, incomplete: "the window has not closed yet", summary: { passed: false } });
            console.log(`${reportDate}: INCOMPLETE, the window has not closed yet`);
            continue;
        }
        try {
            const window = { endpoint: marketplace.endPoint, postedAfter, postedBefore };
            const v0Events = await fetchV0(reader, window);
            const transactions = await fetchTransactions({ request: reader, ...window });
            const result = compareWindow(v0Events, transactions, { nonOrderMap, window: { postedAfter, postedBefore } });
            const adapted = adapterMap ? adaptTransactions(transactions, adapterMap) : null;
            const adapter = adapted ? { stats: adapted.stats, unresolvedByReason: countBy(adapted.unresolved, "reason"),
                deferredByReason: countBy(adapted.deferred, "deferralReason") } : undefined;
            days.push({ reportDate, postedAfter, postedBefore, ...result, ...(adapter ? { adapter } : {}) });
            rawDays.push({ reportDate, postedAfter, postedBefore, v0Events, transactions });
            const s = result.summary;
            console.log(`${reportDate}: ${s.passed ? "PASS" : s.empty ? "EMPTY" : "DIFFERENT"}  orders v0 ${s.v0Orders} / v2024 ${s.v2024Orders}`
                + `  match ${s.match}  amount ${s.amountDiffers}  currency ${s.currencyDiffers}  deferred+released ${s.mixedDeferredReleased}`
                + `  v0-only ${s.v0Only}  v2024-only ${s.v2024Only}  SAFE-T ${s.safetClaimsFound}/${s.safetClaims}`
                + `  item IDs ${s.v0OrderItemIdsMatched}/${s.v0OrderItemIds}  missing amounts ${s.v2024MissingAmounts}`
                + `  invalid amounts v2024 ${s.v2024InvalidAmounts} / v0 ${s.v0InvalidAmounts}`
                + (s.v2024MissingCurrencies || s.v2024InvalidCurrencies ? `  currency missing ${s.v2024MissingCurrencies} invalid ${s.v2024InvalidCurrencies}` : "")
                + (s.nonOrderBucketsFailing.length ? `  non-order ${s.nonOrderBucketsFailing.join(",")}` : "")
                + (s.v2024UnexplainedNonOrderTypes.length ? `  unexplained v2024 ${s.v2024UnexplainedNonOrderTypes.join(",")}` : "")
                + (s.v0UnmappedEventTypes.length ? `  unmapped v0 ${s.v0UnmappedEventTypes.join(",")}` : "")
                + (s.v2024DuplicateTransactionIds ? `  duplicate v2024 IDs ${s.v2024DuplicateTransactionIds}` : "")
                + (s.linkedDeferralPairs ? `  linked deferral pairs ${s.linkedDeferralPairs}` : "")
                + (s.candidateMappings.length ? `  candidates ${s.candidateMappings.join(",")}` : ""));
            const d = result.v2024OnlyDiagnostics;
            if (d.orders) console.log(`    v2024-only by status ${JSON.stringify(d.ordersByStatusSet)}  cause ${JSON.stringify(d.byCause)}  posted ${JSON.stringify(d.byPostedPosition)}`);
            const od = result.orderDifferences;
            if (od.orders) console.log(`    differences by class ${JSON.stringify(od.byClass)}  category ${JSON.stringify(od.byCategory)}${od.conserved ? "" : "  NOT CONSERVED"}`);
            for (const [bucket, p] of Object.entries(s.candidatePairing || {})) {
                console.log(`    candidate ${bucket}: paired by invoice ID ${p.byInvoiceId}, v2024 without invoice ID ${p.v2024WithoutInvoiceId},`
                    + ` unresolved v0 ${p.unresolvedV0} / v2024 ${p.unresolvedV2024}${p.unresolvedTotalsMatch ? " (totals match, still unresolved: no shared identifier)" : ""}`);
            }
            if (adapter) console.log(`    adapter: used ${adapter.stats.used}, deferred ${adapter.stats.deferred}, unresolved ${adapter.stats.unresolved} ${JSON.stringify(adapter.unresolvedByReason)}`);
        } catch (error) {
            const status = error?.response?.status;
            days.push({ reportDate, incomplete: `${status ? `HTTP ${status}: ` : ""}${error.message}`, summary: { passed: false } });
            console.log(`${reportDate}: INCOMPLETE, ${status ? `HTTP ${status}: ` : ""}${error.message}`);
        }
    }

    const salt = crypto.randomBytes(8).toString("hex");
    const shown = days.map((day) => (day.orders && !flag("raw-ids") ? redactReport(day, salt) : day));
    const range = reconcileRange(rawDays);
    const r = range.summary;
    console.log(`\nRange (${r.windows} closed windows, output only): orders ${JSON.stringify(r.byStatus)}`
        + `  v2024-only resolved across windows ${r.v2024OnlyResolvedAcrossWindows.orders} ${JSON.stringify(r.v2024OnlyResolvedAcrossWindows.byShiftDays)} (by shift in days)`
        + `  unresolved at range edge ${r.unresolvedAtRangeEdge}  transactions ${JSON.stringify(r.transactions)}`);
    console.log(`  maturity window vs first v0 window ${JSON.stringify(r.v2024OnlyResolvedAcrossWindows.byMaturity)}`);
    console.log(`  remaining differences by class ${JSON.stringify(r.differences.byClass)}  category ${JSON.stringify(r.differences.byCategory)}`);
    const pairing = {};
    for (const day of days) {
        for (const [bucket, p] of Object.entries(day.summary.candidatePairing || {})) {
            const total = (pairing[bucket] ||= { byInvoiceId: 0, v2024WithoutInvoiceId: 0, unresolvedV0: 0, unresolvedV2024: 0, daysTotalsMatch: 0, daysWithUnresolved: 0 });
            for (const key of ["byInvoiceId", "v2024WithoutInvoiceId", "unresolvedV0", "unresolvedV2024"]) total[key] += p[key];
            if (p.unresolvedV0 || p.unresolvedV2024) { total.daysWithUnresolved++; if (p.unresolvedTotalsMatch) total.daysTotalsMatch++; }
        }
    }
    for (const [bucket, p] of Object.entries(pairing)) {
        console.log(`  candidate ${bucket} over the range: paired by invoice ID ${p.byInvoiceId}, v2024 without invoice ID ${p.v2024WithoutInvoiceId},`
            + ` unresolved v0 ${p.unresolvedV0} / v2024 ${p.unresolvedV2024}; totals match on ${p.daysTotalsMatch} of ${p.daysWithUnresolved} day(s) with unresolved events,`
            + " and those stay unresolved (amount and date are not an identifier)");
    }
    if (flag("details")) {
        for (const day of shown.filter((d) => d.orders)) {
            for (const order of day.orders.filter((o) => o.status !== "match")) {
                console.log(`    ${day.reportDate} ${order.orderId}  ${order.status}  ${order.difference.class}:${order.difference.category}`
                    + `  v0 ${JSON.stringify(order.v0Net)}  v2024 ${JSON.stringify(order.v2024Net)}`);
            }
            for (const claim of day.safetClaims.filter((c) => !c.foundInV2024 || !c.amountMatches)) {
                console.log(`    ${day.reportDate} SAFE-T ${claim.claimId} ${claim.amount} ${claim.currencyCode}: ${claim.foundInV2024 ? "amount differs" : "not in v2024"}`);
            }
        }
    }
    const out = arg("out", `finance-compare-${profileId}-${from}-${to}.json`);
    fs.writeFileSync(out, JSON.stringify({ profile: `#${crypto.createHash("sha256").update(`${salt}:${profileId}`).digest("hex").slice(0, 10)}`,
        from, to, redacted: !flag("raw-ids"), generatedAt: new Date().toISOString(), days: shown,
        range: flag("raw-ids") ? range : redactRange(range, salt) }, null, 2));
    console.log(`\nReport written to ${out}${flag("raw-ids") ? " WITH RAW IDS: keep it local and delete it when done" : " (IDs redacted)"}.`);
    process.exitCode = days.length && days.every((d) => d.summary.passed) ? 0 : 2;
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
