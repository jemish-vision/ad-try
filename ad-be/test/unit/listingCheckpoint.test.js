'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createListingCheckpointStore,
  isTokenRejectedError,
  runNextTokenStage,
  runOffsetStage,
} = require('../../api-server/helper/listingCheckpoint.helper');

function makeMemoryCronHistory(initialDoc = null) {
  let doc = initialDoc ? structuredClone(initialDoc) : { _id: 'hist-1', details: {} };
  return {
    getDoc: () => doc,
    findById() {
      return {
        select() {
          return {
            async lean() {
              return doc;
            },
          };
        },
      };
    },
    async findByIdAndUpdate(_id, update) {
      if (update?.$set) {
        for (const [key, val] of Object.entries(update.$set)) {
          if (key === 'details.listingCheckpoint') {
            doc.details = doc.details || {};
            doc.details.listingCheckpoint = structuredClone(val);
          }
        }
      }
      if (update?.$unset && Object.prototype.hasOwnProperty.call(update.$unset, 'details.listingCheckpoint')) {
        if (doc.details) delete doc.details.listingCheckpoint;
      }
      return doc;
    },
  };
}

describe('listingCheckpoint helper', () => {
  it('saves checkpoints per page, skips completed stages, and resumes from saved nextToken', async () => {
    const model = makeMemoryCronHistory();
    const store1 = createListingCheckpointStore({ cronJobHistorySchema: model, historyId: 'hist-1' });
    await store1.load();

    // Stage 1 completes
    await runNextTokenStage({
      checkpoint: store1,
      stage: 'SP_KEYWORDS',
      fetchPage: async () => ({ items: [1], nextToken: null }),
      onPage: async () => {},
    });

    // Stage 2 saves page 1 -> token "tok-2", then simulates crash before page 2
    let crashOnSecond = true;
    await assert.rejects(async () => {
      await runNextTokenStage({
        checkpoint: store1,
        stage: 'SP_TARGETS',
        fetchPage: async (token) => {
          if (!token) return { items: ['a'], nextToken: 'tok-2' };
          if (crashOnSecond) throw new Error('Simulated restart');
          return { items: ['b'], nextToken: null };
        },
        onPage: async () => {},
      });
    }, /Simulated restart/);

    const saved = model.getDoc().details.listingCheckpoint;
    assert.deepEqual(saved.completedStages, ['SP_KEYWORDS']);
    assert.equal(saved.stage, 'SP_TARGETS');
    assert.equal(saved.page, 2);
    assert.equal(saved.nextToken, 'tok-2');

    // New process loads checkpoint -> skips SP_KEYWORDS and resumes SP_TARGETS at tok-2, page 2
    crashOnSecond = false;
    const store2 = createListingCheckpointStore({ cronJobHistorySchema: model, historyId: 'hist-1' });
    await store2.load();

    let spKeywordsCalls = 0;
    await runNextTokenStage({
      checkpoint: store2,
      stage: 'SP_KEYWORDS',
      fetchPage: async () => { spKeywordsCalls++; return { items: [], nextToken: null }; },
      onPage: async () => {},
    });
    assert.equal(spKeywordsCalls, 0);

    const seenPages = [];
    const seenTokens = [];
    await runNextTokenStage({
      checkpoint: store2,
      stage: 'SP_TARGETS',
      fetchPage: async (token) => {
        seenTokens.push(token);
        if (token === 'tok-2') return { items: ['b'], nextToken: null };
        return { items: ['a'], nextToken: 'tok-2' };
      },
      onPage: async (_res, page) => seenPages.push(page),
    });

    assert.deepEqual(seenTokens, ['tok-2']);
    assert.deepEqual(seenPages, [2]);
    assert.equal(store2.isStageCompleted('SP_TARGETS'), true);

    await store2.clear();
    assert.equal(model.getDoc().details.listingCheckpoint, undefined);
  });

  it('falls back to page 1 when Amazon rejects an expired resumed nextToken with 400', async () => {
    const model = makeMemoryCronHistory({
      _id: 'hist-1',
      details: {
        listingCheckpoint: {
          stage: 'SP_TARGETS',
          completedStages: [],
          page: 500,
          nextToken: 'expired-tok',
        },
      },
    });

    const store = createListingCheckpointStore({ cronJobHistorySchema: model, historyId: 'hist-1' });
    await store.load();

    const calls = [];
    const pages = [];
    await runNextTokenStage({
      checkpoint: store,
      stage: 'SP_TARGETS',
      fetchPage: async (token) => {
        calls.push(token);
        if (token === 'expired-tok') {
          const err = new Error('Request failed with status code 400');
          err.response = { status: 400 };
          throw err;
        }
        if (!token) return { items: ['p1'], nextToken: 'tok-2' };
        return { items: ['p2'], nextToken: null };
      },
      onPage: async (_res, page) => pages.push(page),
    });

    assert.equal(isTokenRejectedError({ response: { status: 400 } }), true);
    assert.deepEqual(calls, ['expired-tok', null, 'tok-2']);
    assert.deepEqual(pages, [1, 2]);
  });

  it('resumes offset-paginated stages from the saved pageIndex', async () => {
    const model = makeMemoryCronHistory({
      _id: 'hist-1',
      details: {
        listingCheckpoint: {
          stage: 'SD_TARGETS',
          completedStages: [],
          page: 4,
          nextToken: 3,
        },
      },
    });
    const store = createListingCheckpointStore({ cronJobHistorySchema: model, historyId: 'hist-1' });
    await store.load();

    const requestedOffsets = [];
    await runOffsetStage({
      checkpoint: store,
      stage: 'SD_TARGETS',
      fetchPage: async (idx) => {
        requestedOffsets.push(idx);
        return idx === 3 ? { rows: ['ok'], pageIndex: 4 } : { rows: [] };
      },
      onPage: async ({ rows }) => rows.length > 0,
    });

    assert.deepEqual(requestedOffsets, [3, 4]);
    assert.equal(store.isStageCompleted('SD_TARGETS'), true);
  });
});
