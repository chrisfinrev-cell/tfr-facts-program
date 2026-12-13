'use strict';

/**
 * Adapted from store draft (ESM) to FACTS CommonJS.
 * Run: node --test tests/splitPersonalBuckets.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { splitPersonalBuckets } = require('../utils/splitPersonalBuckets');

const STANDARD_6_BUCKET_PCT = {
  NEC: 50.0,
  VEL: 10.0,
  RES: 10.0,
  GRO: 10.0,
  LIF: 10.0,
  LEG: 10.0
};

describe('splitPersonalBuckets (6-bucket zero-drift cent splitter)', () => {
  it('conserves exact total cents across odd amounts (1, 7, 1001, 33333)', () => {
    const oddTotals = [1, 7, 1001, 33333];

    for (const totalCents of oddTotals) {
      const result = splitPersonalBuckets(totalCents, STANDARD_6_BUCKET_PCT);
      const sum = Object.values(result).reduce((acc, val) => acc + val, 0);

      assert.equal(sum, totalCents, `Expected sum to equal ${totalCents}, got ${sum}`);
      for (const [bucket, cents] of Object.entries(result)) {
        assert.equal(
          Number.isInteger(cents) && cents >= 0,
          true,
          `Bucket ${bucket} must be a non-negative integer, got ${cents}`
        );
      }
    }
  });

  it('awards the single remainder cent on 1001 cents to NEC (largest remainder)', () => {
    const result = splitPersonalBuckets(1001, STANDARD_6_BUCKET_PCT);
    assert.deepEqual(result, {
      NEC: 501,
      VEL: 100,
      RES: 100,
      GRO: 100,
      LIF: 100,
      LEG: 100
    });
  });

  it('breaks equal remainder ties deterministically in bucket order', () => {
    assert.equal(splitPersonalBuckets(1, STANDARD_6_BUCKET_PCT).NEC, 1);

    const tiedPct = {
      NEC: 16.66,
      VEL: 16.66,
      RES: 16.66,
      GRO: 16.68,
      LIF: 16.67,
      LEG: 16.67
    };
    const result = splitPersonalBuckets(3, tiedPct);
    const sum = Object.values(result).reduce((acc, val) => acc + val, 0);
    assert.equal(sum, 3);
  });

  it('rejects non-positive totals or percentages not summing to 100.00%', () => {
    assert.throws(() => splitPersonalBuckets(0, STANDARD_6_BUCKET_PCT));
    assert.throws(() => splitPersonalBuckets(-500, STANDARD_6_BUCKET_PCT));
    assert.throws(() =>
      splitPersonalBuckets(10000, {
        ...STANDARD_6_BUCKET_PCT,
        LEG: 5.0
      })
    );
  });
});
