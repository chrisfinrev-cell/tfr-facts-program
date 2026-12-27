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
    await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(client);
    await require('../migrations/20261030150000_partners_affiliate_referrals_milestones').up(client);
    await require('../migrations/20261213080000_linked_business_personal_workspaces').up(client);
    await client.query(`CREATE TABLE IF NOT EXISTS bank_accounts (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL
    )`);
    await client.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS referred_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS referrer_id INTEGER REFERENCES users(id),
        ADD COLUMN IF NOT EXISTS referred_by_code TEXT,
        ADD COLUMN IF NOT EXISTS referral_code TEXT,
        ADD COLUMN IF NOT EXISTS affiliate_code TEXT;
      CREATE TABLE IF NOT EXISTS affiliate_houses (
        id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        house_number INTEGER NOT NULL, status TEXT DEFAULT 'active',
        positions_filled INTEGER DEFAULT 0, is_completed BOOLEAN DEFAULT FALSE
      );
      CREATE TABLE IF NOT EXISTS beta_referral_signups (
        id SERIAL PRIMARY KEY, referrer_user_id INTEGER NOT NULL, user_id INTEGER NOT NULL
      );
    `);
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
    assert.strictEqual(blocked.status, 200, JSON.stringify(blocked.data));
    assert.strictEqual(blocked.data.deleted, 0);
    assert.strictEqual(blocked.data.kept, 1);
    assert.ok(await exists(first));
    assert.strictEqual((await pool.query('SELECT 1 FROM orphan_pool WHERE user_id=$1', [first.id])).rowCount, 1);
    assert.strictEqual((await pool.query(`SELECT 1 FROM mod_cron.items WHERE job='inactive-account-cleanup'`)).rowCount, 0);
  } finally {
    await pool.query('DROP TABLE cleanup_blocker');
  }
  await nextDayCleanup();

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

async function governance(u, cohort, strikes = 0, waived = true) {
  await pool.query(
    `INSERT INTO user_governance_profiles (user_id, cohort, has_subscription_waiver, strike_count)
     VALUES ($1, $2, $3, $4)`,
    [u.id, cohort, waived, strikes]
  );
}

async function affiliate(u, fields = {}) {
  const values = { user_id: u ? u.id : null, ...fields };
  const keys = Object.keys(values);
  return (await pool.query(
    `INSERT INTO affiliates (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`,
    Object.values(values)
  )).rows[0].id;
}

async function verifyRetention(kept, removed) {
  const dry = await call('GET', { query: '?dryRun=true' });
  assert.strictEqual(dry.status, 200, JSON.stringify(dry.data));
  assert.strictEqual(dry.data.candidates, removed.length, JSON.stringify(dry.data));
  assert.strictEqual(dry.data.deleted, 0);
  for (const u of [...kept, ...removed]) assert.ok(await exists(u), u.name);

  live();
  const result = await call();
  assert.strictEqual(result.status, 200, JSON.stringify(result.data));
  assert.strictEqual(result.data.deleted, removed.length, JSON.stringify(result.data));
  for (const u of kept) assert.ok(await exists(u), `retained ${u.name}`);
  for (const u of removed) assert.strictEqual(await exists(u), false, `deleted ${u.name}`);
}

test('waived Founders and Prime 100 members with fewer than three lifetime strikes are retained', async () => {
  const kept = [];
  const removed = [];
  for (const cohort of ['forger', 'prime_100']) {
    for (const strikes of [0, 1, 2]) {
      const u = await user(`waived-${cohort}-${strikes}`, { cohort: 'STANDARD', subscription_waived: false });
      await governance(u, cohort, strikes);
      kept.push(u);
    }
    const three = await user(`three-${cohort}`);
    await governance(three, cohort, 3);
    // Governance history is saved data, even when the waiver protection has ended.
    kept.push(three);

    const logged = await user(`logged-${cohort}`);
    await governance(logged, cohort, 0);
    for (let i = 1; i <= 3; i++) {
      await pool.query(
        `INSERT INTO user_strike_logs (user_id, collection_month, strike_number, reason)
         VALUES ($1, $2, $3, 'missed reconciliation')`,
        [logged.id, `2026-0${i}`, i]
      );
    }
    kept.push(logged);
  }

  // Existing unsigned invitation protection remains independent of strikes.
  const unsigned = await user('unsigned', { invite_metadata: JSON.stringify({ cohort: 'PRIME100' }) });
  await governance(unsigned, 'prime_100', 3);
  kept.push(unsigned);

  const general = await user('general-beta', { is_beta_tester: true });
  removed.push(general);

  const legacy = await require('../lib/inactiveFreeAccountCleanup').runInactiveFreeAccountCleanup(
    pool, { execute: false, log() {} }
  );
  assert.strictEqual(legacy.errors, 0);
  assert.deepStrictEqual(
    legacy.candidatesDetail.map((u) => u.id).sort((a, b) => a - b),
    removed.map((u) => u.id).sort((a, b) => a - b)
  );
  await verifyRetention(kept, removed);
});

test('financial records, referral links, and shared ownership retain inactive accounts', async () => {
  const kept = [];
  const removed = [];
  const old = new Date(Date.now() - 300 * 86400000);
  const active = await user('active-other', { last_login: new Date(), referral_code: 'ACTIVE-REF' });
  kept.push(active);
  async function protectedCase(label, create) {
    const u = await user(label);
    await create(u);
    kept.push(u);
    return u;
  }

  await protectedCase('old-transaction', (u) => pool.query(
    'INSERT INTO transactions (user_id, amount_cents, created_at) VALUES ($1, 100, $2)', [u.id, old]
  ));
  await protectedCase('allocated-transaction', async (u) => {
    const tx = await pool.query(
      'INSERT INTO transactions (user_id, amount_cents, created_at) VALUES ($1, 100, $2) RETURNING id',
      [u.id, old]
    );
    await pool.query('INSERT INTO transaction_allocations (transaction_id, amount_cents) VALUES ($1, 100)', [tx.rows[0].id]);
  });
  await protectedCase('bank', (u) => pool.query(
    `INSERT INTO bank_accounts (user_id, name) VALUES ($1, 'Bank')`, [u.id]
  ));
  await protectedCase('plaid', (u) => pool.query(
    `INSERT INTO mod_plaid.user_items (user_id, item_id, access_token_encrypted) VALUES ($1, $2, 'encrypted')`,
    [u.id, `item-${u.id}`]
  ));
  await protectedCase('ledger', (u) => pool.query(
    `INSERT INTO ledgers (user_id, bucket_slug, entry_type, amount_cents) VALUES ($1, 'reserve', 'deposit', 100)`,
    [u.id]
  ));

  await protectedCase('referred-user', (u) => pool.query(
    'UPDATE users SET referred_by_user_id=$2 WHERE id=$1', [u.id, active.id]
  ));
  await protectedCase('referrer', async (u) => {
    const child = await user('referred-child', { last_login: new Date(), referred_by_user_id: u.id });
    kept.push(child);
  });
  await protectedCase('referral-code-used', async (u) => {
    await pool.query('UPDATE users SET referral_code=$2 WHERE id=$1', [u.id, `CODE-${u.id}`]);
    const child = await user('code-child', { last_login: new Date(), referred_by_code: `CODE-${u.id}` });
    kept.push(child);
  });
  await protectedCase('affiliate', (u) => affiliate(u));
  await protectedCase('affiliate-parent', async (u) => {
    const company = await affiliate(null, { is_master_node: true });
    const parent = await affiliate(u, { parent_affiliate_id: company, placement_method: 'orphan_split' });
    await affiliate(null, { parent_affiliate_id: parent, placement_method: 'ghost' });
  });
  await protectedCase('partner', async (u) => {
    const p = await pool.query(
      `INSERT INTO partners (user_id, partner_code) VALUES ($1, $2) RETURNING id`, [u.id, `PARTNER-${u.id}`]
    );
    await pool.query('INSERT INTO affiliate_referrals (partner_id, referred_user_id) VALUES ($1, $2)', [p.rows[0].id, active.id]);
  });
  await protectedCase('partner-referred', async (u) => {
    const p = await pool.query(
      `INSERT INTO partners (partner_code) VALUES ($1) RETURNING id`, [`OTHER-${u.id}`]
    );
    await pool.query('INSERT INTO affiliate_referrals (partner_id, referred_user_id) VALUES ($1, $2)', [p.rows[0].id, u.id]);
  });
  await protectedCase('beta-referral', (u) => pool.query(
    'INSERT INTO beta_referral_signups (referrer_user_id, user_id) VALUES ($1, $2)', [active.id, u.id]
  ));
  await protectedCase('used-affiliate-house', (u) => pool.query(
    'INSERT INTO affiliate_houses (user_id, house_number, positions_filled) VALUES ($1, 1, 1)', [u.id]
  ));

  await protectedCase('shared-household', async (u) => {
    const h = await pool.query(`INSERT INTO households (name, owner_id) VALUES ('Shared', $1) RETURNING id`, [u.id]);
    await pool.query('INSERT INTO household_members (household_id, user_id) VALUES ($1, $2), ($1, $3)',
      [h.rows[0].id, u.id, active.id]);
  });
  await protectedCase('household-permission', async (u) => {
    const h = await pool.query(`INSERT INTO households (name, owner_id) VALUES ('Permission', $1) RETURNING id`, [u.id]);
    await pool.query(
      'INSERT INTO household_permissions (household_id, granter_user_id, grantee_user_id) VALUES ($1, $2, $3)',
      [h.rows[0].id, u.id, active.id]
    );
  });
  await protectedCase('sponsored-workspace', async (u) => {
    const w = await pool.query(
      `INSERT INTO workspaces (owner_user_id, name, kind) VALUES ($1, 'Business', 'BUSINESS') RETURNING id`, [u.id]
    );
    await pool.query(
      `INSERT INTO workspaces (owner_user_id, name, kind, sponsored_by_workspace_id)
       VALUES ($1, 'Sponsored', 'PERSONAL', $2)`, [active.id, w.rows[0].id]
    );
  });
  await protectedCase('workspace-data', async (u) => {
    const w = await pool.query(
      `INSERT INTO workspaces (owner_user_id, name, kind) VALUES ($1, 'Shared', 'PERSONAL') RETURNING id`, [u.id]
    );
    await pool.query(
      `INSERT INTO user_accounts (user_id, account_name, account_type, workspace_id)
       VALUES ($1, 'Other member', 'cash', $2)`, [active.id, w.rows[0].id]
    );
  });

  const company = await affiliate(null, { is_master_node: true });
  const organic = await user('organic-company', { referral_code: 'UNUSED-CODE' });
  await affiliate(organic, { parent_affiliate_id: company, placement_method: 'orphan_split' });
  await pool.query('UPDATE users SET referred_by_affiliate_id=$2 WHERE id=$1', [organic.id, company]);
  await pool.query(
    `INSERT INTO orphan_assignment_events (affiliate_id, new_user_id, assigned_to_id, tier_level, destination, next_index)
     VALUES ($1, $2, $1, 1, 'company', 1)`, [company, organic.id]
  );
  await pool.query(`INSERT INTO affiliate_houses (user_id, house_number) VALUES ($1, 1), ($1, 2)`, [organic.id]);
  await pool.query(`INSERT INTO workspaces (owner_user_id, name, kind) VALUES ($1, 'Personal Household', 'PERSONAL')`, [organic.id]);
  removed.push(organic);

  const soloOwner = await user('solo-household');
  const solo = await pool.query(`INSERT INTO households (name, owner_id) VALUES ('Solo', $1) RETURNING id`, [soloOwner.id]);
  await pool.query('INSERT INTO household_members (household_id, user_id) VALUES ($1, $2)', [solo.rows[0].id, soloOwner.id]);
  kept.push(soloOwner);

  const assigned = await user('organic-assigned');
  const recipient = await affiliate(active);
  await pool.query(
    `INSERT INTO orphan_assignment_events (affiliate_id, new_user_id, assigned_to_id, tier_level, destination, next_index)
     VALUES ($1, $2, $3, 2, 'orphan_pool', 51)`, [company, assigned.id, recipient]
  );
  kept.push(assigned);

  await verifyRetention(kept, removed);
  assert.strictEqual((await pool.query('SELECT 1 FROM household_members WHERE user_id=$1', [active.id])).rowCount, 1);
  assert.strictEqual((await pool.query('SELECT 1 FROM user_accounts WHERE user_id=$1', [active.id])).rowCount, 1);
});

test('standalone allocation ownership and legacy household links retain accounts', async () => {
  const active = await user('active', { last_login: new Date() });
  const allocated = await user('allocation-owner');
  const linked = await user('linked-household');
  await pool.query('ALTER TABLE transaction_allocations ADD COLUMN user_id INTEGER');
  try {
    const tx = await pool.query(
      'INSERT INTO transactions (user_id, amount_cents) VALUES ($1, 100) RETURNING id', [active.id]
    );
    await pool.query(
      'INSERT INTO transaction_allocations (transaction_id, user_id, amount_cents) VALUES ($1, $2, 100)',
      [tx.rows[0].id, allocated.id]
    );
    const first = await pool.query(`INSERT INTO households (name, owner_id) VALUES ('First', $1) RETURNING id`, [linked.id]);
    const second = await pool.query(`INSERT INTO households (name, owner_id) VALUES ('Second', $1) RETURNING id`, [active.id]);
    await pool.query('INSERT INTO household_links (household_id, linked_household_id) VALUES ($1, $2)',
      [first.rows[0].id, second.rows[0].id]);
    await verifyRetention([active, allocated, linked], []);
  } finally {
    await pool.query('ALTER TABLE transaction_allocations DROP COLUMN user_id');
  }
});

test('new waivers and linked records added after scanning prevent deletion', async () => {
  const changes = [
    async (id) => governance({ id }, 'forger', 0),
    async (id) => pool.query(`INSERT INTO bank_accounts (user_id, name) VALUES ($1, 'New bank')`, [id]),
    async (id) => pool.query(
      `INSERT INTO transactions (user_id, amount_cents, created_at) VALUES ($1, 100, NOW() - INTERVAL '1 year')`, [id]
    ),
    async (id) => user('new-referral', { last_login: new Date(), referred_by_user_id: id }),
    async (id) => {
      const other = await user('new-member', { last_login: new Date() });
      const h = await pool.query(`INSERT INTO households (name, owner_id) VALUES ('New', $1) RETURNING id`, [id]);
      await pool.query('INSERT INTO household_members (household_id, user_id) VALUES ($1, $2)', [h.rows[0].id, other.id]);
    }
  ];
  live();
  for (const change of changes) {
    const u = await user('retention-race');
    race = change;
    const result = await call();
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    assert.strictEqual(result.data.deleted, 0);
    assert.ok(await exists(u));
    await nextDayCleanup();
  }
});

test('missing or failed retention checks prevent deletion', async () => {
  const u = await user('retention-error');
  await pool.query('ALTER TABLE bank_accounts RENAME TO bank_accounts_hidden');
  try {
    const dry = await call();
    assert.strictEqual(dry.status, 503, JSON.stringify(dry.data));
    assert.ok(dry.data.missing.includes('bank_accounts.user_id'));
    live();
    const result = await call();
    assert.strictEqual(result.status, 503, JSON.stringify(result.data));
    assert.ok(await exists(u));
  } finally {
    await pool.query('ALTER TABLE bank_accounts_hidden RENAME TO bank_accounts');
  }
  live();
  for (const marker of ['/* retention-cleanup-records */', '/* retention-cleanup-beta */']) {
    if (marker.includes('beta')) await governance(u, 'forger', 0);
    fault = { match: (sql) => sql.includes(marker) };
    const result = await call();
    assert.strictEqual(result.status, 500, JSON.stringify(result.data));
    assert.ok(await exists(u));
    fault = null;
  }
});

test('saved user data in every previously uncovered category retains inactive accounts', async () => {
  const direct = [
    'user_benefits_data', 'user_documents', 'audit_items', 'generated_dispute_letters',
    'import_batches', 'user_annual_calibrations', 'user_reserve_protocol',
    'affiliate_heartbeats', 'auto_mode_schedules'
  ];
  const renamed = [];
  const created = [];
  try {
    for (const table of [...direct, 'household_invites', 'household_fi_calculator']) {
      const present = (await pool.query('SELECT to_regclass($1) AS oid', [`public.${table}`])).rows[0].oid;
      if (present) {
        await pool.query(`ALTER TABLE public.${table} RENAME TO saved_backup_${table}`);
        renamed.push(table);
      }
      if (direct.includes(table)) {
        await pool.query(`CREATE TABLE public.${table} (
          id SERIAL PRIMARY KEY,
          user_id INTEGER REFERENCES public.users(id) ON DELETE CASCADE,
          content TEXT DEFAULT 'saved'
        )`);
      } else if (table === 'household_invites') {
        await pool.query(`CREATE TABLE public.household_invites (
          id SERIAL PRIMARY KEY,
          household_id INTEGER REFERENCES public.households(id) ON DELETE CASCADE,
          email TEXT, status TEXT DEFAULT 'pending'
        )`);
      } else {
        await pool.query(`CREATE TABLE public.household_fi_calculator (
          id SERIAL PRIMARY KEY,
          household_id INTEGER REFERENCES public.households(id) ON DELETE CASCADE,
          total_monthly_expenses NUMERIC
        )`);
      }
      created.push(table);
    }

    const kept = [];
    for (const table of direct) {
      const u = await user(table);
      await pool.query(`INSERT INTO public.${table} (user_id) VALUES ($1)`, [u.id]);
      kept.push(u);
    }
    const owner = await user('household-owner', { last_login: new Date() });
    kept.push(owner);
    const household = (await pool.query(
      `INSERT INTO households (name, owner_id) VALUES ('Household', $1) RETURNING id`, [owner.id]
    )).rows[0].id;
    const invitee = await user('household-invitee');
    await pool.query(
      `INSERT INTO household_invites (household_id, email) VALUES ($1, $2)`,
      [household, invitee.email.toUpperCase()]
    );
    kept.push(invitee);

    const calculatorOwner = await user('household-calculator');
    const ownHousehold = (await pool.query(
      `INSERT INTO households (name, owner_id) VALUES ('Calculator', $1) RETURNING id`, [calculatorOwner.id]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO household_fi_calculator (household_id, total_monthly_expenses) VALUES ($1, 500)`,
      [ownHousehold]
    );
    kept.push(calculatorOwner);

    const eligible = await user('no-saved-data');
    const legacy = await require('../lib/inactiveFreeAccountCleanup').runInactiveFreeAccountCleanup(
      pool, { execute: false, log() {} }
    );
    assert.strictEqual(legacy.errors, 0);
    assert.deepStrictEqual(legacy.candidatesDetail.map((u) => u.id), [eligible.id]);
    await verifyRetention(kept, [eligible]);
    for (const table of direct) {
      assert.strictEqual((await pool.query(`SELECT COUNT(*)::int AS n FROM public.${table}`)).rows[0].n, 1, table);
    }
    assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM household_invites')).rows[0].n, 1);
    assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM household_fi_calculator')).rows[0].n, 1);
  } finally {
    for (const table of created.reverse()) await pool.query(`DROP TABLE public.${table} CASCADE`);
    for (const table of renamed.reverse()) {
      await pool.query(`ALTER TABLE public.saved_backup_${table} RENAME TO ${table}`);
    }
  }
});

