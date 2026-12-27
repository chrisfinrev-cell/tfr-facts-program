'use strict';

// Full-app and integration tests on a disposable local PostgreSQL cluster.
// Never uses DATABASE_URL from the environment and never sends real email.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const { test, before, beforeEach, after } = require('node:test');

const root = path.join(__dirname, '..');
const SECRET = 'local-test-cron-secret-0123456789';
const ENDPOINT = '/api/admin/cron/daily-backup';
const PROJECT = 'little-wildflower-58723797';
const BRANCH = 'br-winter-pond-awbnqeky';
const API_KEY = 'local-test-neon-key';
const RealDate = Date;
let fakeNow = RealDate.parse('2027-01-01T09:00:00Z');

class TestDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(fakeNow);
    else super(...args);
  }
  static now() { return fakeNow; }
}
global.Date = TestDate;

let tempDir, pgBin, started = false, pool, server, base, app;
let calls = [];
let snapshots = [];
let schedule;
let apiHandler = null;
const originalFetch = global.fetch;

// Prevent any accidental outbound connection from the full server.
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  if (opts && typeof opts === 'object') {
    const host = opts.host || opts.hostname;
    if (!opts.path && host && !['localhost', '127.0.0.1', '::1'].includes(host)) {
      throw new Error('External network access is disabled in cron tests');
    }
  } else if (typeof args[1] === 'string' && !['localhost', '127.0.0.1', '::1'].includes(args[1])) {
    throw new Error('External network access is disabled in cron tests');
  }
  return originalConnect.apply(this, args);
};

global.fetch = async (url, init = {}) => {
  const target = String(url);
  const prefix = `https://console.neon.tech/api/v2/projects/${PROJECT}`;
  if (target.startsWith('https://console.neon.tech/')) {
    calls.push({ url: target, method: init.method || 'GET' });
    assert.strictEqual(init.method, 'GET', 'Neon requests must be read-only');
    assert.strictEqual(init.headers.Authorization, `Bearer ${API_KEY}`);
    assert.strictEqual(init.redirect, 'error');
    if (apiHandler) {
      const custom = await apiHandler(target);
      if (custom) return custom;
    }
    if (target === `${prefix}/branches/${BRANCH}/backup_schedule`) {
      return new Response(JSON.stringify({ schedule }), { status: 200 });
    }
    if (target === `${prefix}/snapshots`) {
      return new Response(JSON.stringify({ snapshots }), { status: 200 });
    }
    throw new Error(`Unexpected Neon request: ${target}`);
  }
  if (target.startsWith('http://127.0.0.1:')) return originalFetch(url, init);
  throw new Error('External fetch is disabled in backup tests');
};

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

function live() {
  process.env.CRON_BACKUP_MODE = 'live';
  process.env.VERCEL_ENV = 'production';
}

async function request(method = 'GET', url = ENDPOINT, auth = `Bearer ${SECRET}`) {
  const headers = {};
  if (auth !== null) headers.authorization = auth;
  const res = await fetch(base + url, { method, headers, redirect: 'manual' });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data, headers: res.headers };
}

function snapshot(id, overrides = {}) {
  return {
    id,
    name: id,
    source_branch_id: BRANCH,
    created_at: '2027-01-01T00:00:05Z',
    timestamp: '2027-01-01T00:00:05Z',
    expires_at: '2027-02-05T00:00:05Z',
    manual: false,
    ...overrides
  };
}

async function dbState() {
  const result = {};
  for (const table of ['leases', 'runs', 'items', 'email_outbox']) {
    result[table] = (await pool.query(`SELECT * FROM mod_cron.${table} ORDER BY 1`)).rows;
  }
  return result;
}

