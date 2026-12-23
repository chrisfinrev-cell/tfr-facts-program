'use strict';

/**
 * Business industry allocation presets.
 *
 * Live BUSINESS workspaces keep the existing workspace_bucket_configs keys:
 *   NEC, VEL, RES, GRO, LIF (LEG stays 0).
 * Product labels already used on the business dashboard map as:
 *   Operations → NEC, Taxes → VEL, Reserves → RES, Marketing → GRO, Innovation → LIF.
 *
 * Personal workspaces ignore these presets and keep PERSONAL_BUCKETS.
 */

// Keep these copies aligned with lib/workspaceProvisioner.js so preset math
// can load without opening a database pool.
const BUSINESS_BUCKETS = Object.freeze({
  nec_pct: 40.0,
  vel_pct: 30.0,
  res_pct: 10.0,
  gro_pct: 10.0,
  lif_pct: 10.0,
  leg_pct: 0.0
});

const PERSONAL_BUCKETS = Object.freeze({
  nec_pct: 50.0,
  vel_pct: 10.0,
  res_pct: 10.0,
  gro_pct: 10.0,
  lif_pct: 10.0,
  leg_pct: 10.0
});

const ALLOWED_PRESET_CODES = Object.freeze([
  'standard_business',
  'franchisor',
  'health_insurance',
  'private_foundation',
  'telecom',
  'utilities',
  'gaming',
  'cannabis'
]);

const FRANCHISOR_FEE_RATES = Object.freeze([6, 5, 4, 3]);

const BUSINESS_BUCKET_LABELS = Object.freeze({
  NEC: 'Operations',
  VEL: 'Taxes',
  RES: 'Reserves',
  GRO: 'Marketing',
  LIF: 'Innovation',
  LEG: 'Legacy'
});

const STATUTORY_CODES = Object.freeze(['telecom', 'utilities', 'gaming', 'cannabis']);

const SAMPLE_DEPOSIT_CENTS = 100000;

const CANONICAL_BUCKET_ORDER = Object.freeze(['NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG']);

function canonicalBucketIndex(key) {
  const index = CANONICAL_BUCKET_ORDER.indexOf(key);
  return index === -1 ? CANONICAL_BUCKET_ORDER.length : index;
}

/**
 * Leftover cents go to the bucket with the largest configured percentage.
 * Equal percentages break by canonical order: NEC, VEL, RES, GRO, LIF, LEG.
 */
function assignLeftoverCents(entries, leftover, pctOf) {
  if (leftover <= 0 || entries.length === 0) return;
  const ranked = [...entries].sort((a, b) => {
    const pctDiff = Number(pctOf(b)) - Number(pctOf(a));
    if (pctDiff !== 0) return pctDiff;
    return canonicalBucketIndex(a.key) - canonicalBucketIndex(b.key);
  });
  ranked[0].flooredCents += leftover;
}

function pctToHundredths(value) {
  return Math.round(Number(value) * 100);
}

function assertPositiveCents(depositCents) {
  if (!Number.isInteger(depositCents) || depositCents <= 0) {
    throw new Error('depositCents must be a positive integer.');
  }
}

/**
 * Largest-remainder split of integer cents by percentage weights that sum to 100.
 * @param {number} totalCents
 * @param {Array<{ key: string, pct: number }>} weights
 * @returns {Record<string, number>}
 */
function percentsFromWeights(totalPct, items) {
  const totalH = pctToHundredths(totalPct);
  const weightSum = items.reduce((sum, item) => sum + item.w, 0);
  const rows = items.map((item, index) => {
    const exact = (totalH * item.w) / weightSum;
    const floored = Math.floor(exact + 1e-9);
    return { key: item.key, index, hundredths: floored, remainder: exact - floored };
  });
  let leftover = totalH - rows.reduce((sum, row) => sum + row.hundredths, 0);
  const ranked = [...rows].sort((a, b) => {
    if (b.remainder !== a.remainder) return b.remainder - a.remainder;
    return a.index - b.index;
  });
  for (let i = 0; i < leftover; i += 1) {
    ranked[i % ranked.length].hundredths += 1;
  }
  return rows.map((row) => ({ key: row.key, pct: row.hundredths / 100 }));
}

