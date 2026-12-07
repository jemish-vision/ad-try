/**
 * Amazon Ads entity IDs (campaignId, adGroupId, adId, keywordId, targetId, portfolioId) as exact text.
 *
 * An ID is a positive decimal string without leading zeros, or a number that is a safe positive integer. A number
 * beyond 2^53-1 has already lost digits when it was parsed (9007199254740993 parses as 9007199254740992), so it is
 * not an ID at all here: comparing it would match the wrong resource. IDs are compared as these exact strings, never
 * converted to numbers.
 *
 * `parseJsonExact` keeps integer literals beyond 2^53-1 as their source digits (JSON.parse source-text access,
 * Node 22+), so an int64 ID in an Amazon response survives parsing. Without that access it parses normally and the
 * unsafe numbers are refused by `idString`.
 */
const ID_TEXT = /^[1-9][0-9]{0,29}$/;

/** The canonical ID text, or null when `v` is not a valid ID. */
function idString(v) {
    if (typeof v === "string") return ID_TEXT.test(v) ? v : null;
    if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? String(v) : null;
    return null;
}
const isId = (v) => idString(v) !== null;
/** Both valid IDs, and the same ID. */
const sameId = (a, b) => { const x = idString(a); return x !== null && x === idString(b); };

const SOURCE_ACCESS = (() => {
    let seen = false;
    try { JSON.parse("[1]", (k, v, context) => { if (typeof context?.source === "string") seen = true; return v; }); } catch { /* no access */ }
    return seen;
})();
const INTEGER_LITERAL = /^-?[0-9]+$/;

/** JSON.parse that keeps unsafe integer literals as their exact digits (strings). Non-JSON text is returned as is. */
function parseJsonExact(data) {
    if (typeof data !== "string") return data;
    if (!data.trim()) return data;
    try {
        if (!SOURCE_ACCESS) return JSON.parse(data);
        return JSON.parse(data, (key, value, context) => (typeof value === "number" && !Number.isSafeInteger(value)
            && typeof context?.source === "string" && INTEGER_LITERAL.test(context.source) ? context.source : value));
    } catch {
        return data; // not JSON (an HTML error page): leave it for the caller, as axios does
    }
}

module.exports = { idString, isId, sameId, parseJsonExact, SOURCE_ACCESS };
