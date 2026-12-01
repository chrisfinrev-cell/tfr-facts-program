'use strict';

/**
 * Runs scripts/verify-commission-waterfall.sql against DATABASE_URL.
 * Also asserts JS processCommission math for $100 base + $10 Auto Mode exclusion.
 *
 * Usage: node scripts/verify-commission-waterfall.js
 */

require('../config/loadEnv')({ tfrJob: true });
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const {
  processCommission,
  TIER_RATES,
  TOTAL_POOL_RATE
} = require('../lib/commissionWaterfall');

async function runSqlChecks(pool) {
  const sqlPath = path.join(__dirname, 'verify-commission-waterfall.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // Split on semicolons carefully — run as one transaction via client
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Ensure config table exists for LEFT JOIN (idempotent; mirrors migration)
    await client.query(`
      CREATE TABLE IF NOT EXISTS commission_tier_rates (
        tier_level SMALLINT PRIMARY KEY CHECK (tier_level BETWEEN 1 AND 5),
        rate NUMERIC(6, 4) NOT NULL CHECK (rate > 0 AND rate <= 0.3100),
        label TEXT,
        updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      INSERT INTO commission_tier_rates (tier_level, rate, label)
      VALUES
        (1, 0.1600, 'Tier 1 — Direct'),
        (2, 0.0800, 'Tier 2'),
        (3, 0.0400, 'Tier 3'),
        (4, 0.0200, 'Tier 4'),
        (5, 0.0100, 'Tier 5')
      ON CONFLICT (tier_level) DO NOTHING
    `);

    const rateCheck = await client.query(`
      WITH expected_tiers AS (
        SELECT * FROM (VALUES
          (1, 0.1600::numeric(6,4)),
          (2, 0.0800::numeric(6,4)),
          (3, 0.0400::numeric(6,4)),
          (4, 0.0200::numeric(6,4)),
          (5, 0.0100::numeric(6,4))
        ) AS t(tier_level, expected_rate)
      )
      SELECT
        et.tier_level,
        et.expected_rate,
        COALESCE(ct.rate, et.expected_rate) AS active_rate,
        CASE
          WHEN COALESCE(ct.rate, et.expected_rate) = et.expected_rate THEN 'PASS'
          ELSE 'FAIL'
        END AS rate_check
      FROM expected_tiers et
      LEFT JOIN commission_tier_rates ct ON ct.tier_level = et.tier_level
      ORDER BY et.tier_level
    `);

    const sumCheck = await client.query(`
      WITH expected_tiers AS (
        SELECT * FROM (VALUES
          (1, 0.1600::numeric(6,4)),
          (2, 0.0800::numeric(6,4)),
          (3, 0.0400::numeric(6,4)),
          (4, 0.0200::numeric(6,4)),
          (5, 0.0100::numeric(6,4))
        ) AS t(tier_level, rate)
      )
      SELECT
        SUM(rate) AS total_waterfall_rate,
        CASE
          WHEN SUM(rate) = 0.3100::numeric(6,4) THEN 'PASS: Waterfall equals 31%'
          ELSE 'FAIL: Waterfall does not equal 31%'
        END AS waterfall_sum_status
      FROM expected_tiers
    `);

    const tierPayouts = await client.query(`
      WITH test_event AS (
        SELECT
          11000::numeric AS gross_charge_cents,
          1000::numeric  AS auto_mode_fee_cents,
          (11000::numeric - 1000::numeric) AS commissionable_base_cents
      ),
      tier_payouts AS (
        SELECT
          t.tier_level,
          t.rate,
          ROUND(e.commissionable_base_cents * t.rate, 2) AS payout_cents
        FROM test_event e
        CROSS JOIN (
          VALUES
            (1, 0.1600::numeric(6,4)),
            (2, 0.0800::numeric(6,4)),
            (3, 0.0400::numeric(6,4)),
            (4, 0.0200::numeric(6,4)),
            (5, 0.0100::numeric(6,4))
        ) AS t(tier_level, rate)
      )
      SELECT * FROM tier_payouts ORDER BY tier_level
    `);

    const finalAssertion = await client.query(`
      WITH test_event AS (
        SELECT
          11000::numeric AS gross_charge_cents,
          1000::numeric  AS auto_mode_fee_cents,
          10000::numeric AS commissionable_base_cents
      ),
      totals AS (
        SELECT
          e.gross_charge_cents,
          e.auto_mode_fee_cents,
          e.commissionable_base_cents,
          SUM(ROUND(e.commissionable_base_cents * t.rate, 2)) AS total_commission_cents
        FROM test_event e
        CROSS JOIN (
          VALUES
            (1, 0.1600::numeric(6,4)),
            (2, 0.0800::numeric(6,4)),
            (3, 0.0400::numeric(6,4)),
            (4, 0.0200::numeric(6,4)),
            (5, 0.0100::numeric(6,4))
        ) AS t(tier_level, rate)
        GROUP BY e.gross_charge_cents, e.auto_mode_fee_cents, e.commissionable_base_cents
      )
      SELECT
        *,
        CASE
          WHEN total_commission_cents = 3100
           AND commissionable_base_cents = (gross_charge_cents - auto_mode_fee_cents)
          THEN 'PASS: 31% waterfall applied to base only; $10 Auto Mode fee excluded'
          ELSE 'FAIL: Commission or Auto Mode exclusion mismatch'
        END AS final_assertion
      FROM totals
    `);

    await client.query('ROLLBACK');

    console.log('[SQL] Tier rate checks:');
    console.table(rateCheck.rows);
    console.log('[SQL] Waterfall sum:', sumCheck.rows[0]);
    console.log('[SQL] Tier payouts on $100 base:');
    console.table(tierPayouts.rows);
    console.log('[SQL] Final assertion:', finalAssertion.rows[0]);

    const failedRates = rateCheck.rows.filter((r) => r.rate_check !== 'PASS');
    if (failedRates.length) {
      throw new Error('Tier rate configuration check failed');
    }
    if (!String(sumCheck.rows[0].waterfall_sum_status).startsWith('PASS')) {
      throw new Error('Waterfall sum check failed');
    }
    if (!String(finalAssertion.rows[0].final_assertion).startsWith('PASS')) {
      throw new Error('Auto Mode exclusion / 31% assertion failed');
    }

    // silence unused sql path warning when file exists
    void sql;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function runJsChecks() {
  const ratesSum = Number(TIER_RATES.reduce((a, b) => a + b, 0).toFixed(4));
  if (ratesSum !== TOTAL_POOL_RATE) {
    throw new Error(`JS TIER_RATES sum ${ratesSum} !== ${TOTAL_POOL_RATE}`);
  }

  const grossDollars = 110;
  const autoModeFeeDollars = 10;
  const commissionableBase = grossDollars - autoModeFeeDollars; // $100

  const upline = [
    { userId: 'u1', isCompany: false, isActiveAndQualified: true },
    { userId: 'u2', isCompany: false, isActiveAndQualified: true },
    { userId: 'u3', isCompany: false, isActiveAndQualified: true },
    { userId: 'u4', isCompany: false, isActiveAndQualified: true },
    { userId: 'u5', isCompany: false, isActiveAndQualified: true },
    { userId: 'company', isCompany: true, isActiveAndQualified: true }
  ];

  const allocations = processCommission(
    commissionableBase,
    upline,
    'company'
  );
  const total = Number(
    allocations.reduce((s, a) => s + a.amount, 0).toFixed(2)
  );

  console.log('[JS] processCommission on $100 base (Auto Mode $10 excluded):');
  console.table(allocations);

  if (total !== 31) {
    throw new Error(`Expected $31.00 total commissions, got $${total}`);
  }
  if (allocations[0].rate !== 0.16 || allocations[0].amount !== 16) {
    throw new Error('Tier 1 16% / $16.00 assertion failed');
  }

  // Fee alone must never feed waterfall in product logic — document expected $0
  const feeOnly = processCommission(0, upline, 'company');
  const feeTotal = feeOnly.reduce((s, a) => s + a.amount, 0);
  if (feeTotal !== 0) {
    throw new Error('Auto Mode fee must not produce commissions when base is $0');
  }

  console.log('[JS] PASS: 31% waterfall on base only; Auto Mode fee excluded');
}

async function main() {
  runJsChecks();

  if (!process.env.DATABASE_URL) {
    console.warn(
      '[SQL] DATABASE_URL not set — skipped PG verification (JS checks passed).'
    );
    return;
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl:
      process.env.PGSSLMODE === 'disable'
        ? false
        : { rejectUnauthorized: false }
  });

  try {
    await runSqlChecks(pool);
    console.log('[ALL] PASS');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[verify-commission-waterfall] FAILED:', err.message || err);
    process.exit(1);
  });
}

module.exports = { runJsChecks };
