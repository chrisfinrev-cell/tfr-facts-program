'use strict';

const assert = require('assert');
const {
  normalizeAuthorizedTier,
  isUpgradeTier,
  PRICING_TIER_FOR_AUTHORIZED,
  clearBetaTesterTier
} = require('../lib/cohortTierUpgrade');

assert.strictEqual(normalizeAuthorizedTier('elite'), 'ELITE');
assert.strictEqual(normalizeAuthorizedTier('tfr_elite'), 'ELITE');
assert.strictEqual(normalizeAuthorizedTier('business_bundle'), 'BUSINESS');
assert.strictEqual(normalizeAuthorizedTier('NONE'), 'NONE');
assert.strictEqual(normalizeAuthorizedTier('nope'), null);
assert.strictEqual(isUpgradeTier('ELITE'), true);
assert.strictEqual(isUpgradeTier('NONE'), false);
assert.strictEqual(PRICING_TIER_FOR_AUTHORIZED.ELITE, 'tfr_elite');
assert.strictEqual(PRICING_TIER_FOR_AUTHORIZED.BUSINESS, 'business_bundle');
assert.strictEqual(PRICING_TIER_FOR_AUTHORIZED.NONE, 'free');
assert.strictEqual(typeof clearBetaTesterTier, 'function');

console.log('test-cohort-tier-upgrade: ok');
