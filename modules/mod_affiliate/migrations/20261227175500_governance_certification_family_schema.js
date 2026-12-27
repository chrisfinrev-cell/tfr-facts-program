'use strict';

// Additive schema for governance, certification, graduation, and family access.
const SQL = `
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_facts_certified BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sovereign_oath_signed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sovereign_oath_signed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sovereign_oath_legal_name TEXT,
  ADD COLUMN IF NOT EXISTS sovereign_oath_version TEXT,
  ADD COLUMN IF NOT EXISTS retail_choice_logged BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS retail_choice_logged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS graduation_modal_shown BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS graduation_modal_shown_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS discovery_scan_completed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS bank_linked BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS credit_report_uploaded BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS certification_status VARCHAR(32),
  ADD COLUMN IF NOT EXISTS certification_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS flagged_institutions JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS date_of_birth DATE,
  ADD COLUMN IF NOT EXISTS affiliate_curriculum_completed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS affiliate_usage_milestones_completed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS affiliate_unlock_notified_at TIMESTAMPTZ;

ALTER TABLE affiliates
  ADD COLUMN IF NOT EXISTS is_facts_certified BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_minor BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS age_verified_at TIMESTAMPTZ;

DO $$
DECLARE
  household_type TEXT;
  affiliate_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO household_type
    FROM pg_attribute WHERE attrelid = to_regclass('households') AND attname = 'id' AND NOT attisdropped;
  SELECT format_type(atttypid, atttypmod) INTO affiliate_type
    FROM pg_attribute WHERE attrelid = to_regclass('affiliates') AND attname = 'id' AND NOT attisdropped;

  EXECUTE format('ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS family_household_id %s',
                 COALESCE(household_type, 'INTEGER'));

  IF to_regclass('household_members') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE household_members ADD COLUMN IF NOT EXISTS affiliate_id %s',
                   COALESCE(affiliate_type, 'INTEGER'));
  END IF;
END $$;

DO $$
DECLARE
  item RECORD;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('chk_waiver_permanent_revocation',
       'waiver_revoked_permanently',
       'NOT (waiver_revoked_permanently = TRUE AND has_subscription_waiver = TRUE)'),
      ('user_governance_profiles_cohort_code_check',
       'cohort_code',
       'cohort_code IS NULL OR cohort_code IN (''FORGERS'', ''PRIME_100'')'),
      ('user_governance_profiles_auto_mode_utility_fee_cents_check',
       'auto_mode_utility_fee_cents',
       'auto_mode_utility_fee_cents >= 0')
    ) AS checks(name, column_name, expression)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
       WHERE c.conrelid = 'user_governance_profiles'::regclass
         AND c.contype = 'c'
         AND (
           c.conname = item.name
           OR (
             item.column_name = 'waiver_revoked_permanently'
             AND pg_get_constraintdef(c.oid) LIKE '%waiver_revoked_permanently%'
             AND pg_get_constraintdef(c.oid) LIKE '%has_subscription_waiver%'
           )
           OR (
             item.column_name = 'cohort_code'
             AND pg_get_constraintdef(c.oid) LIKE '%cohort_code%'
             AND pg_get_constraintdef(c.oid) LIKE '%FORGERS%'
             AND pg_get_constraintdef(c.oid) LIKE '%PRIME_100%'
           )
           OR (
             item.column_name = 'auto_mode_utility_fee_cents'
             AND pg_get_constraintdef(c.oid) LIKE '%auto_mode_utility_fee_cents >= 0%'
           )
         )
    ) THEN
      EXECUTE format('ALTER TABLE user_governance_profiles ADD CONSTRAINT %I CHECK (%s)',
                     item.name, item.expression);
    END IF;
  END LOOP;
END $$;
`;

module.exports = {
  name: 'governance_certification_family_schema',
  sql: SQL,
  up: async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(SQL);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
};
