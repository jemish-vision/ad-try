"use strict";

/**
 * Database connection for AMS V2 scripts and the V2 worker.
 * Automatic collection and index creation are off: only scripts/ams-v2-migrate.js --apply creates
 * V2 collections and indexes. IPv4 is preferred, as in shared/connection.js, so a local MongoDB on
 * 127.0.0.1 connects without delay.
 */

const dns = require("node:dns");
const mongoose = require("mongoose");

if (dns.setDefaultResultOrder) dns.setDefaultResultOrder("ipv4first");
mongoose.set("autoCreate", false);
mongoose.set("autoIndex", false);
mongoose.set("strictQuery", false);

async function connect({ poolSize = 10 } = {}) {
    const uri = process.env.MONGO_URI || process.env.DB_URL;
    if (!uri) throw new Error("MONGO_URI (or DB_URL) is not set");
    await mongoose.connect(uri, {
        autoIndex: false,
        autoCreate: false,
        maxPoolSize: poolSize,
        serverSelectionTimeoutMS: 30000,
        socketTimeoutMS: 120000,
    });
    return mongoose.connection;
}

async function disconnect() {
    await mongoose.connection.close().catch(() => {});
}

module.exports = { connect, disconnect, mongoose };