function splitCentsByPercents(totalCents, weights) {
  assertPositiveCents(totalCents);
  const entries = weights.map((item, index) => {
    const bps = pctToHundredths(item.pct);
    const exactNumerator = totalCents * bps;
    return {
      key: item.key,
      index,
      pct: Number(item.pct),
      flooredCents: Math.floor(exactNumerator / 10000),
      remainder: exactNumerator % 10000
    };
  });

  const bpsSum = weights.reduce((sum, item) => sum + pctToHundredths(item.pct), 0);
  if (bpsSum !== 10000) {
    throw new Error(`Bucket percentages must equal 100.00% (got ${bpsSum / 100}%).`);
  }

  const allocatedSum = entries.reduce((sum, item) => sum + item.flooredCents, 0);
  const remaining = totalCents - allocatedSum;
  assignLeftoverCents(entries, remaining, (item) => item.pct);

  const allocations = {};
  for (const item of entries) allocations[item.key] = item.flooredCents;
  return allocations;
}

function bucketsFromBusinessConfig(cfg) {
  return [
    { key: 'NEC', pct: Number(cfg.nec_pct) },
    { key: 'VEL', pct: Number(cfg.vel_pct) },
    { key: 'RES', pct: Number(cfg.res_pct) },
    { key: 'GRO', pct: Number(cfg.gro_pct) },
    { key: 'LIF', pct: Number(cfg.lif_pct) },
    { key: 'LEG', pct: Number(cfg.leg_pct || 0) }
  ];
}

function configFromBucketCents(cents, depositCents) {
  const pct = (key) => Math.round((cents[key] / depositCents) * 10000) / 100;
  // Percent rows must still sum to 100.00 for the CHECK constraint.
  const raw = {
    nec_pct: pct('NEC'),
    vel_pct: pct('VEL'),
    res_pct: pct('RES'),
    gro_pct: pct('GRO'),
    lif_pct: pct('LIF'),
    leg_pct: 0
  };
  const keys = ['nec_pct', 'vel_pct', 'res_pct', 'gro_pct', 'lif_pct'];
  const sum = keys.reduce((s, k) => s + pctToHundredths(raw[k]), 0);
  if (sum !== 10000) {
    const drift = 10000 - sum;
    // Apply hundredths drift to the largest bucket so the stored percents stay valid.
    let largest = keys[0];
    for (const k of keys) {
      if (raw[k] > raw[largest]) largest = k;
    }
    raw[largest] = (pctToHundredths(raw[largest]) + drift) / 100;
  }
  return raw;
}

function splitStandardBusiness(depositCents, cfg = BUSINESS_BUCKETS) {
  return splitCentsByPercents(depositCents, bucketsFromBusinessConfig(cfg));
}

/**
 * Franchisor gross-anchored carve-out.
 * Deposit D = G × franchise_fee_pct.
 * Carve-out share of deposit = gross_carve_out_pct / franchise_fee_pct.
 * Remaining net deposit splits across Operations, Taxes, and Reserves.
 */
