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

const DEFAULT_FRANCHISOR_CONFIG = Object.freeze({
  royalty_pct: 6,
  marketing_pct: 0.5,
  innovation_pct: 0.5
});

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

/**
 * Every leftover business cent goes to Operations (NEC).
 */
function assignLeftoverCents(entries, leftover) {
  if (leftover === 0) return;
  const operations = entries.find((entry) => entry.key === 'NEC');
  if (!operations || leftover < 0) {
    throw new Error('Unable to assign leftover cents to Operations.');
  }
  operations.flooredCents += leftover;
}

function roundingAudit(totalCents, floored) {
  const flooredCents = {};
  for (const key of CANONICAL_BUCKET_ORDER) flooredCents[key] = Number(floored[key] || 0);
  const adjustment = totalCents - CANONICAL_BUCKET_ORDER.reduce((sum, key) => sum + flooredCents[key], 0);
  return {
    method: 'floor_remainder_to_operations',
    floored_cents: flooredCents,
    adjustment_bucket: 'NEC',
    adjustment_cents: adjustment
  };
}

function pctToHundredths(value) {
  return Math.round(Number(value) * 100);
}

function assertPositiveCents(depositCents) {
  if (!Number.isInteger(depositCents) || depositCents <= 0) {
    throw new Error('depositCents must be a positive integer.');
  }
}

function percentsFromWeights(totalPct, items) {
  const totalH = pctToHundredths(totalPct);
  const weightSum = items.reduce((sum, item) => sum + item.w, 0);
  const rows = items.map((item) => {
    const exact = (totalH * item.w) / weightSum;
    return { key: item.key, flooredCents: Math.floor(exact + 1e-9) };
  });
  const leftover = totalH - rows.reduce((sum, row) => sum + row.flooredCents, 0);
  assignLeftoverCents(rows, leftover);
  return rows.map((row) => ({ key: row.key, pct: row.flooredCents / 100 }));
}

function splitCentsWithAudit(totalCents, weights) {
  assertPositiveCents(totalCents);
  if (!Number.isSafeInteger(totalCents)) {
    throw new Error('depositCents must be a safe positive integer.');
  }
  const entries = weights.map((item) => {
    const bps = pctToHundredths(item.pct);
    return {
      key: item.key,
      flooredCents: Number((BigInt(totalCents) * BigInt(bps)) / 10000n)
    };
  });

  const bpsSum = weights.reduce((sum, item) => sum + pctToHundredths(item.pct), 0);
  if (bpsSum !== 10000) {
    throw new Error(`Bucket percentages must equal 100.00% (got ${bpsSum / 100}%).`);
  }

  const floored = {};
  for (const item of entries) floored[item.key] = item.flooredCents;
  const rounding = roundingAudit(totalCents, floored);
  assignLeftoverCents(entries, rounding.adjustment_cents);

  const allocations = {};
  for (const item of entries) allocations[item.key] = item.flooredCents;
  return { allocations, rounding };
}

function splitCentsByPercents(totalCents, weights) {
  return splitCentsWithAudit(totalCents, weights).allocations;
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

function splitStandardBusiness(depositCents, cfg = BUSINESS_BUCKETS) {
  return splitCentsByPercents(depositCents, bucketsFromBusinessConfig(cfg));
}

function firstDefined(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function componentHundredths(value, name) {
  const validType = typeof value === 'number' ||
    (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()));
  const n = Number(value);
  if (!validType || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`${name} must be a number from 0 to 100.`);
  }
  const hundredths = Math.round(n * 100);
  if (Math.abs(n * 100 - hundredths) > 1e-7) {
    throw new Error(`${name} must have at most two decimal places.`);
  }
  return hundredths;
}

// Work in thousandths of a percent so any combined Marketing/Innovation
// percentage with two decimals can be divided exactly in half.
function componentThousandths(value, name) {
  const validType = typeof value === 'number' ||
    (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()));
  const n = Number(value);
  if (!validType || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`${name} must be a number from 0 to 100.`);
  }
  const thousandths = Math.round(n * 1000);
  if (Math.abs(n * 1000 - thousandths) > 1e-7) {
    throw new Error(`${name} must have at most three decimal places.`);
  }
  return thousandths;
}

/**
 * All components are percentages of gross sales.
 * Legacy deposits used franchise_fee_pct as the total; its royalty was the
 * portion remaining after Marketing and Innovation.
 */
