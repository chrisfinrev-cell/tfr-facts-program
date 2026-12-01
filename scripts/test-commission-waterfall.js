'use strict';

const assert = require('assert');
const {
  processCommission,
  TIER_RATES,
  TOTAL_POOL_RATE
} = require('../lib/commissionWaterfall');

const COMPANY = 'company-root';

function sumRates(allocs) {
  return Number(allocs.reduce((s, a) => s + a.rate, 0).toFixed(4));
}

function sumAmounts(allocs) {
  return Number(allocs.reduce((s, a) => s + a.amount, 0).toFixed(2));
}

// Company-origin: chain is just company root → full 31%
{
  const allocs = processCommission(100, [{ userId: COMPANY, isCompany: true, isActiveAndQualified: true }], COMPANY);
  assert.strictEqual(allocs.length, 1);
  assert.strictEqual(allocs[0].isCompany, true);
  assert.strictEqual(allocs[0].tierIndex, null);
  assert.strictEqual(allocs[0].rate, 0.31);
  assert.strictEqual(allocs[0].amount, 31);
}

// Direct only (qualified) → 16% user + 15% company
{
  const chain = [
    { userId: 'u1', isCompany: false, isActiveAndQualified: true },
    { userId: COMPANY, isCompany: true, isActiveAndQualified: true }
  ];
  const allocs = processCommission(100, chain, COMPANY);
  assert.strictEqual(allocs.length, 2);
  assert.strictEqual(allocs[0].recipientId, 'u1');
  assert.strictEqual(allocs[0].tierIndex, 1);
  assert.strictEqual(allocs[0].rate, 0.16);
  assert.strictEqual(allocs[0].amount, 16);
  assert.strictEqual(allocs[1].isCompany, true);
  assert.strictEqual(allocs[1].rate, 0.15);
  assert.strictEqual(allocs[1].amount, 15);
  assert.strictEqual(sumRates(allocs), TOTAL_POOL_RATE);
  assert.strictEqual(sumAmounts(allocs), 31);
}

// Ghost direct → compress; next qualified gets Tier 1 (16%), not stacked
{
  const chain = [
    { userId: 'ghost', isCompany: false, isActiveAndQualified: false },
    { userId: 'u2', isCompany: false, isActiveAndQualified: true },
    { userId: COMPANY, isCompany: true, isActiveAndQualified: true }
  ];
  const allocs = processCommission(100, chain, COMPANY);
  assert.strictEqual(allocs[0].recipientId, 'u2');
  assert.strictEqual(allocs[0].tierIndex, 1);
  assert.strictEqual(allocs[0].rate, 0.16);
  assert.strictEqual(allocs[1].isCompany, true);
  assert.strictEqual(allocs[1].rate, 0.15);
}

// Full 5 qualified → 31% to users, $0 company
{
  const chain = [
    { userId: 'a', isCompany: false, isActiveAndQualified: true },
    { userId: 'b', isCompany: false, isActiveAndQualified: true },
    { userId: 'c', isCompany: false, isActiveAndQualified: true },
    { userId: 'd', isCompany: false, isActiveAndQualified: true },
    { userId: 'e', isCompany: false, isActiveAndQualified: true },
    { userId: COMPANY, isCompany: true, isActiveAndQualified: true }
  ];
  const allocs = processCommission(100, chain, COMPANY);
  assert.strictEqual(allocs.filter((a) => !a.isCompany).length, 5);
  assert.deepStrictEqual(
    allocs.filter((a) => !a.isCompany).map((a) => a.rate),
    [...TIER_RATES]
  );
  const company = allocs.find((a) => a.isCompany);
  assert.ok(!company || company.amount === 0);
  if (company) assert.strictEqual(company.rate, 0);
  assert.strictEqual(sumAmounts(allocs.filter((a) => !a.isCompany)), 31);
}

// Penny reconciliation on odd amount
{
  const chain = [
    { userId: 'u1', isCompany: false, isActiveAndQualified: true },
    { userId: COMPANY, isCompany: true, isActiveAndQualified: true }
  ];
  const allocs = processCommission(99.99, chain, COMPANY);
  assert.strictEqual(sumAmounts(allocs), Number((99.99 * TOTAL_POOL_RATE).toFixed(2)));
}

console.log('test-commission-waterfall: all assertions passed');
