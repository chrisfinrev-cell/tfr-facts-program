/**
 * Courtesy SMS opt-in + E.164 phone for governance notices.
 * Backfills phone_e164 from verified_phone when present.
 */
module.exports = {
  name: 'sms_courtesy_opt_in',
  up: async (client) => {
    await client.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS phone_e164 TEXT,
        ADD COLUMN IF NOT EXISTS sms_courtesy_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS terms_accepted_at_utc TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS sms_courtesy_opted_in_at_utc TIMESTAMPTZ
    `);

    await client.query(`
      UPDATE users
      SET phone_e164 = verified_phone
      WHERE phone_e164 IS NULL
        AND verified_phone IS NOT NULL
        AND btrim(verified_phone) <> ''
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_users_sms_courtesy_opt_in
        ON users (sms_courtesy_opt_in)
        WHERE sms_courtesy_opt_in = TRUE
    `);
  }
};
