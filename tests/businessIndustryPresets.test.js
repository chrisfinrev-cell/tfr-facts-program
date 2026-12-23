'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  computeFranchisorDepositSplit,
  previewPresetSplit,
  splitHealthInsurance
} = require('../utils/businessIndustryPresets');
const provisioner = require('../lib/workspaceProvisioner');

function sumAlloc(allocations) {
  return ['NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG'].reduce(
    (sum, key) => sum + Number(allocations[key] || 0),
    0
  );
}

describe('franchisor gross-anchored carve-out', () => {
  const depositCents = 100003;

  for (const fee of [6, 5, 4, 3]) {
    it(`splits a 1% gross carve-out at ${fee}% fee with zero penny drift`, () => {
      const split = computeFranchisorDepositSplit({
        depositCents,
        franchiseFeePct: fee,
        grossMarketingPct: 1,
        grossInnovationPct: 0
      });

      assert.equal(split.marketingShareOfDeposit, 1 / fee);
      assert.equal(sumAlloc(split.allocations), depositCents);
      assert.equal(split.allocations.LEG, 0);
      assert.ok(split.allocations.GRO > 0);
      assert.equal(split.allocations.LIF, 0);

      const expectedShare = 1 / fee;
      const marketingCents = split.allocations.GRO;
      const share = marketingCents / depositCents;
      assert.ok(Math.abs(share - expectedShare) < 0.0001);
    });
  }

  it('uses 16.67% of deposit for a 1% gross carve-out at a 6% fee', () => {
    const split = computeFranchisorDepositSplit({
      depositCents: 100000,
      franchiseFeePct: 6,
      grossMarketingPct: 1,
      grossInnovationPct: 0
    });
    assert.equal(Number((split.marketingShareOfDeposit * 100).toFixed(2)), 16.67);
    assert.equal(sumAlloc(split.allocations), 100000);
  });

  it('uses 33.33% of deposit for a 1% gross carve-out at a 3% fee', () => {
    const split = computeFranchisorDepositSplit({
      depositCents: 100000,
      franchiseFeePct: 3,
      grossMarketingPct: 1,
      grossInnovationPct: 0
    });
    assert.equal(Number((split.marketingShareOfDeposit * 100).toFixed(2)), 33.33);
    assert.equal(sumAlloc(split.allocations), 100000);
  });

  it('rejects carve-outs that equal the fee', () => {
    assert.throws(
      () => computeFranchisorDepositSplit({
        depositCents: 100000,
        franchiseFeePct: 6,
        grossMarketingPct: 4,
        grossInnovationPct: 2
      }),
      /below franchise_fee_pct/
    );
  });

  it('rejects carve-outs that exceed the fee', () => {
    assert.throws(
      () => computeFranchisorDepositSplit({
        depositCents: 100000,
        franchiseFeePct: 3,
        grossMarketingPct: 2,
        grossInnovationPct: 2
      }),
      /below franchise_fee_pct/
    );
  });
});

describe('health insurance floors', () => {
  it('keeps an 80% claims/quality floor for individual and small group', () => {
    for (const group of ['individual', 'small_group']) {
      const split = splitHealthInsurance(100000, group);
      assert.equal(split.floorPct, 80);
      assert.equal(split.restCapPct, 20);
      assert.ok(split.allocations.NEC >= 80000);
      const rest = split.allocations.VEL + split.allocations.RES + split.allocations.GRO + split.allocations.LIF;
      assert.ok(rest <= 20000);
      assert.equal(sumAlloc(split.allocations), 100000);
    }
  });

  it('keeps an 85% claims/quality floor for large group', () => {
    const split = splitHealthInsurance(100000, 'large_group');
    assert.equal(split.floorPct, 85);
    assert.equal(split.restCapPct, 15);
    assert.ok(split.allocations.NEC >= 85000);
    const rest = split.allocations.VEL + split.allocations.RES + split.allocations.GRO + split.allocations.LIF;
    assert.ok(rest <= 15000);
    assert.equal(sumAlloc(split.allocations), 100000);
  });
});

