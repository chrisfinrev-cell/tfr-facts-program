'use strict';

const { createAutoModePreferenceHandler } = require('../lib/createAutoModePreferenceHandler');

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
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

describe('createAutoModePreferenceHandler', () => {
  it('rejects unauthenticated requests', async () => {
    const repo = {
      getUserBillingState: jest.fn(),
      saveBillingPreference: jest.fn(),
      setStatementUtilityItem: jest.fn()
    };
    const handler = createAutoModePreferenceHandler(repo);
    const res = mockRes();
    await handler({ body: { method: 'system_auto' } }, res);
    expect(res.statusCode).toBe(401);
    expect(repo.saveBillingPreference).not.toHaveBeenCalled();
  });

  it('rejects invalid method', async () => {
    const repo = {
      getUserBillingState: jest.fn(),
      saveBillingPreference: jest.fn(),
      setStatementUtilityItem: jest.fn()
    };
    const handler = createAutoModePreferenceHandler(repo);
    const res = mockRes();
    await handler({ userId: '42', body: { method: 'cash' } }, res);
    expect(res.statusCode).toBe(400);
  });

  it('enables statement utility for system_auto and persists preference', async () => {
    const repo = {
      getUserBillingState: jest.fn().mockResolvedValue({
        userId: '42',
        providerSubscriptionId: 'sub_123',
        autoModeUtilityPriceId: 'price_util',
        isAutoModeActive: true
      }),
      saveBillingPreference: jest.fn().mockResolvedValue(undefined),
      setStatementUtilityItem: jest.fn().mockResolvedValue(undefined)
    };
    const handler = createAutoModePreferenceHandler(repo);
    const res = mockRes();
    await handler({ userId: 42, body: { method: 'system_auto' } }, res);

    expect(repo.setStatementUtilityItem).toHaveBeenCalledWith({
      providerSubscriptionId: 'sub_123',
      utilityPriceId: 'price_util',
      enabled: true
    });
    expect(repo.saveBillingPreference).toHaveBeenCalledWith({
      userId: '42',
      method: 'system_auto',
      includeUtilityOnStatement: true
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      method: 'system_auto',
      includeUtilityOnStatement: true,
      isAutoModeActive: true
    });
  });

  it('disables statement utility for alternative_payment without touching core sub', async () => {
    const repo = {
      getUserBillingState: jest.fn().mockResolvedValue({
        userId: '42',
        providerSubscriptionId: 'sub_123',
        autoModeUtilityPriceId: 'price_util',
        isAutoModeActive: false
      }),
      saveBillingPreference: jest.fn().mockResolvedValue(undefined),
      setStatementUtilityItem: jest.fn().mockResolvedValue(undefined)
    };
    const handler = createAutoModePreferenceHandler(repo);
    const res = mockRes();
    await handler({ userId: '42', body: { method: 'alternative_payment' } }, res);

    expect(repo.setStatementUtilityItem).toHaveBeenCalledWith({
      providerSubscriptionId: 'sub_123',
      utilityPriceId: 'price_util',
      enabled: false
    });
    expect(repo.saveBillingPreference).toHaveBeenCalledWith({
      userId: '42',
      method: 'alternative_payment',
      includeUtilityOnStatement: false
    });
    expect(res.body.includeUtilityOnStatement).toBe(false);
  });

  it('skips Stripe sync when user has no provider subscription', async () => {
    const repo = {
      getUserBillingState: jest.fn().mockResolvedValue({
        userId: '42',
        providerSubscriptionId: null,
        autoModeUtilityPriceId: 'price_util',
        isAutoModeActive: false
      }),
      saveBillingPreference: jest.fn().mockResolvedValue(undefined),
      setStatementUtilityItem: jest.fn().mockResolvedValue(undefined)
    };
    const handler = createAutoModePreferenceHandler(repo);
    const res = mockRes();
    await handler({ userId: '42', body: { method: 'system_auto' } }, res);

    expect(repo.setStatementUtilityItem).not.toHaveBeenCalled();
    expect(repo.saveBillingPreference).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });
});
