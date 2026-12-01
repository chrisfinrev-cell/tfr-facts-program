'use strict';

let cachedColumns = null;
let cachedAllocColumns = null;
let ensuredSchema = false;

function sanitizeNumber(val) {
  const parsed = parseFloat(val);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clearTransactionColumnsCache() {
  cachedColumns = null;
  cachedAllocColumns = null;
  ensuredSchema = false;
}

async function loadTransactionColumns(db) {
  if (cachedColumns) return cachedColumns;
  const found = await db.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'transactions'`
  );
  const cols = {};
  found.rows.forEach((row) => { cols[row.column_name] = true; });
  cachedColumns = cols;
  return cols;
}

async function tableExists(db, tableName) {
  const result = await db.query(
    `SELECT 1
       FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = $1
      LIMIT 1`,
    [tableName]
  );
  return result.rows.length > 0;
}

async function loadCategoryColumns(db) {
  const found = await db.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'categories'`
  );
  const cols = {};
  found.rows.forEach((row) => { cols[row.column_name] = true; });
  return cols;
}

/**
 * Self-heal ledger columns expected by History + TransactionForm on lean Neon schemas.
 * Safe to call repeatedly (IF NOT EXISTS).
 */
async function ensureTransactionLedgerSchema(db) {
  if (ensuredSchema && cachedColumns && cachedColumns.category_id) {
    return cachedColumns;
  }

  await db.query(`
    ALTER TABLE transactions
      ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES categories(id),
      ADD COLUMN IF NOT EXISTS transaction_date DATE,
      ADD COLUMN IF NOT EXISTS is_split BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2),
      ADD COLUMN IF NOT EXISTS amount_cents INTEGER,
      ADD COLUMN IF NOT EXISTS description TEXT,
      ADD COLUMN IF NOT EXISTS occurred_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
  `);

  // Backfill date/amount from lean schema columns when present
  await db.query(`
    UPDATE transactions
       SET transaction_date = COALESCE(transaction_date, occurred_at::date, created_at::date, CURRENT_DATE)
     WHERE transaction_date IS NULL
  `).catch(function () { /* older DBs without occurred_at/created_at */ });

  await db.query(`
    UPDATE transactions
       SET amount = ROUND(amount_cents / 100.0, 2)
     WHERE amount IS NULL AND amount_cents IS NOT NULL
  `).catch(function () { /* no amount_cents */ });

  await db.query(`
    UPDATE transactions
       SET amount_cents = ROUND(amount * 100)::INTEGER
     WHERE amount_cents IS NULL AND amount IS NOT NULL
  `).catch(function () { /* no amount */ });

  await db.query(`
    ALTER TABLE categories
      ADD COLUMN IF NOT EXISTS color TEXT,
      ADD COLUMN IF NOT EXISTS icon TEXT,
      ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0
  `).catch(function () { /* categories may be missing in some envs */ });

  // Split receipts store child rows here; Neon lean schema uses amount_cents (not amount)
  await db.query(`
    CREATE TABLE IF NOT EXISTS transaction_allocations (
      id SERIAL PRIMARY KEY,
      transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
      category_id INTEGER REFERENCES categories(id),
      percentage NUMERIC(8, 2),
      amount_cents INTEGER,
      bucket_slug TEXT
    )
  `).catch(function () { /* table may already exist with a different shape */ });

  await db.query(`
    ALTER TABLE transaction_allocations
      ADD COLUMN IF NOT EXISTS category_id INTEGER,
      ADD COLUMN IF NOT EXISTS percentage NUMERIC(8, 2),
      ADD COLUMN IF NOT EXISTS amount_cents INTEGER,
      ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2),
      ADD COLUMN IF NOT EXISTS bucket_slug TEXT
  `).catch(function () { /* ignore if table missing in restricted envs */ });

  await db.query(`
    UPDATE transaction_allocations
       SET amount = ROUND(amount_cents / 100.0, 2)
     WHERE amount IS NULL AND amount_cents IS NOT NULL
  `).catch(function () { /* no amount / amount_cents */ });

  await db.query(`
    UPDATE transaction_allocations
       SET amount_cents = ROUND(amount * 100)::INTEGER
     WHERE amount_cents IS NULL AND amount IS NOT NULL
  `).catch(function () { /* no amount / amount_cents */ });

  cachedColumns = null;
  cachedAllocColumns = null;
  ensuredSchema = true;
  return loadTransactionColumns(db);
}

