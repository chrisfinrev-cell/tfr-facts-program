'use strict';

const {
  processStatementPayouts,
  AUTO_MODE_MONTHLY_FEE_CENTS
} = require('../lib/processStatementPayouts');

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
    statementId: 'stmt-100',
    userId: '42',
    uplineChain: [activeUser('user-1'), companyNode],
    companyId: COMPANY_ID,
    lineItems: [],
    ...overrides
  };
}

describe('processStatementPayouts — core pool vs Auto Mode utility', () => {
  it('runs 31% waterfall only on captured core_subscription dollars', async () => {
    const calls = { autoMode: null, ledger: null };
    const result = await processStatementPayouts(
      makeInput({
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
        ]
      }),
      {
        updateUserAutoModeFlag: async (userId, enabled, statementId) => {
          calls.autoMode = { userId, enabled, statementId };
        },
        saveCommissionAndUtilityLedger: async (record) => {
          calls.ledger = record;
        }
      }
    );

    expect(result.commissionableSubscriptionDollars).toBe(100);
    expect(result.autoModeUtilityCapturedDollars).toBe(10);
    expect(result.autoModeEnabled).toBe(true);
    expect(result.allocations).toEqual([
      {
        recipientId: 'user-1',
        isCompany: false,
        tierIndex: 1,
        rate: 0.16,
        amount: 16
      },
      {
        recipientId: COMPANY_ID,
        isCompany: true,
        tierIndex: null,
        rate: 0.15,
        amount: 15
      }
    ]);
    expect(calls.autoMode).toEqual({
      userId: '42',
      enabled: true,
      statementId: 'stmt-100'
    });
    expect(calls.ledger.commissionableSubscriptionDollars).toBe(100);
    expect(calls.ledger.autoModeUtilityCapturedDollars).toBe(10);
  });

  it('excludes uncaptured line items from both pool and Auto Mode', async () => {
    const result = await processStatementPayouts(
      makeInput({
        lineItems: [
          {
            id: 'li-core',
            kind: 'core_subscription',
            amountCents: 10000,
            capturedOnStatement: false
          },
          {
            id: 'li-util',
            kind: 'auto_mode_utility',
            amountCents: AUTO_MODE_MONTHLY_FEE_CENTS,
            capturedOnStatement: false
          }
        ]
      })
    );

    expect(result.commissionableSubscriptionDollars).toBe(0);
    expect(result.autoModeUtilityCapturedDollars).toBe(0);
    expect(result.autoModeEnabled).toBe(false);
    expect(result.allocations).toEqual([]);
  });

  it('never puts Auto Mode utility into the commission pool', async () => {
    const result = await processStatementPayouts(
      makeInput({
        uplineChain: [companyNode],
        lineItems: [
          {
            id: 'li-util-only',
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
    expect(result.autoModeUtilityCapturedDollars).toBe(10);
  });

  it('disables Auto Mode when utility fee is below $10', async () => {
    let autoModeEnabled = null;
    await processStatementPayouts(
      makeInput({
        lineItems: [
          {
            id: 'li-core',
            kind: 'core_subscription',
            amountCents: 2500,
            capturedOnStatement: true
          },
          {
            id: 'li-util-partial',
            kind: 'auto_mode_utility',
            amountCents: 500,
            capturedOnStatement: true
          }
        ]
      }),
      {
        updateUserAutoModeFlag: async (_u, enabled) => {
          autoModeEnabled = enabled;
        }
      }
    );

    expect(autoModeEnabled).toBe(false);
  });

  it('ignores kind=other even when captured', async () => {
    const result = await processStatementPayouts(
      makeInput({
        lineItems: [
          {
            id: 'li-other',
            kind: 'other',
            amountCents: 5000,
            capturedOnStatement: true
          }
        ]
      })
    );

    expect(result.commissionableSubscriptionDollars).toBe(0);
    expect(result.allocations).toEqual([]);
  });
});
