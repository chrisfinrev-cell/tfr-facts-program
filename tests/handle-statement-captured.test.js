'use strict';

const {
  handleStatementCaptured,
  AUTO_MODE_UTILITY_CENTS
} = require('../lib/handleStatementCaptured');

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

function makeEvent(overrides = {}) {
  return {
    eventId: 'evt-1',
    userId: '42',
    statementId: 'stmt-100',
    statementDate: '2026-11-01',
    uplineChain: [activeUser('user-1'), companyNode],
    companyId: COMPANY_ID,
    lineItems: [],
    ...overrides
  };
}

describe('handleStatementCaptured — core pool vs Auto Mode utility', () => {
  it('runs 31% waterfall only on captured core_subscription dollars', async () => {
    const calls = { autoMode: null, audit: null };
    const result = await handleStatementCaptured(
      makeEvent({
        lineItems: [
          {
            id: 'li-core',
            description: 'FACTS Pro',
            amountCents: 10000,
            kind: 'core_subscription',
            statementCaptured: true,
            capturedOnStatement: true
          },
          {
            id: 'li-util',
            description: 'Auto Mode',
            amountCents: AUTO_MODE_UTILITY_CENTS,
            kind: 'auto_mode_utility',
            statementCaptured: true,
            capturedOnStatement: true
          }
        ]
      }),
      {
        setUserAutoModeStatus: async (userId, active, statementId) => {
          calls.autoMode = { userId, active, statementId };
        },
        recordStatementAudit: async (payload) => {
          calls.audit = payload;
        }
      }
    );

    expect(result.commissionableAmountDollars).toBe(100);
    expect(result.autoModeUtilityCollectedDollars).toBe(10);
    expect(result.autoModeActivated).toBe(true);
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
      active: true,
      statementId: 'stmt-100'
    });
    expect(calls.audit.commissionableDollars).toBe(100);
    expect(calls.audit.autoModeUtilityDollars).toBe(10);
  });

  it('excludes uncaptured line items from both pool and Auto Mode', async () => {
    const result = await handleStatementCaptured(
      makeEvent({
        lineItems: [
          {
            id: 'li-core',
            description: 'FACTS Pro',
            amountCents: 10000,
            kind: 'core_subscription',
            statementCaptured: false,
            capturedOnStatement: false
          },
          {
            id: 'li-util',
            description: 'Auto Mode',
            amountCents: AUTO_MODE_UTILITY_CENTS,
            kind: 'auto_mode_utility',
            statementCaptured: false,
            capturedOnStatement: false
          }
        ]
      }),
      {
        setUserAutoModeStatus: async () => {},
        recordStatementAudit: async () => {}
      }
    );

    expect(result.commissionableAmountDollars).toBe(0);
    expect(result.autoModeUtilityCollectedDollars).toBe(0);
    expect(result.autoModeActivated).toBe(false);
    expect(result.allocations).toEqual([]);
  });

  it('never puts Auto Mode utility into the commission pool', async () => {
    const result = await handleStatementCaptured(
      makeEvent({
        uplineChain: [companyNode],
        lineItems: [
          {
            id: 'li-util-only',
            description: 'Auto Mode',
            amountCents: AUTO_MODE_UTILITY_CENTS,
            kind: 'auto_mode_utility',
            statementCaptured: true,
            capturedOnStatement: true
          }
        ]
      }),
      {
        setUserAutoModeStatus: async () => {},
        recordStatementAudit: async () => {}
      }
    );

    expect(result.commissionableAmountDollars).toBe(0);
    expect(result.allocations).toEqual([]);
    expect(result.autoModeActivated).toBe(true);
    expect(result.autoModeUtilityCollectedDollars).toBe(10);
  });

  it('deactivates Auto Mode when utility fee is missing or below $10', async () => {
    let autoModeActive = null;
    await handleStatementCaptured(
      makeEvent({
        lineItems: [
          {
            id: 'li-core',
            description: 'FACTS Pro',
            amountCents: 2500,
            kind: 'core_subscription',
            statementCaptured: true,
            capturedOnStatement: true
          },
          {
            id: 'li-util-partial',
            description: 'Auto Mode partial',
            amountCents: 500,
            kind: 'auto_mode_utility',
            statementCaptured: true,
            capturedOnStatement: true
          }
        ]
      }),
      {
        setUserAutoModeStatus: async (_u, active) => {
          autoModeActive = active;
        },
        recordStatementAudit: async () => {}
      }
    );

    expect(autoModeActive).toBe(false);
  });

  it('ignores kind=other even when captured', async () => {
    const result = await handleStatementCaptured(
      makeEvent({
        lineItems: [
          {
            id: 'li-other',
            description: 'Addon',
            amountCents: 5000,
            kind: 'other',
            statementCaptured: true,
            capturedOnStatement: true
          }
        ]
      }),
      {
        setUserAutoModeStatus: async () => {},
        recordStatementAudit: async () => {}
      }
    );

    expect(result.commissionableAmountDollars).toBe(0);
    expect(result.allocations).toEqual([]);
  });
});
