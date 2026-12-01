'use strict';

/**
 * Verify 1st–7th UTC audit window + 3-strike forfeiture / waiver revocation.
 * Runs SQL against DATABASE_URL when set; always runs local JS assertions.
 *
 * Usage: node scripts/verify-audit-window-strikes.js
 */

require('../config/loadEnv')();
const { Pool } = require('pg');

function isInsideAuditWindowUtc(date) {
  const day = date.getUTCDate();
  return day >= 1 && day <= 7;
}

function runJsWindowChecks() {
  const samples = [
    {
      label: '1st 00:05 UTC (Inside)',
      ts: new Date('2026-11-01T00:05:00.000Z'),
      expectInside: true
    },
    {
      label: '7th 23:59 UTC (Inside)',
      ts: new Date('2026-11-07T23:59:00.000Z'),
      expectInside: true
    },
    {
      label: '8th 00:00 UTC (Outside/Locked)',
      ts: new Date('2026-11-08T00:00:00.000Z'),
      expectInside: false
    },
    {
      label: '22nd 16:29 UTC (Mid-month)',
      ts: new Date('2026-11-22T16:29:00.000Z'),
      expectInside: false
    }
  ];

  const rows = samples.map((s) => {
    const inside = isInsideAuditWindowUtc(s.ts);
    const pass = inside === s.expectInside;
    return {
      label: s.label,
      inside,
      check: pass ? 'PASS' : 'FAIL'
    };
  });

  console.log('[JS] Audit window checks:');
  console.table(rows);
  if (rows.some((r) => r.check !== 'PASS')) {
    throw new Error('JS audit window checks failed');
  }
}

function runJsStrikeSim() {
  const months = [
    { step: 1, auditCompleted: false, clearingCents: 1600 },
    { step: 2, auditCompleted: false, clearingCents: 2400 },
    { step: 3, auditCompleted: false, clearingCents: 1200 }
  ];

  let strikeCount = 0;
  let hasSubscriptionWaiver = true;
  let waiverRevokedPermanently = false;
  let forfeitedClearingCents = 0;
  const results = [];

  for (const m of months) {
    if (!m.auditCompleted) {
      strikeCount += 1;
      forfeitedClearingCents += m.clearingCents;
      if (strikeCount >= 3) {
        hasSubscriptionWaiver = false;
        waiverRevokedPermanently = true;
      }
    }
    results.push({
      strike_number: m.step,
      strike_count: strikeCount,
      has_subscription_waiver: hasSubscriptionWaiver,
      waiver_revoked_permanently: waiverRevokedPermanently,
      forfeited_clearing_cents: forfeitedClearingCents
    });
  }

  const assertions = [
    results[0].strike_count === 1 &&
      results[0].has_subscription_waiver === true &&
      results[0].waiver_revoked_permanently === false &&
      results[0].forfeited_clearing_cents === 1600,
    results[1].strike_count === 2 &&
      results[1].has_subscription_waiver === true &&
      results[1].waiver_revoked_permanently === false &&
      results[1].forfeited_clearing_cents === 4000,
    results[2].strike_count === 3 &&
      results[2].has_subscription_waiver === false &&
      results[2].waiver_revoked_permanently === true &&
      results[2].forfeited_clearing_cents === 5200
  ];

  console.log('[JS] Strike simulation:');
  console.table(
    results.map((r, i) => ({
      ...r,
      assertion: assertions[i] ? 'PASS' : 'FAIL'
    }))
  );

  if (assertions.some((ok) => !ok)) {
    throw new Error('JS strike simulation assertions failed');
  }
  console.log('[JS] PASS: Strike 3 permanently revokes waiver; 5200 forfeited');
}

