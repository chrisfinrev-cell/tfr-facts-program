'use strict';

const {
  calculateVelocitySweep,
  allocateIncomeCents,
  percentagesSumTo100,
  DEFAULT_ALLOCATION_PCT
} = require('../lib/factsCalculators');

describe('lib/factsCalculators (pure, no DB)', () => {
  test('velocity sweep is educational only', () => {
    const r = calculateVelocitySweep(1000, 0.1);
    expect(r.recommended_sweep_amount).toBe(100);
    expect(r.execution).toBe('manual_only');
  });

  test('default allocations sum to 100', () => {
    expect(percentagesSumTo100(DEFAULT_ALLOCATION_PCT)).toBe(true);
  });

  test('allocateIncomeCents preserves total', () => {
    const parts = allocateIncomeCents(10000, DEFAULT_ALLOCATION_PCT);
    const sum = Object.values(parts).reduce((a, b) => a + b, 0);
    expect(sum).toBe(10000);
    expect(parts.necessities).toBe(5000);
  });
});
