'use strict';

/**
 * Live audit: SMS courtesy opt-in, missing E.164 phone, active subscription waivers.
 *
 * Usage:
 *   node scripts/verify-sms-waiver-audit.js
 *   npm run verify:sms-waiver
 */

require('../config/loadEnv')();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const AUDIT_SQL = fs.readFileSync(
  path.join(__dirname, 'verify-sms-waiver-audit.sql'),
  'utf8'
);

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('[verify:sms-waiver] DATABASE_URL is required');
    process.exitCode = 1;
    return;
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl:
      process.env.DATABASE_SSL === 'false'
        ? false
        : { rejectUnauthorized: false }
  });

  try {
    const { rows } = await pool.query(AUDIT_SQL);

    const flagged = {
      SMS_OPT_IN_ENABLED: 0,
      MISSING_E164_PHONE: 0,
      ACTIVE_SUBSCRIPTION_WAIVER: 0,
      SMS_OPT_IN_WITHOUT_PHONE: 0
    };

    for (const row of rows) {
      const flags = Array.isArray(row.audit_flags) ? row.audit_flags : [];
      for (const flag of flags) {
        if (Object.prototype.hasOwnProperty.call(flagged, flag)) {
          flagged[flag] += 1;
        }
      }
      if (
        flags.includes('SMS_OPT_IN_ENABLED') &&
        flags.includes('MISSING_E164_PHONE')
      ) {
        flagged.SMS_OPT_IN_WITHOUT_PHONE += 1;
      }
    }

    console.log('[verify:sms-waiver] Matching users:', rows.length);
    console.log('[verify:sms-waiver] Flag counts:', flagged);

    if (rows.length === 0) {
      console.log('[verify:sms-waiver] No matching rows.');
      return;
    }

    console.table(
      rows.map((r) => ({
        user_id: r.user_id,
        email: r.email,
        phone_e164: r.phone_e164,
        sms_opt_in: r.sms_courtesy_opt_in,
        cohort: r.cohort_code,
        waiver: r.has_subscription_waiver,
        revoked: r.waiver_revoked_permanently,
        strikes: r.strike_count,
        auto_fee_cents: r.auto_mode_utility_fee_cents,
        auto_fee_waived: r.auto_mode_fee_waived,
        flags: (r.audit_flags || []).join('|')
      }))
    );

    if (flagged.SMS_OPT_IN_WITHOUT_PHONE > 0) {
      console.warn(
        `[verify:sms-waiver] WARN: ${flagged.SMS_OPT_IN_WITHOUT_PHONE} user(s) have SMS_OPT_IN_ENABLED but MISSING_E164_PHONE`
      );
      process.exitCode = 1;
    } else {
      console.log('[verify:sms-waiver] OK — no SMS opt-in without E.164 phone');
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[verify:sms-waiver] Fatal:', err);
  process.exit(1);
});
