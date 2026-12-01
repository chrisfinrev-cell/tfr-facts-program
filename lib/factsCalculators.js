'use strict';

/**
 * Pure FACTS Money calculators — no DB I/O.
 * Safe to share with The Financial Revolution for display/tier math.
 * Never write ledger / transactions / user_bucket_state from this module.
 */

const DEFAULT_ALLOCATION_PCT = Object.freeze({
  necessities: 50,
  reserve: 10,
  velocity: 10,
  growth: 10,
  lifestyle: 10,
  legacy: 10
});

const FACTS_PILLARS = Object.freeze([
  'necessities',
  'reserve',
  'velocity',
  'growth',
  'lifestyle',
  'legacy'
]);

function withManualExecutionNotice(payload) {
  return Object.assign({}, payload, {
    execution: 'manual_only',
    notice: 'Educational calculation only — no funds are moved automatically.'
  });
}

/**
 * Educational idle-cash illustration. Does not move funds or touch Neon.
 */
function calculateVelocitySweep(idleCash, velocityTargetPct = 0.10) {
  const cash = Number(idleCash) || 0;
  const pct = Number(velocityTargetPct);
  const rate = Number.isFinite(pct) && pct >= 0 ? pct : 0.10;
  const sweepAmount = Number((cash * rate).toFixed(2));
  return withManualExecutionNotice({
    status: 'calculated',
    idle_cash_analyzed: cash,
    recommended_sweep_amount: sweepAmount,
    target: 'Debt Acceleration / Sovereign Reserves'
  });
}

/**
 * Split an income amount across FACTS buckets by percentage map.
 * Returns cents per pillar; does not persist.
 */
function allocateIncomeCents(amountCents, percentages = DEFAULT_ALLOCATION_PCT) {
  const total = Math.max(0, Math.floor(Number(amountCents) || 0));
  const entries = FACTS_PILLARS.map((slug) => ({
    slug,
    pct: Number(percentages[slug]) || 0
  }));
  const pctSum = entries.reduce((s, e) => s + e.pct, 0) || 100;
  let remaining = total;
  const out = {};
  entries.forEach((e, i) => {
    if (i === entries.length - 1) {
      out[e.slug] = remaining;
    } else {
      const share = Math.floor((total * e.pct) / pctSum);
      out[e.slug] = share;
      remaining -= share;
    }
  });
  return out;
}

function percentagesSumTo100(percentages) {
  const sum = FACTS_PILLARS.reduce(
    (s, slug) => s + (Number(percentages[slug]) || 0),
    0
  );
  return Math.abs(sum - 100) < 0.01;
}

module.exports = {
  DEFAULT_ALLOCATION_PCT,
  FACTS_PILLARS,
  withManualExecutionNotice,
  calculateVelocitySweep,
  allocateIncomeCents,
  percentagesSumTo100
};
