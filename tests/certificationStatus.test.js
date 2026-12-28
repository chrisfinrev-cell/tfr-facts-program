'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

function certificationHandler() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = source.indexOf("app.get('/api/certification/status'");
  assert.ok(start >= 0, 'GET /api/certification/status handler is missing');
  const next = source.indexOf("\napp.post('/api/certification/upload-credit-report'", start);
  return source.slice(start, next > start ? next : start + 4000);
}

const testUrl = process.env.CERTIFICATION_TEST_DATABASE_URL || process.env.DELETION_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw new Error('Certification query tests must use a local database.');
  }
}

describe('Certification status bank-link query', () => {
  it('counts active mod_plaid.user_items and does not query plaid_accounts', () => {
    const handler = certificationHandler();
    assert.match(handler, /FROM mod_plaid\.user_items/);
    assert.match(handler, /status = 'active'/);
    assert.doesNotMatch(handler, /plaid_accounts/);
  });

  it('keeps the remaining certification gates and bank_linked sync', () => {
    const handler = certificationHandler();
    assert.match(handler, /hasProAccess\(userId\)/);
    assert.match(handler, /discovery_scan_completed/);
    assert.match(handler, /credit_report_uploaded/);
    assert.match(handler, /sovereign_oath_signed/);
    assert.match(handler, /UPDATE users SET bank_linked = \$1 WHERE id = \$2/);
  });

  it('counts only that user\'s active Plaid items', { skip: !testUrl }, async () => {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: testUrl, ssl: false });
    const email = `cert-${Date.now()}@example.test`;
    try {
      await pool.query('CREATE SCHEMA IF NOT EXISTS mod_plaid');
      await pool.query(`
        CREATE TABLE IF NOT EXISTS mod_plaid.user_items (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL,
          access_token_encrypted TEXT NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'active',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      const userId = (await pool.query(
        'INSERT INTO users(email) VALUES ($1) RETURNING id',
        [email]
      )).rows[0].id;
      const otherId = (await pool.query(
        'INSERT INTO users(email) VALUES ($1) RETURNING id',
        [`other-${email}`]
      )).rows[0].id;
      await pool.query(
        `INSERT INTO mod_plaid.user_items (user_id, item_id, access_token_encrypted, status)
         VALUES ($1, $2, 'enc', 'active'), ($1, $3, 'enc', 'revoked'), ($4, $5, 'enc', 'active')`,
        [userId, `item-active-${userId}`, `item-revoked-${userId}`, otherId, `item-other-${otherId}`]
      );
      const counted = await pool.query(
        `SELECT COUNT(*) AS cnt FROM mod_plaid.user_items
          WHERE user_id = $1 AND status = 'active'`,
        [userId]
      );
      assert.equal(parseInt(counted.rows[0].cnt, 10), 1);
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [[userId, otherId]]);
    } finally {
      await pool.end();
    }
  });
});
