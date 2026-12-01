'use strict';

let ensured = false;
let ensurePromise = null;

/**
 * Ensure year archive tables exist (idempotent).
 * Safe to call from year-archive routes when tables are missing in local/dev DBs.
 */
async function ensureYearArchiveSchema(pool) {
  if (ensured) return;
  if (ensurePromise) return ensurePromise;

  ensurePromise = (async () => {
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS year_end_snapshots (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          year INTEGER NOT NULL,
          snapshot_date DATE NOT NULL,
          balance_data JSONB NOT NULL DEFAULT '{}'::jsonb,
          is_locked BOOLEAN NOT NULL DEFAULT FALSE,
          locked_at TIMESTAMPTZ,
          grace_period_ends DATE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (user_id, year)
        )
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_year_end_snapshots_user_year
          ON year_end_snapshots (user_id, year DESC)
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS archive_warnings (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          year_to_delete INTEGER NOT NULL,
          deletion_date DATE,
          warning_level INTEGER NOT NULL DEFAULT 1,
          sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          acknowledged_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_archive_warnings_user_pending
          ON archive_warnings (user_id)
          WHERE acknowledged_at IS NULL
      `);
      ensured = true;
      console.log('[YearArchive] Schema ensured (year_end_snapshots, archive_warnings)');
    } finally {
      client.release();
    }
  })().catch((err) => {
    ensurePromise = null;
    throw err;
  });

  return ensurePromise;
}

module.exports = { ensureYearArchiveSchema };