test('unknown related tables retain accounts across schemas and relationship types', async () => {
  await pool.query(`
    CREATE SCHEMA cleanup_unknown;
    CREATE TABLE cleanup_unknown.cascade_data (user_id INTEGER REFERENCES public.users(id) ON DELETE CASCADE);
    CREATE TABLE cleanup_unknown.null_data (linked INTEGER REFERENCES public.users(id) ON DELETE SET NULL);
    CREATE TABLE cleanup_unknown.restrict_data (linked INTEGER REFERENCES public.users(id) ON DELETE RESTRICT);
    CREATE TABLE cleanup_unknown.no_foreign_key (user_id INTEGER);
    CREATE TABLE cleanup_unknown.email_data (recipient_email TEXT);
    CREATE TABLE cleanup_unknown.workspace_data (
      id SERIAL PRIMARY KEY, workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE
    );
    CREATE TABLE cleanup_unknown.profile_link (
      id SERIAL PRIMARY KEY, account INTEGER REFERENCES public.users(id) ON DELETE CASCADE
    );
    CREATE TABLE cleanup_unknown.indirect_data (
      house_id INTEGER REFERENCES public.affiliate_houses(id) ON DELETE CASCADE
    );
    CREATE TABLE cleanup_unknown.implicit_workspace (workspace_id UUID);
    CREATE TABLE cleanup_unknown.composite_data (
      house_id INTEGER, user_id INTEGER,
      FOREIGN KEY (house_id) REFERENCES public.affiliate_houses(id) ON DELETE CASCADE
    );
  `);
  try {
    const kept = [];
    async function add(label, fn) {
      const u = await user(label);
      await fn(u);
      kept.push(u);
    }
    for (const [table, column] of [
      ['cascade_data', 'user_id'], ['null_data', 'linked'],
      ['restrict_data', 'linked'], ['no_foreign_key', 'user_id']
    ]) {
      await add(table, (u) => pool.query(`INSERT INTO cleanup_unknown.${table} (${column}) VALUES ($1)`, [u.id]));
    }
    await add('email', (u) => pool.query('INSERT INTO cleanup_unknown.email_data VALUES ($1)', [u.email]));
    for (const table of ['workspace_data', 'implicit_workspace']) {
      await add(table, async (u) => {
        const w = await pool.query(
          `INSERT INTO workspaces (owner_user_id, name, kind)
           VALUES ($1, 'Personal Household', 'PERSONAL') RETURNING id`, [u.id]
        );
        await pool.query(`INSERT INTO cleanup_unknown.${table} (workspace_id) VALUES ($1)`, [w.rows[0].id]);
      });
    }
    await add('indirect', async (u) => {
      const h = await pool.query(
        'INSERT INTO affiliate_houses (user_id, house_number) VALUES ($1, 1) RETURNING id', [u.id]
      );
      await pool.query('INSERT INTO cleanup_unknown.indirect_data VALUES ($1)', [h.rows[0].id]);
    });
    await add('unknown-column-name', (u) => pool.query(
      'INSERT INTO cleanup_unknown.profile_link (account) VALUES ($1)', [u.id]
    ));

    const eligible = await user('empty-unknown-tables');
    await verifyRetention(kept, [eligible]);
    assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM cleanup_unknown.cascade_data')).rows[0].n, 1);
  } finally {
    await pool.query('DROP SCHEMA cleanup_unknown CASCADE');
  }
});