function computeFranchisorDepositSplit(input) {
  const depositCents = Number(input && input.depositCents);
  const franchiseFeePct = Number(input && input.franchiseFeePct);
  const grossMarketingPct = Number((input && input.grossMarketingPct) || 0);
  const grossInnovationPct = Number((input && input.grossInnovationPct) || 0);

  assertPositiveCents(depositCents);

  if (!FRANCHISOR_FEE_RATES.includes(franchiseFeePct)) {
    throw new Error('franchiseFeePct must be 6, 5, 4, or 3.');
  }
  if (!Number.isFinite(grossMarketingPct) || grossMarketingPct < 0) {
    throw new Error('grossMarketingPct must be a non-negative number.');
  }
  if (!Number.isFinite(grossInnovationPct) || grossInnovationPct < 0) {
    throw new Error('grossInnovationPct must be a non-negative number.');
  }
  if (grossMarketingPct + grossInnovationPct >= franchiseFeePct) {
    throw new Error(
      'Gross carve-outs must stay below franchise_fee_pct. Carve-outs that equal or exceed the fee are rejected.'
    );
  }

  const feeH = pctToHundredths(franchiseFeePct);
  const mktH = pctToHundredths(grossMarketingPct);
  const innH = pctToHundredths(grossInnovationPct);

  // Exact carve-out cents = D × gross_pct / fee_pct
  const exact = {
    GRO: (depositCents * mktH) / feeH,
    LIF: (depositCents * innH) / feeH
  };
  const carveExact = exact.GRO + exact.LIF;
  const remainderExact = depositCents - carveExact;

  // Remaining buckets keep the standard-business relative weights 40:30:10.
  const remWeights = [
    { key: 'NEC', w: 40 },
    { key: 'VEL', w: 30 },
    { key: 'RES', w: 10 }
  ];
  const remWeightSum = 80;
  exact.NEC = (remainderExact * 40) / remWeightSum;
  exact.VEL = (remainderExact * 30) / remWeightSum;
  exact.RES = (remainderExact * 10) / remWeightSum;
  exact.LEG = 0;

  const keys = ['NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG'];
  const entries = keys.map((key, index) => {
    const value = exact[key] || 0;
    return {
      key,
      index,
      pct: depositCents > 0 ? (value / depositCents) * 100 : 0,
      flooredCents: Math.floor(value + 1e-9),
      remainder: value - Math.floor(value + 1e-9)
    };
  });

  const allocated = entries.reduce((sum, item) => sum + item.flooredCents, 0);
  const leftover = depositCents - allocated;
  assignLeftoverCents(entries, leftover, (item) => item.pct);

  const allocations = {};
  for (const item of entries) allocations[item.key] = item.flooredCents;

  const sum = keys.reduce((s, k) => s + allocations[k], 0);
  if (sum !== depositCents) {
    throw new Error(`Franchisor split drifted by ${sum - depositCents} cents.`);
  }

  return {
    depositCents,
    franchiseFeePct,
    grossMarketingPct,
    grossInnovationPct,
    marketingShareOfDeposit: grossMarketingPct / franchiseFeePct,
    innovationShareOfDeposit: grossInnovationPct / franchiseFeePct,
    allocations,
    labels: BUSINESS_BUCKET_LABELS
  };
}

function healthFloorPct(groupSize) {
  const size = String(groupSize || 'individual').trim().toLowerCase();
  if (size === 'large_group' || size === 'large') return 85;
  if (size === 'small_group' || size === 'small' || size === 'individual') return 80;
  throw new Error('health_insurance group_size must be individual, small_group, or large_group.');
}

function splitHealthInsurance(depositCents, groupSize) {
  const floor = healthFloorPct(groupSize);
  const rest = 100 - floor;
  // Claims/quality is not a live bucket name. Floor sits on Operations (NEC).
  // Remainder is capped at 20% or 15% and split across Taxes, Reserves, Marketing, Innovation
  // using the standard-business relative weights 30:10:10:10.
  const restWeights = [
    { key: 'VEL', w: 30 },
    { key: 'RES', w: 10 },
    { key: 'GRO', w: 10 },
    { key: 'LIF', w: 10 }
  ];
  const weights = [
    { key: 'NEC', pct: floor },
    ...percentsFromWeights(rest, restWeights),
    { key: 'LEG', pct: 0 }
  ];
  // LEG 0 would make percents miss 100; split only the five business buckets.
  const five = weights.filter((item) => item.key !== 'LEG');
  const allocations = splitCentsByPercents(
    depositCents,
    five
  );
  allocations.LEG = 0;
  return { floorPct: floor, restCapPct: rest, allocations };
}

function defaultStatutoryCarveOut(code) {
  if (code === 'cannabis') return 15;
  if (code === 'gaming') return 10;
  if (code === 'telecom') return 5;
  if (code === 'utilities') return 5;
  return 0;
}