const DEFAULT_ALLOCATION_PCT = {
  necessities: 50,
  reserve: 10,
  velocity: 10,
  lifestyle: 10,
  growth: 10,
  legacy: 10
};

/**
 * Income posting snapshots bucket % from allocation_config.
 * Lean Neon DBs may lack that table — create + seed FACTS defaults.
 */
async function ensureAllocationConfig(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS allocation_config (
      category_id INTEGER PRIMARY KEY REFERENCES categories(id) ON DELETE CASCADE,
      percentage NUMERIC(6, 2) NOT NULL DEFAULT 0
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS permanent_allocations (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      percentage NUMERIC(6, 2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, category_id)
    )
  `).catch(function () { /* may already exist */ });

  await db.query(`
    CREATE TABLE IF NOT EXISTS user_allocations (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      percentage NUMERIC(6, 2) NOT NULL DEFAULT 0,
      is_temporary BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, category_id, is_temporary)
    )
  `).catch(function () { /* may already exist */ });

  const cats = await db.query(
    `SELECT id, slug FROM categories WHERE slug = ANY($1::text[])`,
    [Object.keys(DEFAULT_ALLOCATION_PCT)]
  );
  for (const cat of cats.rows) {
    const pct = DEFAULT_ALLOCATION_PCT[cat.slug];
    if (pct == null) continue;
    await db.query(
      `INSERT INTO allocation_config (category_id, percentage)
       VALUES ($1, $2)
       ON CONFLICT (category_id) DO NOTHING`,
      [cat.id, pct]
    );
  }
}

async function loadAllocationColumns(db) {
  if (cachedAllocColumns) return cachedAllocColumns;
  const found = await db.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'transaction_allocations'`
  );
  const cols = {};
  found.rows.forEach((row) => { cols[row.column_name] = true; });
  cachedAllocColumns = cols;
  return cols;
}

function allocationAmountExpression(cols, alias) {
  const prefix = alias ? alias + '.' : '';
  if (cols.amount && cols.amount_cents) {
    return 'COALESCE(' + prefix + 'amount, ' + prefix + 'amount_cents / 100.0)';
  }
  if (cols.amount) return prefix + 'amount';
  if (cols.amount_cents) return prefix + 'amount_cents / 100.0';
  return 'NULL';
}

/**
 * Insert one split/income allocation row using whatever money columns exist.
 * @param {{transactionId:number, categoryId:number, percentage?:number|string, amountDollars?:number, bucketSlug?:string}} row
 */
async function insertTransactionAllocation(client, row) {
  const cols = await loadAllocationColumns(client);
  const fields = [];
  const values = [];

  function add(column, value) {
    if (!cols[column]) return;
    fields.push(column);
    values.push(value);
  }

  add('transaction_id', row.transactionId);
  add('category_id', row.categoryId);
  if (row.percentage != null) add('percentage', row.percentage);
  if (row.amountDollars != null && Number.isFinite(Number(row.amountDollars))) {
    const dollars = Number(row.amountDollars);
    add('amount', dollars);
    add('amount_cents', Math.round(dollars * 100));
  }
  if (row.bucketSlug) add('bucket_slug', row.bucketSlug);

  if (!fields.length) {
    throw new Error('transaction_allocations has no writable columns');
  }

  const placeholders = values.map(function (_, i) { return '$' + (i + 1); }).join(', ');
  return client.query(
    'INSERT INTO transaction_allocations (' + fields.join(', ') + ') VALUES (' + placeholders + ') RETURNING *',
    values
  );
}

function finiteSql(expr) {
  return '(CASE WHEN (' + expr + ')::text = \'NaN\' THEN 0 ELSE COALESCE(' + expr + ', 0) END)';
}

function moneyExpression(cols, alias) {
  const prefix = alias ? alias + '.' : '';
  if (cols.amount && cols.amount_cents) {
    return finiteSql('COALESCE(' + prefix + 'amount, ' + prefix + 'amount_cents / 100.0)');
  }
  if (cols.amount) return finiteSql(prefix + 'amount');
  if (cols.amount_cents) return finiteSql(prefix + 'amount_cents / 100.0');
  return '0';
}

module.exports = {
  sanitizeNumber,
  loadTransactionColumns,
  clearTransactionColumnsCache,
  ensureTransactionLedgerSchema,
  ensureAllocationConfig,
  DEFAULT_ALLOCATION_PCT,
  loadCategoryColumns,
  loadAllocationColumns,
  allocationAmountExpression,
  insertTransactionAllocation,
  tableExists,
  moneyExpression
};
