'use strict';

require('../config/loadEnv')();
const { Pool } = require('pg');

const p = new Pool({ connectionString: process.env.DATABASE_URL });
p.query(`
  SELECT table_name
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN (
      'user_bucket_state',
      'allocation_config',
      'transaction_allocations',
      'user_hiatus_periods',
      'commission_allocations',
      'user_module_completions'
    )
  ORDER BY table_name
`).then((r) => {
  console.log('DATABASE_URL host:', ((process.env.DATABASE_URL || '').match(/@(ep-[a-z0-9-]+)/i) || [])[1] || 'unknown');
  console.log('Verified tables:', r.rows.map((x) => x.table_name));
  return p.end();
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
