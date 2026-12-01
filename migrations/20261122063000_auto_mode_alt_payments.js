/**
 * Pending / captured alternative Auto Mode utility payments ($10, non-commissionable).
 */
module.exports = {
  name: 'auto_mode_alt_payments',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS auto_mode_alt_payments (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        billing_period_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL DEFAULT 1000,
        kind TEXT NOT NULL DEFAULT 'auto_mode_utility',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, billing_period_key, session_id)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_auto_mode_alt_payments_user_period
        ON auto_mode_alt_payments (user_id, billing_period_key)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_auto_mode_alt_payments_session
        ON auto_mode_alt_payments (session_id)
    `);
  }
};
