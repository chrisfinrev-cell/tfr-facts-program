/**
 * Ensure admin NDA status + cohort agreement columns exist on Neon.
 * Idempotent; safe if prior cohort / NDA migrations already applied.
 */
module.exports = {
  name: 'ensure_nda_agreement_status_schema',
  up: async (client) => {
    const { ensureNdaAgreementSchema } = require('../lib/ensureNdaAgreementSchema');
    await ensureNdaAgreementSchema(client);

    // Keep Auto Mode $10.00/mo utility fee columns present and unwaived by default.
    await client.query(`
      ALTER TABLE user_governance_profiles
        ADD COLUMN IF NOT EXISTS auto_mode_utility_fee_cents INTEGER NOT NULL DEFAULT 1000,
        ADD COLUMN IF NOT EXISTS auto_mode_fee_waived BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS cohort_code TEXT,
        ADD COLUMN IF NOT EXISTS waiver_is_lifetime BOOLEAN NOT NULL DEFAULT FALSE
    `);
  }
};
