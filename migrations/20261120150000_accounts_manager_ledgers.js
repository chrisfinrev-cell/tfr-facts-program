'use strict';

/**
 * Ledgers behind Accounts Manager:
 * credit cards, loans, brokerage, gift cards, and crypto holdings.
 * Column lists match routes/loans.js, routes/giftCards.js, and routes/investments.js.
 */
module.exports = {
  name: 'accounts_manager_ledgers',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS bank_accounts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        starting_balance NUMERIC(14,2) DEFAULT 0,
        current_balance NUMERIC(14,2) DEFAULT 0,
        notes TEXT,
        institution_name VARCHAR(120),
        account_type VARCHAR(80),
        is_archived BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS user_id INTEGER`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS name VARCHAR(120)`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS starting_balance NUMERIC(14,2) DEFAULT 0`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS current_balance NUMERIC(14,2) DEFAULT 0`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS notes TEXT`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS institution_name VARCHAR(120)`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS account_type VARCHAR(80)`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`);
    await client.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS credit_cards (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        institution VARCHAR(255),
        credit_limit NUMERIC(14, 2) NOT NULL DEFAULT 0,
        current_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
        apr NUMERIC(8, 4) NOT NULL DEFAULT 0,
        due_date_day INTEGER,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_credit_cards_user
        ON credit_cards (user_id, created_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS loans (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        institution VARCHAR(255),
        loan_type VARCHAR(40) NOT NULL DEFAULT 'personal',
        original_amount NUMERIC(14, 2),
        current_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
        interest_rate NUMERIC(8, 4) NOT NULL DEFAULT 0,
        monthly_payment NUMERIC(14, 2) NOT NULL DEFAULT 0,
        start_date DATE,
        payoff_date DATE,
        notes TEXT,
        has_escrow BOOLEAN NOT NULL DEFAULT FALSE,
        escrow_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
        escrow_taxes NUMERIC(14, 2) NOT NULL DEFAULT 0,
        escrow_insurance NUMERIC(14, 2) NOT NULL DEFAULT 0,
        escrow_pmi NUMERIC(14, 2) NOT NULL DEFAULT 0,
        escrow_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_loans_user
        ON loans (user_id, created_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS brokerage_accounts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        institution VARCHAR(255),
        account_type VARCHAR(40) NOT NULL DEFAULT 'brokerage',
        current_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
        account_number_last4 VARCHAR(4),
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS user_id INTEGER`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS name VARCHAR(255)`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS institution VARCHAR(255)`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS account_type VARCHAR(40) NOT NULL DEFAULT 'brokerage'`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS current_balance NUMERIC(14, 2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS account_number_last4 VARCHAR(4)`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS notes TEXT`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await client.query(`ALTER TABLE brokerage_accounts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_brokerage_accounts_user
        ON brokerage_accounts (user_id, created_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS brokerage_holdings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        brokerage_account_id INTEGER NOT NULL REFERENCES brokerage_accounts(id) ON DELETE CASCADE,
        symbol VARCHAR(40),
        name VARCHAR(255) NOT NULL,
        investment_type VARCHAR(40) DEFAULT 'Stocks',
        quantity NUMERIC(18, 8) NOT NULL DEFAULT 0,
        cost_basis NUMERIC(14, 2) NOT NULL DEFAULT 0,
        current_value NUMERIC(14, 2) NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS user_id INTEGER`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS brokerage_account_id INTEGER`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS symbol VARCHAR(40)`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS name VARCHAR(255)`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS investment_type VARCHAR(40) DEFAULT 'Stocks'`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS quantity NUMERIC(18, 8) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS cost_basis NUMERIC(14, 2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS current_value NUMERIC(14, 2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS notes TEXT`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await client.query(`ALTER TABLE brokerage_holdings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_brokerage_holdings_account
        ON brokerage_holdings (brokerage_account_id, current_value DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS gift_cards (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        initial_balance NUMERIC(14, 2) NOT NULL,
        current_balance NUMERIC(14, 2) NOT NULL,
        notes TEXT,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS gift_card_transactions (
        id SERIAL PRIMARY KEY,
        gift_card_id INTEGER NOT NULL REFERENCES gift_cards(id) ON DELETE CASCADE,
        amount NUMERIC(14, 2) NOT NULL,
        description TEXT,
        transaction_date DATE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_gift_cards_user
        ON gift_cards (user_id, created_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS crypto_wallet_connections (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        wallet_type VARCHAR(20) NOT NULL DEFAULT 'evm',
        address VARCHAR(120) NOT NULL,
        label VARCHAR(120),
        last_synced_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, address)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS crypto_holdings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        source VARCHAR(20) NOT NULL DEFAULT 'manual',
        wallet_connection_id INTEGER REFERENCES crypto_wallet_connections(id) ON DELETE SET NULL,
        coin_id VARCHAR(80) NOT NULL,
        coin_symbol VARCHAR(20) NOT NULL,
        coin_name VARCHAR(120) NOT NULL,
        quantity NUMERIC(24, 10) NOT NULL,
        purchase_price_usd NUMERIC(18, 8),
        purchase_date DATE,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_crypto_holdings_user
        ON crypto_holdings (user_id, created_at)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS crypto_price_cache (
        coin_id VARCHAR(80) PRIMARY KEY,
        coin_symbol VARCHAR(20),
        coin_name VARCHAR(120),
        price_usd NUMERIC(18, 8) NOT NULL DEFAULT 0,
        price_change_24h NUMERIC(10, 4) NOT NULL DEFAULT 0,
        market_cap_usd NUMERIC(24, 2) NOT NULL DEFAULT 0,
        image_url TEXT,
        last_updated TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  }
};