describe('personal workspace buckets stay unchanged', () => {
  it('keeps the personal 6-bucket standard', () => {
    assert.deepEqual(provisioner.PERSONAL_BUCKETS, {
      nec_pct: 50.0,
      vel_pct: 10.0,
      res_pct: 10.0,
      gro_pct: 10.0,
      lif_pct: 10.0,
      leg_pct: 10.0
    });
  });

  it('uses the confirmed standard business split 40/30/10/10/10 with LEG at 0', () => {
    assert.deepEqual(provisioner.BUSINESS_BUCKETS, {
      nec_pct: 40.0,
      vel_pct: 30.0,
      res_pct: 10.0,
      gro_pct: 10.0,
      lif_pct: 10.0,
      leg_pct: 0.0
    });
    const preview = previewPresetSplit('standard_business', {}, 100000);
    assert.equal(preview.buckets.nec_pct, 40);
    assert.equal(preview.buckets.vel_pct, 30);
    assert.equal(preview.buckets.res_pct, 10);
    assert.equal(preview.buckets.gro_pct, 10);
    assert.equal(preview.buckets.lif_pct, 10);
    assert.equal(preview.buckets.leg_pct, 0);
    assert.equal(preview.allocations.NEC, 40000);
    assert.equal(preview.allocations.VEL, 30000);
    assert.equal(preview.allocations.RES, 10000);
    assert.equal(preview.allocations.GRO, 10000);
    assert.equal(preview.allocations.LIF, 10000);
    assert.equal(preview.allocations.LEG, 0);
  });
});

describe('deposit cent totals', () => {
  it('keeps every preset deposit equal to amount_cents with zero unallocated pennies', () => {
    const amounts = [1, 2, 3, 7, 99, 101, 999, 1000, 10001, 99999, 100000, 100001, 100003, 123457];
    const cases = [
      ['standard_business', {}],
      ['franchisor', { franchise_fee_pct: 6, gross_marketing_pct: 1, gross_innovation_pct: 0 }],
      ['franchisor', { franchise_fee_pct: 5, gross_marketing_pct: 1, gross_innovation_pct: 1 }],
      ['franchisor', { franchise_fee_pct: 4, gross_marketing_pct: 1, gross_innovation_pct: 0 }],
      ['franchisor', { franchise_fee_pct: 3, gross_marketing_pct: 1, gross_innovation_pct: 0 }],
      ['health_insurance', { group_size: 'individual' }],
      ['health_insurance', { group_size: 'small_group' }],
      ['health_insurance', { group_size: 'large_group' }],
      ['private_foundation', {}],
      ['telecom', {}],
      ['utilities', {}],
      ['gaming', {}],
      ['cannabis', {}]
    ];

    for (const amountCents of amounts) {
      for (const [code, config] of cases) {
        const preview = previewPresetSplit(code, config, amountCents);
        const allocated = sumAlloc(preview.allocations);
        assert.equal(
          allocated,
          amountCents,
          `${code} allocated ${allocated} of ${amountCents}`
        );
        assert.equal(amountCents - allocated, 0);
      }
    }
  });

  it('gives leftover cents to the largest configured percentage, then canonical order', () => {
    const preview = previewPresetSplit('standard_business', {}, 1);
    assert.equal(preview.allocations.NEC, 1);
    assert.equal(sumAlloc(preview.allocations), 1);

    const tied = previewPresetSplit('standard_business', {}, 7);
    assert.equal(sumAlloc(tied.allocations), 7);
    // 7 cents at 40/30/10/10/10 floors to 2/2/0/0/0; the 3 leftover cents go to Operations.
    assert.equal(tied.allocations.NEC, 5);
  });
});

describe('migration and UI wiring', () => {
  it('ships a JS migration that migrate.js will run', () => {
    const file = path.join(__dirname, '../migrations/20261220010000_workspace_industry_presets.js');
    const migration = require(file);
    assert.equal(migration.name, 'workspace_industry_presets');
    assert.equal(typeof migration.up, 'function');
    const migrateSrc = fs.readFileSync(path.join(__dirname, '../migrate.js'), 'utf8');
    assert.match(migrateSrc, /f\.endsWith\('\.js'\)/);
  });

  it('adds the selector to business setup and settings pages', () => {
    const dash = fs.readFileSync(path.join(__dirname, '../public/business-pro-dashboard.html'), 'utf8');
    const onboard = fs.readFileSync(path.join(__dirname, '../public/business-pro-onboarding.html'), 'utf8');
    const ui = fs.readFileSync(path.join(__dirname, '../public/js/business-industry-presets.js'), 'utf8');
    assert.match(dash, /facts-industry-preset-root/);
    assert.match(onboard, /facts-industry-preset-root/);
    assert.match(ui, /Franchise Fee %/);
    assert.match(ui, /Gross Marketing %/);
    assert.match(ui, /Gross Innovation %/);
    assert.match(ui, /min-height: 44px/);
    assert.doesNotMatch(ui, /\bAI\b/);
    assert.match(dash, /key: 'operations'[\s\S]*default: 40/);
    assert.match(dash, /key: 'reserves'[\s\S]*default: 10/);
    assert.match(dash, /key: 'taxes'[\s\S]*default: 30/);
    assert.match(dash, /key: 'marketing'[\s\S]*default: 10/);
    assert.match(dash, /key: 'innovation'[\s\S]*default: 10/);
  });
});
