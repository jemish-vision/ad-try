"use strict";

/**
 * Cached answer to "does V1 or V2 own this hour?" for the hot write paths (V1 worker, V1 staged
 * queue, V2 materialization). Ownership documents are few (one per switched profile and ad
 * product), so all of them are loaded and refreshed every minute.
 *
 * No documents (the normal case until a profile is switched) means V1 owns everything, so V1
 * keeps working exactly as before. If the documents cannot be read and nothing was loaded yet,
 * the lookup fails so the caller retries later, instead of guessing and writing an hour twice.
 */

const { sourceAt } = require("./sourceOwnership.cjs");

const DEFAULT_TTL_MS = 60_000;
const keyOf = (configId, profileId, adProduct, contract) => `${String(configId)}|${Number(profileId)}|${adProduct}|${contract}`;

function createOwnershipCache(SourceOwnership, { ttlMs = DEFAULT_TTL_MS, clock = () => Date.now() } = {}) {
    let docs = null;
    let loadedAt = 0;
    let loading = null;

    async function refresh() {
        loading ||= (async () => {
            try {
                const rows = await SourceOwnership.find({}).lean();
                const next = new Map();
                for (const row of rows) next.set(keyOf(row.configId, row.profileId, row.adProduct, row.metricContract || "performance"), row);
                docs = next;
                loadedAt = clock();
            } finally {
                loading = null;
            }
        })();
        return loading;
    }

    /** @returns {Promise<"V1"|"V2">} */
    async function ownerOf({ configId, profileId, adProduct, at, contract = "performance" }) {
        if (!docs || clock() - loadedAt > ttlMs) {
            try {
                await refresh();
            } catch (error) {
                if (!docs) throw new Error(`Cannot read AMS source ownership: ${error.message}`);
            }
        }
        const doc = docs.get(keyOf(configId, profileId, adProduct, contract));
        return doc ? sourceAt(doc, at) : "V1";
    }

    /** True when any profile owns anything through V2 (lets callers skip work cheaply). */
    async function anyV2() {
        if (!docs || clock() - loadedAt > ttlMs) await refresh().catch(() => {});
        return Boolean(docs && [...docs.values()].some((doc) => (doc.intervals || []).some((i) => i.source === "V2")));
    }

    /** True when this profile owns any hour through V2 (any ad product). */
    async function profileHasV2(configId, profileId) {
        if (!docs || clock() - loadedAt > ttlMs) await refresh().catch(() => {});
        const prefix = `${String(configId)}|${Number(profileId)}|`;
        return Boolean(docs && [...docs.entries()].some(([key, doc]) => key.startsWith(prefix) && (doc.intervals || []).some((i) => i.source === "V2")));
    }

    return { ownerOf, anyV2, profileHasV2, refresh };
}

module.exports = { createOwnershipCache };
