-- Provision The Forgers / The Prime 100 cohort invitees with lifetime subscription waivers.
-- Auto Mode $10/month (1000 cents) utility fee remains active and unwaived for all cohorts.
--
-- Edit the INSERT into tmp_cohort_invitees before running.
-- Usage (psql / Neon SQL editor):
--   \i scripts/provision-cohort-invitees.sql

BEGIN;

CREATE TEMP TABLE tmp_cohort_invitees (
  email TEXT NOT NULL,
  cohort_code TEXT NOT NULL CHECK (cohort_code IN ('FORGERS', 'PRIME_100'))
) ON COMMIT DROP;

INSERT INTO tmp_cohort_invitees (email, cohort_code)
VALUES
  -- Example entries for The Forgers
  ('forger.member1@example.com', 'FORGERS'),
  -- Example entries for The Prime 100
  ('prime100.member1@example.com', 'PRIME_100');

-- Provision or update governance profiles for matching users.
-- Lifetime subscription waiver applies ONLY when not permanently revoked by 3 strikes.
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
  updated_at_utc = NOW() AT TIME ZONE 'UTC';

-- Quick verification of provisioned cohort accounts
SELECT
  u.id AS user_id,
  u.email,
  gp.cohort_code,
  gp.cohort,
  gp.has_subscription_waiver,
  gp.waiver_is_lifetime,
  gp.waiver_revoked_permanently,
  gp.auto_mode_utility_fee_cents,
  gp.auto_mode_fee_waived
FROM user_governance_profiles gp
INNER JOIN users u
  ON u.id = gp.user_id
WHERE gp.cohort_code IN ('FORGERS', 'PRIME_100')
ORDER BY gp.cohort_code, u.id;

COMMIT;
