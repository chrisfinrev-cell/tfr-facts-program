'use strict';

require('../config/loadEnv')();
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const cols = await pool.query(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_name = 'household_links'
       ORDER BY ordinal_position`
    );
    console.log('household_links:', cols.rows);
    const regs = await pool.query(
      `SELECT to_regclass('public.affiliates') AS affiliates,
              to_regclass('public.commissions') AS commissions,
              to_regclass('public.family_commission_gifts') AS gifts`
    );
    console.log('regs:', regs.rows[0]);
  } finally {
    await pool.end();
  }
})();
