const mongoose = require("mongoose");

// Phase 0: server-side time limit for read queries made by the API server.
//
// The API's MongoDB connection already gives up on a query after socketTimeoutMS (120s), but MongoDB
// keeps running the abandoned query until it finishes, so one slow grid request can hold CPU and
// cache for minutes while the user has long since seen an error. maxTimeMS makes the server stop the
// query itself. The default stays just under the socket timeout, so no query that succeeds today
// fails; lower it (e.g. 60000) once the proxy/gateway timeout is known.
//
// API_MONGO_MAX_TIME_MS: milliseconds; 0 turns the limit off. A query that sets its own maxTimeMS
// keeps it. Only the API server registers this plugin; workers are not affected.
const DEFAULT_MAX_TIME_MS = 110000;

const resolveMaxTimeMS = (value = process.env.API_MONGO_MAX_TIME_MS) => {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_MAX_TIME_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_MAX_TIME_MS;
};

const READ_QUERY_HOOKS = ["find", "findOne", "countDocuments", "distinct"];

const queryTimeLimitPlugin = (maxTimeMS) => (schema) => {
  schema.pre("aggregate", function setAggregateMaxTime() {
    if (this.options?.maxTimeMS == null) this.option({ maxTimeMS });
  });
  schema.pre(READ_QUERY_HOOKS, function setQueryMaxTime() {
    if (this.getOptions()?.maxTimeMS == null) this.maxTimeMS(maxTimeMS);
  });
};

let registered = false;

// Must run before any model is compiled (global plugins are applied at model compile time).
const registerApiQueryTimeLimit = (mongooseInstance = mongoose) => {
  const maxTimeMS = resolveMaxTimeMS();
  if (registered || maxTimeMS === 0) return maxTimeMS;
  mongooseInstance.plugin(queryTimeLimitPlugin(maxTimeMS));
  registered = true;
  return maxTimeMS;
};

module.exports = { registerApiQueryTimeLimit, queryTimeLimitPlugin, resolveMaxTimeMS, DEFAULT_MAX_TIME_MS };
