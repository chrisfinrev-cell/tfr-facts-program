'use strict';

const PERSONAL_BUCKET_KEYS = ['NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG'];

/**
 * Splits an integer cent amount across the 6 personal FACTS buckets
 * using largest-remainder distribution so the sum always equals totalCents.
 *
 * @param {number} totalCents - Positive integer amount in cents
 * @param {Record<string, number>} pctConfig - Percentage map (NEC..LEG) summing to 100.00
 * @returns {Record<string, number>} Exact integer cent allocations per bucket
 */
function splitPersonalBuckets(totalCents, pctConfig) {
  if (!Number.isInteger(totalCents) || totalCents <= 0) {
    throw new Error('totalCents must be a positive integer.');
  }

  const cfg = pctConfig || {};

  // Basis points (100.00% = 10,000 bps) prevent floating-point drift
  const entries = PERSONAL_BUCKET_KEYS.map((key) => {
    const pct = Number(cfg[key] ?? 0);
    const bps = Math.round(pct * 100);
    const exactNumerator = totalCents * bps;
    const flooredCents = Math.floor(exactNumerator / 10000);
    const remainder = exactNumerator % 10000;

    return { key, flooredCents, remainder };
  });

  const bpsSum = PERSONAL_BUCKET_KEYS.reduce(
    (sum, key) => sum + Math.round(Number(cfg[key] ?? 0) * 100),
    0
  );
  if (bpsSum !== 10000) {
    throw new Error(`Personal bucket percentages must equal 100.00% (got ${bpsSum / 100}%).`);
  }

  const allocatedSum = entries.reduce((sum, item) => sum + item.flooredCents, 0);
  const remainingCents = totalCents - allocatedSum;

  // Distribute leftover cents 1-by-1 to buckets with the largest fractional remainders
  const rankedByRemainder = [...entries].sort((a, b) => {
    if (b.remainder !== a.remainder) return b.remainder - a.remainder;
    return PERSONAL_BUCKET_KEYS.indexOf(a.key) - PERSONAL_BUCKET_KEYS.indexOf(b.key);
  });

  for (let i = 0; i < remainingCents; i += 1) {
    rankedByRemainder[i % rankedByRemainder.length].flooredCents += 1;
  }

  const allocations = {};
  for (const key of PERSONAL_BUCKET_KEYS) {
    const match = entries.find((item) => item.key === key);
    allocations[key] = match.flooredCents;
  }

  return allocations;
}

/**
 * Map workspace_bucket_configs row (nec_pct…) → NEC… keys for splitPersonalBuckets.
 */
function pctConfigFromBucketRow(row) {
  const r = row || {};
  return {
    NEC: Number(r.nec_pct ?? r.NEC ?? 0),
    VEL: Number(r.vel_pct ?? r.VEL ?? 0),
    RES: Number(r.res_pct ?? r.RES ?? 0),
    GRO: Number(r.gro_pct ?? r.GRO ?? 0),
    LIF: Number(r.lif_pct ?? r.LIF ?? 0),
    LEG: Number(r.leg_pct ?? r.LEG ?? 0)
  };
}

module.exports = {
  PERSONAL_BUCKET_KEYS,
  splitPersonalBuckets,
  pctConfigFromBucketRow
};
