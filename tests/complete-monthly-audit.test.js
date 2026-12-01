'use strict';

const {
  createCompleteMonthlyAuditHandler,
  deriveCollectionMonthFromAuditMonth,
  isWithinFirstToSeventhUtc
} = require('../lib/completeMonthlyAudit');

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
      auditMonth: '2026-12',
      incomeConfirmed: true,
      allocationVarianceRecognized: false
    },
    ...overrides
  };
}

describe('audit date and window helpers', () => {
  it('derives collectionMonth as auditMonth minus one month, wrapping January to prior December', () => {
    expect(deriveCollectionMonthFromAuditMonth('2026-12')).toBe('2026-11');
    expect(deriveCollectionMonthFromAuditMonth('2027-01')).toBe('2026-12');
    expect(deriveCollectionMonthFromAuditMonth('invalid')).toBeNull();
  });

  it('checks whether UTC date is on the 1st through 7th of the month', () => {
    expect(isWithinFirstToSeventhUtc(new Date('2026-12-01T00:05:00.000Z'))).toBe(true);
    expect(isWithinFirstToSeventhUtc(new Date('2026-12-07T23:59:00.000Z'))).toBe(true);
    expect(isWithinFirstToSeventhUtc(new Date('2026-12-08T00:00:00.000Z'))).toBe(false);
  });
});

describe('createCompleteMonthlyAuditHandler', () => {
  const insideAuditWindowNow = () => new Date('2026-12-03T12:00:00.000Z');
  const outsideAuditWindowNow = () => new Date('2026-12-10T12:00:00.000Z');

  it('returns 400 when outside the 1st through 7th UTC audit window', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createCompleteMonthlyAuditHandler(pool, outsideAuditWindowNow);
    const req = createMockRequest();
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('1st through 7th of the month in UTC'),
        auditMonth: '2026-12',
        collectionMonth: '2026-11',
        auditWindowDayUtc: 10
      })
    );
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('returns 400 when incomeConfirmed is false or missing', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createCompleteMonthlyAuditHandler(pool, insideAuditWindowNow);
    const req = createMockRequest({
      body: {
        auditMonth: '2026-12',
        incomeConfirmed: false
      }
    });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error:
        'Please confirm that income records for collection month 2026-11 are accurate before completing the audit.',
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      incomeConfirmed: false
    });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('returns 400 with uncategorizedExpenseCount and uncategorizedExpenses when expenses lack buckets', async () => {
    const pool = createMockPool(() => ({
      rowCount: 2,
      rows: [
        {
          id: 501,
          occurred_at_utc: '2026-11-12 18:30:00+00',
          merchant_name: 'Corner Market',
          description: 'Groceries and household supplies',
          amount_cents: '8450',
          collection_month: '2026-11'
        },
        {
          id: 502,
          occurred_at_utc: '2026-11-19 09:15:00+00',
          merchant_name: 'City Utility',
          description: 'Water bill',
          amount_cents: 6200,
          collection_month: '2026-11'
        }
      ]
    }));
    const handler = createCompleteMonthlyAuditHandler(pool, insideAuditWindowNow);
    const req = createMockRequest();
    const res = createMockResponse();

    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [, params] = pool.query.mock.calls[0];
    expect(params).toEqual([101, '2026-11']);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error:
        'Audit cannot be completed until all 2 uncategorized expense item(s) in 2026-11 are assigned to a bucket. Incomplete tasks risk payout forfeiture.',
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      incomeConfirmed: true,
      uncategorizedExpenseCount: 2,
      uncategorizedExpenses: [
        {
          id: 501,
          occurredAtUtc: '2026-11-12T18:30:00.000Z',
          merchantName: 'Corner Market',
          description: 'Groceries and household supplies',
          amountCents: 8450,
          collectionMonth: '2026-11'
        },
        {
          id: 502,
          occurredAtUtc: '2026-11-19T09:15:00.000Z',
          merchantName: 'City Utility',
          description: 'Water bill',
          amountCents: 6200,
          collectionMonth: '2026-11'
        }
      ]
    });
  });

  it('returns 200 when income is confirmed and zero uncategorized expenses remain in collectionMonth', async () => {
    const pool = createMockPool(() => ({
      rowCount: 0,
      rows: []
    }));
    const handler = createCompleteMonthlyAuditHandler(pool, insideAuditWindowNow);
    const req = createMockRequest({
      body: {
        auditMonth: '2026-12',
        incomeConfirmed: true,
        allocationVarianceRecognized: true
      }
    });
    const res = createMockResponse();

    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: 101,
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      incomeConfirmed: true,
      uncategorizedExpenseCount: 0,
      uncategorizedExpenses: [],
      allocationVarianceRecognized: true,
      eligibleFor90PointAdjustmentReview: true,
      auditWindowDayUtc: 3
    });
  });

  it('blocks completion while uncategorizedExpenseCount > 0 even if incomeConfirmed is true', async () => {
    const pool = createMockPool(() => ({
      rowCount: 1,
      rows: [
        {
          id: 900,
          occurred_at_utc: '2026-11-05 10:00:00+00',
          merchant_name: 'Unlabeled Shop',
          description: 'Misc',
          amount_cents: 1200,
          collection_month: '2026-11'
        }
      ]
    }));
    const handler = createCompleteMonthlyAuditHandler(pool, insideAuditWindowNow);
    const req = createMockRequest({
      body: {
        auditMonth: '2026-12',
        incomeConfirmed: true,
        allocationVarianceRecognized: true
      }
    });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.uncategorizedExpenseCount).toBe(1);
    expect(res.body.uncategorizedExpenses).toHaveLength(1);
    expect(res.body.error).toMatch(/assigned to a bucket/i);
  });

  it('flags 90-point adjustment review when allocationVarianceRecognized is true on success', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createCompleteMonthlyAuditHandler(pool, insideAuditWindowNow);
    const withFlag = createMockResponse();
    await handler(
      createMockRequest({
        body: {
          auditMonth: '2026-12',
          incomeConfirmed: true,
          allocationVarianceRecognized: true
        }
      }),
      withFlag
    );
    expect(withFlag.statusCode).toBe(200);
    expect(withFlag.body.eligibleFor90PointAdjustmentReview).toBe(true);
    expect(withFlag.body.allocationVarianceRecognized).toBe(true);

    const withoutFlag = createMockResponse();
    await handler(
      createMockRequest({
        body: {
          auditMonth: '2026-12',
          incomeConfirmed: true,
          allocationVarianceRecognized: false
        }
      }),
      withoutFlag
    );
    expect(withoutFlag.statusCode).toBe(200);
    expect(withoutFlag.body.eligibleFor90PointAdjustmentReview).toBe(false);
    expect(withoutFlag.body.allocationVarianceRecognized).toBe(false);
    expect(withoutFlag.body.uncategorizedExpenseCount).toBe(0);
  });
});
