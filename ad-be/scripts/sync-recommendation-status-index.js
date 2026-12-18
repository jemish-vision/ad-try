const mongoose = require("mongoose");
const recommendationStatus = require("../api-server/models/recommandationStatus.model");

const LEGACY_INDEX = "configId_1_profileId_1_ruleId_1_campaignId_1_adGroupId_1_keywordId_1_targetId_1_placement_1_searchTerm_1_reportDate_1";
const [identityKey, identityOptions] = recommendationStatus.schema.indexes()
    .find(([key, options]) => key.adId === 1 && options.unique);

async function syncRecommendationStatusIndex(collection) {
    const created = await collection.createIndex(identityKey, identityOptions);
    const indexes = await collection.listIndexes().toArray();
    if (!indexes.some(index => index.name === LEGACY_INDEX && index.unique)) {
        return { index: created, droppedLegacy: false };
    }

    try {
        // Keep uniqueness enforced while the replacement builds and validates existing rows.
        await collection.dropIndex(LEGACY_INDEX);
        return { index: created, droppedLegacy: true };
    } catch (error) {
        if (error.code !== 27) throw error;
        return { index: created, droppedLegacy: false };
    }
}

async function main() {
    const connectionUri = process.env.MONGO_URI;
    if (!connectionUri) throw new Error("Set MONGO_URI for the intended MongoDB database.");
    try {
        await mongoose.connect(connectionUri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15000 });
        const collection = recommendationStatus.collection;
        if (process.argv.includes("--apply")) {
            const result = await syncRecommendationStatusIndex(collection);
            console.log(JSON.stringify({ database: mongoose.connection.name, ...result }));
        } else {
            const indexes = await collection.listIndexes().toArray();
            console.log(JSON.stringify({
                database: mongoose.connection.name,
                currentUniqueIndexes: indexes.filter(index => index.unique).map(index => index.name),
                replacementIndex: identityOptions.name,
                legacyIndex: LEGACY_INDEX,
            }));
        }
    } finally {
        await mongoose.disconnect();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.code ? `Index migration error (code ${error.code}): ${error.codeName || error.name}` : error.message);
        process.exitCode = 1;
    });
}

module.exports = { syncRecommendationStatusIndex };
