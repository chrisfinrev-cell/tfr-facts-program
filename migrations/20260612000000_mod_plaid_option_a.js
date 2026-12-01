/**
 * mod_plaid Option A — Link token, item exchange, sync pipeline tables.
 * Empty-DB / thin-schema.sql safe: upgrades incomplete tables created by db/schema.sql.
 */
module.exports = {
  name: 'mod_plaid_option_a',
  up: async (client) => {
    await client.query(`CREATE SCHEMA IF NOT EXISTS mod_plaid`);

    async function columnExists(schema, table, column) {
      const r = await client.query(
        `SELECT 1
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
         LIMIT 1`,
        [schema, table, column]
      );
      return r.rows.length > 0;
    }

    async function tableExists(schema, table) {
      const r = await client.query(
        `SELECT to_regclass($1) AS reg`,
        [`${schema}.${table}`]
      );
      return Boolean(r.rows[0] && r.rows[0].reg);
    }

    async function rowCount(schema, table) {
      const r = await client.query(`SELECT count(*)::int AS n FROM ${schema}.${table}`);
      return r.rows[0].n;
    }

    // ── user_items ────────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS mod_plaid.user_items (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id VARCHAR(128),
        item_id TEXT NOT NULL UNIQUE,
        access_token_encrypted TEXT NOT NULL,
        institution_id TEXT,
        institution_name TEXT,
        transactions_sync_cursor TEXT,
        status VARCHAR(20) NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      ALTER TABLE mod_plaid.user_items
        ADD COLUMN IF NOT EXISTS session_id VARCHAR(128),
        ADD COLUMN IF NOT EXISTS institution_id TEXT,
        ADD COLUMN IF NOT EXISTS institution_name TEXT,
        ADD COLUMN IF NOT EXISTS transactions_sync_cursor TEXT,
        ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
    `);
    await client.query(`
      UPDATE mod_plaid.user_items SET status = 'active' WHERE status IS NULL
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS user_items_user_id_idx
        ON mod_plaid.user_items (user_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS user_items_status_idx
        ON mod_plaid.user_items (user_id, status)
    `);

    // ── account_balances (schema.sql used current_cents / no user_item_id) ────
    if (await tableExists('mod_plaid', 'account_balances')) {
      const hasUserItemId = await columnExists('mod_plaid', 'account_balances', 'user_item_id');
      if (!hasUserItemId) {
        if ((await rowCount('mod_plaid', 'account_balances')) === 0) {
          await client.query(`DROP TABLE mod_plaid.account_balances CASCADE`);
        } else {
          await client.query(`
            ALTER TABLE mod_plaid.account_balances
              ADD COLUMN IF NOT EXISTS user_item_id INTEGER REFERENCES mod_plaid.user_items(id) ON DELETE CASCADE,
              ADD COLUMN IF NOT EXISTS account_name TEXT,
              ADD COLUMN IF NOT EXISTS official_name TEXT,
              ADD COLUMN IF NOT EXISTS account_type VARCHAR(32),
              ADD COLUMN IF NOT EXISTS account_subtype VARCHAR(32),
              ADD COLUMN IF NOT EXISTS current_balance NUMERIC(14,2),
              ADD COLUMN IF NOT EXISTS available_balance NUMERIC(14,2),
              ADD COLUMN IF NOT EXISTS currency_code VARCHAR(3) DEFAULT 'USD',
              ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ DEFAULT NOW(),
              ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
              ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
          `);
        }
      }
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS mod_plaid.account_balances (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_item_id INTEGER NOT NULL REFERENCES mod_plaid.user_items(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        account_name TEXT,
        official_name TEXT,
        account_type VARCHAR(32),
        account_subtype VARCHAR(32),
        current_balance NUMERIC(14,2),
        available_balance NUMERIC(14,2),
        currency_code VARCHAR(3) DEFAULT 'USD',
        last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, account_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS account_balances_user_item_idx
        ON mod_plaid.account_balances (user_item_id)
    `);

    // ── synced_transactions (schema.sql used amount_cents / date / no user_item_id)
    if (await tableExists('mod_plaid', 'synced_transactions')) {
      const hasUserItemId = await columnExists('mod_plaid', 'synced_transactions', 'user_item_id');
      if (!hasUserItemId) {
        if ((await rowCount('mod_plaid', 'synced_transactions')) === 0) {
          await client.query(`DROP TABLE mod_plaid.synced_transactions CASCADE`);
        } else {
          await client.query(`
            ALTER TABLE mod_plaid.synced_transactions
              ADD COLUMN IF NOT EXISTS user_item_id INTEGER REFERENCES mod_plaid.user_items(id) ON DELETE CASCADE,
              ADD COLUMN IF NOT EXISTS account_id TEXT,
              ADD COLUMN IF NOT EXISTS amount NUMERIC(12,2),
              ADD COLUMN IF NOT EXISTS transaction_date DATE,
              ADD COLUMN IF NOT EXISTS merchant_name TEXT,
              ADD COLUMN IF NOT EXISTS category JSONB,
              ADD COLUMN IF NOT EXISTS ledger_entry_id INTEGER,
              ADD COLUMN IF NOT EXISTS core_transaction_id INTEGER,
              ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
              ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
          `);
        }
      }
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS mod_plaid.synced_transactions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_item_id INTEGER NOT NULL REFERENCES mod_plaid.user_items(id) ON DELETE CASCADE,
        plaid_transaction_id TEXT NOT NULL UNIQUE,
        account_id TEXT NOT NULL,
        amount NUMERIC(12,2) NOT NULL,
        transaction_date DATE NOT NULL,
        name TEXT,
        merchant_name TEXT,
        category JSONB,
        pending BOOLEAN NOT NULL DEFAULT false,
        ledger_entry_id INTEGER,
        core_transaction_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS synced_transactions_user_id_idx
        ON mod_plaid.synced_transactions (user_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS synced_transactions_pending_idx
        ON mod_plaid.synced_transactions (user_id, pending)
    `);
  },
};
