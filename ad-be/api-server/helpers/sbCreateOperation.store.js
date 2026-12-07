/**
 * Server-side record of one Sponsored Brands create request, with an atomic execution claim.
 *
 *  - acquire(): one caller at a time holds the claim (owner + lease). A concurrent duplicate request, or one that
 *    arrives while another is still working, does not get it and is told the operation is in progress.
 *  - save(): every progress write is fenced by the owner. A caller that lost its claim (its lease ran out and
 *    another caller took over) cannot record anything, and stops before sending anything else to Amazon.
 *  - Before each Amazon write the caller records `pendingWrite`; it is cleared only on a definite answer. A
 *    timeout, a crash or a failed lookup therefore leaves the pending write in place for the next attempt.
 *
 * All conditions are single-document atomic MongoDB operations (findOneAndUpdate with a filter on the claim,
 * create() with a unique opKey), so they hold across processes. Model: models/sbCreateOperation.model.js.
 */
const crypto = require("crypto");
const { verifyIndexes } = require("./sbCreateOperation.indexes");

const LEASE_MS = 2 * 60 * 1000;

class LostClaimError extends Error {
    constructor(opKey) {
        super(`Lost the execution claim on SB create operation ${opKey}`);
        this.lostClaim = true;
    }
}

const isDuplicateKey = (error) => error?.code === 11000 || /E11000/.test(String(error?.message));

/** The request's identity: account, profile and campaign name (case and surrounding spaces as Amazon stores them). */
function operationKey({ configId, profileId, campaignName }) {
    return crypto.createHash("sha256").update(JSON.stringify([String(configId ?? ""), String(profileId ?? ""), String(campaignName ?? "").trim()])).digest("hex");
}

const newId = () => crypto.randomUUID();

/**
 * @param model a mongoose model (findOne, findOneAndUpdate, create) - the real one, or a test double.
 * @param options.now clock; options.leaseMs claim lease.
 */
function createOperationStore(model, { now = () => Date.now(), leaseMs = LEASE_MS } = {}) {
    const lean = (query) => (query && typeof query.lean === "function" ? query.lean() : query);
    const until = () => new Date(now() + leaseMs);

    async function get(opKey) {
        return lean(model.findOne({ opKey }));
    }

    // autoIndex is off for the app connection, and the unique opKey index is what stops two first requests from
    // both creating a record. So it is created once, lazily, and nothing is claimed until it exists. If the app
    // user may not create indexes (the operator provisioned them, see scripts/sb-create-operations-indexes.js),
    // the indexes are read back instead: both must exist with the exact options. Otherwise it is a store error
    // (503), never a silent fallback.
    let indexesReady = null;
    async function createOrVerifyIndexes() {
        if (typeof model.createIndexes !== "function") return;
        try {
            await model.createIndexes();
        } catch (error) {
            if (typeof model.collection?.listIndexes !== "function") throw error;
            const report = await verifyIndexes(model.collection);
            if (!report.ok) {
                error.indexReport = report;
                throw error;
            }
        }
    }
    function ensureIndexes() {
        if (!indexesReady) {
            indexesReady = createOrVerifyIndexes().catch((error) => { indexesReady = null; throw error; });
        }
        return indexesReady;
    }

    /** Claim the operation. Returns { claimed: true, owner, op } or { claimed: false, op }. */
    async function acquire(opKey, init = {}) {
        await ensureIndexes();
        const owner = newId();
        const free = { opKey, status: { $ne: "completed" }, $or: [{ claim: null }, { "claim.until": { $lt: new Date(now()) } }] };
        const taken = await lean(model.findOneAndUpdate(free, { $set: { claim: { owner, until: until() } }, $inc: { version: 1 } }, { new: true }));
        if (taken) return { claimed: true, owner, op: taken };
        try {
            const created = await model.create({ ...init, opKey, status: "running", claim: { owner, until: until() }, version: 1,
                inputs: {}, ids: {}, completedSteps: [], items: [], pendingWrite: null, lastResult: null });
            return { claimed: true, owner, op: typeof created?.toObject === "function" ? created.toObject() : created, fresh: true };
        } catch (error) {
            if (!isDuplicateKey(error)) throw error;
            return { claimed: false, op: await get(opKey) };
        }
    }

    /** Record progress as the claim owner; renews the lease. Throws LostClaimError if the claim is gone. */
    async function save(opKey, owner, set = {}) {
        const op = await lean(model.findOneAndUpdate({ opKey, "claim.owner": owner },
            { $set: { ...set, "claim.until": until() }, $inc: { version: 1 } }, { new: true }));
        if (!op) throw new LostClaimError(opKey);
        return op;
    }

    /** Record the final state of this attempt and give up the claim. */
    async function release(opKey, owner, set = {}) {
        const op = await lean(model.findOneAndUpdate({ opKey, "claim.owner": owner },
            { $set: { ...set, claim: null }, $inc: { version: 1 } }, { new: true }));
        if (!op) throw new LostClaimError(opKey);
        return op;
    }

    return { get, acquire, save, release, newId };
}

let defaultStore = null;
/** The production store, on the sbCreateOperation collection (loaded on first use). */
function getDefaultStore() {
    if (!defaultStore) defaultStore = createOperationStore(require("../models/sbCreateOperation.model"));
    return defaultStore;
}

module.exports = { LEASE_MS, LostClaimError, operationKey, createOperationStore, getDefaultStore };