test('only default profile and automatic records are deleted', async () => {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_profiles (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        display_name TEXT, preferences JSONB DEFAULT '{}'::jsonb, day_zero_snapshot JSONB
      );
      CREATE TABLE IF NOT EXISTS nda_acceptances (
        id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        nda_version TEXT, accepted_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS workspace_bucket_configs (
        workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        nec_pct NUMERIC DEFAULT 50, vel_pct NUMERIC DEFAULT 10, res_pct NUMERIC DEFAULT 10,
        gro_pct NUMERIC DEFAULT 10, lif_pct NUMERIC DEFAULT 10, leg_pct NUMERIC DEFAULT 10
      );
      INSERT INTO categories (slug, name, sort_order) VALUES ('necessities', 'Necessities', 1)
        ON CONFLICT (slug) DO NOTHING;
    `);
  } finally {
    client.release();
  }
  const category = (await pool.query(`SELECT id FROM categories WHERE slug='necessities'`)).rows[0].id;
  async function defaults(label) {
    const u = await user(label);
    await pool.query(
      `INSERT INTO user_profiles (user_id, display_name, preferences)
       VALUES ($1, $2, '{"invite":{},"affiliate_tier":null}')`, [u.id, label]
    );
    await pool.query(`INSERT INTO nda_acceptances (user_id, nda_version) VALUES ($1, '1')`, [u.id]);
    const w = (await pool.query(
      `INSERT INTO workspaces (owner_user_id, name, kind)
       VALUES ($1, 'Personal Household', 'PERSONAL') RETURNING id`, [u.id]
    )).rows[0].id;
    await pool.query('INSERT INTO workspace_bucket_configs (workspace_id) VALUES ($1)', [w]);
    await pool.query(
      'INSERT INTO user_allocations (user_id, category_id, percentage) VALUES ($1, $2, 50)', [u.id, category]
    );
    await pool.query(
      `INSERT INTO user_events (user_id, event_type, created_at)
       VALUES ($1, 'login', NOW() - INTERVAL '8 months')`, [u.id]
    );
    return { u, w };
  }

  try {
    const eligible = await defaults('defaults');
    await pool.query(`ALTER TABLE beta_invites ADD CONSTRAINT cleanup_test_beta_claim
      FOREIGN KEY (claimed_by_user_id) REFERENCES users(id) ON DELETE SET NULL`);
    await pool.query(
      `INSERT INTO beta_invites (code, recipient_metadata, claimed_by_user_id)
       VALUES ('GENERAL-DEFAULTS', '{}', $1)`, [eligible.u.id]
    );
    const kept = [];
    const changes = [
      ['custom-allocation', ({ u }) => pool.query('UPDATE user_allocations SET percentage=60 WHERE user_id=$1', [u.id])],
      ['custom-workspace', ({ w }) => pool.query('UPDATE workspace_bucket_configs SET nec_pct=60, vel_pct=0 WHERE workspace_id=$1', [w])],
      ['named-workspace', ({ w }) => pool.query(`UPDATE workspaces SET name='My workspace' WHERE id=$1`, [w])],
      ['profile-snapshot', ({ u }) => pool.query(`UPDATE user_profiles SET day_zero_snapshot='{"income":100}' WHERE user_id=$1`, [u.id])],
      ['profile-preference', ({ u }) => pool.query(`UPDATE user_profiles SET preferences='{"saved":true}' WHERE user_id=$1`, [u.id])],
      ['recent-activity', ({ u }) => pool.query(`INSERT INTO user_activity_events (user_id, event_type) VALUES ($1, 'login')`, [u.id])]
    ];
    for (const [label, change] of changes) {
      const fixture = await defaults(label);
      await change(fixture);
      kept.push(fixture.u);
    }

    await pool.query('ALTER TABLE user_profiles ADD COLUMN future_saved_data TEXT');
    const future = await defaults('future-column');
    await pool.query(`UPDATE user_profiles SET future_saved_data='saved' WHERE user_id=$1`, [future.u.id]);
    kept.push(future.u);

    await verifyRetention(kept, [eligible.u]);
    for (const table of ['user_profiles', 'nda_acceptances', 'user_allocations', 'user_events']) {
      assert.strictEqual((await pool.query(`SELECT 1 FROM ${table} WHERE user_id=$1`, [eligible.u.id])).rowCount, 0, table);
    }
    assert.strictEqual((await pool.query('SELECT 1 FROM workspaces WHERE id=$1', [eligible.w])).rowCount, 0);
    const invitation = (await pool.query(`SELECT claimed_by_user_id FROM beta_invites WHERE code='GENERAL-DEFAULTS'`)).rows;
    assert.strictEqual(invitation.length, 1);
    assert.strictEqual(invitation[0].claimed_by_user_id, null);
  } finally {
    await pool.query('ALTER TABLE beta_invites DROP CONSTRAINT IF EXISTS cleanup_test_beta_claim');
    await pool.query('ALTER TABLE user_profiles DROP COLUMN IF EXISTS future_saved_data');
    await pool.query('DELETE FROM user_activity_events');
  }
});

test('unknown data added after scanning, concurrent writes, and failed discovery retain accounts', async () => {
  await pool.query('CREATE TABLE cleanup_late_data (user_id INTEGER)');
  try {
    live();
    const raced = await user('late-data');
    race = (id) => pool.query('INSERT INTO cleanup_late_data VALUES ($1)', [id]);
    let result = await call();
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    assert.strictEqual(result.data.deleted, 0);
    assert.ok(await exists(raced));
    await nextDayCleanup();

    const locked = await user('locked-data');
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('INSERT INTO cleanup_late_data VALUES ($1)', [locked.id]);
      result = await call();
      assert.strictEqual(result.data.deleted, 0, JSON.stringify(result.data));
      assert.ok(await exists(locked));
      await writer.query('COMMIT');
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
    await nextDayCleanup();

    const failed = await user('failed-discovery');
    for (const marker of ['/* saved-data-cleanup-catalog */', '/* saved-data-cleanup */']) {
      fault = { match: (sql) => sql.includes(marker) };
      result = await call();
      assert.ok(result.status >= 500, JSON.stringify(result.data));
      assert.ok(await exists(failed));
      fault = null;
      await nextDayCleanup();
    }
  } finally {
    fault = null;
    await pool.query('DROP TABLE cleanup_late_data');
  }
});

test('deletion triggers retain accounts because their effects are unknown', async () => {
  const u = await user('trigger');
  await pool.query(`
    CREATE FUNCTION cleanup_test_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RETURN OLD; END $$;
    CREATE TRIGGER cleanup_test_trigger BEFORE DELETE ON users
      FOR EACH ROW EXECUTE FUNCTION cleanup_test_trigger();
  `);
  try {
    await verifyRetention([u], []);
  } finally {
    await pool.query('DROP TRIGGER cleanup_test_trigger ON users');
    await pool.query('DROP FUNCTION cleanup_test_trigger()');
  }
});
