'use strict';

/**
 * Lean Neon affiliates lacked heartbeat/compliance columns and affiliate_heartbeats.
 * Required for Monthly Audit status + completion persistence.
 */
module.exports = {
  name: 'mod_affiliate_monthly_audit_schema',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS affiliate_heartbeats (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        month_year VARCHAR(7) NOT NULL,
        completed_at TIMESTAMPTZ,
        notes TEXT,
        signature_name TEXT,
        signature_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
        allocation_audit_reviewed BOOLEAN NOT NULL DEFAULT FALSE,
        transaction_ledger_reviewed BOOLEAN NOT NULL DEFAULT FALSE,
        ip_address TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, month_year)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS affiliate_heartbeats_user_month_idx
        ON affiliate_heartbeats (user_id, month_year)
    `);

    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS status VARCHAR(32) DEFAULT 'active'`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS affiliate_monthly_status VARCHAR(32)`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS commissions_on_compliance_hold BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS orphan_placement_eligible BOOLEAN DEFAULT TRUE`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS compliance_hold_month VARCHAR(7)`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS last_heartbeat_date DATE`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS heartbeat_status VARCHAR(32) DEFAULT 'active'`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS consecutive_missed_heartbeats INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
  }
};
