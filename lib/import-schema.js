'use strict';

/**
 * Lean Neon self-heal for CSV / OFX import surfaces.
 */

async function ensureImportSchema(db) {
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

  await db.query(`
    CREATE TABLE IF NOT EXISTS import_batches (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      file_name VARCHAR(255),
      file_type VARCHAR(40),
      account_type VARCHAR(80),
      record_count INTEGER DEFAULT 0,
      imported_at TIMESTAMPTZ DEFAULT NOW(),
      metadata JSONB DEFAULT '{}'::jsonb
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS import_merchant_rules (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      merchant_key VARCHAR(100) NOT NULL,
      category_id INTEGER NOT NULL REFERENCES categories(id),
      use_count INTEGER DEFAULT 1,
      last_used_at TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (user_id, merchant_key)
    )
  `);

  // Lean Neon: History/manual entry already self-heal these columns.
  // Import preview SQL and INSERT also need them before the first visit to History.
  const { ensureTransactionLedgerSchema } = require('./transaction-columns');
  await ensureTransactionLedgerSchema(db);

  // Optional columns used by import save path
  await db.query(`
    DO $$ BEGIN
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS import_batch_id INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source VARCHAR(40);
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bank_account_id INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS brokerage_account_id INTEGER;
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS subcategory VARCHAR(120);
    EXCEPTION WHEN others THEN NULL;
    END $$
  `);
}

async function ensureManualImportAccount(db, userId) {
  await ensureImportSchema(db);
  const existing = await db.query(
    `SELECT id, name FROM bank_accounts
      WHERE user_id = $1 AND COALESCE(is_archived, FALSE) = FALSE
      ORDER BY id ASC
      LIMIT 1`,
    [userId]
  );
  if (existing.rows[0]) return existing.rows[0];

  const created = await db.query(
    `INSERT INTO bank_accounts (user_id, name, starting_balance, current_balance, account_type)
     VALUES ($1, 'Manual Ledger', 0, 0, 'checking')
     RETURNING id, name`,
    [userId]
  );
  return created.rows[0];
}

module.exports = {
  ensureImportSchema,
  ensureManualImportAccount
};
