/**
 * Idempotent repair for cohort seat signature storage + waiver fee columns.
 * Safe if 20261203070000 already applied or if tables were created by ensureTables.
 */
module.exports = {
  name: 'ensure_cohort_sign_schema',
  up: async (client) => {
    const { ensureTables } = require('../modules/mod_cohort_invites/store');
    await ensureTables(client);

    await client.query(`
      ALTER TABLE user_governance_profiles
        ADD COLUMN IF NOT EXISTS cohort_code TEXT,
        ADD COLUMN IF NOT EXISTS waiver_is_lifetime BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS auto_mode_utility_fee_cents INTEGER NOT NULL DEFAULT 1000,
        ADD COLUMN IF NOT EXISTS auto_mode_fee_waived BOOLEAN NOT NULL DEFAULT FALSE
    `);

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

    await client.query(`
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
};
