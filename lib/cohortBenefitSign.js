'use strict';

const { TERMS_VERSION, benefitLetter } = require('./cohortBenefitTerms');
const {
  hasSigned: hasCohortAgreementSigned,
  cohortForUser,
  ensureTables
} = require('../modules/mod_cohort_invites/store');
const { accountTypeFromUser, truthyBetaFlag } = require('./accountType');

const SEAT_LIMIT = { founder: 10, prime_100: 100 };

function readMeta(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

function seatFromMeta(value) {
  const meta = readMeta(value);
  const cohort = String(meta.cohort || '').trim().toUpperCase();
  if (
    meta.pool === 'founder' ||
    meta.role === 'founder' ||
    meta.letter === 'founder' ||
    cohort === 'FOUNDER'
  ) {
    return 'founder';
  }
  if (
    meta.pool === 'admin' ||
    meta.letter === 'hundred' ||
    cohort === 'PRIME_100' ||
    cohort === 'PRIME100' ||
    cohort === '100'
  ) {
    return 'prime_100';
  }
  return null;
}

function toStoreCohort(seat) {
  if (seat === 'founder' || seat === 'FOUNDER') return 'FOUNDER';
  if (seat === 'prime_100' || require('./cohortNormalization').isPrime100(seat)) return 'PRIME100';
  return null;
}

function signError(step, message, status, extras) {
  const err = new Error(message || 'Could not save the signature.');
  err.status = status || 500;
  err.step = step;
  if (extras && typeof extras === 'object') {
    if (extras.code) err.code = extras.code;
    if (extras.detail) err.detail = extras.detail;
  }
  return err;
}

/**
 * Idempotent schema guard for Sign and unlock.
 * Vercel production uses legacy builds (no migrate.js), so runtime ensure is required.
 */
async function ensureSignatureTable(db) {
  if (!db) throw signError('ensure_schema', 'Database is not configured.', 503);
  await ensureTables(db);
  await ensureUserAccountTypeColumns(db);
  await ensureGovernanceWaiverColumns(db);
}

async function ensureUserAccountTypeColumns(db) {
  // Account type (PR #56) reads users.is_beta_tester → Beta / ongoing / —
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_beta_tester BOOLEAN DEFAULT TRUE`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_metadata JSONB`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort TEXT NOT NULL DEFAULT 'STANDARD'`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort_authorized_tier TEXT NOT NULL DEFAULT 'NONE'`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pricing_tier VARCHAR(64)`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS plan VARCHAR(64)`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(64)`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`);
}

async function hasSigned(db, userId, cohort) {
  if (!db || !userId || !cohort) return false;
  try {
    const storeCohort = toStoreCohort(cohort) || cohort;
    return hasCohortAgreementSigned(db, userId, storeCohort);
  } catch (err) {
    console.warn('[cohortBenefitSign] signature lookup skipped');
    return false;
  }
}

async function unsignedBenefitPath(db, userId) {
  if (!db || !userId) return null;
  try {
    const { requireSignedCohortGate } = require('../modules/mod_cohort_invites/gate');
    const gate = await requireSignedCohortGate(db, userId);
    if (gate.allowed) return null;
    return '/beta-benefits.html';
  } catch (err) {
    console.warn('[cohortBenefitSign] seat lookup skipped');
    return null;
  }
}

