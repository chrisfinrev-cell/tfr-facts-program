'use strict';

require('../config/loadEnv')();
const { Pool } = require('pg');
const { ensureYearArchiveSchema } = require('../lib/ensureYearArchiveSchema');

async function main() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('neon.tech')
      ? { rejectUnauthorized: false }
      : undefined
  });
  try {
    await ensureYearArchiveSchema(pool);
    const r = await pool.query(
      `SELECT to_regclass('public.year_end_snapshots') AS snapshots,
              to_regclass('public.archive_warnings') AS warnings`
    );
    console.log(r.rows[0]);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
