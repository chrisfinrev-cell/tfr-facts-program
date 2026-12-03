'use strict';

const { TERMS_VERSION, benefitLetter } = require('./cohortBenefitTerms');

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
    cohort === '100'
  ) {
    return 'prime_100';
  }
  return null;
}

async function ensureSignatureTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS cohort_benefit_signatures (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cohort TEXT NOT NULL CHECK (cohort IN ('founder', 'prime_100')),
      terms_version TEXT NOT NULL,
      typed_signature TEXT NOT NULL,
      signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ip_address TEXT,
      user_agent TEXT,
      UNIQUE (user_id, cohort, terms_version)
    )
  `);
}

async function hasSigned(db, userId, cohort) {
  if (!db || !userId || !cohort) return false;
  try {
    await ensureSignatureTable(db);
    const found = await db.query(
      `SELECT signed_at FROM cohort_benefit_signatures
       WHERE user_id = $1 AND cohort = $2 AND terms_version = $3
       LIMIT 1`,
      [userId, cohort, TERMS_VERSION]
    );
    return found.rows.length > 0;
  } catch (err) {
    console.warn('[cohortBenefitSign] signature lookup skipped:', err.message);
    return false;
  }
}

async function unsignedBenefitPath(db, userId) {
  if (!db || !userId) return null;
  try {
    const user = await db.query('SELECT invite_metadata FROM users WHERE id = $1', [userId]);
    const seat = seatFromMeta(user.rows[0] && user.rows[0].invite_metadata);
    if (!seat) return null;
    if (await hasSigned(db, userId, seat)) return null;
    return '/beta-benefits.html';
  } catch (err) {
    console.warn('[cohortBenefitSign] seat lookup skipped:', err.message);
    return null;
  }
}

async function grantWaiver(db, userId, cohort) {
  const tier = cohort === 'founder' ? 'forger' : 'prime_100';
  const code = cohort === 'founder' ? 'FORGERS' : 'PRIME_100';
  await db.query('SAVEPOINT cohort_waiver');
  try {
    await db.query(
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
       WHERE user_governance_profiles.waiver_revoked_permanently = FALSE`,
      [userId, tier, code, TERMS_VERSION]
    );
    await db.query('RELEASE SAVEPOINT cohort_waiver');
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT cohort_waiver');
    console.warn('[cohortBenefitSign] waiver grant skipped:', err.message);
  }
}

async function signBenefitLetter(db, { userId, signature, ipAddress, userAgent }) {
  const user = await db.query('SELECT id, invite_metadata FROM users WHERE id = $1', [userId]);
  if (!user.rows[0]) {
    const error = new Error('Account not found.');
    error.status = 404;
    throw error;
  }
  const cohort = seatFromMeta(user.rows[0].invite_metadata);
  if (!cohort) {
    const error = new Error('This letter is only for a Founder seat or a Prime 100 seat.');
    error.status = 403;
    throw error;
  }
  const name = String(signature || '').trim();
  if (name.length < 3) {
    const error = new Error('Type your full legal name to sign.');
    error.status = 400;
    throw error;
  }
  await ensureSignatureTable(db);
  const taken = await db.query(
    `SELECT COUNT(*)::int AS n FROM cohort_benefit_signatures
     WHERE cohort = $1 AND terms_version = $2 AND user_id <> $3`,
    [cohort, TERMS_VERSION, userId]
  );
  if (taken.rows[0].n >= SEAT_LIMIT[cohort]) {
    const error = new Error(`All ${SEAT_LIMIT[cohort]} ${benefitLetter(cohort).seatLabel} seats have already been signed.`);
    error.status = 409;
    throw error;
  }
  await db.query(
    `INSERT INTO cohort_benefit_signatures (
       user_id, cohort, terms_version, typed_signature, signed_at, ip_address, user_agent
     ) VALUES ($1, $2, $3, $4, NOW(), $5, $6)
     ON CONFLICT (user_id, cohort, terms_version) DO UPDATE SET
       typed_signature = EXCLUDED.typed_signature,
       signed_at = NOW(),
       ip_address = EXCLUDED.ip_address,
       user_agent = EXCLUDED.user_agent`,
    [userId, cohort, TERMS_VERSION, name, ipAddress || null, userAgent || null]
  );
  await grantWaiver(db, userId, cohort);
  return { cohort, letter: benefitLetter(cohort), signed: true };
}

module.exports = {
  seatFromMeta,
  ensureSignatureTable,
  hasSigned,
  unsignedBenefitPath,
  signBenefitLetter
};
