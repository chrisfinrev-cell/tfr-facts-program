'use strict';

/**
 * Ensure brokerage account and holdings tables exist.
 * Vercel production does not run migrate.js, so Accounts Manager
 * creates these IF NOT EXISTS on boot and on authenticated ledger requests.
 * Safe to call repeatedly.
 */

let readyPromise = null;

const ACCOUNT_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['name', 'VARCHAR(255)'],
  ['institution', 'VARCHAR(255)'],
  ['account_type', "VARCHAR(40) NOT NULL DEFAULT 'brokerage'"],
  ['current_balance', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['cash_balance', 'NUMERIC(14, 2)'],
  ['account_number_last4', 'VARCHAR(4)'],
  ['notes', 'TEXT'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

const HOLDING_COLUMNS = [
  ['user_id', 'INTEGER'],
  ['brokerage_account_id', 'INTEGER'],
  ['symbol', 'VARCHAR(64)'],
  ['name', 'VARCHAR(255)'],
  ['investment_type', "VARCHAR(40) DEFAULT 'Stocks'"],
  ['quantity', 'NUMERIC(18, 8) NOT NULL DEFAULT 0'],
  ['cost_basis', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['current_value', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
  ['notes', 'TEXT'],
  ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
  ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
];

async function addMissingColumns(db, table, columns) {
  for (const [name, definition] of columns) {
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
  }
}

async function ensureBrokerageSchemaUncached(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS brokerage_accounts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      institution VARCHAR(255),
      account_type VARCHAR(40) NOT NULL DEFAULT 'brokerage',
      current_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
      cash_balance NUMERIC(14, 2),
      account_number_last4 VARCHAR(4),
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await addMissingColumns(db, 'brokerage_accounts', ACCOUNT_COLUMNS);

  try {
    await db.query(`
      UPDATE brokerage_accounts
         SET cash_balance = current_balance
       WHERE cash_balance IS NULL
    `);
  } catch (err) {
    console.warn('[ensureBrokerageSchema] cash_balance backfill note:', err.message);
  }

  try {
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_brokerage_accounts_user
        ON brokerage_accounts (user_id, created_at DESC)
    `);
  } catch (err) {
    console.warn('[ensureBrokerageSchema] accounts index note:', err.message);
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS brokerage_holdings (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      brokerage_account_id INTEGER NOT NULL REFERENCES brokerage_accounts(id) ON DELETE CASCADE,
      symbol VARCHAR(64),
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
  await addMissingColumns(db, 'brokerage_holdings', HOLDING_COLUMNS);

  try {
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_brokerage_holdings_account
        ON brokerage_holdings (brokerage_account_id, current_value DESC)
    `);
  } catch (err) {
    console.warn('[ensureBrokerageSchema] holdings index note:', err.message);
  }

  try {
    await db.query(`ALTER TABLE brokerage_holdings ALTER COLUMN symbol TYPE VARCHAR(64)`);
  } catch (err) {
    console.warn('[ensureBrokerageSchema] holdings symbol width note:', err.message);
  }

  await db.query(`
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
  await addMissingColumns(db, 'brokerage_account_trades', [
    ['user_id', 'INTEGER'],
    ['brokerage_account_id', 'INTEGER'],
    ['activity_type', 'VARCHAR(24)'],
    ['symbol', 'VARCHAR(64)'],
    ['quantity', 'NUMERIC(18, 8)'],
    ['price', 'NUMERIC(18, 8)'],
    ['cash_effect', 'NUMERIC(14, 2) NOT NULL DEFAULT 0'],
    ['notes', 'TEXT'],
    ['ledger_transaction_id', 'INTEGER'],
    ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT NOW()']
  ]);

  try {
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_brokerage_account_trades_account
        ON brokerage_account_trades (brokerage_account_id, created_at DESC)
    `);
  } catch (err) {
    console.warn('[ensureBrokerageSchema] trades index note:', err.message);
  }

  return { ok: true };
}

async function ensureBrokerageSchema(db) {
  if (!db) return { skipped: true };
  if (!readyPromise) {
    readyPromise = ensureBrokerageSchemaUncached(db).catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

function resetBrokerageSchemaCache() {
  readyPromise = null;
}

module.exports = {
  ensureBrokerageSchema,
  resetBrokerageSchemaCache
};
