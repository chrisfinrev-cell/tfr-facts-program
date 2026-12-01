'use strict';

/**
 * Provision FORGERS / PRIME_100 cohort invitees with lifetime subscription waivers.
 * Auto Mode $10 utility fee stays unwaived (1000 cents).
 *
 * Usage:
 *   node scripts/provision-cohort-invitees.js
 *   node scripts/provision-cohort-invitees.js --email=a@x.com --cohort=FORGERS
 *
 * Or edit DEFAULT_INVITEES below / pass a JSON file:
 *   node scripts/provision-cohort-invitees.js --file=./cohort-invitees.json
 */

require('../config/loadEnv')();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DEFAULT_INVITEES = [
  { email: 'forger.member1@example.com', cohortCode: 'FORGERS' },
  { email: 'prime100.member1@example.com', cohortCode: 'PRIME_100' }
];

function parseArgs(argv) {
  const out = { invitees: [], file: null };
  for (const arg of argv) {
    if (arg.startsWith('--file=')) {
      out.file = arg.slice('--file='.length);
    } else if (arg.startsWith('--email=')) {
      out.email = arg.slice('--email='.length);
    } else if (arg.startsWith('--cohort=')) {
      out.cohort = arg.slice('--cohort='.length).toUpperCase();
    }
  }
  return out;
}

function loadInvitees(args) {
  if (args.file) {
    const raw = fs.readFileSync(path.resolve(args.file), 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed.invitees;
    return list.map((row) => ({
      email: String(row.email).trim(),
      cohortCode: String(row.cohortCode || row.cohort_code)
        .trim()
        .toUpperCase()
    }));
  }
  if (args.email && args.cohort) {
    return [{ email: args.email.trim(), cohortCode: args.cohort }];
  }
  return DEFAULT_INVITEES;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const invitees = loadInvitees(args);

  for (const row of invitees) {
    if (!['FORGERS', 'PRIME_100'].includes(row.cohortCode)) {
      throw new Error(`Invalid cohortCode for ${row.email}: ${row.cohortCode}`);
    }
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : undefined
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TEMP TABLE tmp_cohort_invitees (
        email TEXT NOT NULL,
        cohort_code TEXT NOT NULL CHECK (cohort_code IN ('FORGERS', 'PRIME_100'))
      ) ON COMMIT DROP
    `);

    for (const row of invitees) {
      await client.query(
        `INSERT INTO tmp_cohort_invitees (email, cohort_code) VALUES ($1, $2)`,
        [row.email, row.cohortCode]
      );
    }

    const upsert = await client.query(`
      INSERT INTO user_governance_profiles (
        user_id,
        cohort,
        cohort_code,
        has_subscription_waiver,
        waiver_is_lifetime,
        waiver_revoked_permanently,
        auto_mode_utility_fee_cents,
        auto_mode_fee_waived,
        subscription_active,
        updated_at_utc
      )
      SELECT
        u.id AS user_id,
        CASE ci.cohort_code
          WHEN 'FORGERS' THEN 'forger'::cohort_tier
          WHEN 'PRIME_100' THEN 'prime_100'::cohort_tier
        END AS cohort,
        ci.cohort_code,
        CASE
          WHEN COALESCE(existing.waiver_revoked_permanently, FALSE) = TRUE THEN FALSE
          ELSE TRUE
        END AS has_subscription_waiver,
        CASE
          WHEN COALESCE(existing.waiver_revoked_permanently, FALSE) = TRUE THEN FALSE
          ELSE TRUE
        END AS waiver_is_lifetime,
        COALESCE(existing.waiver_revoked_permanently, FALSE) AS waiver_revoked_permanently,
        1000 AS auto_mode_utility_fee_cents,
        FALSE AS auto_mode_fee_waived,
        TRUE AS subscription_active,
        NOW() AT TIME ZONE 'UTC' AS updated_at_utc
      FROM tmp_cohort_invitees ci
      INNER JOIN users u
        ON LOWER(TRIM(u.email)) = LOWER(TRIM(ci.email))
      LEFT JOIN user_governance_profiles existing
        ON existing.user_id = u.id
      ON CONFLICT (user_id) DO UPDATE
      SET
        cohort = EXCLUDED.cohort,
        cohort_code = EXCLUDED.cohort_code,
        has_subscription_waiver = CASE
          WHEN COALESCE(user_governance_profiles.waiver_revoked_permanently, FALSE) = TRUE THEN FALSE
          ELSE TRUE
        END,
        waiver_is_lifetime = CASE
          WHEN COALESCE(user_governance_profiles.waiver_revoked_permanently, FALSE) = TRUE THEN FALSE
          ELSE TRUE
        END,
        auto_mode_utility_fee_cents = 1000,
        auto_mode_fee_waived = FALSE,
        subscription_active = TRUE,
        updated_at_utc = NOW() AT TIME ZONE 'UTC'
      RETURNING user_id, cohort_code, has_subscription_waiver, waiver_is_lifetime
    `);

    const verify = await client.query(`
      SELECT
        u.id AS user_id,
        u.email,
        gp.cohort_code,
        gp.has_subscription_waiver,
        gp.waiver_is_lifetime,
        gp.waiver_revoked_permanently,
        gp.auto_mode_utility_fee_cents,
        gp.auto_mode_fee_waived
      FROM user_governance_profiles gp
      INNER JOIN users u ON u.id = gp.user_id
      WHERE gp.cohort_code IN ('FORGERS', 'PRIME_100')
      ORDER BY gp.cohort_code, u.id
    `);

    await client.query('COMMIT');

    console.log(
      `[cohort-provision] upserted=${upsert.rowCount} invitees_requested=${invitees.length}`
    );
    console.table(verify.rows);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[cohort-provision] failed:', err.message || err);
    process.exit(1);
  });
}

module.exports = { loadInvitees, parseArgs, DEFAULT_INVITEES };
