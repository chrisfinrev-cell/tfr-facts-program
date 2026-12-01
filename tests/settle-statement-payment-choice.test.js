'use strict';

const {
  settleStatementWithPaymentChoice,
  AUTO_MODE_MONTHLY_FEE_CENTS
} = require('../lib/settleStatementWithPaymentChoice');

const COMPANY_ID = 'company-root-001';

const companyNode = {
  userId: COMPANY_ID,
  isCompany: true,
  isActiveAndQualified: true
};

const activeUser = (id) => ({
  userId: id,
  isCompany: false,
  isActiveAndQualified: true
});

function makeInput(overrides = {}) {
  return {
    statementId: 'stmt-200',
    userId: '42',
    paymentChoice: 'system_auto',
    uplineChain: [activeUser('user-1'), companyNode],
    companyId: COMPANY_ID,
    lineItems: [
      {
        id: 'li-core',
        kind: 'core_subscription',
        amountCents: 10000,
        capturedOnStatement: true
      },
      {
        id: 'li-util',
        kind: 'auto_mode_utility',
        amountCents: AUTO_MODE_MONTHLY_FEE_CENTS,
        capturedOnStatement: true
      }
    ],
    ...overrides
  };
}

describe('settleStatementWithPaymentChoice — system_auto vs alternative_payment', () => {
  it('Path A system_auto: takes utility from statement and enables Auto Mode', async () => {
    let persisted = null;
    const result = await settleStatementWithPaymentChoice(makeInput(), {
      persistBillingChoiceSettlement: async (payload) => {
        persisted = payload;
      }
    });

    expect(result.paymentChoice).toBe('system_auto');
    expect(result.commissionableSubscriptionDollars).toBe(100);
    expect(result.autoModeUtilityCapturedDollars).toBe(10);
    expect(result.autoModeEnabled).toBe(true);
    expect(result.allocations[0]).toMatchObject({
      recipientId: 'user-1',
      tierIndex: 1,
      rate: 0.16,
      amount: 16
    });
    expect(persisted.paymentChoice).toBe('system_auto');
    expect(persisted.autoModeEnabled).toBe(true);
  });

  it('Path A system_auto: ignores alternative utility fields', async () => {
    const result = await settleStatementWithPaymentChoice(
      makeInput({
        paymentChoice: 'system_auto',
        alternativeUtilityCaptured: true,
        alternativeUtilityPaidCents: 1000,
        lineItems: [
          {
            id: 'li-core',
            kind: 'core_subscription',
            amountCents: 10000,
            capturedOnStatement: true
          }
          // no statement utility line
        ]
      })
    );

    expect(result.autoModeUtilityCapturedDollars).toBe(0);
    expect(result.autoModeEnabled).toBe(false);
    expect(result.commissionableSubscriptionDollars).toBe(100);
  });

  it('Path B alternative_payment: uses confirmed alternative utility, ignores statement utility', async () => {
    const result = await settleStatementWithPaymentChoice(
      makeInput({
        paymentChoice: 'alternative_payment',
        alternativeUtilityCaptured: true,
        alternativeUtilityPaidCents: AUTO_MODE_MONTHLY_FEE_CENTS
      })
    );

    // Statement utility line present but ignored on alternative path
    expect(result.paymentChoice).toBe('alternative_payment');
    expect(result.autoModeUtilityCapturedDollars).toBe(10);
    expect(result.autoModeEnabled).toBe(true);
    expect(result.allocations[0].amount).toBe(16);
  });

  it('Path B: unconfirmed alternative payment does not enable Auto Mode', async () => {
    const result = await settleStatementWithPaymentChoice(
      makeInput({
        paymentChoice: 'alternative_payment',
        alternativeUtilityCaptured: false,
        alternativeUtilityPaidCents: AUTO_MODE_MONTHLY_FEE_CENTS
      })
    );

    expect(result.autoModeUtilityCapturedDollars).toBe(0);
    expect(result.autoModeEnabled).toBe(false);
  });

  it('never puts Auto Mode utility into the 31% commission pool', async () => {
    const result = await settleStatementWithPaymentChoice(
      makeInput({
        paymentChoice: 'system_auto',
        uplineChain: [companyNode],
        lineItems: [
          {
            id: 'li-util',
            kind: 'auto_mode_utility',
            amountCents: AUTO_MODE_MONTHLY_FEE_CENTS,
            capturedOnStatement: true
          }
        ]
      })
    );

    expect(result.commissionableSubscriptionDollars).toBe(0);
    expect(result.allocations).toEqual([]);
    expect(result.autoModeEnabled).toBe(true);
  });
});