before(async () => {
  pgBin = findPostgresBin();
  if (!pgBin) throw new Error('Local PostgreSQL binaries are required for cron tests.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vercel-cron-pg-'));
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
    if (/(DATABASE_URL|POSTGRES|NEON|RESEND|STRIPE|TWILIO|PLAID|OPENAI|CRON|VERCEL|DRY_RUN|BOOTSTRAP_PASSWORD|ADMIN_BOOTSTRAP)/.test(key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, {
    NODE_ENV: 'test',
    FACTS_DISABLE_LISTEN: '1',
    IN_PROCESS_CRONS_ENABLED: 'false',
    DATABASE_URL: `postgresql://postgres@localhost:${port}/postgres`,
    SESSION_SECRET: 'local-test-session-secret-0123456789abcdef',
    TWILIO_ACCOUNT_SID: 'local-test',
    TWILIO_AUTH_TOKEN: 'local-test',
    TWILIO_VERIFY_SERVICE_ID: 'local-test',
    RESEND_API_KEY: 'local-test',
    CRON_SECRET: SECRET
  });

  pool = require('../db/pool').pool;
  await pool.query(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await require('../lib/ensureAuthSchema').ensureAuthSchema(pool);
  app = require('../server');
  await app.ready;
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  fakeNow = RealDate.parse('2027-01-01T03:00:00Z');
  for (const key of ['CRON_BACKUP_MODE', 'CRON_REMINDERS_MODE', 'CRON_JOBS_DISABLED', 'DRY_RUN', 'NEON_PROJECT_ID', 'NEON_BACKUP_BRANCH_ID']) {
    delete process.env[key];
  }
  process.env.VERCEL_ENV = 'production';
  process.env.CRON_SECRET = SECRET;
  process.env.NEON_API_KEY = API_KEY;
  calls = [];
  apiHandler = null;
  schedule = [{ frequency: 'daily', hour: 0, retention_seconds: 3024000 }];
  snapshots = [
    snapshot('snap-daily-current'),
    snapshot('snap-daily-previous', {
      created_at: '2026-12-31T00:00:05Z',
      timestamp: '2026-12-31T00:00:05Z'
    }),
    snapshot('snap-manual', {
      manual: true,
      created_at: '2027-01-01T02:00:00Z',
      timestamp: '2027-01-01T02:00:00Z',
      expires_at: null
    }),
    snapshot('snap-other-branch', {
      source_branch_id: 'br-empty-voice-awu1qbmn',
      created_at: '2027-01-01T02:30:00Z',
      timestamp: '2027-01-01T02:30:00Z'
    })
  ];
  await pool.query('DROP SCHEMA IF EXISTS mod_cron CASCADE');
  const client = await pool.connect();
  try {
    await require('../migrations/20261227010000_cron_runs').up(client);
  } finally {
    client.release();
  }
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (started) {
    execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', path.join(tempDir, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
  }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
});

test('full app requires CRON_SECRET and allows only GET', async () => {
  for (const auth of [null, 'Bearer wrong']) {
    const r = await request('GET', ENDPOINT, auth);
    assert.strictEqual(r.status, 401);
    assert.match(r.headers.get('cache-control'), /no-store/);
  }
  assert.strictEqual((await request('GET', `${ENDPOINT}?secret=${SECRET}`, null)).status, 401);
  assert.strictEqual((await request('GET', '/api/mod_cron/daily-backup', null)).status, 401);
  delete process.env.CRON_SECRET;
  assert.strictEqual((await request()).status, 401);
  process.env.CRON_SECRET = SECRET;
  for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
    assert.strictEqual((await request(method)).status, 405);
  }
  assert.strictEqual(calls.length, 0);

  const { isExtendedCronRequest } = require('../modules/mod_cron/auth');
  assert.strictEqual(isExtendedCronRequest({
    method: 'GET', path: ENDPOINT, headers: { authorization: `Bearer ${SECRET}` }
  }), true);
  assert.strictEqual(isExtendedCronRequest({ method: 'GET', path: ENDPOINT, headers: {} }), false);
});

test('default and forced dry runs verify the existing scheduled snapshot without writes', async () => {
  const beforeDb = await dbState();
  const beforeSnapshots = JSON.stringify(snapshots);
  for (const [mode, env, suffix] of [
    [undefined, 'production', ''],
    ['dry-run', 'production', ''],
    ['LIVE', 'production', ''],
    ['live', 'preview', ''],
    ['live', 'production', '?dryRun=true']
  ]) {
    if (mode === undefined) delete process.env.CRON_BACKUP_MODE;
    else process.env.CRON_BACKUP_MODE = mode;
    process.env.VERCEL_ENV = env;
    const r = await request('GET', ENDPOINT + suffix);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.mode, 'dry-run');
    assert.strictEqual(r.data.verified, true);
    assert.strictEqual(r.data.branchId, BRANCH);
    assert.strictEqual(r.data.snapshot.id, 'snap-daily-current');
    assert.strictEqual(r.data.manualSnapshots, 1);
    assert.strictEqual(r.data.manualSnapshotLimit, 100);
    assert.doesNotMatch(JSON.stringify(r.data), new RegExp(API_KEY));
  }
  assert.deepStrictEqual(await dbState(), beforeDb);
  assert.strictEqual(JSON.stringify(snapshots), beforeSnapshots);

  const launch = await request('GET', '/api/mod_official_launch/status', null);
  assert.strictEqual(launch.data.enabled, false);
});

test('manual, other-branch, stale, expired, and future snapshots do not satisfy the daily check', async () => {
  const invalid = [
    snapshot('snap-manual-only', { manual: true }),
    snapshot('snap-unknown-type', { manual: undefined }),
    snapshot('snap-staging', { source_branch_id: 'br-empty-voice-awu1qbmn' }),
    snapshot('snap-stale', { created_at: '2026-12-31T03:00:00Z', timestamp: '2026-12-31T03:00:00Z' }),
    snapshot('snap-old-data', { timestamp: '2026-12-30T00:00:00Z' }),
    snapshot('snap-expired', { expires_at: '2027-01-01T02:59:00Z' }),
    snapshot('snap-future', { created_at: '2027-01-01T04:00:00Z', timestamp: '2027-01-01T04:00:00Z' }),
    snapshot('snap-invalid', { created_at: 'invalid' })
  ];
  snapshots = invalid;
  const r = await request();
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.data.verified, false);
  assert.strictEqual(r.data.snapshot, null);
  assert.deepStrictEqual(r.data.errors, ['neon_daily_snapshot_missing']);
});

