'use strict';

const {
  createReconcileHiatusBacklogHandler
} = require('../lib/reconcileHiatusBacklog');

function createMockPool(queryHandler) {
  const client = {
    query: jest.fn(async (sql, params) => queryHandler(sql, params)),
    release: jest.fn()
  };
  const pool = {
    connect: jest.fn(async () => client)
  };
  return { pool, client };
}

function createMockResponse() {
  const res = {
    statusCode: 200,
    body: undefined,
    status: jest.fn(function status(code) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn(function json(payload) {
      this.body = payload;
      return this;
    })
  };
  return res;
}

function createMockRequest(overrides = {}) {
  return {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    body: { targetAuditMonth: '2026-12' },
    ...overrides
  };
}

describe('createReconcileHiatusBacklogHandler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('marks hiatus reconciled on time before the 1st-of-next-month deadline and releases deferred commissions', async () => {
    // Reconciling on Dec 31, 2026 before the Jan 1, 2027 00:00:00.000Z cutoff
    jest.setSystemTime(new Date('2026-12-31T18:30:00.000Z'));

    const { pool, client } = createMockPool((sql) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('SELECT id, status, reconciliation_deadline_utc')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'hiatus-uuid-1',
              status: 'ACTIVE',
              reconciliation_deadline_utc: '2027-01-01T00:00:00.000Z',
              backlog_reconciled_at_utc: null
            }
          ]
        };
      }
      if (sql.includes('UPDATE user_hiatus_periods')) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('UPDATE commission_allocations')) {
        return {
          rowCount: 2,
          rows: [
            { id: 'comm-1', amount_cents: 1600 },
            { id: 'comm-2', amount_cents: 800 }
          ]
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const handler = createReconcileHiatusBacklogHandler(pool);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: '11111111-1111-4111-8111-111111111111',
      targetAuditMonth: '2026-12',
      reconciledAtUtc: '2026-12-31T18:30:00.000Z',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
      releasedCommissionCount: 2,
      releasedCommissionDollars: 24
    });
    expect(client.query).toHaveBeenCalledWith('BEGIN');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.query).not.toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rejects reconciliation with 409 when at or past the 1st-of-next-month deadline', async () => {
    // Exact 1st-of-next-month deadline: 2027-01-01T00:00:00.000Z
    jest.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('SELECT id, status, reconciliation_deadline_utc')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'hiatus-uuid-1',
              status: 'ACTIVE',
              reconciliation_deadline_utc: '2027-01-01T00:00:00.000Z',
              backlog_reconciled_at_utc: null
            }
          ]
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const handler = createReconcileHiatusBacklogHandler(pool);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining(
          'cannot be reconciled after the 1st-of-next-month deadline'
        ),
        status: 'ACTIVE',
        reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z'
      })
    );
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE commission_allocations')
    );
  });

  it('rejects reconciliation with 409 when hiatus status is already DEFAULTED', async () => {
    jest.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));

    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('SELECT id, status, reconciliation_deadline_utc')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'hiatus-uuid-1',
              status: 'DEFAULTED',
              reconciliation_deadline_utc: '2027-01-01T00:00:00.000Z',
              backlog_reconciled_at_utc: null
            }
          ]
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const handler = createReconcileHiatusBacklogHandler(pool);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(409);
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('returns 200 idempotently without re-releasing commissions when already reconciled on time', async () => {
    jest.setSystemTime(new Date('2026-12-31T20:00:00.000Z'));

    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('SELECT id, status, reconciliation_deadline_utc')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'hiatus-uuid-1',
              status: 'RECONCILED_ON_TIME',
              reconciliation_deadline_utc: '2027-01-01T00:00:00.000Z',
              backlog_reconciled_at_utc: '2026-12-28T15:10:00.000Z'
            }
          ]
        };
      }
      if (sql.includes('SELECT') && sql.includes('FROM commission_allocations')) {
        return {
          rowCount: 1,
          rows: [{ cnt: 2, total_cents: '2400' }]
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const handler = createReconcileHiatusBacklogHandler(pool);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      alreadyReconciled: true,
      userId: '11111111-1111-4111-8111-111111111111',
      targetAuditMonth: '2026-12',
      reconciledAtUtc: '2026-12-28T15:10:00.000Z',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
      releasedCommissionCount: 2,
      releasedCommissionDollars: 24
    });
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE user_hiatus_periods')
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });

  it('returns 401 when userId is missing', async () => {
    const { pool } = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createReconcileHiatusBacklogHandler(pool);
    const req = createMockRequest({ user: undefined, body: {} });
    const res = createMockResponse();
    await handler(req, res);
    expect(res.statusCode).toBe(401);
  });
});
