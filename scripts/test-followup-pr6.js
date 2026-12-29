'use strict';

// Disposable local PostgreSQL only. Never reads DATABASE_URL.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const { test, before, after } = require('node:test');

const root = path.join(__dirname, '..');
let tempDir, pgBin, started = false, pool, server, base;
let adminId, memberId, founderId, adminAccountId;

function findPostgresBin() {
  const candidates = [];
  if (fs.existsSync('/usr/lib/postgresql')) {
    for (const v of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) {
      candidates.push(path.join('/usr/lib/postgresql', v, 'bin'));
    }
  }
  candidates.push(...String(process.env.PATH || '').split(path.delimiter));
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'pg_ctl')));
}

async function request(method, url, body, user) {
  const headers = {};
  if (user) headers['x-test-user'] = String(user);
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual'
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data };
}

before(async () => {
  pgBin = findPostgresBin();
  if (!pgBin) throw new Error('Local PostgreSQL binaries are required.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'followup-pr6-pg-'));
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  execFileSync(path.join(pgBin, 'initdb'), ['-D', path.join(tempDir, 'data'), '-U', 'postgres', '--auth=trust', '-E', 'UTF8'], { stdio: 'ignore' });
  execFileSync(path.join(pgBin, 'pg_ctl'), [
    '-D', path.join(tempDir, 'data'),
    '-o', `-h 127.0.0.1 -p ${port} -k ${tempDir}`,
    '-l', path.join(tempDir, 'log'), '-w', 'start'
  ], { stdio: 'ignore' });
  started = true;
  for (const key of Object.keys(process.env)) {
    if (/(DATABASE_URL|POSTGRES|NEON)/.test(key)) delete process.env[key];
  }
  process.env.DATABASE_URL = `postgresql://postgres@localhost:${port}/postgres`;

  const express = require('express');
  pool = require('../db/pool').pool;
  await pool.query(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await require('../lib/ensureAuthSchema').ensureAuthSchema(pool);
  await require('../lib/inviteCodes').ensureBetaInviteTables(pool);
  await require('../lib/inviteCodes').ensureInviteCodeTable(pool);
  await pool.query(fs.readFileSync(path.join(root, 'db', '004_users_cohort_attributes.sql'), 'utf8'));
  await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(pool);
  await require('../migrations/20261229100000_cohort_admin_events').up(pool);
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS is_creator BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS invite_metadata JSONB,
      ADD COLUMN IF NOT EXISTS relationship_tag TEXT DEFAULT 'STANDARD',
      ADD COLUMN IF NOT EXISTS affiliate_tier TEXT,
      ADD COLUMN IF NOT EXISTS is_affiliate_disabled BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS income_programs_blocked BOOLEAN DEFAULT FALSE
  `);

  const users = await pool.query(`
    INSERT INTO users (email, password_hash, is_admin, name, cohort)
    VALUES
      ('admin-pr6@example.test', 'existing', TRUE, 'Local Admin', 'STANDARD'),
      ('member-pr6@example.test', 'existing', FALSE, 'Member', 'STANDARD'),
      ('founder-pr6@example.test', 'existing', FALSE, 'Founder Seat', 'FOUNDER'),
      ('excluded-admin-pr6@example.test', 'existing', TRUE, 'Excluded Admin', 'STANDARD')
    RETURNING id, email
  `);
  adminId = users.rows.find((r) => r.email === 'admin-pr6@example.test').id;
  memberId = users.rows.find((r) => r.email === 'member-pr6@example.test').id;
  founderId = users.rows.find((r) => r.email === 'founder-pr6@example.test').id;
  adminAccountId = users.rows.find((r) => r.email === 'excluded-admin-pr6@example.test').id;

  for (let i = 0; i < 100; i++) {
    const code = `P100-POOL${String(i).padStart(2, '0')}`;
    await pool.query(
      `INSERT INTO invite_codes (code, status, created_by) VALUES ($1, 'ACTIVE', 'local-test')`,
      [code]
    );
  }
  await pool.query(
    `INSERT INTO invite_codes (code, status, created_by) VALUES ('FIN-REV-KEEP-0001', 'ACTIVE', 'launch')`
  );

  const recovered = [
    ['P100-LEWAYN', 'Lewayn', 'lewayn@example.test', 'invited_unclaimed'],
    ['P100-MACQUE', 'Macque', 'macque@example.test', 'invited_unclaimed'],
    ['P100-ALYSIA', 'Alysia', 'alysia@example.test', 'verified_unclaimed'],
    ['P100-82E55C', 'Hex', 'hex@example.test', 'invited_unclaimed'],
    ['P100-CHRISP', 'Chrisp', 'chrisp@example.test', 'invited_unclaimed'],
    ['P100-CJP01', 'Cjp', 'cjp@example.test', 'invited_unclaimed']
  ];
  for (const [code, name, email, status] of recovered) {
    await pool.query(
      `INSERT INTO beta_invites (code, sent_to_name, sent_to_email, recipient_metadata, max_uses, uses_count)
       VALUES ($1, $2, $3, $4::jsonb, 1, 0)`,
      [code, name, email, JSON.stringify({
        letter: 'hundred',
        cohort: 'PRIME100',
        recovered_from_resend: true,
        status
      })]
    );
  }

  const app = express();
  app.use(express.json());
  app.set('db', pool);
  app.use((req, _res, next) => {
    req.session = { save(cb) { cb(); } };
    if (req.headers['x-test-user']) req.session.userId = Number(req.headers['x-test-user']);
    next();
  });
  app.use('/api/admin', require('../routes/admin').router);
  app.use('/api/invites', require('../modules/mod_cohort_invites').routes);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (started) {
    execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', path.join(tempDir, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
  }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
});

test('admin page dropdown and packet copy stay clear about affiliate eligibility', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'admin.html'), 'utf8');
  assert.match(html, /admin or company receives no affiliate commission; the tester stays eligible for affiliate payments after Official Launch/);
  assert.doesNotMatch(html, /The Prime 100 — from the admin, no affiliate payment/);
  assert.doesNotMatch(html, /cannot build an affiliate/i);
  const packets = require('../modules/mod_cohort_invites/packets');
  const prime = packets.packet('PRIME100');
  assert.match(prime.welcomeLetter, /can build an affiliate business/);
  assert.doesNotMatch(prime.welcomeLetter, /cannot build an affiliate/i);
  assert.match(prime.welcomeLetter, /returning to a standard user/);
});

test('Prime 100 list includes recovered beta_invites and leaves FIN-REV untouched', async () => {
  const listed = await request('GET', '/api/admin/invite-codes', undefined, adminId);
  assert.strictEqual(listed.status, 200, JSON.stringify(listed.data));
  const codes = listed.data.codes.map((row) => row.code);
  for (const code of ['P100-LEWAYN', 'P100-MACQUE', 'P100-ALYSIA', 'P100-82E55C', 'P100-CHRISP', 'P100-CJP01']) {
    assert.ok(codes.includes(code), code);
    const row = listed.data.codes.find((item) => item.code === code);
    assert.strictEqual(row.source, 'beta_invites');
    assert.strictEqual(row.recoveredFromResend, true);
    assert.ok(row.sent_to_email);
  }
  assert.strictEqual(listed.data.poolAvailable, 100);
  assert.strictEqual(listed.data.poolAssigned, 0);
  assert.strictEqual(listed.data.poolUsed, 0);
  assert.strictEqual(listed.data.recoveredCount, 6);
  assert.strictEqual(listed.data.assigned, 6);
  assert.strictEqual(listed.data.available, 100);
  assert.strictEqual(listed.data.used, 0);
  assert.ok(!codes.includes('FIN-REV-KEEP-0001'));
  const launch = await pool.query(`SELECT status, assigned_email FROM invite_codes WHERE code = 'FIN-REV-KEEP-0001'`);
  assert.strictEqual(launch.rows[0].status, 'ACTIVE');
  assert.strictEqual(launch.rows[0].assigned_email, null);
});

test('unused recovered Prime 100 invite can be recalled and a used one cannot', async () => {
  const recalled = await request('POST', '/api/admin/invite-codes/recall', { code: 'P100-LEWAYN', pool: 'hundred' }, adminId);
  assert.strictEqual(recalled.status, 200, JSON.stringify(recalled.data));
  const row = (await pool.query(`SELECT sent_to_email, uses_count FROM beta_invites WHERE code = 'P100-LEWAYN'`)).rows[0];
  assert.strictEqual(row.sent_to_email, null);
  assert.strictEqual(Number(row.uses_count), 0);

  await pool.query(`UPDATE beta_invites SET uses_count = 1, claimed_by_user_id = $1, sent_to_email = 'macque@example.test' WHERE code = 'P100-MACQUE'`, [memberId]);
  const used = await request('POST', '/api/admin/invite-codes/recall', { code: 'P100-MACQUE', pool: 'hundred' }, adminId);
  assert.strictEqual(used.status, 409);
  const still = (await pool.query(`SELECT uses_count, claimed_by_user_id FROM beta_invites WHERE code = 'P100-MACQUE'`)).rows[0];
  assert.strictEqual(Number(still.uses_count), 1);
  assert.strictEqual(still.claimed_by_user_id, memberId);
});

test('cohort change requires admin, confirmation, writes audit, and does not create affiliate profiles', async () => {
  const anon = await request('POST', '/api/invites/admin/cohort-change', { userId: memberId, cohort: 'PRIME100', confirm: true });
  assert.strictEqual(anon.status, 401);
  const member = await request('POST', '/api/invites/admin/cohort-change', { userId: memberId, cohort: 'PRIME100', confirm: true }, memberId);
  assert.strictEqual(member.status, 403);
  const unconfirmed = await request('POST', '/api/invites/admin/cohort-change', { userId: memberId, cohort: 'PRIME100' }, adminId);
  assert.strictEqual(unconfirmed.status, 400);

  const moved = await request('POST', '/api/invites/admin/cohort-change', {
    userId: memberId, cohort: 'PRIME100', confirm: true, reason: 'local test'
  }, adminId);
  assert.strictEqual(moved.status, 200, JSON.stringify(moved.data));
  const afterMove = (await pool.query('SELECT cohort, invite_metadata FROM users WHERE id = $1', [memberId])).rows[0];
  assert.strictEqual(afterMove.cohort, 'PRIME100');

  const toFounder = await request('POST', '/api/invites/admin/cohort-change', {
    userId: founderId, cohort: 'PRIME100', confirm: true
  }, adminId);
  assert.strictEqual(toFounder.status, 200, JSON.stringify(toFounder.data));

  const toStandard = await request('POST', '/api/invites/admin/cohort-change', {
    userId: memberId, cohort: 'STANDARD', confirm: true
  }, adminId);
  assert.strictEqual(toStandard.status, 200, JSON.stringify(toStandard.data));
  assert.strictEqual((await pool.query('SELECT cohort FROM users WHERE id = $1', [memberId])).rows[0].cohort, 'STANDARD');

  const adminMove = await request('POST', '/api/invites/admin/cohort-change', {
    userId: adminAccountId, cohort: 'PRIME100', confirm: true
  }, adminId);
  assert.strictEqual(adminMove.status, 200, JSON.stringify(adminMove.data));
  const affiliates = await pool.query(`SELECT to_regclass('affiliates') AS t`);
  if (affiliates.rows[0].t) {
    const count = await pool.query('SELECT COUNT(*)::int AS n FROM affiliates WHERE user_id = $1', [adminAccountId]);
    assert.strictEqual(count.rows[0].n, 0);
  }

  const audit = await pool.query(`SELECT action, from_cohort, to_cohort FROM cohort_admin_events WHERE user_id = $1 ORDER BY id`, [memberId]);
  assert.ok(audit.rows.length >= 2);
  assert.strictEqual(audit.rows[0].to_cohort, 'PRIME100');
});

test('third strike strips cohort only through the launch-gated recorder', async () => {
  const { stripCohortAfterThirdStrike } = require('../lib/cohortAdmin');
  const { createMasterCronPgRepository } = require('../jobs/master-cron-pg-repository');
  await pool.query(`UPDATE users SET cohort = 'PRIME100' WHERE id = $1`, [memberId]);
  await pool.query(
    `INSERT INTO user_governance_profiles (user_id, cohort, cohort_code, has_subscription_waiver, waiver_is_lifetime, strike_count)
     VALUES ($1, 'prime_100', 'PRIME_100', TRUE, TRUE, 2)
     ON CONFLICT (user_id) DO UPDATE SET strike_count = 2, has_subscription_waiver = TRUE, waiver_revoked_permanently = FALSE`,
    [memberId]
  );

  const store = require('../modules/mod_official_launch/store');
  await store.ensureSchema(pool);
  await pool.query('UPDATE mod_official_launch.settings SET enabled = FALSE WHERE id = 1');
  const repo = createMasterCronPgRepository(pool, null);
  const blocked = await repo.recordStrikeAndForfeitCommissions({
    userId: memberId,
    collectionMonth: '2027-03',
    newStrikeCount: 3,
    revokeWaiverPermanently: true
  });
  assert.strictEqual(blocked.recorded, false);
  assert.strictEqual((await pool.query('SELECT cohort FROM users WHERE id = $1', [memberId])).rows[0].cohort, 'PRIME100');

  await pool.query(`UPDATE mod_official_launch.settings SET enabled = TRUE, updated_at = '2026-12-01T00:00:00Z' WHERE id = 1`);
  await pool.query(`INSERT INTO mod_official_launch.admin_events (action, created_at) VALUES ('enabled', '2026-12-01T00:00:00Z')`);
  const recorded = await repo.recordStrikeAndForfeitCommissions({
    userId: memberId,
    collectionMonth: '2027-03',
    newStrikeCount: 3,
    revokeWaiverPermanently: true
  });
  assert.strictEqual(recorded.recorded, true, JSON.stringify(recorded));
  const after = (await pool.query('SELECT cohort, subscription_waived FROM users WHERE id = $1', [memberId])).rows[0];
  assert.strictEqual(after.cohort, 'STANDARD');
  const audit = await pool.query(`SELECT action FROM cohort_admin_events WHERE user_id = $1 AND action = 'strike3_cohort_removal'`, [memberId]);
  assert.strictEqual(audit.rows.length, 1);

  const again = await stripCohortAfterThirdStrike(pool, memberId, { reason: 'THIRD_RECONCILIATION_STRIKE' });
  assert.strictEqual(again.stripped, false);
});
