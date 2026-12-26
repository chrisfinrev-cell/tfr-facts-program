'use strict';

// Integration tests on a disposable local PostgreSQL cluster.
// Never reads DATABASE_URL from the environment.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const { test, before, after } = require('node:test');

const root = path.join(__dirname, '..');
let tempDir, pgBin, started = false, pool, server, base;
let adminId, memberId, historicalId;
let seq = 0;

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
  return { status: res.status, data, headers: res.headers };
}

const API = '/api/mod_official_launch';
const toggle = (enabled) => request('PUT', API + '/admin/toggle', { enabled }, adminId);

async function signup(code, overrides = {}, endpoint = API + '/signup') {
  seq++;
  return request('POST', endpoint, {
    email: `launch${seq}@example.test`,
    password: 'LocalTest12345',
    name: 'Launch Tester',
    invite_code: code,
    disclaimer_accepted: true,
    ...overrides
  });
}

async function codeRow(code) {
  return (await pool.query('SELECT * FROM invite_codes WHERE code = $1', [code])).rows[0];
}

before(async () => {
  pgBin = findPostgresBin();
  if (!pgBin) throw new Error('Local PostgreSQL binaries are required for official launch tests.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'official-launch-pg-'));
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
  process.env.DATABASE_URL = `postgresql://postgres@localhost:${port}/postgres`;

  const express = require('express');
  pool = require('../db/pool').pool;
  await pool.query(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await require('../lib/ensureAuthSchema').ensureAuthSchema(pool);
  await require('../lib/inviteCodes').ensureBetaInviteTables(pool);
  await require('../modules/mod_cohort_invites/store').ensureTables(pool);

  const users = await pool.query(`
    INSERT INTO users (email, password_hash, is_admin)
    VALUES ('admin-test@example.test', 'existing', TRUE),
           ('member-test@example.test', 'existing', FALSE),
           ('historical@example.test', 'existing', FALSE)
    RETURNING id
  `);
  [adminId, memberId, historicalId] = users.rows.map((r) => r.id);
  await pool.query(`
    INSERT INTO invite_codes (code, status, created_by, used_by, used_at, assigned_name, assigned_email)
    VALUES
      ('FIN-REV-HIST-0001', 'USED', 'admin', $1, '2026-11-01T00:00:00Z', 'Historical', 'historical@example.test'),
      ('FIN-REV-REVOKED1', 'REVOKED', 'admin', NULL, NULL, NULL, NULL),
      ('FIN-REV-MAIN-0001', 'ACTIVE', 'admin', NULL, NULL, 'Assigned', 'assigned@example.test'),
      ('FIN-REV-MAIN-0002', 'ACTIVE', 'admin', NULL, NULL, NULL, NULL),
      ('FIN-REV-RACE-0001', 'ACTIVE', 'admin', NULL, NULL, NULL, NULL),
      ('FIN-REV-ROLL-0001', 'ACTIVE', 'admin', NULL, NULL, NULL, NULL),
      ('FIN-REV-LOCK-0001', 'ACTIVE', 'admin', NULL, NULL, NULL, NULL),
      ('P100-TEST-0001', 'ACTIVE', 'admin', NULL, NULL, NULL, NULL),
      ('P100-TEST-0002', 'ACTIVE', 'admin', NULL, NULL, NULL, NULL)
  `, [String(historicalId)]);
  await pool.query(`INSERT INTO beta_invites (code, recipient_metadata) VALUES
    ('FOUNDER-TEST-0001', '{"pool":"founder","letter":"founder","cohort":"FOUNDER"}'),
    ('FOUNDER-TEST-0002', '{"pool":"founder","letter":"founder","cohort":"FOUNDER"}'),
    ('FIN-REV-LEGACY-01', '{}')`);
  await pool.query(`INSERT INTO beta_codes (code, max_uses, uses_count) VALUES ('FIN-REV-MASTER-01', 2, 1)`);
  await pool.query(`INSERT INTO cohort_invites (code, cohort_type, invited_email)
    VALUES ('FIN-REV-COHORT-01', 'PRIME100', 'cohort@example.test')`);

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.set('db', pool);
  app.use((req, res, next) => {
    req.session = { save(cb) { cb(); } };
    if (req.headers['x-test-user']) req.session.userId = Number(req.headers['x-test-user']);
    next();
  });
  app.use('/api/auth', require('../routes/auth').router);
  app.use(require('../routes/betaNda').router);
  const mod = require('../modules/mod_official_launch');
  app.use(API, mod.routes);
  mod.mountRoot(app);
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

test('launch is off before and after migration, preserving existing rows', async () => {
  const beforeRows = (await pool.query('SELECT * FROM invite_codes ORDER BY id')).rows;
  assert.deepStrictEqual((await request('GET', API + '/status')).data, { enabled: false });
  const blocked = await signup('FIN-REV-MAIN-0001');
  assert.strictEqual(blocked.status, 400);
  assert.strictEqual(blocked.data.code, 'INVITE_RESERVED_FOR_LAUNCH');

  const client = await pool.connect();
  try {
    const migration = require('../migrations/20261226161000_official_launch_codes');
    await migration.up(client);
    await migration.up(client);
  } finally {
    client.release();
  }
  assert.deepStrictEqual((await pool.query('SELECT * FROM invite_codes ORDER BY id')).rows, beforeRows);
  const overview = await request('GET', API + '/admin', undefined, adminId);
  assert.strictEqual(overview.status, 200);
  assert.strictEqual(overview.data.settings.enabled, false);
  assert.ok(overview.data.codes.every((c) => c.code.startsWith('FIN-REV-')));
  const historical = overview.data.codes.find((c) => c.code === 'FIN-REV-HIST-0001');
  assert.strictEqual(historical.status, 'USED');
  assert.strictEqual(historical.usedByEmail, 'historical@example.test');
  assert.strictEqual((await signup('FIN-REV-MAIN-0001', {}, '/api/auth/signup')).status, 400);
});

test('every admin endpoint requires an administrator', async () => {
  const target = await codeRow('FIN-REV-MAIN-0001');
  const endpoints = [
    ['GET', API + '/admin'],
    ['PUT', API + '/admin/toggle', { enabled: true }],
    ['POST', API + '/admin/codes', { count: 1 }],
    ['POST', `${API}/admin/codes/invite_codes/${target.id}/revoke`, {}]
  ];
  for (const [method, url, body] of endpoints) {
    assert.strictEqual((await request(method, url, body)).status, 401, url);
    assert.strictEqual((await request(method, url, body, memberId)).status, 403, url);
  }
  assert.strictEqual((await request('GET', '/admin/official-launch')).status, 302);
  assert.strictEqual((await request('GET', '/admin/official-launch', undefined, memberId)).status, 403);
  assert.strictEqual((await request('GET', '/admin/official-launch', undefined, adminId)).status, 200);
  assert.strictEqual((await toggle('true')).status, 400);
  const form = await fetch(base + API + '/admin/toggle', {
    method: 'PUT',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-user': String(adminId) },
    body: 'enabled=true'
  });
  assert.strictEqual(form.status, 415);
  assert.strictEqual((await request('GET', API + '/status')).data.enabled, false);
});

test('beta signup works while launch is off', async () => {
  const prime = await signup('P100-TEST-0001', {}, '/api/auth/signup');
  assert.strictEqual(prime.status, 200, JSON.stringify(prime.data));
  const user = (await pool.query('SELECT * FROM users WHERE id = $1', [prime.data.userId])).rows[0];
  assert.strictEqual(user.is_beta_tester, true);
  assert.strictEqual(user.invite_metadata.cohort, 'PRIME100');
  const founder = await signup('FOUNDER-TEST-0001', {}, '/api/auth/signup');
  assert.strictEqual(founder.status, 200, JSON.stringify(founder.data));
});

test('enabled launch creates a non-beta account and records redemption', async () => {
  assert.strictEqual((await toggle(true)).status, 200);
  const result = await signup(' fin–rev–main–0001 ', { email: 'First.Launch@example.test' });
  assert.strictEqual(result.status, 201, JSON.stringify(result.data));
  assert.strictEqual(result.data.redirect, '/phase-zero');
  const user = (await pool.query('SELECT * FROM users WHERE id = $1', [result.data.userId])).rows[0];
  assert.strictEqual(user.email, 'first.launch@example.test');
  assert.strictEqual(user.is_beta_tester, false);
  assert.strictEqual(user.cohort, 'STANDARD');
  assert.strictEqual(user.invite_metadata.pool, 'official_launch');
  assert.strictEqual(user.invite_metadata.officialLaunchCode, 'FIN-REV-MAIN-0001');
  assert.ok(await require('bcrypt').compare('LocalTest12345', user.password_hash));
  const code = await codeRow('FIN-REV-MAIN-0001');
  assert.strictEqual(code.status, 'USED');
  assert.strictEqual(code.used_by, String(user.id));
  assert.strictEqual(code.assigned_email, 'assigned@example.test');
  const redemption = (await pool.query('SELECT * FROM mod_official_launch.redemptions WHERE user_id = $1', [user.id])).rows;
  assert.strictEqual(redemption.length, 1);

  const main = await signup('FIN-REV-MAIN-0002', {}, '/api/auth/signup');
  assert.strictEqual(main.status, 201, JSON.stringify(main.data));
  assert.strictEqual((await codeRow('FIN-REV-MAIN-0002')).status, 'USED');
});

test('used, revoked, unknown, and beta codes cannot be redeemed as launch codes', async () => {
  for (const code of ['FIN-REV-HIST-0001', 'FIN-REV-REVOKED1', 'FIN-REV-MAIN-0001', 'FIN-REV-UNKNOWN', 'P100-TEST-0002', 'FIN-REV-COHORT-01']) {
    const result = await signup(code);
    assert.strictEqual(result.status, 400, code + ': ' + JSON.stringify(result.data));
  }
  assert.strictEqual((await codeRow('P100-TEST-0002')).status, 'ACTIVE');
  assert.strictEqual((await signup('FIN-REV-ROLL-0001', { password: 'short' })).status, 400);
  assert.strictEqual((await signup('FIN-REV-ROLL-0001', { email: 'member-test@example.test' })).status, 409);
  assert.strictEqual((await codeRow('FIN-REV-ROLL-0001')).status, 'ACTIVE');
});

test('legacy launch codes preserve previous usage counts', async () => {
  const legacy = await signup('FIN-REV-LEGACY-01');
  assert.strictEqual(legacy.status, 201, JSON.stringify(legacy.data));
  const row = (await pool.query(`SELECT * FROM beta_invites WHERE code = 'FIN-REV-LEGACY-01'`)).rows[0];
  assert.strictEqual(row.uses_count, 1);
  assert.strictEqual(row.claimed_by_user_id, legacy.data.userId);

  const master = await signup('FIN-REV-MASTER-01');
  assert.strictEqual(master.status, 201, JSON.stringify(master.data));
  assert.strictEqual((await pool.query(`SELECT uses_count FROM beta_codes WHERE code = 'FIN-REV-MASTER-01'`)).rows[0].uses_count, 2);
  assert.strictEqual((await signup('FIN-REV-MASTER-01')).status, 400);
});

test('concurrent signups redeem a single-use code only once', async () => {
  const results = await Promise.all([signup('FIN-REV-RACE-0001'), signup('FIN-REV-RACE-0001')]);
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [201, 400]);
  const count = await pool.query(`SELECT count(*)::int AS n FROM mod_official_launch.redemptions WHERE code = 'FIN-REV-RACE-0001'`);
  assert.strictEqual(count.rows[0].n, 1);
});

test('failed redemption rolls back the new account', async () => {
  await pool.query(`
    CREATE FUNCTION fail_launch_redemption() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'simulated redemption failure'; END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_launch_redemption BEFORE INSERT ON mod_official_launch.redemptions
    FOR EACH ROW EXECUTE FUNCTION fail_launch_redemption();
  `);
  try {
    const result = await signup('FIN-REV-ROLL-0001', { email: 'rollback@example.test' });
    assert.strictEqual(result.status, 500);
    assert.strictEqual((await pool.query(`SELECT 1 FROM users WHERE email = 'rollback@example.test'`)).rows.length, 0);
    assert.strictEqual((await codeRow('FIN-REV-ROLL-0001')).status, 'ACTIVE');
  } finally {
    await pool.query('DROP TRIGGER fail_launch_redemption ON mod_official_launch.redemptions; DROP FUNCTION fail_launch_redemption();');
  }
});

test('disabling while a signup is in progress blocks that redemption', async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE mod_official_launch.settings SET enabled = FALSE WHERE id = 1');
    const pending = signup('FIN-REV-LOCK-0001', { email: 'locked@example.test' });
    // Wait until the signup is blocked on the settings row, then commit the disable.
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      const locks = await pool.query(`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%mod_official_launch.settings%'
      `);
      if (locks.rows.length) { waiting = true; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    await client.query('COMMIT');
    const result = await pending;
    assert.ok(waiting, 'signup should wait for the concurrent toggle');
    assert.strictEqual(result.status, 400);
    assert.strictEqual(result.data.code, 'INVITE_RESERVED_FOR_LAUNCH');
    assert.strictEqual((await codeRow('FIN-REV-LOCK-0001')).status, 'ACTIVE');
    assert.strictEqual((await pool.query(`SELECT 1 FROM users WHERE email = 'locked@example.test'`)).rows.length, 0);
  } finally {
    client.release();
  }
});

test('admin generation and revocation are limited to launch codes', async () => {
  for (const count of [0, 101, 1.5, '2', null]) {
    assert.strictEqual((await request('POST', API + '/admin/codes', { count }, adminId)).status, 400);
  }
  const generated = await request('POST', API + '/admin/codes', { count: 3 }, adminId);
  assert.strictEqual(generated.status, 201, JSON.stringify(generated.data));
  assert.strictEqual(generated.data.codes.length, 3);
  for (const c of generated.data.codes) assert.match(c.code, /^FIN-REV-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.strictEqual((await request('GET', API + '/status')).data.enabled, false);

  const prime = await codeRow('P100-TEST-0002');
  assert.strictEqual((await request('POST', `${API}/admin/codes/invite_codes/${prime.id}/revoke`, {}, adminId)).status, 404);
  const historical = await codeRow('FIN-REV-HIST-0001');
  assert.strictEqual((await request('POST', `${API}/admin/codes/invite_codes/${historical.id}/revoke`, {}, adminId)).status, 409);

  const first = generated.data.codes[0];
  assert.strictEqual((await request('POST', `${API}/admin/codes/invite_codes/${first.id}/revoke`, {}, adminId)).status, 200);
  assert.strictEqual((await codeRow(first.code)).status, 'REVOKED');

  assert.strictEqual((await signup(generated.data.codes[1].code)).status, 400);
  assert.strictEqual((await toggle(true)).status, 200);
  assert.strictEqual((await signup(first.code)).status, 400);
  assert.strictEqual((await signup(generated.data.codes[1].code)).status, 201);
  assert.strictEqual((await toggle(false)).status, 200);
  assert.strictEqual((await signup(generated.data.codes[2].code)).status, 400);
  assert.strictEqual((await codeRow(generated.data.codes[2].code)).status, 'ACTIVE');

  const client = await pool.connect();
  try {
    await toggle(true);
    await require('../migrations/20261226161000_official_launch_codes').up(client);
    assert.strictEqual((await request('GET', API + '/status')).data.enabled, true);
    await toggle(false);
  } finally {
    client.release();
  }
});

test('beta flows remain separate and historical data remains intact', async () => {
  await toggle(true);
  const beta = await request('POST', '/api/auth/register-beta', {
    email: 'beta-blocked@example.test', password: 'LocalTest12345', inviteCode: 'FIN-REV-LOCK-0001'
  });
  assert.strictEqual(beta.status, 400);
  assert.strictEqual(beta.data.code, 'INVITE_RESERVED_FOR_LAUNCH');
  const invites = require('../lib/inviteCodes');
  assert.ok((await invites.listInviteCodes(pool)).every((c) => c.code.startsWith('P100-')));
  assert.strictEqual(await invites.redeemInviteCode(pool, 'FIN-REV-LOCK-0001', memberId), null);
  await toggle(false);

  const prime = await signup('P100-TEST-0002', {}, '/api/auth/signup');
  assert.strictEqual(prime.status, 200, JSON.stringify(prime.data));
  const founder = await signup('FOUNDER-TEST-0002', {}, '/api/auth/signup');
  assert.strictEqual(founder.status, 200, JSON.stringify(founder.data));

  const historical = await codeRow('FIN-REV-HIST-0001');
  assert.strictEqual(historical.status, 'USED');
  assert.strictEqual(historical.used_by, String(historicalId));
  assert.strictEqual(new Date(historical.used_at).toISOString(), '2026-11-01T00:00:00.000Z');
});
