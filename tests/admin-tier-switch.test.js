'use strict';

const assert = require('assert');
const {
  PRICING_TIER_HIERARCHY,
  normalizePricingTier,
  getAdminSwitchTiers,
  buildTierCatalogPayload,
  pricingTierFromUiKey,
} = require('../lib/pricingTierCatalog');

describe('pricingTierCatalog', () => {
  it('includes all live workspace + marketing tiers', () => {
    const expected = [
      'free',
      'individual_pro',
      'tfr_pro',
      'business_core',
      'business_bundle',
      'tfr_elite',
      'sovereign_executive',
    ];
    assert.deepStrictEqual([...PRICING_TIER_HIERARCHY], expected);
  });

  it('normalizes legacy UI aliases', () => {
    assert.strictEqual(normalizePricingTier('individual'), 'individual_pro');
    assert.strictEqual(normalizePricingTier('family'), 'tfr_pro');
    assert.strictEqual(normalizePricingTier('BUSINESS'), 'business_bundle');
    assert.strictEqual(normalizePricingTier('business_core'), 'business_core');
    assert.strictEqual(normalizePricingTier('sovereign'), 'sovereign_executive');
  });

  it('exposes one admin switch row per hierarchy tier', () => {
    const rows = getAdminSwitchTiers();
    assert.strictEqual(rows.length, PRICING_TIER_HIERARCHY.length);
    const keys = new Set(rows.map((r) => r.uiKey));
    assert.strictEqual(keys.size, rows.length);
  });

  it('maps UI keys to canonical pricing tiers', () => {
    assert.strictEqual(pricingTierFromUiKey('elite'), 'tfr_elite');
    assert.strictEqual(pricingTierFromUiKey('business_core'), 'business_core');
    assert.strictEqual(buildTierCatalogPayload().admin_switch_tiers.length, PRICING_TIER_HIERARCHY.length);
  });
});

describe('admin set-tier unchanged detection', () => {
  it('treats matching canonical tiers as unchanged', () => {
    const previous = normalizePricingTier('tfr_pro');
    const next = normalizePricingTier('family');
    assert.strictEqual(previous, next);
  });
});