async function runSqlChecks(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const windowRes = await client.query(`
      WITH window_samples(label, ts_utc) AS (
        VALUES
          ('1st 00:05 UTC (Inside)',        '2026-11-01 00:05:00+00'::timestamptz),
          ('7th 23:59 UTC (Inside)',        '2026-11-07 23:59:00+00'::timestamptz),
          ('8th 00:00 UTC (Outside/Locked)','2026-11-08 00:00:00+00'::timestamptz),
          ('22nd 16:29 UTC (Mid-month)',    '2026-11-22 16:29:00+00'::timestamptz)
      )
      SELECT
        label,
        ts_utc,
        (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) AS is_inside_audit_window,
        CASE
          WHEN label LIKE '%(Inside)%' AND (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) THEN 'PASS'
          WHEN label LIKE '%(Outside/Locked)%' AND NOT (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) THEN 'PASS'
          WHEN label LIKE '%(Mid-month)%' AND NOT (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) THEN 'PASS'
          ELSE 'FAIL'
        END AS window_check
      FROM window_samples
      ORDER BY ts_utc
    `);

    await client.query(`
      CREATE TEMP TABLE tmp_strike_sim (
        strike_step int PRIMARY KEY,
        audit_month date NOT NULL,
        audit_completed boolean NOT NULL,
        clearing_commission_cents bigint NOT NULL
      ) ON COMMIT DROP
    `);
    await client.query(`
      INSERT INTO tmp_strike_sim (strike_step, audit_month, audit_completed, clearing_commission_cents)
      VALUES
        (1, DATE '2026-08-01', FALSE, 1600),
        (2, DATE '2026-09-01', FALSE, 2400),
        (3, DATE '2026-10-01', FALSE, 1200)
    `);

    const strikeRes = await client.query(`
      WITH RECURSIVE sim AS (
        SELECT
          0 AS step,
          0 AS strike_count,
          TRUE AS has_subscription_waiver,
          FALSE AS waiver_revoked_permanently,
          0::bigint AS forfeited_clearing_cents,
          1600::bigint AS active_clearing_cents
        UNION ALL
        SELECT
          s.step + 1,
          CASE WHEN NOT m.audit_completed THEN s.strike_count + 1 ELSE s.strike_count END,
          CASE
            WHEN NOT m.audit_completed AND (s.strike_count + 1) >= 3 THEN FALSE
            ELSE s.has_subscription_waiver
          END,
          CASE
            WHEN NOT m.audit_completed AND (s.strike_count + 1) >= 3 THEN TRUE
            ELSE s.waiver_revoked_permanently
          END,
          CASE
            WHEN NOT m.audit_completed THEN s.forfeited_clearing_cents + m.clearing_commission_cents
            ELSE s.forfeited_clearing_cents
          END,
          CASE
            WHEN NOT m.audit_completed THEN 0::bigint
            ELSE m.clearing_commission_cents
          END
        FROM sim s
        JOIN tmp_strike_sim m ON m.strike_step = s.step + 1
      )
      SELECT
        step AS strike_number,
        strike_count,
        has_subscription_waiver,
        waiver_revoked_permanently,
        active_clearing_cents,
        forfeited_clearing_cents,
        CASE
          WHEN step = 1 AND strike_count = 1 AND has_subscription_waiver = TRUE  AND waiver_revoked_permanently = FALSE AND forfeited_clearing_cents = 1600 THEN 'PASS (Strike 1)'
          WHEN step = 2 AND strike_count = 2 AND has_subscription_waiver = TRUE  AND waiver_revoked_permanently = FALSE AND forfeited_clearing_cents = 4000 THEN 'PASS (Strike 2)'
          WHEN step = 3 AND strike_count = 3 AND has_subscription_waiver = FALSE AND waiver_revoked_permanently = TRUE  AND forfeited_clearing_cents = 5200 THEN 'PASS (Strike 3)'
          ELSE 'FAIL'
        END AS strike_assertion
      FROM sim
      WHERE step > 0
      ORDER BY step
    `);

    await client.query('ROLLBACK');

    console.log('[SQL] Audit window checks:');
    console.table(windowRes.rows);
    console.log('[SQL] Strike simulation:');
    console.table(strikeRes.rows);

    if (windowRes.rows.some((r) => r.window_check !== 'PASS')) {
      throw new Error('SQL audit window checks failed');
    }
    if (strikeRes.rows.some((r) => !String(r.strike_assertion).startsWith('PASS'))) {
      throw new Error('SQL strike simulation failed');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  runJsWindowChecks();
  runJsStrikeSim();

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
    console.error('[verify-audit-window-strikes] FAILED:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  isInsideAuditWindowUtc,
  runJsWindowChecks,
  runJsStrikeSim
};
