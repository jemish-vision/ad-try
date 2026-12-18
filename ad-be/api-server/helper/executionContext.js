const { AsyncLocalStorage } = require("node:async_hooks");

const backgroundWorkerStorage = new AsyncLocalStorage();

/**
 * Runs an async operation inside a background-worker execution context so
 * downstream helpers (such as rate-limit backoff in amazonAxios) treat it as
 * a background job even when initiated from the API process.
 */
function runWithBackgroundWorkerContext(fn) {
  return backgroundWorkerStorage.run(true, fn);
}

/**
 * Returns true when running inside an active `runWithBackgroundWorkerContext` call.
 */
function isBackgroundWorkerContextActive() {
  return backgroundWorkerStorage.getStore() === true;
}

module.exports = {
  runWithBackgroundWorkerContext,
  isBackgroundWorkerContextActive,
};
