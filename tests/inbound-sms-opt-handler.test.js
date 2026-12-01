'use strict';

const {
  createInboundSmsOptOutHandler,
  parseSmsOptKeyword
} = require('../lib/createInboundSmsOptOutHandler');

function createMockPool(queryHandler) {
  return {
    query: jest.fn(async (sql, params) => queryHandler(sql, params))
  };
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

describe('parseSmsOptKeyword', () => {
  it('classifies opt-out, opt-in, and ignored keywords accurately', () => {
    expect(parseSmsOptKeyword('stop')).toBe('OPT_OUT');
    expect(parseSmsOptKeyword('  STOPALL  ')).toBe('OPT_OUT');
    expect(parseSmsOptKeyword('unsubscribe please')).toBe('OPT_OUT');
    expect(parseSmsOptKeyword('start')).toBe('OPT_IN');
    expect(parseSmsOptKeyword('UNSTOP')).toBe('OPT_IN');
    expect(parseSmsOptKeyword('hello there')).toBe('IGNORED');
    expect(parseSmsOptKeyword(undefined)).toBe('IGNORED');
  });
});

describe('createInboundSmsOptOutHandler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-22T16:21:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('opts out a user on inbound STOP and clears sms_courtesy_opted_in_at_utc', async () => {
    const pool = createMockPool(() => ({ rowCount: 1, rows: [] }));
    const handler = createInboundSmsOptOutHandler(pool);
    const req = {
      body: {
        From: '+1 (760) 555-0199',
        Body: 'STOP'
      }
    };
    const res = createMockResponse();
    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('UPDATE users');
    expect(params).toEqual(['+17605550199', false, null]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      action: 'OPT_OUT',
      phoneE164: '+17605550199',
      updatedUserCount: 1
    });
  });

  it('re-opts in a user on inbound START and sets sms_courtesy_opted_in_at_utc', async () => {
    const pool = createMockPool(() => ({ rowCount: 1, rows: [] }));
    const handler = createInboundSmsOptOutHandler(pool);
    const req = {
      body: {
        from: '+17605550199',
        text: 'start'
      }
    };
    const res = createMockResponse();
    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [, params] = pool.query.mock.calls[0];
    expect(params).toEqual([
      '+17605550199',
      true,
      '2026-11-22T16:21:00.000Z'
    ]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      action: 'OPT_IN',
      phoneE164: '+17605550199',
      updatedUserCount: 1
    });
  });

  it('ignores non-opt keywords without mutating the database', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createInboundSmsOptOutHandler(pool);
    const req = {
      body: {
        From: '+17605550199',
        Body: 'When is the audit deadline?'
      }
    };
    const res = createMockResponse();
    await handler(req, res);

    expect(pool.query).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      action: 'IGNORED',
      phoneE164: '+17605550199',
      updatedUserCount: 0
    });
  });

  it('returns 200 with updatedUserCount 0 when phone number is missing', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createInboundSmsOptOutHandler(pool);
    const req = {
      body: {
        Body: 'STOP'
      }
    };
    const res = createMockResponse();
    await handler(req, res);

    expect(pool.query).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      action: 'IGNORED',
      phoneE164: null,
      updatedUserCount: 0
    });
  });
});
