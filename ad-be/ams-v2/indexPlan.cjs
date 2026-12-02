"use strict";

/**
 * Compare the indexes AMS V2 models declare with the indexes that exist in MongoDB.
 * Only V2 collections are touched; nothing is ever dropped.
 */

const OPTION_KEYS = ["unique", "expireAfterSeconds", "partialFilterExpression", "sparse"];

function sameValue(a, b) {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function declaredIndexes(model) {
    return model.schema.indexes().map(([key, options = {}]) => ({
        name: options.name,
        key,
        options: Object.fromEntries(OPTION_KEYS.filter((k) => options[k] !== undefined).map((k) => [k, options[k]])),
    }));
}

/** Status of each declared index: OK, MISSING, or DIFFERENT (same name, other definition). */
function compareIndexes(declared, existing) {
    return declared.map((index) => {
        const found = existing.find((row) => row.name === index.name);
        if (!found) return { ...index, status: "MISSING" };
        const problems = [];
        if (!sameValue(found.key, index.key)) problems.push(`key ${JSON.stringify(found.key)}`);
        for (const option of OPTION_KEYS) {
            if (!sameValue(found[option], index.options[option])) {
                problems.push(`${option} ${JSON.stringify(found[option] ?? null)}`);
            }
        }
        return { ...index, status: problems.length ? "DIFFERENT" : "OK", problems };
    });
}

async function existingIndexes(model) {
    try {
        return await model.collection.listIndexes().toArray();
    } catch (error) {
        if (error?.codeName === "NamespaceNotFound" || error?.code === 26) return [];
        throw error;
    }
}

/**
 * Startup guard for V2 services: refuse to run unless every V2 index exists as declared.
 * The fact writer depends on the unique indexes to turn concurrent or repeated writes into
 * harmless collisions; without them, duplicates would be written silently.
 */
async function assertIndexesReady(models) {
    const problems = [];
    for (const model of Object.values(models)) {
        const rows = compareIndexes(declaredIndexes(model), await existingIndexes(model));
        for (const row of rows.filter((r) => r.status !== "OK")) {
            problems.push(`${model.collection.collectionName}.${row.name} is ${row.status}`);
        }
    }
    if (problems.length) {
        throw new Error(`AMS V2 indexes are not ready (run: node scripts/ams-v2-migrate.js --apply):\n- ${problems.join("\n- ")}`);
    }
}

module.exports = { declaredIndexes, compareIndexes, existingIndexes, assertIndexesReady };