function splitStatutory(depositCents, code, carveOutPct) {
  const carve = Number(carveOutPct);
  if (!Number.isFinite(carve) || carve < 0 || carve >= 100) {
    throw new Error('statutory_carve_out_pct must be at least 0 and below 100.');
  }

  // Carve-out is taken first into Taxes (VEL). Cannabis then keeps a heavier tax reserve.
  let taxPct = carve;
  if (code === 'cannabis') {
    taxPct = Math.max(carve, 30);
  }
  if (taxPct >= 100) {
    throw new Error('Tax reserve must stay below 100%.');
  }
  const remainder = 100 - taxPct;
  const other = [
    { key: 'NEC', w: 40 },
    { key: 'RES', w: 10 },
    { key: 'GRO', w: 10 },
    { key: 'LIF', w: 10 }
  ];
  const otherPcts = percentsFromWeights(remainder, other);
  const byKey = Object.fromEntries(otherPcts.map((item) => [item.key, item.pct]));
  const weights = [
    { key: 'NEC', pct: byKey.NEC },
    { key: 'VEL', pct: taxPct },
    { key: 'RES', pct: byKey.RES },
    { key: 'GRO', pct: byKey.GRO },
    { key: 'LIF', pct: byKey.LIF }
  ];
  const allocations = splitCentsByPercents(depositCents, weights);
  allocations.LEG = 0;
  return { carveOutPct: carve, taxReservePct: taxPct, allocations };
}

function normalizePresetCode(code) {
  return String(code || '').trim().toLowerCase();
}

function validatePresetConfig(code, rawConfig) {
  const preset = normalizePresetCode(code);
  if (!ALLOWED_PRESET_CODES.includes(preset)) {
    throw new Error(`Unknown industry_preset_code "${code}".`);
  }
  const config = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
    ? { ...rawConfig }
    : {};

  if (preset === 'standard_business') {
    return {};
  }

  if (preset === 'franchisor') {
    const franchiseFeePct = Number(config.franchise_fee_pct ?? config.franchiseFeePct ?? 6);
    const grossMarketingPct = Number(config.gross_marketing_pct ?? config.grossMarketingPct ?? 1);
    const grossInnovationPct = Number(config.gross_innovation_pct ?? config.grossInnovationPct ?? 0);
    if (!FRANCHISOR_FEE_RATES.includes(franchiseFeePct)) {
      throw new Error('franchise_fee_pct must be 6, 5, 4, or 3.');
    }
    if (grossMarketingPct < 0 || grossInnovationPct < 0) {
      throw new Error('Gross carve-out percentages must be non-negative.');
    }
    if (grossMarketingPct + grossInnovationPct >= franchiseFeePct) {
      throw new Error('Gross carve-outs must stay below franchise_fee_pct.');
    }
    return {
      franchise_fee_pct: franchiseFeePct,
      gross_marketing_pct: grossMarketingPct,
      gross_innovation_pct: grossInnovationPct
    };
  }

  if (preset === 'health_insurance') {
    const groupSize = String(config.group_size || config.groupSize || 'individual')
      .trim()
      .toLowerCase();
    const floor = healthFloorPct(groupSize);
    return {
      group_size: groupSize === 'large' ? 'large_group' : groupSize === 'small' ? 'small_group' : groupSize,
      claims_quality_floor_pct: floor,
      remainder_cap_pct: 100 - floor
    };
  }

  if (preset === 'private_foundation') {
    const annualBaseCents = config.annual_base_cents != null
      ? Math.round(Number(config.annual_base_cents))
      : 10000000;
    if (!Number.isInteger(annualBaseCents) || annualBaseCents <= 0) {
      throw new Error('annual_base_cents must be a positive integer.');
    }
    return {
      irc_section: '4942',
      distribution_floor_pct: 5,
      annual_base_cents: annualBaseCents,
      tracked_separately: true
    };
  }

  if (STATUTORY_CODES.includes(preset)) {
    const carve = Number(
      config.statutory_carve_out_pct ??
        config.statutoryCarveOutPct ??
        defaultStatutoryCarveOut(preset)
    );
    if (!Number.isFinite(carve) || carve < 0 || carve >= 100) {
      throw new Error('statutory_carve_out_pct must be at least 0 and below 100.');
    }
    const out = { statutory_carve_out_pct: carve };
    if (preset === 'cannabis') {
      out.tax_reserve_floor_pct = 30;
      out.irc_section = '280E';
    }
    return out;
  }

  return config;
}

