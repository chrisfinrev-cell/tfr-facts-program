'use strict';

/**
 * Trade blotter for Accounts Manager brokerage, IRA, and Roth IRA rows.
 * Production also self-heals these objects through lib/ensureBrokerageSchema.js.
 */
module.exports = {
  name: 'brokerage_account_trades',
  up: async (client) => {
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS cash_balance NUMERIC(14, 2)`);
    await client.query(`
      UPDATE brokerage_accounts
         SET cash_balance = current_balance
       WHERE cash_balance IS NULL
    `);
    await client.query(`ALTER TABLE brokerage_holdings ALTER COLUMN symbol TYPE VARCHAR(64)`).catch(function () {});
    await client.query(`
      CREATE TABLE IF NOT EXISTS brokerage_account_trades (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        brokerage_account_id INTEGER NOT NULL REFERENCES brokerage_accounts(id) ON DELETE CASCADE,
        activity_type VARCHAR(24) NOT NULL,
        symbol VARCHAR(64),
        quantity NUMERIC(18, 8),
        price NUMERIC(18, 8),
        cash_effect NUMERIC(14, 2) NOT NULL,
        notes TEXT,
        ledger_transaction_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_brokerage_account_trades_account
        ON brokerage_account_trades (brokerage_account_id, created_at DESC)
    `);
  }
};
