/**
 * The indexes the Sponsored Brands operation record depends on, and how to check or provision them.
 *
 *  - unique { opKey: 1 }: the duplicate guard. Two first requests for the same create both try to insert a record;
 *    only this index makes the second insert fail, so only one of them writes to Amazon.
 *  - TTL { createdAt: 1 }, 90 days: old records expire; a later request with the same name starts fresh (and stops on
 *    the existing campaign name).
 *
 * Used by the store (api-server/helpers/sbCreateOperation.store.js) when it cannot create the indexes itself, and by
 * the operator script scripts/sb-create-operations-indexes.js. Works on any object with the driver's collection
 * methods (listIndexes().toArray(), createIndex), so it is tested without MongoDB.
 */
const TTL_SECONDS = 90 * 24 * 60 * 60;
const COLLECTION = "sbcreateoperations";

const REQUIRED_INDEXES = Object.freeze([
    Object.freeze({ label: "opKey unique", key: Object.freeze({ opKey: 1 }), options: Object.freeze({ unique: true }) }),
    Object.freeze({ label: "createdAt TTL", key: Object.freeze({ createdAt: 1 }), options: Object.freeze({ expireAfterSeconds: TTL_SECONDS }) }),
]);

const sameKey = (a, b) => JSON.stringify(Object.entries(a || {})) === JSON.stringify(Object.entries(b || {}));

/** Why an existing index on the required key does not do the job (null when it does). */
function mismatch(required, found) {
    if (required.options.unique && found.unique !== true) return "not unique";
    if (required.options.expireAfterSeconds !== undefined && found.expireAfterSeconds !== required.options.expireAfterSeconds) {
        return `expireAfterSeconds is ${found.expireAfterSeconds === undefined ? "not set" : found.expireAfterSeconds}, needs ${required.options.expireAfterSeconds}`;
    }
    // A partial or sparse unique index leaves some records unguarded.
    if (required.options.unique && (found.partialFilterExpression || found.sparse)) return "partial or sparse";
    return null;
}

/**
 * Compare listed indexes (as listIndexes returns them) with the required ones.
 * @returns {{ ok, present: string[], missing: string[], conflicting: {label, name, reason}[] }}
 */
function checkIndexes(listed) {
    const report = { ok: false, present: [], missing: [], conflicting: [] };
    for (const required of REQUIRED_INDEXES) {
        const onKey = (listed || []).filter((ix) => sameKey(ix.key, required.key));
        const good = onKey.find((ix) => mismatch(required, ix) === null);
        if (good) report.present.push(required.label);
        else if (onKey.length) report.conflicting.push(...onKey.map((ix) => ({ label: required.label, name: ix.name, reason: mismatch(required, ix) })));
        else report.missing.push(required.label);
    }
    report.ok = report.missing.length === 0 && report.conflicting.length === 0;
    return report;
}

const isNamespaceNotFound = (error) => error?.code === 26 || error?.codeName === "NamespaceNotFound";

/** The collection's indexes; a collection that does not exist yet has none. Read-only. */
async function listIndexes(collection) {
    try {
        return await collection.listIndexes().toArray();
    } catch (error) {
        if (isNamespaceNotFound(error)) return [];
        throw error;
    }
}

/** Read-only check of a collection. */
async function verifyIndexes(collection) {
    return checkIndexes(await listIndexes(collection));
}

/**
 * Check, and with apply: true create the missing indexes. An index on a required key with the wrong options is never
 * dropped or changed here: that is reported and nothing is created, so the operator decides.
 * @returns the check report, plus created: string[] and errors: {label, message}[]
 */
async function provisionIndexes(collection, { apply = false } = {}) {
    const before = await verifyIndexes(collection);
    const result = { ...before, created: [], errors: [], applied: false };
    if (!apply || before.ok || before.conflicting.length) return result;
    result.applied = true;
    for (const required of REQUIRED_INDEXES.filter((r) => before.missing.includes(r.label))) {
        try {
            await collection.createIndex({ ...required.key }, { ...required.options });
            result.created.push(required.label);
        } catch (error) {
            // For example E11000 when records with the same opKey already exist: they must be resolved first.
            result.errors.push({ label: required.label, message: String(error?.message || error) });
        }
    }
    const after = await verifyIndexes(collection);
    return { ...result, ...after, created: result.created, errors: result.errors, applied: true, ok: after.ok && result.errors.length === 0 };
}

module.exports = { COLLECTION, TTL_SECONDS, REQUIRED_INDEXES, checkIndexes, listIndexes, verifyIndexes, provisionIndexes };
