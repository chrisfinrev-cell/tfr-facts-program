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

  it('allows legacy carve-outs that equal the fee, leaving no royalty', () => {
    const split = computeFranchisorDepositSplit({
      depositCents: 100000,
      franchiseFeePct: 6,
      grossMarketingPct: 4,
      grossInnovationPct: 2
    });
    assert.equal(split.components.royalty_pct, 0);
    assert.equal(sumAlloc(split.allocations), 100000);
  });

  it('rejects carve-outs that exceed the fee', () => {
    assert.throws(
      () => computeFranchisorDepositSplit({
        depositCents: 100000,
        franchiseFeePct: 3,
        grossMarketingPct: 2,
        grossInnovationPct: 2
      }),
      /must not exceed franchise_fee_pct/
    );
  });
});

describe('configurable franchise components', () => {
  const components = { royalty_pct: 6, marketing_pct: 1, innovation_pct: 1 };

  it('defaults to 6% royalty plus 1% combined Marketing and Innovation', () => {
    const expected = { NEC: 300000, VEL: 225000, RES: 75000, GRO: 50000, LIF: 50000, LEG: 0 };
    for (const config of [{}, { royalty_pct: 6, marketing_innovation_pct: 1 }, { royalty_pct: 6, marketing_pct: 0.5, innovation_pct: 0.5 }]) {
      const p = previewPresetSplit('franchisor', config, undefined, { grossCents: 10000000 });
      assert.deepEqual(p.config, { royalty_pct: 6, marketing_pct: 0.5, innovation_pct: 0.5, total_franchise_fee_pct: 7 });
      assert.equal(p.depositCents, 700000);
      assert.deepEqual(p.allocations, expected);
      assert.equal(p.audit.marketing_innovation_pct, 1);
      assert.equal(p.audit.rounding.adjustment_cents, 0);
    }
    const deposit = previewPresetSplit('franchisor', {}, 700000);
    assert.deepEqual(deposit.allocations, expected);
  });

  it('splits a custom combined percentage evenly and allows uneven components', () => {
    const even = previewPresetSplit('franchisor', { royalty_pct: 6, marketing_innovation_pct: 1.01 }, undefined, { grossCents: 10000000 });
    assert.equal(even.config.marketing_pct, 0.505);
    assert.equal(even.config.innovation_pct, 0.505);
    assert.equal(even.config.total_franchise_fee_pct, 7.01);
    assert.equal(even.allocations.GRO, 50500);
    assert.equal(even.allocations.LIF, 50500);

    const uneven = previewPresetSplit('franchisor', { royalty_pct: 6, marketing_pct: 0.7, innovation_pct: 0.3, marketing_innovation_pct: 1 }, undefined, { grossCents: 10000000 });
    assert.equal(uneven.allocations.GRO, 70000);
    assert.equal(uneven.allocations.LIF, 30000);
    assert.throws(() => previewPresetSplit('franchisor', { royalty_pct: 6, marketing_pct: 1, innovation_pct: 1, marketing_innovation_pct: 1 }));
    assert.throws(() => previewPresetSplit('franchisor', { royalty_pct: 6, marketing_pct: 1, marketing_innovation_pct: 1 }));
  });

  it('adds explicit gross components and allocates gross sales', () => {
    const p = previewPresetSplit('franchisor', components, undefined, { grossCents: 10000000 });
    assert.deepEqual(p.config, { ...components, total_franchise_fee_pct: 8 });
    assert.equal(p.depositCents, 800000);
    assert.deepEqual(p.allocations, { NEC: 300000, VEL: 225000, RES: 75000, GRO: 100000, LIF: 100000, LEG: 0 });
    assert.deepEqual(p.audit.components, p.config);
    assert.equal(p.audit.rounding.adjustment_cents, 0);
  });

  it('keeps Marketing and Innovation independent when royalty changes', () => {
    const a = previewPresetSplit('franchisor', components, undefined, { grossCents: 10000000 });
    const b = previewPresetSplit('franchisor', { ...components, royalty_pct: 7.25 }, undefined, { grossCents: 10000000 });
    assert.equal(b.config.total_franchise_fee_pct, 9.25);
    assert.equal(a.allocations.GRO, b.allocations.GRO);
    assert.equal(a.allocations.LIF, b.allocations.LIF);
  });

  it('routes every leftover cent to Operations and records the adjustment', () => {
    for (const amount of [1, 2, 3, 7, 99, 101, 1001, 99999, 100003]) {
      for (const code of ['standard_business', 'franchisor', 'health_insurance', 'private_foundation', 'telecom', 'utilities', 'gaming', 'cannabis']) {
        const p = previewPresetSplit(code, {}, amount);
        const r = p.audit.rounding;
        assert.equal(sumAlloc(p.allocations), amount);
        assert.equal(p.allocations.NEC, r.floored_cents.NEC + r.adjustment_cents);
        for (const key of ['VEL', 'RES', 'GRO', 'LIF', 'LEG']) assert.equal(p.allocations[key], r.floored_cents[key]);
        assert.equal(r.adjustment_bucket, 'NEC');
        assert.ok(r.adjustment_cents >= 0);
        const pct = Object.values(p.buckets).reduce((sum, v) => sum + Math.round(v * 100), 0);
        assert.equal(pct, 10000);
      }
      const g = previewPresetSplit('franchisor', components, undefined, { grossCents: amount * 100 });
      assert.equal(sumAlloc(g.allocations), g.depositCents);
      assert.equal(g.allocations.NEC, g.audit.rounding.floored_cents.NEC + g.audit.rounding.adjustment_cents);
    }
  });

  it('converts legacy configurations without changing their meaning', () => {
    const p = previewPresetSplit('franchisor', { franchise_fee_pct: 6, gross_marketing_pct: 1, gross_innovation_pct: 0 });
    assert.deepEqual(p.config, { royalty_pct: 5, marketing_pct: 1, innovation_pct: 0, total_franchise_fee_pct: 6 });
  });

  it('rejects invalid components and inconsistent totals', () => {
    const invalid = [
      { royalty_pct: 0, marketing_pct: 0, innovation_pct: 0 },
      { royalty_pct: -1, marketing_pct: 1, innovation_pct: 1 },
      { royalty_pct: 99, marketing_pct: 1, innovation_pct: 1 },
      { royalty_pct: 6, marketing_pct: 'abc', innovation_pct: 1 },
      { royalty_pct: 6, marketing_pct: null, innovation_pct: 1 },
      { royalty_pct: 6, marketing_pct: 1.0001, innovation_pct: 1 },
      { royalty_pct: 6.001, marketing_pct: 0.5, innovation_pct: 0.5 },
      { royalty_pct: 6, marketing_pct: 1 },
      { ...components, total_franchise_fee_pct: 7 },
      { ...components, franchise_fee_pct: 6 }
    ];
    for (const config of invalid) {
      assert.throws(() => previewPresetSplit('franchisor', config), JSON.stringify(config));
    }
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

  it('gives leftover cents to Operations even when another bucket is larger', () => {
    const preview = previewPresetSplit('standard_business', {}, 1);
    assert.equal(preview.allocations.NEC, 1);
    assert.equal(sumAlloc(preview.allocations), 1);

    const split = previewPresetSplit('franchisor', { royalty_pct: 1, marketing_pct: 3, innovation_pct: 3 }, 7);
    assert.deepEqual(split.audit.rounding.floored_cents, { NEC: 0, VEL: 0, RES: 0, GRO: 3, LIF: 3, LEG: 0 });
    assert.equal(split.allocations.NEC, 1);
    assert.equal(split.audit.rounding.adjustment_cents, 1);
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
    assert.match(ui, /Gross Royalty %/);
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
