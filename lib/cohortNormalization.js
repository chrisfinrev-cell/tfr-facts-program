'use strict';

/**
 * PRIME100 is the canonical Prime 100 cohort for users.cohort,
 * users.invite_metadata.cohort, cohort_invites.cohort_type, and
 * cohort_agreements_signed.cohort_type. PRIME_100 remains readable for
 * existing metadata. Governance waiver codes (user_governance_profiles)
 * use their own separate vocabulary and are not changed here.
 */
const PRIME100 = 'PRIME100';

function isPrime100(value) {
  const key = String(value == null ? '' : value).trim().toUpperCase();
  return key === PRIME100 || key === 'PRIME_100';
}

function normalizeCohortName(value) {
  return isPrime100(value) ? PRIME100 : value;
}

function normalizeCohortMetadata(raw) {
  if (raw == null) return raw;
  let meta = raw;
  if (typeof raw === 'string') {
    try { meta = JSON.parse(raw); } catch (_err) { return raw; }
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return raw;
  if (!isPrime100(meta.cohort) || meta.cohort === PRIME100) return raw;
  const normalized = { ...meta, cohort: PRIME100 };
  return typeof raw === 'string' ? JSON.stringify(normalized) : normalized;
}

function normalizeAdminUserCohort(user) {
  if (!user) return user;
  const result = { ...user };
  if (Object.prototype.hasOwnProperty.call(user, 'cohort')) {
    result.cohort = normalizeCohortName(user.cohort);
  }
  if (Object.prototype.hasOwnProperty.call(user, 'invite_metadata')) {
    result.invite_metadata = normalizeCohortMetadata(user.invite_metadata);
  }
  return result;
}

// CLAIMED means the invite was used to create or attach an account.
// Signing the agreement later changes it to SIGNED.
const CLAIMED_STATUS_SQL = `
DO $cohort$
DECLARE
  c RECORD;
BEGIN
  IF to_regclass('cohort_invites') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('cohort_invites')
      AND contype = 'c'
      AND position('PENDING' IN pg_get_constraintdef(oid)) > 0
      AND position('REVOKED' IN pg_get_constraintdef(oid)) > 0
      AND position('CLAIMED' IN pg_get_constraintdef(oid)) = 0
  ) THEN
    PERFORM pg_advisory_xact_lock(hashtext('cohort-invites-claimed-status'));
    FOR c IN
      SELECT conname FROM pg_constraint
      WHERE conrelid = to_regclass('cohort_invites')
        AND contype = 'c'
        AND position('PENDING' IN pg_get_constraintdef(oid)) > 0
        AND position('REVOKED' IN pg_get_constraintdef(oid)) > 0
        AND position('CLAIMED' IN pg_get_constraintdef(oid)) = 0
    LOOP
      EXECUTE format('ALTER TABLE cohort_invites DROP CONSTRAINT %I', c.conname);
      EXECUTE format(
        'ALTER TABLE cohort_invites ADD CONSTRAINT %I CHECK (status IN (''PENDING'', ''CLAIMED'', ''SIGNED'', ''EXPIRED'', ''REVOKED''))',
        c.conname
      );
    END LOOP;
  END IF;
END
$cohort$`;

async function ensureClaimedCohortStatus(db) {
  await db.query(CLAIMED_STATUS_SQL);
}

module.exports = {
  PRIME100,
  isPrime100,
  normalizeCohortName,
  normalizeCohortMetadata,
  normalizeAdminUserCohort,
  ensureClaimedCohortStatus
};
