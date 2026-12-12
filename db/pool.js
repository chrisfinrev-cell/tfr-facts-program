/**
 * Database Connection Pool
 *
 * Shared PostgreSQL connection pool for all modules.
 * Lives in the repo so modules can require it via relative path.
 * Only this file may create new Pool(); all queries go through named functions.
 */

const { Pool, types } = require('pg');

// Normalize PostgreSQL timestamps to ISO UTC for JS.
// Neon/pg often returns timestamptz like "2026-12-12 18:01:49.883551+00".
// Blindly appending "Z" produced "...+00Z", which throws "Invalid time value".
const TIMESTAMP_OID = 1114;
const TIMESTAMPTZ_OID = 1184;
function toISO(val) {
  if (val == null || val === '') return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  let r = String(val).trim().replace(' ', 'T').replace(/\u0000/g, '');
  // Undo legacy bad form "...+00Z" / "...+00:00Z".
  r = r.replace(/([+-]\d{2}(?::\d{2})?)Z$/i, '$1');
  // Expand bare ±HH offsets to ±HH:00 (Neon common form).
  r = r.replace(/([+-]\d{2})$/, '$1:00');
  // Expand ±HHMM to ±HH:MM.
  r = r.replace(/([+-])(\d{2})(\d{2})$/, '$1$2:$3');
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(r)) {
    r += 'Z';
  }
  const parsed = new Date(r);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}
types.setTypeParser(TIMESTAMP_OID, toISO);
types.setTypeParser(TIMESTAMPTZ_OID, toISO);

const isRender = !!process.env.RENDER;

if (!process.env.DATABASE_URL) {
  console.warn('[db/pool] DATABASE_URL not set — pool will not be able to connect.');
}

const dbUrl = process.env.DATABASE_URL;
const isLocalhost = dbUrl && dbUrl.includes('localhost');
const sslOptions = isLocalhost ? false : { rejectUnauthorized: false };

const pool = new Pool({
  connectionString: dbUrl || '',
  ssl: sslOptions,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('[db/pool] Unexpected client error:', err.message);
});

module.exports = { pool };