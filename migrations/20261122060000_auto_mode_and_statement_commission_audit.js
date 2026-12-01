/**
 * Auto Mode flag on users + statement commission audit ledger.
 * Auto Mode utility ($10) never enters the 31% commission pool.
 */
module.exports = {
  name: 'auto_mode_and_statement_commission_audit',
  up: async (client) => {
    await client.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS auto_mode_active BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS auto_mode_statement_id TEXT,
        ADD COLUMN IF NOT EXISTS auto_mode_updated_at TIMESTAMPTZ
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS statement_commission_audits (
        id BIGSERIAL PRIMARY KEY,
        statement_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        commissionable_dollars NUMERIC(12,2) NOT NULL DEFAULT 0,
        auto_mode_utility_dollars NUMERIC(12,2) NOT NULL DEFAULT 0,
        allocations JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (statement_id)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_statement_commission_audits_user
        ON statement_commission_audits (user_id)
    `);
  }
};