test('missing or changed backup schedules are reported and left unchanged', async () => {
  for (const changed of [
    [],
    [{ frequency: 'weekly', day: 1, hour: 0, retention_seconds: 3024000 }],
    [{ frequency: 'daily', hour: 4, retention_seconds: 3024000 }],
    [{ frequency: 'daily', hour: 0, retention_seconds: 604800 }]
  ]) {
    schedule = changed;
    const r = await request();
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual(r.data.errors, ['neon_backup_schedule_mismatch']);
    assert.deepStrictEqual(schedule, changed);
  }
});

test('configuration and Neon API errors fail without exposing credentials', async () => {
  delete process.env.NEON_API_KEY;
  assert.strictEqual((await request()).data.error, 'neon_api_key_missing');
  process.env.NEON_API_KEY = API_KEY;

  process.env.NEON_PROJECT_ID = 'plain-surf-50589064';
  assert.strictEqual((await request()).data.error, 'neon_project_mismatch');
  delete process.env.NEON_PROJECT_ID;

  process.env.NEON_BACKUP_BRANCH_ID = 'br-empty-voice-awu1qbmn';
  assert.strictEqual((await request()).data.error, 'neon_branch_mismatch');
  delete process.env.NEON_BACKUP_BRANCH_ID;
  assert.strictEqual(calls.length, 0);

  apiHandler = async () => new Response(JSON.stringify({ message: API_KEY }), { status: 403 });
  let r = await request();
  assert.strictEqual(r.status, 502);
  assert.strictEqual(r.data.error, 'neon_api_http_403');
  assert.doesNotMatch(JSON.stringify(r.data), new RegExp(API_KEY));

  apiHandler = async () => { throw new Error('network failure'); };
  r = await request();
  assert.strictEqual(r.data.error, 'neon_api_unavailable');

  apiHandler = async () => new Response('not json', { status: 200 });
  r = await request();
  assert.strictEqual(r.data.error, 'neon_api_invalid_response');

  apiHandler = async () => new Response(JSON.stringify({}), { status: 200 });
  r = await request();
  assert.strictEqual(r.data.error, 'neon_api_invalid_response');
});

test('live mode records verification, rejects overlaps, and skips completed duplicates', async () => {
  live();
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const startedGate = new Promise((resolve) => { entered = resolve; });
  apiHandler = async () => {
    entered();
    await gate;
  };
  const first = request();
  await startedGate;
  const overlap = await request();
  assert.strictEqual(overlap.status, 409);
  apiHandler = null;
  release();

  const r = await first;
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual(r.data.mode, 'live');
  assert.strictEqual(r.data.verified, true);

  const state = await dbState();
  assert.strictEqual(state.runs.length, 1);
  assert.strictEqual(state.runs[0].status, 'completed');
  assert.strictEqual(state.runs[0].summary.snapshot.id, 'snap-daily-current');
  assert.strictEqual(state.items.length, 1);

  const count = calls.length;
  const duplicate = await request();
  assert.strictEqual(duplicate.status, 200);
  assert.strictEqual(duplicate.data.reason, 'already_completed');
  assert.strictEqual(calls.length, count);
  assert.strictEqual(process.env.CRON_REMINDERS_MODE, undefined);
});

test('failed live checks are recorded and can be retried', async () => {
  live();
  const saved = snapshots;
  snapshots = [];
  const failed = await request();
  assert.strictEqual(failed.status, 500);
  assert.strictEqual(failed.data.verified, false);
  let state = await dbState();
  assert.strictEqual(state.runs[0].status, 'failed');
  assert.strictEqual(state.items.length, 0);

  snapshots = saved;
  const retry = await request();
  assert.strictEqual(retry.status, 200);
  state = await dbState();
  assert.strictEqual(state.runs.length, 2);
  assert.strictEqual(state.items.length, 1);
});

test('missing migration permits dry runs and blocks live recording; global disable stops checks', async () => {
  await pool.query('DROP SCHEMA mod_cron CASCADE');
  const dry = await request();
  assert.strictEqual(dry.status, 200);
  assert.strictEqual(dry.data.migrationApplied, false);

  live();
  const r = await request();
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.data.error, 'cron_migration_required');

  process.env.CRON_JOBS_DISABLED = 'true';
  const count = calls.length;
  const disabled = await request();
  assert.strictEqual(disabled.status, 200);
  assert.strictEqual(disabled.data.reason, 'disabled');
  assert.strictEqual(calls.length, count);
});

test('backup verification is scheduled three hours after the existing Neon snapshot', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.deepStrictEqual(config.crons, [
    { path: '/api/admin/cron/send-reminders', schedule: '0 9 * * *' },
    { path: ENDPOINT, schedule: '0 3 * * *' },
    { path: '/api/admin/cron/monthly-reconciliation', schedule: '0 5 * * *' },
    { path: '/api/admin/cron/missed-payment-warnings', schedule: '0 13 * * *' },
    { path: '/api/admin/cron/affiliate-commissions', schedule: '0 11 * * *' },
    { path: '/api/admin/cron/inactive-account-cleanup', schedule: '0 15 * * *' }
  ]);
});