function normalizeFranchisorConfig(config) {
  const newKeys = ['royalty_pct', 'royaltyPct', 'marketing_pct', 'marketingPct', 'innovation_pct', 'innovationPct', 'marketing_innovation_pct', 'marketingInnovationPct', 'total_franchise_fee_pct', 'totalFranchiseFeePct'];
  const legacyKeys = ['franchise_fee_pct', 'franchiseFeePct', 'gross_marketing_pct', 'grossMarketingPct', 'gross_innovation_pct', 'grossInnovationPct'];
  const hasNew = newKeys.some((key) => config[key] !== undefined);
  const hasLegacy = legacyKeys.some((key) => config[key] !== undefined);
  if (hasNew && hasLegacy) {
    throw new Error('Use either royalty, marketing, and innovation components or the legacy franchise fields, not both.');
  }

  let royalty;
  let marketing;
  let innovation;
  if (hasLegacy) {
    const feeValue = firstDefined(config, ['franchise_fee_pct', 'franchiseFeePct']);
    const mktValue = firstDefined(config, ['gross_marketing_pct', 'grossMarketingPct']);
    const innValue = firstDefined(config, ['gross_innovation_pct', 'grossInnovationPct']);
    const fee = componentHundredths(feeValue == null ? 6 : feeValue, 'franchise_fee_pct');
    marketing = componentHundredths(mktValue == null ? 1 : mktValue, 'gross_marketing_pct') * 10;
    innovation = componentHundredths(innValue == null ? 0 : innValue, 'gross_innovation_pct') * 10;
    royalty = fee * 10 - marketing - innovation;
    if (royalty < 0) {
      throw new Error('Gross carve-outs must not exceed franchise_fee_pct.');
    }
  } else {
    const source = hasNew ? config : DEFAULT_FRANCHISOR_CONFIG;
    const r = firstDefined(source, ['royalty_pct', 'royaltyPct']);
    const m = firstDefined(source, ['marketing_pct', 'marketingPct']);
    const i = firstDefined(source, ['innovation_pct', 'innovationPct']);
    const combined = firstDefined(source, ['marketing_innovation_pct', 'marketingInnovationPct']);
    royalty = componentHundredths(r, 'royalty_pct') * 10;
    if (combined !== undefined) {
      const combinedValue = componentHundredths(combined, 'marketing_innovation_pct') * 10;
      if (m === undefined && i === undefined) {
        marketing = combinedValue / 2;
        innovation = combinedValue / 2;
      } else {
        marketing = componentThousandths(m, 'marketing_pct');
        innovation = componentThousandths(i, 'innovation_pct');
        if (marketing + innovation !== combinedValue) {
          throw new Error('marketing_innovation_pct must equal marketing_pct + innovation_pct.');
        }
      }
    } else {
      marketing = componentThousandths(m, 'marketing_pct');
      innovation = componentThousandths(i, 'innovation_pct');
    }
  }

  const total = royalty + marketing + innovation;
  if (total <= 0 || total > 100000) {
    throw new Error('total_franchise_fee_pct must be greater than 0 and at most 100.');
  }
  const suppliedTotal = firstDefined(config, ['total_franchise_fee_pct', 'totalFranchiseFeePct']);
  if (suppliedTotal !== undefined &&
      componentThousandths(suppliedTotal, 'total_franchise_fee_pct') !== total) {
    throw new Error('total_franchise_fee_pct must equal royalty_pct + marketing_pct + innovation_pct.');
  }

  return {
    royalty_pct: royalty / 1000,
    marketing_pct: marketing / 1000,
    innovation_pct: innovation / 1000,
    total_franchise_fee_pct: total / 1000
  };
}

function franchiseThousandths(value) {
  return BigInt(Math.round(Number(value) * 1000));
}

// Royalty is divided using the existing relative weights 40:30:10.
function franchiseNumerators(config) {
  const r = franchiseThousandths(config.royalty_pct);
  const m = franchiseThousandths(config.marketing_pct);
  const i = franchiseThousandths(config.innovation_pct);
  return {
    denominator: (r + m + i) * 80n,
    weights: {
      NEC: r * 40n,
      VEL: r * 30n,
      RES: r * 10n,
      GRO: m * 80n,
      LIF: i * 80n,
      LEG: 0n
    }
  };
}

