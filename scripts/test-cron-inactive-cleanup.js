'use strict';

// Integration tests on a disposable local PostgreSQL cluster.
// Never reads DATABASE_URL from the environment.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const { test, before, beforeEach, after } = require('node:test');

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



const SECRET = 'local-cleanup-test-secret';
const ENDPOINT = '/api/admin/cron/inactive-account-cleanup';
let backupMode = 'recent';
let fault = null;
let race = null;
const originalFetch = global.fetch;


async function call(method = 'GET', options = {}) {
  const headers = {};
  if (options.auth !== null) headers.authorization = options.auth || `Bearer ${SECRET}`;
  Object.assign(headers, options.headers || {});
  const res = await originalFetch(base + (options.path || ENDPOINT) + (options.query || ''), {
    method, headers, redirect: 'manual'
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data, headers: res.headers };
}

function live() {
  process.env.CRON_CLEANUP_MODE = 'live';
  process.env.VERCEL_ENV = 'production';
  process.env.CRON_CLEANUP_MAX_CANDIDATES = '100';
}

async function nextDayCleanup() {
  // Clear only the local test's daily run markers by moving previous runs to another day.
  await pool.query(`UPDATE mod_cron.runs SET period = 'previous-' || id WHERE job = 'inactive-account-cleanup'`);
  await pool.query(`UPDATE mod_cron.items SET period = 'previous' WHERE job = 'inactive-account-cleanup'`);
}

async function user(label, fields = {}) {
  const n = ++seq;
  const values = {
    email: `${label}-${n}@example.test`,
    name: label,
    password_hash: 'existing',
    plan: 'free',
    created_at: new Date(Date.now() - 365 * 86400000),
    last_login: new Date(Date.now() - 240 * 86400000),
    ...fields
  };
  const keys = Object.keys(values);
  const result = await pool.query(
    `INSERT INTO users (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`,
    Object.values(values)
  );
  return result.rows[0];
}

async function exists(u) {
  return (await pool.query('SELECT 1 FROM users WHERE id = $1', [u.id])).rowCount === 1;
}

async function snapshot() {
  const result = {};
  for (const table of ['users', 'user_events', 'transactions', 'cohort_invites', 'invite_codes',
    'beta_invites', 'orphan_pool', 'orphan_assignment_events', 'mod_cron.leases', 'mod_cron.runs', 'mod_cron.items']) {
    result[table] = (await pool.query(
      `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`
    )).rows;
  }
  return result;
}

before(async () => {
  pgBin = findPostgresBin();
  if (!pgBin) throw new Error('Local PostgreSQL binaries are required.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-cron-pg-'));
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
  process.env.CRON_SECRET = SECRET;
  process.env.NEON_API_KEY = 'local-neon-test-key';
  delete process.env.NEON_PROJECT_ID;
  delete process.env.NEON_BACKUP_BRANCH_ID;

  global.fetch = async (url, options) => {
    const text = String(url);
    if (!text.startsWith('https://console.neon.tech/')) return originalFetch(url, options);
    assert.strictEqual(options.method, 'GET');
    if (backupMode === 'error') return new Response('{}', { status: 500 });
    if (text.endsWith('/backup_schedule')) {
      return Response.json({ schedule: [{ frequency: 'daily', hour: 0, retention_seconds: 35 * 86400 }] });
    }
    const time = new Date(Date.now() - (backupMode === 'stale' ? 25 : 2) * 3600000).toISOString();
    const snapshots = backupMode === 'missing' ? [] : [{
      id: 'snap-local-test',
      source_branch_id: backupMode === 'other' ? 'br-other' : 'br-winter-pond-awbnqeky',
      manual: false,
      created_at: time,
      timestamp: time
    }];
    return Response.json({ snapshots });
  };

  pool = require('../db/pool').pool;
  await pool.query(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await require('../lib/ensureAuthSchema').ensureAuthSchema(pool);
  await require('../lib/inviteCodes').ensureBetaInviteTables(pool);
  await require('../modules/mod_cohort_invites/store').ensureTables(pool);
  await pool.query(fs.readFileSync(path.join(root, 'db', '004_users_cohort_attributes.sql'), 'utf8'));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_events (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      event_type TEXT, metadata JSONB, created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  const client = await pool.connect();
  try {
    await require('../migrations/20261227010000_cron_runs').up(client);
    await require('../migrations/20261227143000_affiliate_registration_placement').up(client);
  } finally {
    client.release();
  }

  const wrapped = {
    query: (...args) => pool.query(...args),
    async connect() {
      const c = await pool.connect();
      return {
        async query(sql, params) {
          const text = String(sql);
          if (text.includes('/* secured-cleanup-lock */') && race) {
            const action = race;
            race = null;
            await action(params[0]);
          }
          if (fault && fault.match(text, params)) {
            return c.query('SELECT * FROM missing_cleanup_test_table');
          }
          return c.query(sql, params);
        },
        release: (err) => c.release(err)
      };
    }
  };

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.set('db', wrapped);
  const cron = require('../modules/mod_cron');
  app.use('/api/admin/cron', cron.aliasRouter);
  app.use('/api/mod_cron', cron.routes);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  fault = null;
  race = null;
  backupMode = 'recent';
  process.env.CRON_SECRET = SECRET;
  for (const key of ['CRON_CLEANUP_MODE', 'CRON_CLEANUP_MAX_CANDIDATES', 'CRON_JOBS_DISABLED', 'DRY_RUN']) {
    delete process.env[key];
  }
  process.env.VERCEL_ENV = 'production';
  await pool.query(`
    TRUNCATE users CASCADE;
    TRUNCATE cohort_invites, invite_codes, beta_invites CASCADE;
    TRUNCATE mod_cron.email_outbox, mod_cron.items, mod_cron.runs, mod_cron.leases CASCADE;
  `);
});

after(async () => {
  global.fetch = originalFetch;
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (pool) await pool.end();
  if (started) {
    execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', path.join(tempDir, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
  }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
});

async function seedProtectionCases() {
  const kept = [];
  for (const cohort of ['FOUNDER', 'PRIME100']) {
    kept.push(await user(`unsigned-${cohort.toLowerCase()}`, { invite_metadata: JSON.stringify({ cohort }) }));
    kept.push(await user(`signed-${cohort.toLowerCase()}`, {
      cohort, subscription_waived: true,
      invite_metadata: JSON.stringify({ cohort, cohortAgreementSigned: true })
    }));
    for (const status of ['PENDING', 'EXPIRED', 'SIGNED']) {
      const u = await user(`packet-${cohort.toLowerCase()}-${status.toLowerCase()}`);
      await pool.query(
        `INSERT INTO cohort_invites (code, cohort_type, invited_email, status, expires_at)
         VALUES ($1, $2, $3, $4, NOW() - INTERVAL '7 months')`,
        [`${cohort === 'FOUNDER' ? 'FND' : 'P100'}-TEST-${u.id}`, cohort, u.email.toUpperCase(), status]
      );
      kept.push(u);
    }
  }
  const shared = await user('shared-prime');
  await pool.query(`INSERT INTO invite_codes (code, status, created_by, used_by) VALUES ('P100-CLEANUP', 'USED', 'admin', $1)`, [String(shared.id)]);
  kept.push(shared);
  const founder = await user('targeted-founder');
  await pool.query(
    `INSERT INTO beta_invites (code, recipient_metadata, claimed_by_user_id)
     VALUES ('FOUNDER-CLEANUP', '{"pool":"founder"}', $1)`, [founder.id]
  );
  kept.push(founder);

  kept.push(await user('paid', { plan: 'paid' }));
  kept.push(await user('subscription', { subscription_status: 'active' }));
  kept.push(await user('admin', { is_admin: true }));
  kept.push(await user('creator', { is_creator: true }));
  kept.push(await user('personal', { relationship_tag: 'FAMILY' }));
  kept.push(await user('contact', { relationship_tag: 'CLOSE_CONTACT' }));
  kept.push(await user('recent', { last_login: new Date(Date.now() - 90 * 86400000) }));
  kept.push(await user('unknown', { created_at: null, last_login: null }));
  const event = await user('event');
  await pool.query(`INSERT INTO user_events (user_id, event_type) VALUES ($1, 'login')`, [event.id]);
  kept.push(event);
  const transaction = await user('transaction');
  await pool.query(`INSERT INTO transactions (user_id, amount_cents) VALUES ($1, 100)`, [transaction.id]);
  kept.push(transaction);

  const eligible = await user('eligible');
  await pool.query(`INSERT INTO orphan_pool (user_id, status) VALUES ($1, 'corp_placed')`, [eligible.id]);
  return { kept, eligible };
}

test('cleanup endpoint requires the cron secret and GET requests', async () => {
  const eligible = await user('eligible');
  live();
  for (const path of [ENDPOINT, '/api/mod_cron/inactive-account-cleanup']) {
    assert.strictEqual((await call('GET', { path, auth: null })).status, 401);
    assert.strictEqual((await call('GET', { path, auth: 'Bearer wrong' })).status, 401);
    assert.strictEqual((await call('GET', {
      path, auth: null, query: `?secret=${SECRET}`, headers: { 'user-agent': 'vercel-cron/1.0' }
    })).status, 401);
    for (const method of ['HEAD', 'POST', 'DELETE']) {
      assert.strictEqual((await call(method, { path })).status, 405);
    }
  }
  delete process.env.CRON_SECRET;
  assert.strictEqual((await call()).status, 401);
  assert.ok(await exists(eligible));

  const config = require('../vercel.json');
  assert.deepStrictEqual(config.crons.filter((c) => c.path === ENDPOINT), [
    { path: ENDPOINT, schedule: '0 15 * * *' }
  ]);
  process.env.CRON_SECRET = SECRET;
  assert.strictEqual(require('../modules/mod_cron/auth').isExtendedCronRequest({
    method: 'GET', path: ENDPOINT, headers: { authorization: `Bearer ${SECRET}` }
  }), true);
});

test('dry runs preserve all data and return only counts', async () => {
  const { kept, eligible } = await seedProtectionCases();
  const before = await snapshot();
  const variants = [
    () => {},
    () => { process.env.CRON_CLEANUP_MODE = 'LIVE'; },
    () => { live(); process.env.VERCEL_ENV = 'preview'; },
    () => { live(); process.env.DRY_RUN = 'true'; }
  ];
  for (const setup of variants) {
    setup();
    const result = await call('GET', { query: '?execute=true&dryRun=false' });
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    assert.strictEqual(result.data.mode, 'dry-run');
    assert.strictEqual(result.data.candidates, 1);
    assert.strictEqual(result.data.wouldDelete, 1);
    assert.strictEqual(result.data.deleted, 0);
    assert.strictEqual(result.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(JSON.stringify(result.data), /@example\.test|candidatesDetail/);
    delete process.env.DRY_RUN;
  }
  live();
  const forced = await call('GET', { query: '?dryRun=true' });
  assert.strictEqual(forced.data.mode, 'dry-run');

  process.env.CRON_JOBS_DISABLED = 'true';
  const disabled = await call();
  assert.strictEqual(disabled.data.status, 'skipped');
  delete process.env.CRON_JOBS_DISABLED;

  delete process.env.CRON_CLEANUP_MODE;
  const legacy = await require('../jobs/inactivity-manager').runInactivityJob(pool, { log() {} });
  assert.strictEqual(legacy.deleted, 0);
  assert.strictEqual(legacy.mode, 'dry-run');

  assert.deepStrictEqual(await snapshot(), before);
  assert.ok(await exists(eligible));
  for (const u of kept) assert.ok(await exists(u));
});

test('live cleanup deletes only eligible inactive accounts and records an audit entry', async () => {
  const { kept, eligible } = await seedProtectionCases();
  const company = (await pool.query(
    `INSERT INTO affiliates (is_master_node) VALUES (true) RETURNING id`
  )).rows[0].id;
  await pool.query(
    `INSERT INTO orphan_assignment_events
       (affiliate_id, new_user_id, assigned_to_id, tier_level, destination, split_label, next_index)
     VALUES ($1, $2, $1, 2, 'company', '1:1', 52)`,
    [company, eligible.id]
  );
  live();
  const result = await call();
  assert.strictEqual(result.status, 200, JSON.stringify(result.data));
  assert.strictEqual(result.data.deleted, 1);
  assert.strictEqual(await exists(eligible), false);
  assert.strictEqual((await pool.query('SELECT 1 FROM orphan_pool WHERE user_id=$1', [eligible.id])).rowCount, 0);
  for (const u of kept) assert.ok(await exists(u), u.name);

  const audit = (await pool.query(
    `SELECT * FROM mod_cron.items WHERE job='inactive-account-cleanup' AND user_id IS NOT NULL`
  )).rows;
  assert.strictEqual(audit.length, 1);
  assert.strictEqual(Number(audit[0].user_id), eligible.id);
  assert.doesNotMatch(JSON.stringify(audit), /@example\.test|eligible/);

  const repeated = await call();
  assert.strictEqual(repeated.status, 200);
  assert.strictEqual(repeated.data.status, 'skipped');

  await nextDayCleanup();
  const later = await call();
  assert.strictEqual(later.status, 200, JSON.stringify(later.data));
  assert.strictEqual(later.data.candidates, 0);
  assert.strictEqual(later.data.deleted, 0);

  const organic = await user('new-organic', { created_at: new Date() });
  const placed = await require('../modules/mod_affiliate/orphan-router').routeOrphanUser(pool, { newUserId: organic.id });
  assert.strictEqual(placed.nextIndex, 53);
});

test('live cleanup stops without a recent verified backup', async () => {
  const eligible = await user('eligible');
  live();
  for (const mode of ['missing', 'stale', 'other', 'error']) {
    backupMode = mode;
    const result = await call();
    assert.strictEqual(result.status, 503, JSON.stringify(result.data));
    assert.strictEqual(result.data.blocked, 'cleanup_backup_required');
    assert.ok(await exists(eligible));
  }
  delete process.env.NEON_API_KEY;
  try {
    const result = await call();
    assert.strictEqual(result.status, 503);
    assert.ok(await exists(eligible));
  } finally {
    process.env.NEON_API_KEY = 'local-neon-test-key';
  }
  backupMode = 'recent';
  assert.strictEqual((await call()).data.deleted, 1);
});

test('live cleanup requires an approved candidate threshold', async () => {
  const first = await user('first');
  const second = await user('second');
  live();
  for (const value of [undefined, '', '-1', 'many']) {
    if (value === undefined) delete process.env.CRON_CLEANUP_MAX_CANDIDATES;
    else process.env.CRON_CLEANUP_MAX_CANDIDATES = value;
    const result = await call();
    assert.strictEqual(result.status, 409, JSON.stringify(result.data));
    assert.strictEqual(result.data.blocked, 'cleanup_candidate_threshold_required');
  }
  process.env.CRON_CLEANUP_MAX_CANDIDATES = '1';
  const exceeded = await call();
  assert.strictEqual(exceeded.status, 409);
  assert.strictEqual(exceeded.data.blocked, 'cleanup_candidate_threshold_exceeded');
  assert.ok(await exists(first));
  assert.ok(await exists(second));

  process.env.CRON_CLEANUP_MAX_CANDIDATES = '2';
  assert.strictEqual((await call()).data.deleted, 2);
});

test('cleanup deletes at most 25 accounts per day', async () => {
  for (let i = 0; i < 27; i++) await user('batch');
  live();
  const first = await call();
  assert.strictEqual(first.status, 200, JSON.stringify(first.data));
  assert.strictEqual(first.data.deleted, 25);
  assert.strictEqual(first.data.remaining, 2);

  // A retry on the same day cannot exceed the daily limit.
  await pool.query(`UPDATE mod_cron.runs SET status='failed' WHERE job='inactive-account-cleanup'`);
  const retry = await call();
  assert.strictEqual(retry.data.deleted, 0);
  assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 2);

  await nextDayCleanup();
  const next = await call();
  assert.strictEqual(next.data.deleted, 2);
  assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);
});

test('activity, payment, and beta invitations added after the scan retain the account', async () => {
  const changes = [
    async (id) => pool.query('UPDATE users SET last_login=NOW() WHERE id=$1', [id]),
    async (id) => pool.query(`UPDATE users SET plan='paid' WHERE id=$1`, [id]),
    async (id) => pool.query(`UPDATE users SET invite_metadata='{"cohort":"FOUNDER"}' WHERE id=$1`, [id]),
    async (id) => pool.query(
      `INSERT INTO cohort_invites (code, cohort_type, invited_email)
       SELECT 'P100-RACE', 'PRIME100', email FROM users WHERE id=$1`, [id]
    ),
    async (id) => pool.query(`INSERT INTO user_events (user_id, event_type) VALUES ($1, 'login')`, [id])
  ];
  live();
  for (const change of changes) {
    const u = await user('race');
    race = change;
    const result = await call();
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    assert.strictEqual(result.data.deleted, 0);
    assert.ok(await exists(u));
    await nextDayCleanup();
  }
});

test('failed protection lookups and blocked deletions retain accounts and roll back', async () => {
  const first = await user('first');
  await pool.query(`INSERT INTO orphan_pool (user_id, status) VALUES ($1, 'corp_placed')`, [first.id]);
  live();

  fault = { match: (sql) => sql.includes('/* invited-beta-cleanup */') };
  const scanFailure = await call();
  assert.strictEqual(scanFailure.status, 500, JSON.stringify(scanFailure.data));
  assert.ok(await exists(first));

  let checks = 0;
  fault = { match: (sql) => sql.includes('/* invited-beta-cleanup */') && ++checks > 4 };
  const recheckFailure = await call();
  assert.strictEqual(recheckFailure.status, 500, JSON.stringify(recheckFailure.data));
  assert.ok(await exists(first));
  fault = null;

  await pool.query(`CREATE TABLE cleanup_blocker (user_id INTEGER REFERENCES users(id))`);
  try {
    await pool.query('INSERT INTO cleanup_blocker VALUES ($1)', [first.id]);
    const blocked = await call();
    assert.strictEqual(blocked.status, 500, JSON.stringify(blocked.data));
    assert.strictEqual(blocked.data.failed, 1);
    assert.ok(await exists(first));
    assert.strictEqual((await pool.query('SELECT 1 FROM orphan_pool WHERE user_id=$1', [first.id])).rowCount, 1);
    assert.strictEqual((await pool.query(`SELECT 1 FROM mod_cron.items WHERE job='inactive-account-cleanup'`)).rowCount, 0);
  } finally {
    await pool.query('DROP TABLE cleanup_blocker');
  }

  fault = { match: (sql) => sql.includes('INSERT INTO mod_cron.items') && sql.includes("'completed'") && sql.includes('user_id') };
  const auditFailure = await call();
  assert.strictEqual(auditFailure.status, 500, JSON.stringify(auditFailure.data));
  assert.ok(await exists(first));
});

test('missing protection schema or cron migration prevents live deletion', async () => {
  const eligible = await user('eligible');
  live();
  await pool.query('ALTER TABLE beta_invites RENAME COLUMN claimed_by_user_id TO claimed_by_user_id_hidden');
  try {
    const result = await call();
    assert.strictEqual(result.status, 503, JSON.stringify(result.data));
    assert.strictEqual(result.data.blocked, 'cleanup_protection_schema_missing');
    assert.deepStrictEqual(result.data.missing, ['beta_invites.claimed_by_user_id']);
    const dry = await call('GET', { query: '?dryRun=true' });
    assert.strictEqual(dry.status, 503);
    assert.strictEqual(dry.data.error, 'cleanup_protection_schema_missing');
    assert.ok(await exists(eligible));
  } finally {
    await pool.query('ALTER TABLE beta_invites RENAME COLUMN claimed_by_user_id_hidden TO claimed_by_user_id');
  }

  await pool.query('ALTER TABLE mod_cron.items RENAME TO items_hidden');
  try {
    const result = await call();
    assert.strictEqual(result.status, 503);
    assert.strictEqual(result.data.error, 'cron_migration_required');
    assert.ok(await exists(eligible));
  } finally {
    await pool.query('ALTER TABLE mod_cron.items_hidden RENAME TO items');
  }
});

test('overlapping cleanup runs are rejected', async () => {
  const eligible = await user('eligible');
  live();
  await pool.query(
    `INSERT INTO mod_cron.leases (lease_name, owner_token, expires_at)
     VALUES ('financial-jobs', gen_random_uuid(), NOW() + INTERVAL '5 minutes')`
  );
  const result = await call();
  assert.strictEqual(result.status, 409);
  assert.ok(await exists(eligible));
});
