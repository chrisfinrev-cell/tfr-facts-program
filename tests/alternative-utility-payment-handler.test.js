'use strict';

const {
  createAlternativeUtilityPaymentHandler,
  AUTO_MODE_UTILITY_CENTS
} = require('../lib/createAlternativeUtilityPaymentHandler');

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

describe('createAlternativeUtilityPaymentHandler', () => {
  const urls = {
    successUrl: 'https://app.example.com/settings?auto_mode=success',
    cancelUrl: 'https://app.example.com/settings?auto_mode=cancel'
  };

  it('rejects unauthenticated requests', async () => {
    const gateway = { createUtilityPaymentSession: jest.fn() };
    const repo = {
      getCurrentBillingPeriodKey: jest.fn(),
      recordPendingAlternativePayment: jest.fn()
    };
    const handler = createAlternativeUtilityPaymentHandler(gateway, repo, urls);
    const res = mockRes();
    await handler({ body: {} }, res);
    expect(res.statusCode).toBe(401);
    expect(gateway.createUtilityPaymentSession).not.toHaveBeenCalled();
  });

  it('creates a fixed $10 non-commissionable session and records pending payment', async () => {
    const gateway = {
      createUtilityPaymentSession: jest.fn().mockResolvedValue({
        sessionId: 'cs_test_123',
        checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_123',
        paidAndCaptured: false
      })
    };
    const repo = {
      getCurrentBillingPeriodKey: jest.fn().mockResolvedValue('2026-11'),
      recordPendingAlternativePayment: jest.fn().mockResolvedValue(undefined)
    };
    const handler = createAlternativeUtilityPaymentHandler(gateway, repo, urls);
    const res = mockRes();

    await handler(
      {
        userId: 42,
        body: { amountCents: 999999, kind: 'auto_mode_utility' } // client amount ignored
      },
      res
    );

    expect(repo.getCurrentBillingPeriodKey).toHaveBeenCalledWith('42');
    expect(gateway.createUtilityPaymentSession).toHaveBeenCalledWith({
      userId: '42',
      billingPeriodKey: '2026-11',
      amountCents: AUTO_MODE_UTILITY_CENTS,
      kind: 'auto_mode_utility',
      commissionable: false,
      successUrl: urls.successUrl,
      cancelUrl: urls.cancelUrl
    });
    expect(repo.recordPendingAlternativePayment).toHaveBeenCalledWith({
      userId: '42',
      billingPeriodKey: '2026-11',
      sessionId: 'cs_test_123',
      amountCents: AUTO_MODE_UTILITY_CENTS,
      kind: 'auto_mode_utility'
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_123',
      paidAndCaptured: false,
      amountDollars: 10.0,
      billingPeriodKey: '2026-11'
    });
  });

  it('returns 500 when gateway fails', async () => {
    const gateway = {
      createUtilityPaymentSession: jest.fn().mockRejectedValue(new Error('stripe down'))
    };
    const repo = {
      getCurrentBillingPeriodKey: jest.fn().mockResolvedValue('2026-11'),
      recordPendingAlternativePayment: jest.fn()
    };
    const handler = createAlternativeUtilityPaymentHandler(gateway, repo, urls);
    const res = mockRes();
    await handler({ userId: '42', body: {} }, res);
    expect(res.statusCode).toBe(500);
    expect(repo.recordPendingAlternativePayment).not.toHaveBeenCalled();
  });
});
