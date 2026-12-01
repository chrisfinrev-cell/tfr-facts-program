'use strict';

require('../config/loadEnv')({ tfrJob: true });
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const cols = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'affiliates' ORDER BY ordinal_position`
    );
    console.log(cols.rows.map((r) => r.column_name).join(', '));
  } finally {
    await pool.end();
  }
})();
