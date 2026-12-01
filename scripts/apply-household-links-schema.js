'use strict';

require('../config/loadEnv')();
const { Pool } = require('pg');
const migration = require('../migrations/20261120150000_household_links_app_schema');

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    const existing = await client.query('SELECT 1 FROM _migrations WHERE name = $1', [migration.name]);
    if (existing.rowCount) {
      console.log('already applied');
    } else {
      await client.query('BEGIN');
      await migration.up(client);
      await client.query('INSERT INTO _migrations (name) VALUES ($1)', [migration.name]);
      await client.query('COMMIT');
      console.log('applied', migration.name);
    }
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* ignore */
    }
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
})();