async function ensureGovernanceWaiverColumns(db) {
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cohort_tier') THEN
        CREATE TYPE cohort_tier AS ENUM ('forger', 'prime_100', 'family_waived', 'standard');
      END IF;
    END $$
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_governance_profiles (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      is_company_root BOOLEAN NOT NULL DEFAULT FALSE,
      cohort cohort_tier NOT NULL DEFAULT 'standard',
      has_subscription_waiver BOOLEAN NOT NULL DEFAULT FALSE,
      waiver_revoked_permanently BOOLEAN NOT NULL DEFAULT FALSE,
      waiver_revoked_at_utc TIMESTAMPTZ,
      strike_count INTEGER NOT NULL DEFAULT 0 CHECK (strike_count >= 0),
      subscription_active BOOLEAN NOT NULL DEFAULT FALSE,
      cancel_at_month_end BOOLEAN NOT NULL DEFAULT FALSE,
      access_expires_at_utc TIMESTAMPTZ,
      terms_accepted_version TEXT,
      terms_accepted_at_utc TIMESTAMPTZ,
      created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    ALTER TABLE user_governance_profiles
      ADD COLUMN IF NOT EXISTS cohort_code TEXT,
      ADD COLUMN IF NOT EXISTS waiver_is_lifetime BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS auto_mode_utility_fee_cents INTEGER NOT NULL DEFAULT 1000,
      ADD COLUMN IF NOT EXISTS auto_mode_fee_waived BOOLEAN NOT NULL DEFAULT FALSE
  `);
}

/**
 * Keep Account type (Beta/ongoing) + seat cohort consistent after a successful sign.
 * Account type label comes from is_beta_tester (TRUE → Beta).
 */
async function syncAccountTypeAfterSign(db, userId, cohortType) {
  if (!db || !userId) return null;
  const storeCohort = toStoreCohort(cohortType) || String(cohortType || '').toUpperCase();
  const cohortValue = storeCohort === 'FOUNDER' || storeCohort === 'PRIME100'
    ? storeCohort
    : null;
  const meta = {
    cohort: cohortValue || 'FOUNDER',
    pool: cohortValue === 'PRIME100' ? 'admin' : 'founder',
    letter: cohortValue === 'PRIME100' ? 'hundred' : 'founder',
    role: cohortValue === 'PRIME100' ? 'prime_100' : 'founder',
    cohortAgreementSigned: true,
    termsVersion: TERMS_VERSION
  };

  try {
    await ensureUserAccountTypeColumns(db);
    const result = await db.query(
      `UPDATE users
       SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
           is_beta_tester = TRUE,
           cohort = COALESCE($3, cohort),
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, email, is_beta_tester, cohort, pricing_tier, cohort_authorized_tier`,
      [userId, JSON.stringify(meta), cohortValue]
    );
    const row = result.rows[0] || null;
    return {
      user: row,
      account_type: accountTypeFromUser(row),
      is_beta_tester: row ? truthyBetaFlag(row.is_beta_tester) : null
    };
  } catch (err) {
    // Fallback without updated_at / cohort if a host is still mid-ensure.
    if (!/column|does not exist|42703/i.test(String(err && err.message || ''))) throw err;
    const result = await db.query(
      `UPDATE users
       SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
           is_beta_tester = TRUE
       WHERE id = $1
       RETURNING id, email, is_beta_tester, cohort`,
      [userId, JSON.stringify(meta)]
    );
    const row = result.rows[0] || null;
    return {
      user: row,
      account_type: accountTypeFromUser(row),
      is_beta_tester: row ? truthyBetaFlag(row.is_beta_tester) : null
    };
  }
}

async function grantWaiver(db, userId, cohort, termsVersion) {
  const tier = (cohort === 'founder' || cohort === 'FOUNDER') ? 'forger' : 'prime_100';
  const code = (cohort === 'founder' || cohort === 'FOUNDER') ? 'FORGERS' : 'PRIME_100';
  const version = termsVersion || TERMS_VERSION;
  // Pool queries are autocommit; SAVEPOINT only works inside an open transaction.
  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const shouldRelease = client !== db;
  try {
    await client.query('BEGIN');
    await ensureGovernanceWaiverColumns(client);
    const granted = await client.query(
      `INSERT INTO user_governance_profiles (
         user_id, cohort, cohort_code, has_subscription_waiver, waiver_is_lifetime,
         auto_mode_utility_fee_cents, auto_mode_fee_waived, subscription_active,
         terms_accepted_version, terms_accepted_at_utc, updated_at_utc
       ) VALUES ($1, $2::cohort_tier, $3, TRUE, TRUE, 1000, FALSE, TRUE, $4, NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         cohort = EXCLUDED.cohort,
         cohort_code = EXCLUDED.cohort_code,
         has_subscription_waiver = CASE
           WHEN user_governance_profiles.waiver_revoked_permanently THEN FALSE
           ELSE TRUE
         END,
         waiver_is_lifetime = CASE
           WHEN user_governance_profiles.waiver_revoked_permanently THEN FALSE
           ELSE TRUE
         END,
         auto_mode_utility_fee_cents = 1000,
         auto_mode_fee_waived = FALSE,
         subscription_active = TRUE,
         terms_accepted_version = EXCLUDED.terms_accepted_version,
         terms_accepted_at_utc = NOW(),
         updated_at_utc = NOW()
       WHERE user_governance_profiles.waiver_revoked_permanently = FALSE
       RETURNING user_id, has_subscription_waiver, waiver_revoked_permanently`,
      [userId, tier, code, version]
    );
    const profile = granted.rows[0];
    // Permanently revoked profiles are not updated by the upsert above.
    if (profile && profile.has_subscription_waiver === true && !profile.waiver_revoked_permanently) {
      const column = await client.query(
        `SELECT 1
         FROM pg_attribute
         WHERE attrelid = to_regclass('users')
           AND attname = 'subscription_waived'
           AND NOT attisdropped`
      );
      if (column.rows.length === 0) {
        await client.query(
          `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_waived BOOLEAN NOT NULL DEFAULT FALSE`
        );
      }
      await client.query(
        `UPDATE users SET subscription_waived = TRUE WHERE id = $1`,
        [userId]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* already closed */ }
    console.warn('[cohortBenefitSign] waiver grant skipped', {
      code: err && err.code,
      detail: err && err.detail,
      message: err && err.message,
      step: 'grant_waiver'
    });
  } finally {
    if (shouldRelease && typeof client.release === 'function') client.release();
  }
}

async function signBenefitLetter(db, { userId, signature, acknowledgments, ipAddress, userAgent }) {
  await ensureSignatureTable(db);
  const { ensureReservedInvite, signInvite } = require('../modules/mod_cohort_invites/store');
  const user = await db.query('SELECT id, email, name, invite_metadata FROM users WHERE id = $1', [userId]);
  if (!user.rows[0]) {
    throw signError('load_user', 'Account not found.', 404);
  }
  const cohort = await cohortForUser(db, userId) || toStoreCohort(seatFromMeta(user.rows[0].invite_metadata));
  if (!cohort) {
    throw signError(
      'resolve_cohort',
      'This letter is only for a Founder seat or a Prime 100 seat.',
      403
    );
  }
  const name = String(signature || '').trim();
  if (name.length < 3) {
    throw signError('validate_name', 'Type your full legal name to sign.', 400);
  }
  const checks = acknowledgments || {};
  const required = ['accepted_terms', 'accepted_audit_forfeiture', 'accepted_team_retention', 'accepted_automode_fee_carveout'];
  if (required.some((key) => checks[key] !== true)) {
    throw signError('validate_acks', 'Check every rule before you sign.', 400);
  }
  let invite;
  try {
    invite = await ensureReservedInvite(db, userId, cohort);
  } catch (err) {
    err.step = err.step || 'reserve_invite';
    throw err;
  }
  let signed;
  try {
    signed = await signInvite(db, {
      code: invite.code,
      userId,
      signerName: name,
      signerEmail: user.rows[0].email,
      signature: name.slice(0, 255),
      acknowledgments: required.reduce((acc, key) => {
        acc[key] = true;
        return acc;
      }, {}),
      ipAddress,
      userAgent
    });
  } catch (err) {
    err.step = err.step || 'persist_signature';
    throw err;
  }
  const accountSync = await syncAccountTypeAfterSign(db, userId, cohort);
  await grantWaiver(db, userId, cohort === 'FOUNDER' ? 'founder' : 'prime_100', TERMS_VERSION);
  return {
    cohort: cohort === 'FOUNDER' ? 'founder' : 'prime_100',
    letter: benefitLetter(cohort === 'FOUNDER' ? 'founder' : 'prime_100'),
    signed: true,
    alreadySigned: Boolean(signed.alreadySigned),
    code: invite.code,
    agreementId: signed.agreementId,
    account_type: accountSync && accountSync.account_type,
    is_beta_tester: accountSync ? accountSync.is_beta_tester : true
  };
}

module.exports = {
  SEAT_LIMIT,
  seatFromMeta,
  ensureSignatureTable,
  ensureUserAccountTypeColumns,
  ensureGovernanceWaiverColumns,
  syncAccountTypeAfterSign,
  hasSigned,
  unsignedBenefitPath,
  grantWaiver,
  signBenefitLetter,
  signError
};
