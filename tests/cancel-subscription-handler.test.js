'use strict';

const {
  createCancelSubscriptionHandler,
  getEndOfCurrentMonthUtc
} = require('../lib/createCancelSubscriptionHandler');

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
    user: { id: 'user-42' },
    body: {},
    ...overrides
  };
}

describe('getEndOfCurrentMonthUtc', () => {
  it('clamps February in a non-leap year (2027) to Feb 28 23:59:59.999Z', () => {
    const midFebNonLeap = new Date('2027-02-14T15:30:00.000Z');
    expect(getEndOfCurrentMonthUtc(midFebNonLeap)).toBe(
      '2027-02-28T23:59:59.999Z'
    );
  });

  it('handles February in a leap year (2028) as Feb 29 23:59:59.999Z', () => {
    const midFebLeap = new Date('2028-02-10T08:00:00.000Z');
    expect(getEndOfCurrentMonthUtc(midFebLeap)).toBe(
      '2028-02-29T23:59:59.999Z'
    );
  });

  it('returns the last day of 30-day and 31-day UTC months', () => {
    expect(
      getEndOfCurrentMonthUtc(new Date('2026-11-21T07:18:00.000Z'))
    ).toBe('2026-11-30T23:59:59.999Z');
    expect(
      getEndOfCurrentMonthUtc(new Date('2026-12-05T00:00:00.000Z'))
    ).toBe('2026-12-31T23:59:59.999Z');
  });
});

describe('createCancelSubscriptionHandler', () => {
  let gateway;
  let repo;

  beforeEach(() => {
    jest.useFakeTimers();
    gateway = {
      cancelProviderSubscriptionAtPeriodEnd: jest.fn().mockResolvedValue(undefined)
    };
    repo = {
      getUserSubscriptionState: jest.fn().mockResolvedValue({
        userId: 'user-42',
        providerSubscriptionId: 'sub_987654321',
        subscriptionActive: true,
        cancelAtMonthEnd: false,
        accessExpiresAtUtc: null
      }),
      markSubscriptionCancelAtMonthEnd: jest.fn().mockResolvedValue(undefined)
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('stops next 1st-of-month renewal and keeps access open through end of current UTC month', async () => {
    jest.setSystemTime(new Date('2026-11-21T07:18:00.000Z'));
    const handler = createCancelSubscriptionHandler(gateway, repo);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(gateway.cancelProviderSubscriptionAtPeriodEnd).toHaveBeenCalledTimes(1);
    expect(gateway.cancelProviderSubscriptionAtPeriodEnd).toHaveBeenCalledWith({
      providerSubscriptionId: 'sub_987654321',
      accessExpiresAtUtc: '2026-11-30T23:59:59.999Z',
      disableAutoModeUtilityItem: true
    });
    expect(repo.markSubscriptionCancelAtMonthEnd).toHaveBeenCalledTimes(1);
    expect(repo.markSubscriptionCancelAtMonthEnd).toHaveBeenCalledWith({
      userId: 'user-42',
      accessExpiresAtUtc: '2026-11-30T23:59:59.999Z',
      canceledAtUtc: '2026-11-21T07:18:00.000Z'
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      userId: 'user-42',
      subscriptionActive: false,
      cancelAtMonthEnd: true,
      nextRenewalBlocked: true,
      accessExpiresAtUtc: '2026-11-30T23:59:59.999Z',
      refundIssued: false
    });
  });

  it('clamps accessExpiresAtUtc to Feb 28 23:59:59.999Z when canceling in a non-leap February', async () => {
    jest.setSystemTime(new Date('2027-02-12T10:00:00.000Z'));
    const handler = createCancelSubscriptionHandler(gateway, repo);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(gateway.cancelProviderSubscriptionAtPeriodEnd).toHaveBeenCalledWith({
      providerSubscriptionId: 'sub_987654321',
      accessExpiresAtUtc: '2027-02-28T23:59:59.999Z',
      disableAutoModeUtilityItem: true
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      userId: 'user-42',
      subscriptionActive: false,
      cancelAtMonthEnd: true,
      nextRenewalBlocked: true,
      accessExpiresAtUtc: '2027-02-28T23:59:59.999Z',
      refundIssued: false
    });
  });

  it('handles repeat cancellation requests idempotently without re-calling provider or overwriting expiry', async () => {
    jest.setSystemTime(new Date('2026-11-25T14:00:00.000Z'));
    repo.getUserSubscriptionState.mockResolvedValueOnce({
      userId: 'user-42',
      providerSubscriptionId: 'sub_987654321',
      subscriptionActive: false,
      cancelAtMonthEnd: true,
      accessExpiresAtUtc: '2026-11-30T23:59:59.999Z'
    });
    const handler = createCancelSubscriptionHandler(gateway, repo);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(gateway.cancelProviderSubscriptionAtPeriodEnd).not.toHaveBeenCalled();
    expect(repo.markSubscriptionCancelAtMonthEnd).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      userId: 'user-42',
      subscriptionActive: false,
      cancelAtMonthEnd: true,
      nextRenewalBlocked: true,
      accessExpiresAtUtc: '2026-11-30T23:59:59.999Z',
      refundIssued: false
    });
  });

  it('returns 401 when no authenticated userId is present', async () => {
    const handler = createCancelSubscriptionHandler(gateway, repo);
    const req = createMockRequest({ user: undefined, body: {} });
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(401);
    expect(gateway.cancelProviderSubscriptionAtPeriodEnd).not.toHaveBeenCalled();
    expect(repo.markSubscriptionCancelAtMonthEnd).not.toHaveBeenCalled();
  });

  it('returns 404 when no subscription record exists for the user', async () => {
    repo.getUserSubscriptionState.mockResolvedValueOnce(null);
    const handler = createCancelSubscriptionHandler(gateway, repo);
    const req = createMockRequest();
    const res = createMockResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(404);
    expect(gateway.cancelProviderSubscriptionAtPeriodEnd).not.toHaveBeenCalled();
    expect(repo.markSubscriptionCancelAtMonthEnd).not.toHaveBeenCalled();
  });
});