function distributeFranchise(amount, numeratorScale, denominator, weights) {
  const floored = {};
  for (const key of CANONICAL_BUCKET_ORDER) {
    floored[key] = Number((BigInt(amount) * numeratorScale * weights[key]) / denominator);
  }
  return floored;
}

function finishFranchise(totalCents, floored) {
  const rounding = roundingAudit(totalCents, floored);
  const allocations = { ...rounding.floored_cents };
  allocations.NEC += rounding.adjustment_cents;
  return { allocations, rounding };
}

function franchiseBucketConfig(config) {
  const { denominator, weights } = franchiseNumerators(config);
  const floored = distributeFranchise(10000, 1n, denominator, weights);
  const { allocations } = finishFranchise(10000, floored);
  const out = {};
  for (const key of CANONICAL_BUCKET_ORDER) out[`${key.toLowerCase()}_pct`] = allocations[key] / 100;
  return out;
}

/**
 * Franchisor gross-anchored carve-out.
 * Deposit D = G × total_franchise_fee_pct.
 * If grossCents is supplied, D is the nearest cent (half up).
 */
function computeFranchisorDepositSplit(input) {
  input = input || {};
  const hasGross = input.grossCents !== undefined && input.grossCents !== null;
  if (hasGross && input.depositCents !== undefined && input.depositCents !== null) {
    throw new Error('Provide either grossCents or depositCents, not both.');
  }

  const config = normalizeFranchisorConfig(input);
  const totalH = franchiseThousandths(config.total_franchise_fee_pct);
  const { denominator, weights } = franchiseNumerators(config);

  let depositCents;
  let floored;
  let grossCents = null;
  let grossConversion = null;
  if (hasGross) {
    grossCents = input.grossCents;
    if (!Number.isSafeInteger(grossCents) || grossCents <= 0) {
      throw new Error('grossCents must be a positive integer.');
    }
    const grossFeeNumerator = BigInt(grossCents) * totalH;
    depositCents = Number((grossFeeNumerator + 50000n) / 100000n);
    if (depositCents <= 0) {
      throw new Error('Gross sales produce a franchise fee smaller than one cent.');
    }
    // Compute each bucket directly from gross sales.
    floored = distributeFranchise(grossCents, 1n, 80n * 100000n, weights);
    grossConversion = {
      gross_cents: grossCents,
      exact_fee_cents: Number(grossFeeNumerator) / 100000,
      deposit_cents: depositCents,
      conversion_adjustment_cents: depositCents - Number(grossFeeNumerator) / 100000,
      method: 'nearest_cent_half_up'
    };
  } else {
    depositCents = input.depositCents;
    if (!Number.isSafeInteger(depositCents) || depositCents <= 0) {
      throw new Error('depositCents must be a positive integer.');
    }
    floored = distributeFranchise(depositCents, 1n, denominator, weights);
  }

  const { allocations, rounding } = finishFranchise(depositCents, floored);
  if (rounding.adjustment_cents < 0) {
    throw new Error('Franchisor split exceeded the deposit.');
  }

  return {
    depositCents,
    grossCents,
    components: config,
    franchiseFeePct: config.total_franchise_fee_pct,
    grossMarketingPct: config.marketing_pct,
    grossInnovationPct: config.innovation_pct,
    royaltyShareOfDeposit: config.royalty_pct / config.total_franchise_fee_pct,
    marketingShareOfDeposit: config.marketing_pct / config.total_franchise_fee_pct,
    innovationShareOfDeposit: config.innovation_pct / config.total_franchise_fee_pct,
    allocations,
    audit: {
      version: 'franchise_components_v2',
      basis: hasGross ? 'gross_sales' : 'franchise_deposit',
      components: { ...config },
      marketing_innovation_pct: (Math.round(config.marketing_pct * 1000) + Math.round(config.innovation_pct * 1000)) / 1000,
      royalty_split_weights: { NEC: 40, VEL: 30, RES: 10 },
      gross_conversion: grossConversion,
      rounding,
      allocations: { ...allocations }
    },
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
  const restRows = restWeights.map((item) => ({
    key: item.key,
    pct: Math.floor((pctToHundredths(rest) * item.w) / 60) / 100
  }));
  const restSum = restRows.reduce((sum, item) => sum + pctToHundredths(item.pct), 0);
  const weights = [
    { key: 'NEC', pct: (pctToHundredths(floor) + pctToHundredths(rest) - restSum) / 100 },
    ...restRows,
    { key: 'LEG', pct: 0 }
  ];
  // LEG 0 would make percents miss 100; split only the five business buckets.
  const five = weights.filter((item) => item.key !== 'LEG');
  const allocations = splitCentsByPercents(
    depositCents,
    five
  );
  allocations.LEG = 0;
  return { floorPct: floor, restCapPct: rest, allocations, weights };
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
  return { carveOutPct: carve, taxReservePct: taxPct, allocations, weights };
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
    return normalizeFranchisorConfig(config);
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

function previewPresetSplit(code, rawConfig, depositCents = SAMPLE_DEPOSIT_CENTS, options = {}) {
  const preset = normalizePresetCode(code);
  const config = validatePresetConfig(preset, rawConfig);
  const hasGross = options && options.grossCents !== undefined && options.grossCents !== null;
  if (hasGross && preset !== 'franchisor') {
    throw new Error('grossCents is supported only for the franchisor preset.');
  }
  if (!hasGross) assertPositiveCents(depositCents);

  const base = { preset, config, depositCents };
  let result;
  if (preset === 'franchisor') {
    const split = computeFranchisorDepositSplit({
      ...config,
      ...(hasGross ? { grossCents: options.grossCents } : { depositCents })
    });
    return {
      ...base,
      depositCents: split.depositCents,
      allocations: split.allocations,
      buckets: franchiseBucketConfig(config),
      franchisor: {
        ...config,
        franchiseFeePct: split.franchiseFeePct,
        marketing_innovation_pct: split.audit.marketing_innovation_pct,
        royaltyShareOfDeposit: split.royaltyShareOfDeposit,
        marketingShareOfDeposit: split.marketingShareOfDeposit,
        innovationShareOfDeposit: split.innovationShareOfDeposit
      },
      audit: split.audit,
      labels: BUSINESS_BUCKET_LABELS
    };
  }

  let weights;
  let extra = {};
  let buckets;
  if (preset === 'health_insurance') {
    const split = splitHealthInsurance(depositCents, config.group_size);
    weights = split.weights;
    extra = { health: { floorPct: split.floorPct, restCapPct: split.restCapPct } };
  } else if (preset === 'private_foundation') {
    weights = bucketsFromBusinessConfig(BUSINESS_BUCKETS);
    buckets = { ...BUSINESS_BUCKETS };
    extra = {
      foundation: {
        distributionFloorPct: 5,
        annualBaseCents: config.annual_base_cents,
        distributionFloorCents: Math.round(config.annual_base_cents * 0.05),
        trackedSeparately: true
      }
    };
  } else if (STATUTORY_CODES.includes(preset)) {
    const split = splitStatutory(depositCents, preset, config.statutory_carve_out_pct);
    weights = split.weights;
    extra = {
      statutory: {
        carveOutPct: split.carveOutPct,
        taxReservePct: split.taxReservePct
      }
    };
  } else {
    weights = bucketsFromBusinessConfig(BUSINESS_BUCKETS);
    buckets = { ...BUSINESS_BUCKETS };
    extra = {
      standardNote:
        'standard_business uses BUSINESS_BUCKETS 40/30/10/10/10/0 on NEC/VEL/RES/GRO/LIF/LEG.'
    };
  }

  const split = splitCentsWithAudit(depositCents, weights);
  const allocations = { ...split.allocations, LEG: 0 };
  if (!buckets) {
    buckets = {};
    for (const key of CANONICAL_BUCKET_ORDER) {
      const weight = weights.find((item) => item.key === key);
      buckets[`${key.toLowerCase()}_pct`] = weight ? Number(weight.pct) : 0;
    }
  }
  result = {
    ...base,
    allocations,
    buckets,
    ...extra,
    audit: {
      version: 'business_presets_v2',
      basis: 'deposit',
      components: { ...config },
      rounding: split.rounding,
      allocations: { ...allocations }
    },
    labels: BUSINESS_BUCKET_LABELS
  };
  return result;
}

function personalBucketsUnchanged() {
  return { ...PERSONAL_BUCKETS };
}

module.exports = {
  ALLOWED_PRESET_CODES,
  DEFAULT_FRANCHISOR_CONFIG,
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
