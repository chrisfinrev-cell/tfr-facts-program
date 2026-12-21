'use strict';

/**
 * Ensure Accounts Manager ledger tables exist.
 * Vercel production does not run migrate.js, so bank, card, loan, gift,
 * crypto, and brokerage tables are created IF NOT EXISTS on boot and on
 * authenticated Accounts Manager requests.
 * Safe to call repeatedly.
 */

const { ensureBrokerageSchema } = require('./ensureBrokerageSchema');

let readyPromise = null;

const BANK_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['name', 'VARCHAR(120)'],
  ['starting_balance', 'NUMERIC(14,2) DEFAULT 0'],
  ['current_balance', 'NUMERIC(14,2) DEFAULT 0'],
  ['notes', 'TEXT'],
  ['institution_name', 'VARCHAR(120)'],
  ['account_type', 'VARCHAR(80)'],
  ['is_archived', 'BOOLEAN DEFAULT FALSE'],
  ['created_at', 'TIMESTAMPTZ DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ DEFAULT NOW()']
];

const CARD_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['name', 'VARCHAR(255)'],
  ['institution', 'VARCHAR(255)'],
  ['credit_limit', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['current_balance', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['apr', 'NUMERIC(8, 4) NOT NULL DEFAULT 0'],
  ['due_date_day', 'INTEGER'],
  ['notes', 'TEXT'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const LOAN_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['name', 'VARCHAR(255)'],
  ['institution', 'VARCHAR(255)'],
  ['loan_type', "VARCHAR(40) NOT NULL DEFAULT 'personal'"],
  ['original_amount', 'NUMERIC(14, 2)'],
  ['current_balance', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['interest_rate', 'NUMERIC(8, 4) NOT NULL DEFAULT 0'],
  ['monthly_payment', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['start_date', 'DATE'],
  ['payoff_date', 'DATE'],
  ['notes', 'TEXT'],
  ['has_escrow', 'BOOLEAN NOT NULL DEFAULT FALSE'],
  ['escrow_amount', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['escrow_taxes', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['escrow_insurance', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['escrow_pmi', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['escrow_balance', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const GIFT_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['name', 'VARCHAR(255)'],
  ['initial_balance', 'NUMERIC(14, 2)'],
  ['current_balance', 'NUMERIC(14, 2)'],
  ['notes', 'TEXT'],
  ['is_archived', 'BOOLEAN NOT NULL DEFAULT FALSE'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const GIFT_TXN_COLUMNS = [
  ['gift_card_id', 'INTEGER'],
  ['amount', 'NUMERIC(14, 2)'],
  ['description', 'TEXT'],
  ['transaction_date', 'DATE'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const WALLET_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['wallet_type', "VARCHAR(20) NOT NULL DEFAULT 'evm'"],
  ['address', 'VARCHAR(120)'],
  ['label', 'VARCHAR(120)'],
  ['last_synced_at', 'TIMESTAMPTZ'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const CRYPTO_HOLDING_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['source', "VARCHAR(20) NOT NULL DEFAULT 'manual'"],
  ['wallet_connection_id', 'INTEGER'],
  ['coin_id', 'VARCHAR(80)'],
  ['coin_symbol', 'VARCHAR(20)'],
  ['coin_name', 'VARCHAR(120)'],
  ['quantity', 'NUMERIC(24, 10)'],
  ['purchase_price_usd', 'NUMERIC(18, 8)'],
  ['purchase_date', 'DATE'],
  ['notes', 'TEXT'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const PRICE_CACHE_COLUMNS = [
  ['coin_symbol', 'VARCHAR(20)'],
  ['coin_name', 'VARCHAR(120)'],
  ['price_usd', 'NUMERIC(18, 8) NOT NULL DEFAULT 0'],
  ['price_change_24h', 'NUMERIC(10, 4) NOT NULL DEFAULT 0'],
  ['market_cap_usd', 'NUMERIC(24, 2) NOT NULL DEFAULT 0'],
  ['image_url', 'TEXT'],
  ['last_updated', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

async function addMissingColumns(db, table, columns) {
  for (const [name, definition] of columns) {
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }
}

async function createIndex(db, sql, label) {
  try {
    await db.query(sql);
  } catch (err) {
    console.warn(`[ensureAccountsManagerSchema] ${label}:`, err.message);
  }
}

async function ensureBankListColumns(db) {
  const existing = await db.query(`SELECT to_regclass('public.transactions') AS transactions`);
  if (!existing.rows[0] || !existing.rows[0].transactions) return;
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bank_account_id INTEGER`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS amount NUMERIC(14, 2)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS type VARCHAR(32)`);
}

async function ensureAccountsManagerSchemaUncached(db) {
  await db.query(`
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
  await addMissingColumns(db, 'bank_accounts', BANK_COLUMNS);
  await ensureBankListColumns(db);

  await db.query(`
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
  await addMissingColumns(db, 'credit_cards', CARD_COLUMNS);
  await createIndex(
    db,
    `CREATE INDEX IF NOT EXISTS idx_credit_cards_user ON credit_cards (user_id, created_at DESC)`,
    'credit cards index'
  );

  await db.query(`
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
  await addMissingColumns(db, 'loans', LOAN_COLUMNS);
  await createIndex(
    db,
    `CREATE INDEX IF NOT EXISTS idx_loans_user ON loans (user_id, created_at DESC)`,
    'loans index'
  );

  await db.query(`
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
  await addMissingColumns(db, 'gift_cards', GIFT_COLUMNS);

  await db.query(`
    CREATE TABLE IF NOT EXISTS gift_card_transactions (
      id SERIAL PRIMARY KEY,
      gift_card_id INTEGER NOT NULL REFERENCES gift_cards(id) ON DELETE CASCADE,
      amount NUMERIC(14, 2) NOT NULL,
      description TEXT,
      transaction_date DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await addMissingColumns(db, 'gift_card_transactions', GIFT_TXN_COLUMNS);
  await createIndex(
    db,
    `CREATE INDEX IF NOT EXISTS idx_gift_cards_user ON gift_cards (user_id, created_at DESC)`,
    'gift cards index'
  );

  await db.query(`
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
  await addMissingColumns(db, 'crypto_wallet_connections', WALLET_COLUMNS);
  await createIndex(
    db,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_crypto_wallet_user_address ON crypto_wallet_connections (user_id, address)`,
    'crypto wallet unique index'
  );

  await db.query(`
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
  await addMissingColumns(db, 'crypto_holdings', CRYPTO_HOLDING_COLUMNS);
  await createIndex(
    db,
    `CREATE INDEX IF NOT EXISTS idx_crypto_holdings_user ON crypto_holdings (user_id, created_at)`,
    'crypto holdings index'
  );

  await db.query(`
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
  await addMissingColumns(db, 'crypto_price_cache', PRICE_CACHE_COLUMNS);

  await ensureBrokerageSchema(db);
  return { ok: true };
}

async function ensureAccountsManagerSchema(db) {
  if (!db) return { skipped: true };
  if (!readyPromise) {
    readyPromise = ensureAccountsManagerSchemaUncached(db).catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

function resetAccountsManagerSchemaCache() {
  readyPromise = null;
}

function ensureAccountsManagerMiddleware(pool) {
  return async function ensureAccountsManagerReady(req, res, next) {
    try {
      await ensureAccountsManagerSchema(pool);
      next();
    } catch (err) {
      console.error('[ensureAccountsManagerSchema]', err.message);
      res.status(500).json({ error: 'Failed to prepare account storage' });
    }
  };
}

module.exports = {
  ensureAccountsManagerSchema,
  ensureAccountsManagerMiddleware,
  resetAccountsManagerSchemaCache
};
