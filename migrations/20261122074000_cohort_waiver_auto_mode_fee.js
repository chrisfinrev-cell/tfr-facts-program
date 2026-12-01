/**
 * Cohort invitee governance fields:
 * - cohort_code (FORGERS / PRIME_100) alongside existing cohort enum
 * - lifetime waiver flag
 * - Auto Mode $10 utility fee (never waived for cohorts)
 */
module.exports = {
  name: 'cohort_waiver_auto_mode_fee',
  up: async (client) => {
    await client.query(`
      ALTER TABLE user_governance_profiles
        ADD COLUMN IF NOT EXISTS cohort_code TEXT
          CHECK (cohort_code IS NULL OR cohort_code IN ('FORGERS', 'PRIME_100')),
        ADD COLUMN IF NOT EXISTS waiver_is_lifetime BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS auto_mode_utility_fee_cents INTEGER NOT NULL DEFAULT 1000
          CHECK (auto_mode_utility_fee_cents >= 0),
        ADD COLUMN IF NOT EXISTS auto_mode_fee_waived BOOLEAN NOT NULL DEFAULT FALSE
    `);

    // Backfill cohort_code from existing cohort enum when present
    await client.query(`
      UPDATE user_governance_profiles
      SET cohort_code = CASE cohort::text
        WHEN 'forger' THEN 'FORGERS'
        WHEN 'prime_100' THEN 'PRIME_100'
        ELSE cohort_code
      END
      WHERE cohort_code IS NULL
        AND cohort::text IN ('forger', 'prime_100')
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_user_gov_cohort_code
        ON user_governance_profiles (cohort_code)
        WHERE cohort_code IS NOT NULL
    `);
  }
};
