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
const ENDPOINT = '/api/admin/cron/affiliate-commissions';
const RealDate = Date;
let fakeNow = RealDate.parse('2027-02-10T11:00:00Z');

class TestDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(fakeNow);
    else super(...args);
  }
  static now() { return fakeNow; }
}
global.Date = TestDate;

let tempDir, pgBin, started = false, pool, server, base, app;
let users = {};
let emails = [];
let emailHandler = null;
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
  if (target === 'https://api.resend.com/emails') {
    const email = {
      ...JSON.parse(init.body),
      key: init.headers['Idempotency-Key']
    };
    if (emailHandler) {
      const custom = await emailHandler(email);
      if (custom) return custom;
    }
    emails.push(email);
    return new Response(JSON.stringify({ id: `email-${emails.length}` }), { status: 200 });
  }
  if (target.startsWith('http://127.0.0.1:')) return originalFetch(url, init);
  throw new Error('External fetch is disabled in cron tests');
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
  process.env.CRON_MONTHLY_MODE = 'live';
  process.env.VERCEL_ENV = 'production';
}

async function request(method = 'GET', url = ENDPOINT, auth = `Bearer ${SECRET}`, extra = {}) {
  const headers = { ...extra };
  if (auth !== null) headers.authorization = auth;
  const res = await fetch(base + url, { method, headers, redirect: 'manual' });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data, headers: res.headers };
}

