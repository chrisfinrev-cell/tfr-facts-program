'use strict';

const {
  createBatchAssignExpenseBucketsHandler,
  normalizeBucketCode,
  normalizeTransactionIds
} = require('../lib/batchAssignExpenseBuckets');

function createMockPool(queryHandler) {
  return {
    query: jest.fn(async (sql, params) => queryHandler(sql, params))
  };
}

function createMockResponse() {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

function createMockRequest(overrides = {}) {
  return {
    user: { id: 101 },
    body: {
      collectionMonth: '2026-11',
      bucketCode: 'LIFESTYLE',
      transactionIds: [701, 702, 703, 704, 705]
    },
    ...overrides
  };
}

describe('batch bucket helper normalizers', () => {
  it('normalizes valid FACTS bucket codes and rejects unknown values', () => {
    expect(normalizeBucketCode('  lifestyle ')).toBe('LIFESTYLE');
    expect(normalizeBucketCode('Velocity')).toBe('VELOCITY');
    expect(normalizeBucketCode('SAVINGS')).toBeNull();
    expect(normalizeBucketCode(undefined)).toBeNull();
  });

  it('deduplicates and filters positive integer transaction IDs', () => {
    expect(normalizeTransactionIds([701, '702', 701, -5, 0, 'abc', 703])).toEqual([
      701,
      702,
      703
    ]);
    expect(normalizeTransactionIds('not-an-array')).toEqual([]);
  });
});

describe('createBatchAssignExpenseBucketsHandler', () => {
  it('returns 401 when userId is missing or invalid without querying PostgreSQL', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createBatchAssignExpenseBucketsHandler(pool);
    const req = createMockRequest({ user: undefined, body: {} });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Authenticated user is required.' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('returns 400 when bucketCode is invalid or transactionIds is empty', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createBatchAssignExpenseBucketsHandler(pool);

    const badBucketRes = createMockResponse();
    await handler(
      createMockRequest({
        body: {
          collectionMonth: '2026-11',
          bucketCode: 'INVALID_BUCKET',
          transactionIds: [701, 702]
        }
      }),
      badBucketRes
    );
    expect(badBucketRes.statusCode).toBe(400);
    expect(badBucketRes.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('Valid bucketCode is required')
      })
    );

    const emptyIdsRes = createMockResponse();
    await handler(
      createMockRequest({
        body: {
          collectionMonth: '2026-11',
          bucketCode: 'LIFESTYLE',
          transactionIds: []
        }
      }),
      emptyIdsRes
    );
    expect(emptyIdsRes.statusCode).toBe(400);
    expect(emptyIdsRes.body).toEqual({
      error: 'Select at least one valid expense transaction ID to assign to a bucket.'
    });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('batch-updates 5 checked Lifestyle items and reports remainingUncategorizedExpenseCount > 0', async () => {
    let callIndex = 0;
    const pool = createMockPool(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          rowCount: 5,
          rows: [
            { id: 701, collection_month: '2026-11', bucket_code: 'LIFESTYLE', amount_cents: 1500 },
            { id: 702, collection_month: '2026-11', bucket_code: 'LIFESTYLE', amount_cents: 2200 },
            { id: 703, collection_month: '2026-11', bucket_code: 'LIFESTYLE', amount_cents: 1850 },
            { id: 704, collection_month: '2026-11', bucket_code: 'LIFESTYLE', amount_cents: 4100 },
            { id: 705, collection_month: '2026-11', bucket_code: 'LIFESTYLE', amount_cents: 950 }
          ]
        };
      }
      return {
        rowCount: 1,
        rows: [{ remaining_count: 2 }]
      };
    });
    const handler = createBatchAssignExpenseBucketsHandler(pool);
    const req = createMockRequest({
      body: {
        collectionMonth: '2026-11',
        bucketCode: 'lifestyle',
        transactionIds: [701, 702, 703, 704, 705]
      }
    });
    const res = createMockResponse();

    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(2);
    const [, updateParams] = pool.query.mock.calls[0];
    expect(updateParams).toEqual([101, '2026-11', 'LIFESTYLE', [701, 702, 703, 704, 705]]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: 101,
      collectionMonth: '2026-11',
      bucketCode: 'LIFESTYLE',
      updatedCount: 5,
      updatedTransactions: [
        { id: 701, collectionMonth: '2026-11', bucketCode: 'LIFESTYLE', amountCents: 1500 },
        { id: 702, collectionMonth: '2026-11', bucketCode: 'LIFESTYLE', amountCents: 2200 },
        { id: 703, collectionMonth: '2026-11', bucketCode: 'LIFESTYLE', amountCents: 1850 },
        { id: 704, collectionMonth: '2026-11', bucketCode: 'LIFESTYLE', amountCents: 4100 },
        { id: 705, collectionMonth: '2026-11', bucketCode: 'LIFESTYLE', amountCents: 950 }
      ],
      remainingUncategorizedExpenseCount: 2,
      canCompleteExpensesTask: false
    });
  });

  it('sets canCompleteExpensesTask to true when remainingUncategorizedExpenseCount reaches 0', async () => {
    let callIndex = 0;
    const pool = createMockPool(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          rowCount: 2,
          rows: [
            { id: 706, collection_month: '2026-11', bucket_code: 'NECESSITIES', amount_cents: 8400 },
            { id: 707, collection_month: '2026-11', bucket_code: 'NECESSITIES', amount_cents: 6200 }
          ]
        };
      }
      return {
        rowCount: 1,
        rows: [{ remaining_count: 0 }]
      };
    });
    const handler = createBatchAssignExpenseBucketsHandler(pool);
    const req = createMockRequest({
      body: {
        collectionMonth: '2026-11',
        bucketCode: 'NECESSITIES',
        transactionIds: [706, 707]
      }
    });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        updatedCount: 2,
        remainingUncategorizedExpenseCount: 0,
        canCompleteExpensesTask: true
      })
    );
  });
});
