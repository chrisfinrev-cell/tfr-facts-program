'use strict';

const {
  createSaveCheckoutTermsHandler,
  normalizeE164Phone
} = require('../lib/createSaveCheckoutTermsHandler');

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

function createMockRequest(overrides = {}) {
  return {
    user: { id: 101 },
    body: {
      termsAccepted: true,
      smsCourtesyOptIn: false
    },
    ...overrides
  };
}

describe('normalizeE164Phone', () => {
  it('strips formatting characters and returns null on empty or non-string inputs', () => {
    expect(normalizeE164Phone('+1 (760) 555-0199')).toBe('+17605550199');
    expect(normalizeE164Phone('   ')).toBeNull();
    expect(normalizeE164Phone(undefined)).toBeNull();
  });
});

describe('createSaveCheckoutTermsHandler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-22T16:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns 401 when userId is missing or invalid without querying the database', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createSaveCheckoutTermsHandler(pool);
    const req = createMockRequest({
      user: undefined,
      body: { termsAccepted: true }
    });
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Authenticated user is required.' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('returns 400 when mandatory termsAccepted is false or omitted', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createSaveCheckoutTermsHandler(pool);
    const req = createMockRequest({
      body: {
        termsAccepted: false,
        smsCourtesyOptIn: false
      }
    });
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining(
          'acknowledge and accept the required terms'
        )
      })
    );
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('returns 400 when smsCourtesyOptIn is true but phoneE164 is missing or invalid', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createSaveCheckoutTermsHandler(pool);

    const missingPhoneRes = createMockResponse();
    await handler(
      createMockRequest({
        body: {
          termsAccepted: true,
          smsCourtesyOptIn: true,
          phoneE164: ''
        }
      }),
      missingPhoneRes
    );
    expect(missingPhoneRes.statusCode).toBe(400);
    expect(missingPhoneRes.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('E.164 format')
      })
    );

    const badFormatRes = createMockResponse();
    await handler(
      createMockRequest({
        body: {
          termsAccepted: true,
          smsCourtesyOptIn: true,
          phoneE164: '760-555-0199' // missing leading +1 country code
        }
      }),
      badFormatRes
    );
    expect(badFormatRes.statusCode).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('persists terms acceptance and opted-in SMS phone number in E.164 format and returns 200', async () => {
    const pool = createMockPool(() => ({
      rowCount: 1,
      rows: [
        {
          id: 101,
          phone_e164: '+17605550199',
          sms_courtesy_opt_in: true,
          terms_accepted_at_utc: '2026-11-22 16:00:00+00',
          sms_courtesy_opted_in_at_utc: '2026-11-22 16:00:00+00'
        }
      ]
    }));
    const handler = createSaveCheckoutTermsHandler(pool);
    const req = createMockRequest({
      body: {
        termsAccepted: true,
        smsCourtesyOptIn: true,
        phoneE164: '+1 (760) 555-0199'
      }
    });
    const res = createMockResponse();
    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [, params] = pool.query.mock.calls[0];
    expect(params).toEqual([
      101,
      '2026-11-22T16:00:00.000Z',
      true,
      '+17605550199',
      '2026-11-22T16:00:00.000Z'
    ]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: 101,
      termsAccepted: true,
      termsAcceptedAtUtc: '2026-11-22T16:00:00.000Z',
      smsCourtesyOptIn: true,
      phoneE164: '+17605550199',
      smsCourtesyOptedInAtUtc: '2026-11-22T16:00:00.000Z'
    });
  });

  it('persists terms acceptance with smsCourtesyOptIn false and null opt-in timestamp', async () => {
    const pool = createMockPool(() => ({
      rowCount: 1,
      rows: [
        {
          id: 102,
          phone_e164: null,
          sms_courtesy_opt_in: false,
          terms_accepted_at_utc: '2026-11-22 16:00:00+00',
          sms_courtesy_opted_in_at_utc: null
        }
      ]
    }));
    const handler = createSaveCheckoutTermsHandler(pool);
    const req = createMockRequest({
      user: { id: '102' },
      body: {
        termsAccepted: true,
        smsCourtesyOptIn: false
      }
    });
    const res = createMockResponse();
    await handler(req, res);

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [, params] = pool.query.mock.calls[0];
    expect(params).toEqual([
      102,
      '2026-11-22T16:00:00.000Z',
      false,
      null,
      null
    ]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: 102,
      termsAccepted: true,
      termsAcceptedAtUtc: '2026-11-22T16:00:00.000Z',
      smsCourtesyOptIn: false,
      phoneE164: null,
      smsCourtesyOptedInAtUtc: null
    });
  });

  it('returns 404 when the authenticated user record is not found in PostgreSQL', async () => {
    const pool = createMockPool(() => ({
      rowCount: 0,
      rows: []
    }));
    const handler = createSaveCheckoutTermsHandler(pool);
    const req = createMockRequest({
      user: { id: 9999 },
      body: {
        termsAccepted: true,
        smsCourtesyOptIn: false
      }
    });
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'User account not found.' });
  });
});
