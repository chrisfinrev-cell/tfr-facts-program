/**
 * Affirmative checkout disclosure acceptances (1st-of-month / no-refunds / audit terms).
 */
module.exports = {
  name: 'checkout_terms_acceptances',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS checkout_terms_acceptances (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        terms_version TEXT NOT NULL,
        accepted_at TIMESTAMPTZ NOT NULL,
        plan_key TEXT,
        include_auto_mode_utility BOOLEAN NOT NULL DEFAULT FALSE,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_checkout_terms_acceptances_user
        ON checkout_terms_acceptances (user_id, created_at DESC)
    `);
  }
};
