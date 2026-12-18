'use strict';

/**
 * Persist and resume page/nextToken checkpoints in `cronjobhistories.details.listingCheckpoint`
 * so long-running listing syncs (Targeting Listing, Keyword Listing) pick up from the last
 * saved page after a server restart instead of restarting from Page 1.
 */

function isTokenRejectedError(err) {
  const status = err?.response?.status ?? err?.status ?? err?.statusCode;
  if (status === 400) return true;
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('status code 400') || msg.includes('nexttoken') || msg.includes('invalid token') || msg.includes('expired');
}

function createListingCheckpointStore({ cronJobHistorySchema, historyId, logger = null }) {
  let state = {
    stage: null,
    completedStages: [],
    page: 1,
    nextToken: null,
  };

  async function load() {
    if (!historyId) return state;
    try {
      const doc = await cronJobHistorySchema
        .findById(historyId)
        .select('details.listingCheckpoint')
        .lean();
      const cp = doc?.details?.listingCheckpoint;
      if (cp && typeof cp === 'object') {
        state = {
          stage: cp.stage || null,
          completedStages: Array.isArray(cp.completedStages) ? [...cp.completedStages] : [],
          page: Number.isFinite(Number(cp.page)) && Number(cp.page) >= 1 ? Number(cp.page) : 1,
          nextToken: cp.nextToken ?? null,
        };
      }
    } catch (err) {
      logger?.({ message: `[listingCheckpoint] load failed (${historyId}): ${err.message}`, log_type: 'warn' });
    }
    return state;
  }

  function isStageCompleted(stage) {
    return state.completedStages.includes(stage);
  }

  function getStageResume(stage) {
    if (state.stage === stage && state.nextToken !== null && state.nextToken !== undefined && state.nextToken !== '') {
      return {
        page: state.page || 1,
        nextToken: state.nextToken,
        resumed: true,
      };
    }
    return { page: 1, nextToken: null, resumed: false };
  }

  async function savePage(stage, page, nextToken) {
    state.stage = stage;
    state.page = page;
    state.nextToken = nextToken ?? null;
    if (!historyId) return;
    try {
      await cronJobHistorySchema.findByIdAndUpdate(historyId, {
        $set: {
          'details.listingCheckpoint': {
            stage: state.stage,
            completedStages: state.completedStages,
            page: state.page,
            nextToken: state.nextToken,
            updatedAt: new Date().toISOString(),
          },
        },
      });
    } catch (err) {
      logger?.({ message: `[listingCheckpoint] savePage failed (${historyId}, ${stage} p${page}): ${err.message}`, log_type: 'warn' });
    }
  }

  async function completeStage(stage) {
    if (!state.completedStages.includes(stage)) {
      state.completedStages.push(stage);
    }
    if (state.stage === stage) {
      state.stage = null;
      state.page = 1;
      state.nextToken = null;
    }
    if (!historyId) return;
    try {
      await cronJobHistorySchema.findByIdAndUpdate(historyId, {
        $set: {
          'details.listingCheckpoint': {
            stage: state.stage,
            completedStages: state.completedStages,
            page: state.page,
            nextToken: state.nextToken,
            updatedAt: new Date().toISOString(),
          },
        },
      });
    } catch (err) {
      logger?.({ message: `[listingCheckpoint] completeStage failed (${historyId}, ${stage}): ${err.message}`, log_type: 'warn' });
    }
  }

  async function clear() {
    state = { stage: null, completedStages: [], page: 1, nextToken: null };
    if (!historyId) return;
    try {
      await cronJobHistorySchema.findByIdAndUpdate(historyId, {
        $unset: { 'details.listingCheckpoint': '' },
      });
    } catch (err) {
      logger?.({ message: `[listingCheckpoint] clear failed (${historyId}): ${err.message}`, log_type: 'warn' });
    }
  }

  return {
    load,
    isStageCompleted,
    getStageResume,
    savePage,
    completeStage,
    clear,
    getState: () => ({ ...state, completedStages: [...state.completedStages] }),
  };
}

/**
 * Execute a nextToken-paginated stage with checkpoint resume and automatic Page-1 fallback
 * if Amazon rejects a resumed nextToken (e.g. HTTP 400 after expiration).
 */
async function runNextTokenStage({ checkpoint, stage, fetchPage, onPage, logger = null }) {
  if (checkpoint?.isStageCompleted(stage)) return;

  const resume = checkpoint ? checkpoint.getStageResume(stage) : { page: 1, nextToken: null, resumed: false };
  let nextToken = resume.nextToken;
  let page = resume.page || 1;
  let resumedPending = resume.resumed;

  while (true) {
    let result;
    try {
      result = await fetchPage(nextToken);
    } catch (err) {
      if (resumedPending && isTokenRejectedError(err)) {
        logger?.({
          message: `[listingCheckpoint] Resumed nextToken rejected for stage ${stage} (${err.message}); falling back to page 1.`,
          log_type: 'warn',
        });
        nextToken = null;
        page = 1;
        resumedPending = false;
        await checkpoint?.savePage(stage, 1, null);
        continue;
      }
      throw err;
    }
    resumedPending = false;

    const next = result?.nextToken || null;
    await onPage(result, page);
    page += 1;
    nextToken = next;

    if (!nextToken) break;
    await checkpoint?.savePage(stage, page, nextToken);
  }

  await checkpoint?.completeStage(stage);
}

/**
 * Execute an integer-offset paginated stage (e.g. SB Keywords, SD Targets) with checkpoint resume.
 */
async function runOffsetStage({ checkpoint, stage, fetchPage, onPage }) {
  if (checkpoint?.isStageCompleted(stage)) return;

  const resume = checkpoint ? checkpoint.getStageResume(stage) : { nextToken: null };
  let pageIndex = resume.resumed && Number.isFinite(Number(resume.nextToken)) ? Number(resume.nextToken) : 0;

  while (true) {
    const result = await fetchPage(pageIndex);
    const keepGoing = await onPage(result);
    if (!keepGoing) break;
    pageIndex = Number.isFinite(Number(result?.pageIndex)) ? Number(result.pageIndex) : pageIndex + 1;
    await checkpoint?.savePage(stage, pageIndex + 1, pageIndex);
  }

  await checkpoint?.completeStage(stage);
}

module.exports = {
  createListingCheckpointStore,
  isTokenRejectedError,
  runNextTokenStage,
  runOffsetStage,
};
