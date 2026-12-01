/**
 * Database Migration Runner
 *
 * Runs on every deploy via `npm run build`.
 *
 * How it works:
 * 1. Creates core tables (users, _migrations) - always runs, idempotent
 * 2. Reads migrations from migrations/ folder
 * 3. Runs new migrations in order (tracked in _migrations table)
 * Committed snapshot of the full schema lives at db/schema.sql
 * (refresh from Neon with `npm run schema:export`).
 *
 * To create a new migration:
 *   Create a file in migrations/ with format: {timestamp}_{name}.js
 *   Example: migrations/1704067200000_add_products_table.js
 *
 * Migration file format:
 *   module.exports = {
 *     name: 'add_products_table',
 *     up: async (client) => {
 *       await client.query(`CREATE TABLE products (...)`);
 *     }
 *   };
 */
require('./config/loadEnv')();

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const { ensureAuthSchema } = require('./lib/ensureAuthSchema');

// Graceful skip when DATABASE_URL is missing (platform env var issue).
// All migrations are idempotent — they'll run on the next successful deploy.
if (!process.env.DATABASE_URL) {
  console.warn('WARNING: DATABASE_URL not set — skipping migrations. They will run on next deploy.');
  process.exit(0);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

async function migrate() {
  console.log('Running migrations...');

  const client = await pool.connect();
  try {
    // 1. Create migration tracking table (always first)
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 2. Core tables (idempotent - safe to run every time)
    await runCoreMigrations(client);

    // 2b. Auth/users columns required by later folder migrations (empty-DB safe)
    await ensureAuthSchema(pool);

    // 3. Run migrations from migrations/ folder
    await runFolderMigrations(client);

    console.log('Migrations complete.');
  } finally {
    client.release();
    await pool.end();
  }
}

/**
 * Core tables that every app needs.
 * These use CREATE IF NOT EXISTS so they're safe to run repeatedly.
 */
async function runCoreMigrations(client) {
  // Users table with subscription support
  await client.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) NOT NULL,
      name VARCHAR(255),
      password_hash VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      -- Subscription fields (synced from Stripe when customer subscribes)
      stripe_subscription_id VARCHAR(255),
      subscription_status VARCHAR(50),
      subscription_plan VARCHAR(255),
      subscription_expires_at TIMESTAMPTZ,
      subscription_updated_at TIMESTAMPTZ
    )
  `);

  // Unique constraint on email (required for UPSERT)
  await client.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_idx ON users (LOWER(email))
  `);

  // Index for subscription lookups
  await client.query(`
    CREATE INDEX IF NOT EXISTS users_stripe_subscription_id_idx ON users (stripe_subscription_id)
  `);
}

/**
 * Run migrations from migrations/ folder.
 * Each migration runs once and is tracked in _migrations table.
 */
async function runFolderMigrations(client) {
  const migrationsDir = path.join(__dirname, 'migrations');

  // Skip if no migrations folder
  if (!fs.existsSync(migrationsDir)) {
    return;
  }

  // Get all migration files, sorted by name (timestamp prefix ensures order)
  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.js'))
    .sort();

  if (files.length === 0) {
    return;
  }

  // Get already-applied migrations
  const applied = await client.query('SELECT name FROM _migrations');
  const appliedNames = new Set(applied.rows.map(r => r.name));

  // Run pending migrations
  for (const file of files) {
    const migration = require(path.join(migrationsDir, file));
    const name = migration.name || file.replace('.js', '');

    if (appliedNames.has(name)) {
      continue; // Already applied
    }

    console.log(`Running migration: ${name}`);

    try {
      // No outer BEGIN: some migrations use .catch(() => {}) on optional ALTERs
      // or nest their own transactions. An outer txn would abort on swallowed errors.
      await migration.up(client);
      await client.query('INSERT INTO _migrations (name) VALUES ($1)', [name]);
      console.log(`Migration complete: ${name}`);
    } catch (err) {
      throw new Error(`Migration failed (${name}): ${err.message}`);
    }
  }
}

migrate().catch(err => {
  const msg = err && err.message ? err.message : String(err);
  console.error('Migration failed:', msg);
  if (err && err.stack) console.error(err.stack);

  // WHY: Neon pooler endpoints occasionally reject auth during Render build phase
  // (the pooler requires a live backend connection). Migrations are idempotent —
  // they will run on next deploy. Treat connection/auth errors during build as
  // non-fatal so the app can still deploy with the correct code.
  const isConnectionError = /password authentication|connection refused|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ssl|SASL/i.test(msg);
  if (isConnectionError) {
    console.warn('WARNING: DB connection failed during build (Neon pooler issue). Skipping migrations — they will run on next successful deploy.');
    process.exit(0);
  }

  process.exit(1);
});
