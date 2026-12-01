'use strict';

/**
 * Tables required by Family Ledger FI + tagged sharing cards.
 */
module.exports = {
  name: 'household_fi_and_sharing',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS household_fi_calculator (
        id SERIAL PRIMARY KEY,
        household_id INTEGER NOT NULL UNIQUE REFERENCES households(id) ON DELETE CASCADE,
        total_monthly_expenses NUMERIC(14, 2) NOT NULL DEFAULT 0,
        total_current_savings NUMERIC(14, 2) NOT NULL DEFAULT 0,
        total_monthly_savings NUMERIC(14, 2) NOT NULL DEFAULT 0,
        safe_withdrawal_rate NUMERIC(6, 3) NOT NULL DEFAULT 4.0,
        expected_return_rate NUMERIC(6, 3) NOT NULL DEFAULT 7.0,
        member_count INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS household_sharing_settings (
        id SERIAL PRIMARY KEY,
        household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category_id INTEGER REFERENCES categories(id) ON DELETE CASCADE,
        share_allocations BOOLEAN NOT NULL DEFAULT false,
        share_transactions BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (household_id, user_id, category_id)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS household_sharing_settings_household_idx
        ON household_sharing_settings (household_id)
    `);
  },

  down: async (client) => {
    await client.query(`DROP TABLE IF EXISTS household_sharing_settings`);
    await client.query(`DROP TABLE IF EXISTS household_fi_calculator`);
  }
};
