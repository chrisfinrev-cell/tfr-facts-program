'use strict';

const { processCommission } = require('../lib/commissionWaterfall');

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

const inactiveUser = (id) => ({
  userId: id,
  isCompany: false,
  isActiveAndQualified: false
});

describe('processCommission — 31% Waterfall & Company Roll-Up Rules', () => {
  it('1. Direct Company referral: routes full 31% ($31.00) to the Company', () => {
    const chain = [companyNode];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toEqual([
      {
        recipientId: COMPANY_ID,
        isCompany: true,
        tierIndex: null,
        rate: 0.31,
        amount: 31.0
      }
    ]);
  });

  it('2. User referral with no upline above them: caps user at 16% ($16.00) and rolls 15% ($15.00) to Company', () => {
    const chain = [activeUser('user-1'), companyNode];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toEqual([
      {
        recipientId: 'user-1',
        isCompany: false,
        tierIndex: 1,
        rate: 0.16,
        amount: 16.0
      },
      {
        recipientId: COMPANY_ID,
        isCompany: true,
        tierIndex: null,
        rate: 0.15,
        amount: 15.0
      }
    ]);
  });

  it('3. User + 1 active upline: pays 16% and 8%, rolls remaining 7% ($7.00) to Company', () => {
    const chain = [
      activeUser('user-1'),
      activeUser('user-2'),
      companyNode
    ];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toEqual([
      {
        recipientId: 'user-1',
        isCompany: false,
        tierIndex: 1,
        rate: 0.16,
        amount: 16.0
      },
      {
        recipientId: 'user-2',
        isCompany: false,
        tierIndex: 2,
        rate: 0.08,
        amount: 8.0
      },
      {
        recipientId: COMPANY_ID,
        isCompany: true,
        tierIndex: null,
        rate: 0.07,
        amount: 7.0
      }
    ]);
  });

  it('4. Full 5-deep active chain: distributes 16/8/4/2/1 ($31.00 total) with $0 roll-up to Company', () => {
    const chain = [
      activeUser('u1'),
      activeUser('u2'),
      activeUser('u3'),
      activeUser('u4'),
      activeUser('u5'),
      companyNode
    ];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toEqual([
      { recipientId: 'u1', isCompany: false, tierIndex: 1, rate: 0.16, amount: 16.0 },
      { recipientId: 'u2', isCompany: false, tierIndex: 2, rate: 0.08, amount: 8.0 },
      { recipientId: 'u3', isCompany: false, tierIndex: 3, rate: 0.04, amount: 4.0 },
      { recipientId: 'u4', isCompany: false, tierIndex: 4, rate: 0.02, amount: 2.0 },
      { recipientId: 'u5', isCompany: false, tierIndex: 5, rate: 0.01, amount: 1.0 }
    ]);
    const totalPaid = result.reduce((sum, item) => sum + item.amount, 0);
    expect(totalPaid).toBe(31.0);
  });

  it('5. Compresses past inactive/ghost slots without consuming the tier rate', () => {
    const chain = [
      activeUser('u1'),
      inactiveUser('ghost-1'),
      inactiveUser('ghost-2'),
      activeUser('u2'),
      inactiveUser('ghost-3'),
      activeUser('u3'),
      companyNode
    ];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toEqual([
      { recipientId: 'u1', isCompany: false, tierIndex: 1, rate: 0.16, amount: 16.0 },
      { recipientId: 'u2', isCompany: false, tierIndex: 2, rate: 0.08, amount: 8.0 },
      { recipientId: 'u3', isCompany: false, tierIndex: 3, rate: 0.04, amount: 4.0 },
      { recipientId: COMPANY_ID, isCompany: true, tierIndex: null, rate: 0.03, amount: 3.0 }
    ]);
  });

  it('6. Direct referrer is inactive: skips referrer and compresses next active upline into Tier 1 (capped at 16%)', () => {
    const chain = [
      inactiveUser('inactive-referrer'),
      activeUser('upline-1'),
      companyNode
    ];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toEqual([
      { recipientId: 'upline-1', isCompany: false, tierIndex: 1, rate: 0.16, amount: 16.0 },
      { recipientId: COMPANY_ID, isCompany: true, tierIndex: null, rate: 0.15, amount: 15.0 }
    ]);
  });

  it('7. Stops at 5 active tiers even if more active uplines exist above Tier 5', () => {
    const chain = [
      activeUser('u1'),
      activeUser('u2'),
      activeUser('u3'),
      activeUser('u4'),
      activeUser('u5'),
      activeUser('u6-beyond-depth'),
      companyNode
    ];
    const result = processCommission(100, chain, COMPANY_ID);
    expect(result).toHaveLength(5);
    expect(result.find((r) => r.recipientId === 'u6-beyond-depth')).toBeUndefined();
  });

  it('8. Exact penny rounding: reconciles odd subscription prices without floating-point drift', () => {
    // $29.99 subscription → 31% pool = $9.2969 → rounds to $9.30
    const subPrice = 29.99;
    const chain = [
      activeUser('u1'), // 29.99 * 0.16 = 4.7984 → $4.80
      activeUser('u2'), // 29.99 * 0.08 = 2.3992 → $2.40
      companyNode // remainder → $2.10 (9.30 - 4.80 - 2.40)
    ];
    const result = processCommission(subPrice, chain, COMPANY_ID);
    expect(result).toEqual([
      { recipientId: 'u1', isCompany: false, tierIndex: 1, rate: 0.16, amount: 4.8 },
      { recipientId: 'u2', isCompany: false, tierIndex: 2, rate: 0.08, amount: 2.4 },
      { recipientId: COMPANY_ID, isCompany: true, tierIndex: null, rate: 0.07, amount: 2.1 }
    ]);
    const totalPaid = Number(result.reduce((sum, item) => sum + item.amount, 0).toFixed(2));
    const expectedPool = Number((subPrice * 0.31).toFixed(2));
    expect(totalPaid).toBe(expectedPool);
  });
});
