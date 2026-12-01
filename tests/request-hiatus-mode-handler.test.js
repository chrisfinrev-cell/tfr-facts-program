'use strict';

const {
  createRequestHiatusModeHandler,
  isWithinHiatusRequestWindow
} = require('../lib/createRequestHiatusModeHandler');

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
  res.status = jest.fn(res.status.bind(res));
  res.json = jest.fn(res.json.bind(res));
  return res;
}

function createMockRequest(overrides = {}) {
  return {
    user: { id: 'user-123' },
    body: { targetAuditMonth: '2026-12' },
    ...overrides
  };
}

describe('createRequestHiatusModeHandler', () => {
  let repo;

  beforeEach(() => {
    jest.useFakeTimers();
    repo = {
      getAuditNoticeForMonth: jest.fn().mockResolvedValue({
        targetAuditMonth: '2026-12',
        auditMonthFirstUtc: '2026-12-01T00:00:00.000Z',
        auditNoticeSentAtUtc: '2026-12-01T06:00:00.000Z'
      }),
      getExistingHiatusForMonth: jest.fn().mockResolvedValue(null),
      createHiatusPeriod: jest.fn().mockImplementation(async (params) => ({
        id: 'hiatus-new',
        status: 'ACTIVE',
        hiatusStartUtc: params.hiatusStartUtc,
        hiatusEndUtc: params.hiatusEndUtc,
        reconciliationDeadlineUtc: params.reconciliationDeadlineUtc
      }))
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows requesting a 30-day hiatus before the 1st of the audit month (UTC) and sets 1st-of-next-month deadline', async () => {
    const requestTime = new Date('2026-11-25T12:00:00.000Z');
    jest.setSystemTime(requestTime);

    const handler = createRequestHiatusModeHandler(repo);
    const req = createMockRequest({ body: { targetAuditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(201);
    expect(repo.createHiatusPeriod).toHaveBeenCalledTimes(1);
    expect(repo.createHiatusPeriod).toHaveBeenCalledWith({
      userId: 'user-123',
      targetAuditMonth: '2026-12',
      auditNoticeSentAtUtc: '2026-12-01T06:00:00.000Z',
      requestedAtUtc: '2026-11-25T12:00:00.000Z',
      hiatusStartUtc: '2026-11-25T12:00:00.000Z',
      hiatusEndUtc: '2026-12-25T12:00:00.000Z',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z'
    });
  });

  it('allows requesting hiatus within 24 hours after the audit notice is sent', async () => {
    // Audit notice sent at 2026-12-01T06:00:00.000Z → request 18 hours later
    const requestTime = new Date('2026-12-02T00:00:00.000Z');
    jest.setSystemTime(requestTime);

    const handler = createRequestHiatusModeHandler(repo);
    const req = createMockRequest({ body: { targetAuditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(201);
    expect(repo.createHiatusPeriod).toHaveBeenCalledTimes(1);
    expect(repo.createHiatusPeriod).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        targetAuditMonth: '2026-12',
        requestedAtUtc: '2026-12-02T00:00:00.000Z',
        hiatusEndUtc: '2027-01-01T00:00:00.000Z',
        reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z'
      })
    );
  });

  it('allows requesting hiatus right at the exact 24-hour boundary after audit notice', async () => {
    // Notice sent at 2026-12-01T06:00:00.000Z → exact +24h is 2026-12-02T06:00:00.000Z
    const exactCutoff = new Date('2026-12-02T06:00:00.000Z');
    jest.setSystemTime(exactCutoff);

    const handler = createRequestHiatusModeHandler(repo);
    const req = createMockRequest({ body: { targetAuditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(201);
    expect(repo.createHiatusPeriod).toHaveBeenCalledTimes(1);
  });

  it('rejects requesting hiatus after the 24-hour post-notice grace window closes', async () => {
    // Notice sent at 2026-12-01T06:00:00.000Z → window closed at 2026-12-02T06:00:00.000Z
    const lateRequest = new Date('2026-12-02T06:00:00.001Z');
    jest.setSystemTime(lateRequest);

    const handler = createRequestHiatusModeHandler(repo);
    const req = createMockRequest({ body: { targetAuditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(409);
    expect(repo.createHiatusPeriod).not.toHaveBeenCalled();
    expect(res.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('24-hour grace window'),
        targetAuditMonth: '2026-12'
      })
    );
  });

  it('returns existing hiatus idempotently (200) if already created for the cycle', async () => {
    jest.setSystemTime(new Date('2026-11-20T00:00:00.000Z'));

    const existing = {
      id: 'hiatus-existing',
      status: 'ACTIVE',
      hiatusStartUtc: '2026-11-15T00:00:00.000Z',
      hiatusEndUtc: '2026-12-15T00:00:00.000Z',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z'
    };
    repo.getExistingHiatusForMonth.mockResolvedValueOnce(existing);

    const handler = createRequestHiatusModeHandler(repo);
    const req = createMockRequest({ body: { targetAuditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(repo.createHiatusPeriod).not.toHaveBeenCalled();
    expect(res.body).toEqual({
      ok: true,
      alreadyExists: true,
      hiatus: existing
    });
  });

  it('returns 401 when userId is missing', async () => {
    const handler = createRequestHiatusModeHandler(repo);
    const req = createMockRequest({ user: undefined, body: {} });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(401);
    expect(repo.createHiatusPeriod).not.toHaveBeenCalled();
  });
});

describe('isWithinHiatusRequestWindow', () => {
  it('denies on or after the 1st UTC when no audit notice has been sent', () => {
    const check = isWithinHiatusRequestWindow({
      requestedAt: new Date('2026-12-01T00:01:00.000Z'),
      auditMonthFirstUtc: '2026-12-01T00:00:00.000Z',
      auditNoticeSentAtUtc: null
    });
    expect(check.allowed).toBe(false);
  });
});