function previewPresetSplit(code, rawConfig, depositCents = SAMPLE_DEPOSIT_CENTS) {
  const preset = normalizePresetCode(code);
  const config = validatePresetConfig(preset, rawConfig);
  assertPositiveCents(depositCents);

  if (preset === 'franchisor') {
    const split = computeFranchisorDepositSplit({
      depositCents,
      franchiseFeePct: config.franchise_fee_pct,
      grossMarketingPct: config.gross_marketing_pct,
      grossInnovationPct: config.gross_innovation_pct
    });
    return {
      preset,
      config,
      depositCents,
      allocations: split.allocations,
      buckets: configFromBucketCents(split.allocations, depositCents),
      franchisor: {
        franchiseFeePct: split.franchiseFeePct,
        marketingShareOfDeposit: split.marketingShareOfDeposit,
        innovationShareOfDeposit: split.innovationShareOfDeposit
      },
      labels: BUSINESS_BUCKET_LABELS
    };
  }

  if (preset === 'health_insurance') {
    const split = splitHealthInsurance(depositCents, config.group_size);
    return {
      preset,
      config,
      depositCents,
      allocations: split.allocations,
      buckets: configFromBucketCents(split.allocations, depositCents),
      health: { floorPct: split.floorPct, restCapPct: split.restCapPct },
      labels: BUSINESS_BUCKET_LABELS
    };
  }

  if (preset === 'private_foundation') {
    const allocations = splitStandardBusiness(depositCents, BUSINESS_BUCKETS);
    const floorCents = Math.round(config.annual_base_cents * 0.05);
    return {
      preset,
      config,
      depositCents,
      allocations,
      buckets: { ...BUSINESS_BUCKETS },
      foundation: {
        distributionFloorPct: 5,
        annualBaseCents: config.annual_base_cents,
        distributionFloorCents: floorCents,
        trackedSeparately: true
      },
      labels: BUSINESS_BUCKET_LABELS
    };
  }

  if (STATUTORY_CODES.includes(preset)) {
    const split = splitStatutory(depositCents, preset, config.statutory_carve_out_pct);
    return {
      preset,
      config,
      depositCents,
      allocations: split.allocations,
      buckets: configFromBucketCents(split.allocations, depositCents),
      statutory: {
        carveOutPct: split.carveOutPct,
        taxReservePct: split.taxReservePct
      },
      labels: BUSINESS_BUCKET_LABELS
    };
  }

  const allocations = splitStandardBusiness(depositCents, BUSINESS_BUCKETS);
  return {
    preset: 'standard_business',
    config: {},
    depositCents,
    allocations,
    buckets: { ...BUSINESS_BUCKETS },
    labels: BUSINESS_BUCKET_LABELS,
    standardNote:
      'standard_business uses BUSINESS_BUCKETS 40/30/10/10/10/0 on NEC/VEL/RES/GRO/LIF/LEG.'
  };
}

function personalBucketsUnchanged() {
  return { ...PERSONAL_BUCKETS };
}

module.exports = {
  ALLOWED_PRESET_CODES,
  FRANCHISOR_FEE_RATES,
  BUSINESS_BUCKET_LABELS,
  SAMPLE_DEPOSIT_CENTS,
  computeFranchisorDepositSplit,
  splitHealthInsurance,
  previewPresetSplit,
  validatePresetConfig,
  normalizePresetCode,
  personalBucketsUnchanged,
  splitCentsByPercents
};