function run(options = {}) {
  return require('../modules/mod_cron/affiliate-commissions').runAffiliateCommissions(pool, { emailIntervalMs: 0, ...options });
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
  await pool.query(fs.readFileSync(path.join(root, 'db', '003_cohort_invite_signatures.sql'), 'utf8'));
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort TEXT NOT NULL DEFAULT 'STANDARD';
    ALTER TABLE affiliates
      ADD COLUMN IF NOT EXISTS email TEXT,
      ADD COLUMN IF NOT EXISTS parent_affiliate_id INTEGER,
      ADD COLUMN IF NOT EXISTS referral_link_mode TEXT,
      ADD COLUMN IF NOT EXISTS affiliate_level INTEGER;
  `);
  await require('../modules/mod_affiliate/migrations/20261123000000_affiliate_monthly_audit_schema').up(pool);
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS subscription_waived BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS is_creator BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS invite_metadata JSONB,
      ADD COLUMN IF NOT EXISTS relationship_tag TEXT;
  `);
  await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(pool);

  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS paid_until TIMESTAMPTZ;
    ALTER TABLE affiliates
      ADD COLUMN IF NOT EXISTS good_standing_achieved_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS pending_balance_cents INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS approved_balance_cents INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS first_release_sent_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS first_release_amount_cents INTEGER;
    CREATE TABLE commissions (
      id SERIAL PRIMARY KEY,
      affiliate_id INTEGER NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      earned_at TIMESTAMPTZ NOT NULL,
      approved_at TIMESTAMPTZ,
      integrity_check_passed BOOLEAN,
      integrity_check_at TIMESTAMPTZ,
      escrow_amount_cents INTEGER DEFAULT 0,
      escrow_started_at TIMESTAMPTZ,
      frozen_until_pro BOOLEAN DEFAULT FALSE,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE vesting_entries (
      id SERIAL PRIMARY KEY,
      commission_id INTEGER NOT NULL REFERENCES commissions(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      approved_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  app = require('../server');
  await app.ready;
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  fakeNow = RealDate.parse('2027-02-10T11:00:00Z');
  for (const key of ['CRON_AFFILIATE_MODE', 'CRON_MONTHLY_MODE', 'CRON_REMINDERS_MODE', 'CRON_BACKUP_MODE', 'CRON_JOBS_DISABLED', 'DRY_RUN']) {
    delete process.env[key];
  }
  process.env.VERCEL_ENV = 'production';
  process.env.CRON_SECRET = SECRET;
  emails = [];
  emailHandler = null;

  await pool.query('DROP SCHEMA IF EXISTS mod_cron CASCADE');
  const client = await pool.connect();
  try {
    await require('../migrations/20261227010000_cron_runs').up(client);
  } finally {
    client.release();
  }
  await pool.query(`
    TRUNCATE vesting_entries, commissions;
    DELETE FROM affiliate_heartbeats;
    DELETE FROM affiliates;
    DELETE FROM users WHERE email LIKE '%@example.test';
  `);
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

const DAY = 86400000;
let seq = 0;
const ago = (days) => new Date(fakeNow - days * DAY);
const nextDay = () => { fakeNow += DAY; };

async function member(options = {}) {
  const n = ++seq;
  const email = `affiliate-${n}@example.test`;
  const user = (await pool.query(
    `INSERT INTO users (email, name, password_hash, paid_until)
     VALUES ($1, 'Affiliate', 'test', $2) RETURNING id`,
    [email, new Date(fakeNow + 90 * DAY)]
  )).rows[0].id;
  const affiliate = (await pool.query(
    `INSERT INTO affiliates
       (user_id, email, status, heartbeat_status, good_standing_achieved_at,
        pending_balance_cents, approved_balance_cents)
     VALUES ($1, $2, 'active', 'active', $3, 0, 100) RETURNING id`,
    [user, email, ago(120)]
  )).rows[0].id;
  if (options.heartbeats !== false) {
    for (const month of ['2026-11', '2026-12', '2027-01']) {
      await pool.query(
        `INSERT INTO affiliate_heartbeats (user_id, month_year, completed_at, signature_confirmed)
         VALUES ($1, $2, $3, true)`,
        [user, month, ago(5)]
      );
    }
  }
  return { user, affiliate, email };
}

async function commission(m, amount = 1000, days = 30, status = 'pending') {
  const id = (await pool.query(
    `INSERT INTO commissions (affiliate_id, amount_cents, status, earned_at)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [m.affiliate, amount, status, ago(days)]
  )).rows[0].id;
  await pool.query('INSERT INTO vesting_entries (commission_id) VALUES ($1)', [id]);
  if (status === 'pending') {
    await pool.query(
      'UPDATE affiliates SET pending_balance_cents = pending_balance_cents + $2 WHERE id = $1',
      [m.affiliate, amount]
    );
  }
  return id;
}

function enableLive() {
  process.env.CRON_AFFILIATE_MODE = 'live';
  process.env.VERCEL_ENV = 'production';
}

function ok(result) {
  assert.strictEqual(result.httpStatus, 200, JSON.stringify(result.body));
  return result.body;
}

async function balances(m) {
  return (await pool.query(
    'SELECT pending_balance_cents AS pending, approved_balance_cents AS approved FROM affiliates WHERE id = $1',
    [m.affiliate]
  )).rows[0];
}

async function status(id) {
  return (await pool.query('SELECT status FROM commissions WHERE id = $1', [id])).rows[0].status;
}

async function snapshot() {
  const result = {};
  for (const table of ['users', 'affiliates', 'commissions', 'vesting_entries', 'affiliate_heartbeats',
    'mod_cron.leases', 'mod_cron.runs', 'mod_cron.items', 'mod_cron.email_outbox']) {
    const exists = await pool.query('SELECT to_regclass($1) AS name', [table]);
    if (exists.rows[0].name) {
      result[table] = (await pool.query(
        `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`
      )).rows;
    }
  }
  return result;
}

test('full app requires cron authentication and schedules a daily GET job', async () => {
  for (const auth of [null, 'Bearer wrong']) {
    const r = await request('GET', ENDPOINT, auth);
    assert.strictEqual(r.status, 401);
    assert.match(r.headers.get('cache-control'), /no-store/);
  }
  assert.strictEqual((await request('GET', `${ENDPOINT}?secret=${SECRET}`, null,
    { 'user-agent': 'vercel-cron/1.0' })).status, 401);
  delete process.env.CRON_SECRET;
  assert.strictEqual((await request()).status, 401);
  process.env.CRON_SECRET = SECRET;
  for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.strictEqual((await request(method)).status, 405);
  }
  const r = await request();
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual(r.data.mode, 'dry-run');
  assert.strictEqual(r.data.job, 'affiliate-commissions');
  assert.deepStrictEqual(
    require('../vercel.json').crons.filter((c) => c.path === ENDPOINT),
    [{ path: ENDPOINT, schedule: '0 11 * * *' }]
  );
  const { isExtendedCronRequest } = require('../modules/mod_cron/auth');
  assert.strictEqual(isExtendedCronRequest({
    method: 'GET', path: ENDPOINT, headers: { authorization: `Bearer ${SECRET}` }
  }), true);
  assert.strictEqual(isExtendedCronRequest({ method: 'GET', path: ENDPOINT, headers: {} }), false);
});

test('default and forced dry runs leave database and email unchanged', async () => {
  const m = await member();
  await commission(m, 1250);
  const beforeState = await snapshot();
  for (const [mode, env] of [
    [undefined, 'production'], ['dry-run', 'production'], ['LIVE', 'production'],
    ['live', 'preview'], ['live', 'development'], ['live', undefined]
  ]) {
    if (mode === undefined) delete process.env.CRON_AFFILIATE_MODE;
    else process.env.CRON_AFFILIATE_MODE = mode;
    if (env === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env;
    const r = await request('GET', `${ENDPOINT}?live=true&dryRun=false`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.mode, 'dry-run');
    assert.strictEqual(r.data.wouldApprove, 1);
    assert.strictEqual(r.data.wouldApproveCents, 1250);
    assert.strictEqual(r.data.wouldSend, 1);
    assert.doesNotMatch(JSON.stringify(r.data), /@example\.test/);
  }
  enableLive();
  assert.strictEqual((await request('GET', `${ENDPOINT}?dryRun=true`)).data.mode, 'dry-run');
  process.env.DRY_RUN = 'true';
  assert.strictEqual(ok(await run()).mode, 'dry-run');
  delete process.env.DRY_RUN;
  process.env.CRON_JOBS_DISABLED = 'true';
  assert.strictEqual(ok(await run()).reason, 'disabled');
  delete process.env.CRON_JOBS_DISABLED;
  assert.deepStrictEqual(await snapshot(), beforeState);
  assert.strictEqual(emails.length, 0);

  await pool.query('DROP SCHEMA mod_cron CASCADE');
  delete process.env.CRON_AFFILIATE_MODE;
  assert.strictEqual(ok(await run()).migrationApplied, false);
  enableLive();
  const missing = await request();
  assert.strictEqual(missing.status, 503);
  assert.strictEqual(missing.data.error, 'cron_migration_required');
  assert.deepStrictEqual(await balances(m), { pending: 1250, approved: 100 });
});

test('approves commissions at 30 days and credits only changed commissions once', async () => {
  const m = await member();
  const exact = await commission(m, 1200, 30);
  const older = await commission(m, 800, 45);
  const young = await commission(m, 500, 29);
  const paid = await commission(m, 700, 60, 'paid');
  const forfeited = await commission(m, 600, 60, 'forfeited');
  const early = await commission(m, 300, 130);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 2);
  assert.strictEqual(r.approvedCents, 2000);
  assert.strictEqual(r.notVested, 1);
  assert.strictEqual(r.held, 1);
  assert.strictEqual(r.sent, 1);
  assert.deepStrictEqual(await balances(m), { pending: 800, approved: 2100 });
  for (const id of [exact, older]) {
    assert.strictEqual(await status(id), 'approved');
    assert.strictEqual((await pool.query('SELECT status FROM vesting_entries WHERE commission_id=$1', [id])).rows[0].status, 'approved');
  }
  assert.strictEqual(await status(young), 'pending');
  assert.strictEqual(await status(early), 'pending');
  assert.strictEqual(await status(paid), 'paid');
  assert.strictEqual(await status(forfeited), 'forfeited');
  assert.strictEqual(emails.length, 1);
  assert.match(emails[0].subject, /Day 31/);
  assert.match(emails[0].html, /\$20\.00/);

  assert.strictEqual(ok(await run()).reason, 'already_completed');
  nextDay();
  const second = ok(await run());
  assert.strictEqual(second.approved, 1);
  assert.strictEqual(second.sent, 1);
  assert.deepStrictEqual(await balances(m), { pending: 300, approved: 2600 });
  assert.strictEqual(emails.length, 2);
  assert.match(emails[1].subject, /Commissions Approved/);
  assert.notStrictEqual(emails[0].key, emails[1].key);

  nextDay();
  assert.strictEqual(ok(await run()).approved, 0);
  assert.strictEqual(emails.length, 2);
});

test('holds commissions for failed integrity checks and inactive affiliates', async () => {
  const lapsed = await member();
  const missing = await member();
  const heartbeat = await member();
  const unsigned = await member();
  const noStanding = await member();
  const inactive = [];
  await pool.query('UPDATE users SET paid_until=$2 WHERE id=$1', [lapsed.user, ago(1)]);
  await pool.query('UPDATE users SET paid_until=NULL WHERE id=$1', [missing.user]);
  await pool.query("DELETE FROM affiliate_heartbeats WHERE user_id=$1 AND month_year='2026-12'", [heartbeat.user]);
  await pool.query("UPDATE affiliate_heartbeats SET signature_confirmed=false WHERE user_id=$1 AND month_year='2026-12'", [unsigned.user]);
  await pool.query('UPDATE affiliates SET good_standing_achieved_at=NULL WHERE id=$1', [noStanding.affiliate]);
  for (const state of ['paused', 'at_risk', 'revoked', 'inactive']) {
    const m = await member();
    await pool.query('UPDATE affiliates SET status=$2 WHERE id=$1', [m.affiliate, state]);
    inactive.push(m);
  }
  const admin = await member();
  await pool.query('UPDATE users SET is_admin=true WHERE id=$1', [admin.user]);
  const all = [lapsed, missing, heartbeat, unsigned, noStanding, admin, ...inactive];
  const ids = [];
  for (const m of all) ids.push(await commission(m));

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 0);
  assert.strictEqual(r.held, all.length);
  for (const id of ids) assert.strictEqual(await status(id), 'pending');
  for (const m of all) assert.deepStrictEqual(await balances(m), { pending: 1000, approved: 100 });
  assert.strictEqual(emails.length, 0);
});

test('excludes compliance holds, escrow, and frozen commissions', async () => {
  const held = await member();
  const heldId = await commission(held, 900);
  await pool.query('UPDATE affiliates SET commissions_on_compliance_hold=true WHERE id=$1', [held.affiliate]);

  const m = await member();
  const escrow = await commission(m, 1100);
  const escrowStarted = await commission(m, 1200);
  const frozen = await commission(m, 1300);
  const vestingEscrow = await commission(m, 1400);
  const free = await commission(m, 1500);
  await pool.query('UPDATE commissions SET escrow_amount_cents=amount_cents WHERE id=$1', [escrow]);
  await pool.query('UPDATE commissions SET escrow_started_at=$2 WHERE id=$1', [escrowStarted, ago(2)]);
  await pool.query('UPDATE commissions SET frozen_until_pro=true WHERE id=$1', [frozen]);
  await pool.query("UPDATE vesting_entries SET status='escrow' WHERE commission_id=$1", [vestingEscrow]);

  const preview = ok(await run());
  assert.strictEqual(preview.approved, 1);
  assert.strictEqual(preview.held, 5);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 1);
  assert.strictEqual(r.held, 5);
  assert.strictEqual(await status(free), 'approved');
  for (const id of [heldId, escrow, escrowStarted, frozen, vestingEscrow]) {
    assert.strictEqual(await status(id), 'pending');
  }
  assert.deepStrictEqual(await balances(m), { pending: 5000, approved: 1600 });
  assert.deepStrictEqual(await balances(held), { pending: 900, approved: 100 });
  assert.strictEqual(emails.length, 1);

  await pool.query('UPDATE commissions SET escrow_amount_cents=0, escrow_started_at=NULL WHERE id=$1', [escrow]);
  nextDay();
  assert.strictEqual(ok(await run()).approved, 1);
  assert.deepStrictEqual(await balances(m), { pending: 3900, approved: 2700 });
});

async function waitForLock() {
  for (let i = 0; i < 200; i++) {
    const r = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()"
    );
    if (r.rows.length) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Expected a waiting database lock');
}

test('rechecks commission status after waiting for a concurrent change', async () => {
  const m = await member();
  const changed = await commission(m, 1000);
  const kept = await commission(m, 400);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE commissions SET status='forfeited' WHERE id=$1", [changed]);
    enableLive();
    const pending = run();
    await waitForLock();
    await client.query('COMMIT');
    const r = ok(await pending);
    assert.strictEqual(r.approved, 1);
    assert.strictEqual(r.approvedCents, 400);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  assert.strictEqual(await status(changed), 'forfeited');
  assert.strictEqual(await status(kept), 'approved');
  assert.deepStrictEqual(await balances(m), { pending: 1000, approved: 500 });
  assert.strictEqual(emails.length, 1);
});

test('rechecks a compliance hold committed while approval waits', async () => {
  const m = await member();
  const id = await commission(m);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE affiliates SET commissions_on_compliance_hold=true WHERE id=$1', [m.affiliate]);
    enableLive();
    const pending = run();
    await waitForLock();
    await client.query('COMMIT');
    assert.strictEqual(ok(await pending).approved, 0);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  assert.strictEqual(await status(id), 'pending');
  assert.strictEqual(emails.length, 0);
});

test('concurrent scheduled and manual approvals credit each commission once', async () => {
  const m = await member();
  await commission(m, 1000);
  await commission(m, 2000);
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const startedEmail = new Promise((resolve) => { entered = resolve; });
  emailHandler = async () => {
    const queued = await pool.query("SELECT status FROM mod_cron.email_outbox WHERE job='affiliate-commissions'");
    assert.strictEqual(queued.rows[0].status, 'sending');
    assert.deepStrictEqual(await balances(m), { pending: 0, approved: 3100 });
    entered();
    await gate;
  };
  enableLive();
  const first = run();
  await startedEmail;
  try {
    const overlap = await run();
    assert.strictEqual(overlap.httpStatus, 409);
    const monthly = await require('../modules/mod_cron/runtime').runLiveJob(pool,
      { job: 'monthly-reconciliation', period: 'test', leaseName: 'financial-jobs' },
      async () => { throw new Error('must not run'); });
    assert.strictEqual(monthly.httpStatus, 409);
    const manual = await require('../jobs/affiliate-jobs').approveCommissions(pool, { emailIntervalMs: 0 });
    assert.strictEqual(manual.approved, 0);
  } finally {
    release();
  }
  assert.strictEqual(ok(await first).approved, 2);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 3100 });
  assert.strictEqual(emails.length, 1);
});

test('concurrent direct approvals serialize on affiliate and commission rows', async () => {
  const m = await member();
  await commission(m, 1700);
  const { approveCommissions } = require('../jobs/affiliate-jobs');
  const results = await Promise.all([
    approveCommissions(pool, { emailIntervalMs: 0 }),
    approveCommissions(pool, { emailIntervalMs: 0 })
  ]);
  assert.strictEqual(results.reduce((sum, r) => sum + r.approved, 0), 1);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 1800 });
  assert.strictEqual(emails.length, 1);
});

test('failed email retries without repeating the commission credit', async () => {
  const m = await member();
  await commission(m, 2200);
  enableLive();
  emailHandler = async () => new Response(JSON.stringify({ message: 'rejected' }), { status: 422 });
  const failed = await run();
  assert.strictEqual(failed.httpStatus, 500);
  assert.strictEqual(failed.body.emailFailed, 1);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 2300 });
  const queued = (await pool.query('SELECT * FROM mod_cron.email_outbox')).rows[0];
  assert.strictEqual(queued.status, 'failed');

  emailHandler = null;
  const retry = ok(await run());
  assert.strictEqual(retry.approved, 0);
  assert.strictEqual(retry.sent, 1);
  assert.strictEqual(emails.length, 1);
  assert.strictEqual(emails[0].key, queued.item_key);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 2300 });
});

test('uncertain email delivery beyond the retry window requires review', async () => {
  const m = await member();
  await commission(m);
  enableLive();
  emailHandler = async () => new Response(JSON.stringify({ message: 'unavailable' }), { status: 503 });
  assert.strictEqual((await run()).httpStatus, 500);
  await pool.query("UPDATE mod_cron.email_outbox SET uncertain_since=clock_timestamp() - interval '24 hours'");
  emailHandler = null;
  nextDay();
  const r = await run();
  assert.strictEqual(r.httpStatus, 500);
  assert.strictEqual(r.body.needsReview, 1);
  assert.strictEqual(emails.length, 0);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 1100 });
});

test('outbox failure rolls back approval and returns an error', async () => {
  const bad = await member();
  const badId = await commission(bad, 1000);
  const good = await member();
  const goodId = await commission(good, 600);
  await pool.query(`
    CREATE FUNCTION mod_cron.reject_test_email() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.user_id = ${Number(bad.user)} THEN RAISE EXCEPTION 'test failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER reject_test_email BEFORE INSERT ON mod_cron.email_outbox
      FOR EACH ROW EXECUTE FUNCTION mod_cron.reject_test_email();
  `);
  enableLive();
  const r = await run();
  assert.strictEqual(r.httpStatus, 500);
  assert.strictEqual(r.body.failed, 1);
  assert.deepStrictEqual(r.body.failedAffiliateIds, [bad.affiliate]);
  assert.strictEqual(await status(badId), 'pending');
  assert.strictEqual(await status(goodId), 'approved');
  assert.deepStrictEqual(await balances(bad), { pending: 1000, approved: 100 });
  assert.strictEqual((await pool.query('SELECT status FROM vesting_entries WHERE commission_id=$1', [badId])).rows[0].status, 'pending');
  await assert.rejects(
    require('../jobs/affiliate-jobs').approveCommissions(pool, { emailIntervalMs: 0 }),
    (err) => err.code === 'affiliate_commission_approval_failed'
  );
  await pool.query('DROP TRIGGER reject_test_email ON mod_cron.email_outbox');
  assert.strictEqual(ok(await run()).approved, 1);
  assert.deepStrictEqual(await balances(bad), { pending: 0, approved: 1100 });
});

test('bounded batches resume remaining commissions', async () => {
  const m = await member();
  await commission(m, 100);
  await commission(m, 200);
  const other = await member();
  await commission(other, 300);
  enableLive();
  const first = await run({ limit: 1, commissionLimit: 1 });
  assert.strictEqual(first.httpStatus, 500);
  assert.strictEqual(first.body.status, 'partial');
  assert.strictEqual(first.body.approved, 1);
  const second = ok(await run());
  assert.strictEqual(second.approved, 2);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 400 });
  assert.deepStrictEqual(await balances(other), { pending: 0, approved: 400 });
});

test('missing commission schema fails without changing data', async () => {
  await pool.query('ALTER TABLE commissions RENAME TO commissions_unavailable');
  try {
    for (const liveMode of [false, true]) {
      if (liveMode) enableLive();
      const r = await request();
      assert.strictEqual(r.status, 503);
      assert.strictEqual(r.data.error, 'affiliate_commission_schema_missing');
    }
  } finally {
    await pool.query('ALTER TABLE commissions_unavailable RENAME TO commissions');
  }
});

test('scheduled approval does not run other affiliate actions', async () => {
  const m = await member();
  await commission(m);
  await pool.query('UPDATE users SET paid_until=NULL WHERE id=$1', [m.user]);
  const beforeAffiliate = (await pool.query('SELECT status, good_standing_achieved_at FROM affiliates WHERE id=$1', [m.affiliate])).rows[0];
  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.held, 1);
  assert.deepStrictEqual(
    (await pool.query('SELECT status, good_standing_achieved_at FROM affiliates WHERE id=$1', [m.affiliate])).rows[0],
    beforeAffiliate
  );
  assert.strictEqual(emails.length, 0);
});
