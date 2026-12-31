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

let tempDir, pgBin, started = false, pool, server, base, app, serverRuntime;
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
    CRON_SECRET: SECRET,
    STRIPE_SECRET_KEY: 'sk_test_local_affiliate',
    STRIPE_WEBHOOK_SECRET: 'whsec_local_affiliate',
    STRIPE_INDIVIDUAL_MONTHLY_LINK: 'https://buy.stripe.com/test_individual_monthly',
    STRIPE_INDIVIDUAL_ANNUAL_LINK: 'https://buy.stripe.com/test_individual_annual'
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

  // Reproduce the production schema checked on December 26, 2026.
  await pool.query(`
    DROP TABLE IF EXISTS vesting_entries, commissions;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS paid_until TIMESTAMPTZ;
    DROP TABLE IF EXISTS orphan_pool;
    ALTER TABLE affiliates
      DROP COLUMN IF EXISTS referral_code,
      DROP COLUMN IF EXISTS placement_method,
      DROP COLUMN IF EXISTS is_ghost_slot,
      DROP COLUMN IF EXISTS ghost_upgraded_at,
      DROP COLUMN IF EXISTS leg_position,
      DROP COLUMN IF EXISTS current_phase,
      DROP COLUMN IF EXISTS personal_recruit_count,
      DROP COLUMN IF EXISTS beta_invites_remaining,
      DROP COLUMN IF EXISTS good_standing_started_at,
      DROP COLUMN IF EXISTS good_standing_achieved_at,
      DROP COLUMN IF EXISTS pending_balance_cents,
      DROP COLUMN IF EXISTS approved_balance_cents,
      DROP COLUMN IF EXISTS first_release_sent_at,
      DROP COLUMN IF EXISTS first_release_amount_cents;
    INSERT INTO affiliates (is_master_node, status) VALUES (true, 'active');
  `);
  await require('../migrations/20261029210000_affiliate_commissions_escrow').up(pool);

  const beforeMigration = await pool.query(`
    SELECT to_regclass('commissions') AS commissions,
           to_regclass('vesting_entries') AS vesting_entries
  `);
  assert.deepStrictEqual(beforeMigration.rows[0], { commissions: null, vesting_entries: null });
  await assert.rejects(
    require('../jobs/affiliate-jobs').getCommissionApprovalSchema(pool),
    (err) => err.code === 'affiliate_commission_schema_missing'
  );

  const migration = require('../migrations/20261227073000_affiliate_commission_approval');
  const migrationClient = await pool.connect();
  try {
    await migration.up(migrationClient);
    await migration.up(migrationClient);
  } finally {
    migrationClient.release();
  }
  const master = await pool.query('SELECT is_master_node, user_id, pending_balance_cents, approved_balance_cents FROM affiliates');
  assert.deepStrictEqual(master.rows, [{
    is_master_node: true, user_id: null, pending_balance_cents: 0, approved_balance_cents: 0
  }]);

  const adminRoutes = require('../routes/admin');
  const bindAdminRuntime = adminRoutes.bindAdminRuntime;
  adminRoutes.bindAdminRuntime = function (runtime) {
    serverRuntime = runtime;
    return bindAdminRuntime.apply(this, arguments);
  };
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
    TRUNCATE user_strike_logs, user_hiatus_periods, user_governance_profiles CASCADE;
    DELETE FROM affiliate_heartbeats;
    DO $$ BEGIN
      IF to_regclass('orphan_pool') IS NOT NULL THEN
        DELETE FROM orphan_pool;
      END IF;
    END $$;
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

async function waive(m, cohort = 'PRIME100', strikes = 0, options = {}) {
  await pool.query(
    `UPDATE users SET cohort=$2, subscription_waived=true, paid_until=NULL, plan='free'
      WHERE id=$1`,
    [m.user, cohort]
  );
  const governanceCohort = cohort.toUpperCase() === 'FOUNDER' ? 'forger' : 'prime_100';
  if (options.governance !== false) {
    await pool.query(
      `INSERT INTO user_governance_profiles (user_id, cohort, has_subscription_waiver, strike_count)
       VALUES ($1, $2, true, $3)`,
      [m.user, governanceCohort, strikes]
    );
  }
  await pool.query(
    'UPDATE affiliates SET good_standing_achieved_at=NULL, good_standing_started_at=NULL WHERE id=$1',
    [m.affiliate]
  );
}

test('waived Founders and Prime 100 members with fewer than three strikes receive commissions', async () => {
  const members = [];
  for (const cohort of ['FOUNDER', 'PRIME100', 'prime100', 'PRIME_100']) {
    for (const strikes of [0, 1, 2]) {
      const m = await member({ heartbeats: false });
      await waive(m, cohort, strikes);
      m.commission = await commission(m, 1100, 40);
      m.young = await commission(m, 200, 5);
      members.push(m);
    }
  }
  const beforeState = await snapshot();
  const preview = ok(await run());
  assert.strictEqual(preview.wouldApprove, members.length);
  assert.strictEqual(preview.goodStandingAchieved, members.length);
  assert.deepStrictEqual(await snapshot(), beforeState);
  assert.strictEqual(emails.length, 0);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, members.length);
  assert.strictEqual(r.approvedCents, members.length * 1100);
  for (const m of members) {
    assert.strictEqual(await status(m.commission), 'approved');
    assert.strictEqual(await status(m.young), 'pending');
    assert.deepStrictEqual(await balances(m), { pending: 200, approved: 1200 });
    const a = (await pool.query('SELECT good_standing_achieved_at FROM affiliates WHERE id=$1', [m.affiliate])).rows[0];
    assert.ok(a.good_standing_achieved_at);
    const u = (await pool.query('SELECT paid_until, subscription_waived FROM users WHERE id=$1', [m.user])).rows[0];
    assert.deepStrictEqual(u, { paid_until: null, subscription_waived: true });
  }
  assert.strictEqual(emails.length, members.length);
  for (const email of emails) assert.match(email.subject, /Commissions Approved/);
});

test('waived members are not blocked by earlier reconciliation holds or payment requirements', async () => {
  const members = [];
  for (const affiliateStatus of ['active', 'at_risk', 'paused']) {
    const m = await member({ heartbeats: false });
    await waive(m, 'FOUNDER', 2);
    await pool.query(
      `UPDATE affiliates
          SET status=$2, commissions_on_compliance_hold=true, heartbeat_status='pending'
        WHERE id=$1`,
      [m.affiliate, affiliateStatus]
    );
    m.escrow = await commission(m, 1000);
    m.frozen = await commission(m, 300);
    m.forfeited = await commission(m, 400, 40, 'forfeited');
    await pool.query(
      'UPDATE commissions SET escrow_amount_cents=amount_cents, escrow_started_at=$2 WHERE id=$1',
      [m.escrow, ago(3)]
    );
    await pool.query("UPDATE vesting_entries SET status='escrow' WHERE commission_id=$1", [m.escrow]);
    await pool.query('UPDATE commissions SET frozen_until_pro=true WHERE id=$1', [m.frozen]);
    await pool.query('UPDATE affiliates SET pending_balance_cents=pending_balance_cents-300 WHERE id=$1', [m.affiliate]);
    members.push(m);
  }
  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 6);
  for (const m of members) {
    assert.strictEqual(await status(m.escrow), 'approved');
    assert.strictEqual(await status(m.frozen), 'approved');
    assert.strictEqual(await status(m.forfeited), 'forfeited');
    assert.deepStrictEqual(await balances(m), { pending: 0, approved: 1400 });
  }
});

test('three lifetime strikes end waived commission eligibility', async () => {
  const counted = await member({ heartbeats: false });
  await waive(counted, 'FOUNDER', 3);

  const logged = await member({ heartbeats: false });
  await waive(logged, 'PRIME100', 0);
  for (const month of ['2027-01', '2027-02', '2027-03']) {
    await pool.query(
      `INSERT INTO user_strike_logs (user_id, collection_month, strike_number, reason)
       VALUES ($1, $2, 1, 'missed')`,
      [logged.user, month]
    );
  }

  const revoked = await member({ heartbeats: false });
  await waive(revoked, 'PRIME100', 1);
  await pool.query(
    `UPDATE user_governance_profiles
        SET waiver_revoked_permanently=true, has_subscription_waiver=false
      WHERE user_id=$1`,
    [revoked.user]
  );

  const standard = await member({ heartbeats: false });
  await pool.query("UPDATE users SET cohort='STANDARD', subscription_waived=true, paid_until=NULL WHERE id=$1", [standard.user]);

  const unwaived = await member({ heartbeats: false });
  await pool.query("UPDATE users SET cohort='PRIME100', subscription_waived=false, paid_until=NULL WHERE id=$1", [unwaived.user]);

  const revokedAffiliate = await member({ heartbeats: false });
  await waive(revokedAffiliate, 'FOUNDER', 0);
  await pool.query("UPDATE affiliates SET status='revoked' WHERE id=$1", [revokedAffiliate.affiliate]);

  const all = [counted, logged, revoked, standard, unwaived, revokedAffiliate];
  for (const m of all) m.commission = await commission(m);
  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 0);
  for (const m of all) {
    assert.strictEqual(await status(m.commission), 'pending');
    assert.deepStrictEqual(await balances(m), { pending: 1000, approved: 100 });
  }
  assert.strictEqual(emails.length, 0);
});

test('waiver recorded in only one of the two user records is recognized', async () => {
  const userOnly = await member({ heartbeats: false });
  await waive(userOnly, 'FOUNDER', 0, { governance: false });
  await commission(userOnly, 500);

  const governanceOnly = await member({ heartbeats: false });
  await waive(governanceOnly, 'PRIME100', 1);
  await pool.query("UPDATE users SET subscription_waived=false, cohort='STANDARD' WHERE id=$1", [governanceOnly.user]);
  await commission(governanceOnly, 700);

  enableLive();
  assert.strictEqual(ok(await run()).approved, 2);
  assert.deepStrictEqual(await balances(userOnly), { pending: 0, approved: 600 });
  assert.deepStrictEqual(await balances(governanceOnly), { pending: 0, approved: 800 });
});

test('a third strike committed during approval prevents waived approval', async () => {
  const m = await member({ heartbeats: false });
  await waive(m, 'PRIME100', 2);
  const id = await commission(m);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE user_governance_profiles
          SET strike_count=3, has_subscription_waiver=false, waiver_revoked_permanently=true
        WHERE user_id=$1`,
      [m.user]
    );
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
});

test('scheduled good-standing tracking starts and advances without forfeiting commissions', async () => {
  const paid = await member();
  const paidNoCommission = await member();
  const waived = await member({ heartbeats: false });
  await waive(waived, 'PRIME100', 1);
  const unpaid = await member();
  await pool.query('UPDATE users SET paid_until=NULL WHERE id=$1', [unpaid.user]);
  await pool.query(
    'UPDATE affiliates SET good_standing_started_at=NULL, good_standing_achieved_at=NULL WHERE id=ANY($1)',
    [[paid.affiliate, paidNoCommission.affiliate, unpaid.affiliate]]
  );
  const early = await commission(paid, 900, 1);

  const beforeState = await snapshot();
  const preview = ok(await run());
  assert.strictEqual(preview.goodStandingStarted, 3);
  assert.strictEqual(preview.goodStandingAchieved, 1);
  assert.deepStrictEqual(await snapshot(), beforeState);

  enableLive();
  const first = ok(await run());
  assert.strictEqual(first.goodStandingStarted, 3);
  assert.strictEqual(first.goodStandingAchieved, 1);

  const standing = async (m) => (await pool.query(
    'SELECT good_standing_started_at AS started, good_standing_achieved_at AS achieved FROM affiliates WHERE id=$1',
    [m.affiliate]
  )).rows[0];
  assert.ok((await standing(paid)).started);
  assert.strictEqual((await standing(paid)).achieved, null);
  assert.ok((await standing(waived)).achieved);
  assert.deepStrictEqual(await standing(unpaid), { started: null, achieved: null });

  fakeNow += 29 * DAY;
  assert.strictEqual(ok(await run()).goodStandingAchieved, 0);
  nextDay();
  const achieved = ok(await run());
  assert.strictEqual(achieved.goodStandingAchieved, 2);
  assert.ok((await standing(paid)).achieved);
  assert.ok((await standing(paidNoCommission)).achieved);
  assert.strictEqual(await status(early), 'pending');
  assert.deepStrictEqual(await balances(paid), { pending: 900, approved: 100 });

  fakeNow += 30 * DAY;
  await pool.query(
    `INSERT INTO affiliate_heartbeats (user_id, month_year, completed_at, signature_confirmed)
     VALUES ($1, '2027-02', $2, true), ($1, '2027-03', $2, true)`,
    [paid.user, new Date(fakeNow)]
  );
  const later = await commission(paid, 600, 30);
  const released = ok(await run());
  assert.strictEqual(await status(later), 'approved');
  assert.strictEqual(await status(early), 'pending');
  assert.strictEqual(released.approved, 1);
});

test('migrated commission tables accept newly recorded commissions and show them on the dashboard', async () => {
  const m = await member({ heartbeats: false });
  await waive(m, 'FOUNDER', 0);
  await pool.query(
    `INSERT INTO commissions
       (affiliate_id, referral_id, subscription_id, type, amount_cents, percentage, level,
        source_user_id, status, earned_at, family_split_type)
     VALUES ($1, NULL, $2, 'initial', 1500, 16, 1, $3, 'pending', $4, 'full')`,
    [m.affiliate, 'subscription-test', m.user, ago(30)]
  );
  await pool.query('UPDATE affiliates SET pending_balance_cents=1500 WHERE id=$1', [m.affiliate]);
  enableLive();
  assert.strictEqual(ok(await run()).approved, 1);

  const { buildAffiliateDashboardPayload } = require('../lib/affiliateWorkspace');
  const dashboard = await buildAffiliateDashboardPayload(pool, m.email, 'http://127.0.0.1');
  assert.strictEqual(dashboard.ok, true);
  assert.strictEqual(dashboard.payload.affiliate.approved_balance_cents, 1500);
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 1600 });
});

test('production schema: referral checkout and signed Stripe payments create commissions that are approved', async () => {
  const crypto = require('crypto');
  const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  const schema = (await pool.query(`
    SELECT to_regclass('subscriptions') AS subscriptions,
           to_regclass('referrals') AS referrals,
           to_regclass('stripe_subscriptions') AS stripe_subscriptions,
           EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('affiliates')
                    AND attname = 'referral_code' AND NOT attisdropped) AS affiliate_referral_code
  `)).rows[0];
  assert.deepStrictEqual(schema, {
    subscriptions: null, referrals: null, stripe_subscriptions: null, affiliate_referral_code: false
  });

  await pool.query(`INSERT INTO affiliates (is_master_node, status) VALUES (true, 'active')`);
  const partnersMigration = require('../migrations/20261030150000_partners_affiliate_referrals_milestones');
  await partnersMigration.up(pool);

  async function post(url, body) {
    const res = await fetch(base + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = text; }
    return { status: res.status, data };
  }

  async function webhook(type, object, options = {}) {
    const event = {
      id: options.id || `evt_${crypto.randomUUID()}`,
      object: 'event',
      type,
      data: { object }
    };
    const payload = JSON.stringify(event);
    const signature = options.invalid
      ? 't=1,v1=invalid'
      : stripe.webhooks.generateTestHeaderString({
        payload,
        secret: process.env.STRIPE_WEBHOOK_SECRET,
        timestamp: Math.floor(Date.now() / 1000)
      });
    const res = await fetch(base + '/api/stripe-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body: payload
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = text; }
    return { status: res.status, data, event };
  }

  async function customer(label) {
    const email = `${label}-${++seq}@example.test`;
    const id = (await pool.query(
      `INSERT INTO users (email, name, password_hash, plan) VALUES ($1, 'Customer', 'test', 'free') RETURNING id`,
      [email]
    )).rows[0].id;
    return { id, email };
  }

  async function waivedJoiner(cohort, strikes) {
    const c = await customer('waived');
    await pool.query('UPDATE users SET cohort=$2, subscription_waived=true WHERE id=$1', [c.id, cohort]);
    await pool.query(
      `INSERT INTO user_governance_profiles (user_id, cohort, has_subscription_waiver, strike_count)
       VALUES ($1, $2, true, $3)`,
      [c.id, cohort.toLowerCase() === 'founder' ? 'forger' : 'prime_100', strikes]
    );
    const joined = await post('/api/affiliate/join', { email: c.email, accept_terms: true });
    assert.strictEqual(joined.status, 200, JSON.stringify(joined.data));
    const row = (await pool.query(
      `SELECT a.id AS affiliate, u.referral_code FROM affiliates a JOIN users u ON u.id=a.user_id WHERE u.id=$1`,
      [c.id]
    )).rows[0];
    assert.ok(row && row.referral_code);
    return { ...c, user: c.id, affiliate: row.affiliate, code: row.referral_code };
  }

  async function checkout(c, code, extra = {}) {
    const res = await post('/api/subscriptions/create', {
      email: c.email, plan: 'individual_pro', plan_type: 'monthly', referral_code: code, ...extra
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.data));
    const url = new URL(res.data.payment_url);
    return { reference: url.searchParams.get('client_reference_id'), id: res.data.subscription_id };
  }

  function sessionFor(c, reference, extra = {}) {
    const n = ++seq;
    return {
      id: `cs_test_${n}`,
      object: 'checkout.session',
      mode: 'subscription',
      payment_status: 'paid',
      currency: 'usd',
      amount_total: 1499,
      client_reference_id: reference,
      customer: `cus_test_${n}`,
      subscription: `sub_stripe_test_${n}`,
      customer_details: { email: c.email },
      metadata: {},
      ...extra
    };
  }

  const affiliates = [];
  for (const cohort of ['FOUNDER', 'PRIME100']) {
    for (const strikes of [0, 2]) affiliates.push(await waivedJoiner(cohort, strikes));
  }
  await pool.query("UPDATE affiliates SET status='paused' WHERE id=$1", [affiliates[3].affiliate]);

  const partner = (await pool.query(
    `INSERT INTO partners (user_id, partner_code) VALUES ($1, 'PARTNER-FOUNDER') RETURNING id`,
    [affiliates[0].user]
  )).rows[0].id;

  const purchases = [];
  for (const a of affiliates) {
    const c = await customer('buyer');
    const co = await checkout(c, a.code);
    assert.match(co.reference, /^facts-/);
    const linked = (await pool.query('SELECT referred_by_user_id, referred_by_affiliate_id FROM users WHERE id=$1', [c.id])).rows[0];
    assert.deepStrictEqual(linked, { referred_by_user_id: a.user, referred_by_affiliate_id: a.affiliate });

    const pendingVerify = await post('/api/subscriptions/verify', { subscription_id: co.id });
    assert.strictEqual(pendingVerify.status, 200, JSON.stringify(pendingVerify.data));
    assert.strictEqual(pendingVerify.data.verified, false);

    const session = sessionFor(c, co.reference);
    assert.strictEqual((await webhook('checkout.session.completed', session, { invalid: true })).status, 400);
    assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM commissions WHERE source_user_id=$1', [c.id])).rows[0].n, 0);

    const paid = await webhook('checkout.session.completed', session);
    assert.strictEqual(paid.status, 200, JSON.stringify(paid.data));

    const rows = (await pool.query(
      'SELECT id, affiliate_id, amount_cents, status, type, subscription_id FROM commissions WHERE source_user_id=$1 AND affiliate_id=$2',
      [c.id, a.affiliate]
    )).rows;
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].amount_cents, 240);
    assert.strictEqual(rows[0].status, 'pending');
    assert.strictEqual(rows[0].subscription_id, session.id);

    // Duplicate delivery of the same event and a different event for the same payment.
    assert.strictEqual((await webhook('checkout.session.completed', session, { id: paid.event.id })).data.duplicate, true);
    assert.strictEqual((await webhook('checkout.session.completed', session)).status, 200);
    assert.strictEqual((await webhook('invoice.payment_succeeded', {
      id: `in_initial_${c.id}`, object: 'invoice', billing_reason: 'subscription_create',
      subscription: session.subscription, amount_paid: 1499
    })).status, 200);
    assert.strictEqual((await pool.query(
      'SELECT COUNT(*)::int AS n FROM commissions WHERE source_user_id=$1 AND affiliate_id=$2', [c.id, a.affiliate]
    )).rows[0].n, 1);

    const verified = await post('/api/subscriptions/verify', { subscription_id: co.id });
    assert.deepStrictEqual(verified.data, { verified: true, status: 'completed' });
    a.commission = rows[0].id;
    purchases.push({ a, c, session });
  }

  const partnerReferral = (await pool.query(
    'SELECT status FROM affiliate_referrals WHERE partner_id=$1 AND referred_user_id=$2',
    [partner, purchases[0].c.id]
  )).rows;
  assert.deepStrictEqual(partnerReferral, [{ status: 'converted' }]);

  // Existing attribution is preserved; self-referrals and launch codes do not create referrals.
  const first = purchases[0];
  await checkout(first.c, affiliates[1].code);
  assert.strictEqual((await pool.query('SELECT referred_by_user_id FROM users WHERE id=$1', [first.c.id])).rows[0].referred_by_user_id, first.a.user);
  const self = affiliates[1];
  await checkout(self, self.code);
  assert.strictEqual((await pool.query('SELECT referred_by_user_id FROM users WHERE id=$1', [self.user])).rows[0].referred_by_user_id, null);
  const launchBuyer = await customer('launch');
  await checkout(launchBuyer, 'FIN-REV-TEST');
  assert.strictEqual((await pool.query('SELECT referred_by_user_id FROM users WHERE id=$1', [launchBuyer.id])).rows[0].referred_by_user_id, null);

  // A customer without an account retains the referral until the paid webhook creates the account.
  const newcomer = { email: `newcomer-${++seq}@example.test` };
  await pool.query('UPDATE users SET referral_code=NULL, affiliate_code=$2 WHERE id=$1', [affiliates[2].user, 'ALTCODE22']);
  const newcomerCheckout = await checkout(newcomer, 'ALTCODE22');
  assert.strictEqual((await pool.query('SELECT 1 FROM users WHERE email=$1', [newcomer.email])).rowCount, 0);
  const newcomerPaid = await webhook('checkout.session.completed', sessionFor(newcomer, newcomerCheckout.reference));
  assert.strictEqual(newcomerPaid.status, 200, JSON.stringify(newcomerPaid.data));
  const newcomerRow = (await pool.query('SELECT id, referred_by_user_id FROM users WHERE email=$1', [newcomer.email])).rows[0];
  assert.strictEqual(newcomerRow.referred_by_user_id, affiliates[2].user);
  assert.strictEqual((await pool.query(
    'SELECT amount_cents FROM commissions WHERE source_user_id=$1 AND affiliate_id=$2',
    [newcomerRow.id, affiliates[2].affiliate]
  )).rows[0].amount_cents, 240);

  // Referral stored only through partners and affiliate_referrals.
  const partnerBuyer = await customer('partner-buyer');
  await pool.query(
    `INSERT INTO affiliate_referrals (partner_id, referred_user_id, status) VALUES ($1, $2, 'registered')`,
    [partner, partnerBuyer.id]
  );
  const partnerCheckout = await checkout(partnerBuyer, null, { plan_type: 'annual' });
  const partnerSession = sessionFor(partnerBuyer, partnerCheckout.reference, { amount_total: 14990 });
  assert.strictEqual((await webhook('checkout.session.completed', partnerSession)).status, 200);
  assert.strictEqual((await pool.query(
    'SELECT amount_cents FROM commissions WHERE source_user_id=$1 AND affiliate_id=$2',
    [partnerBuyer.id, affiliates[0].affiliate]
  )).rows[0].amount_cents, 2398);

  // Separate Plaid and Auto Mode payments do not activate plans or generate commissions.
  const addonBuyer = await customer('addon');
  await checkout(addonBuyer, affiliates[0].code);
  const countBefore = (await pool.query('SELECT COUNT(*)::int AS n FROM commissions')).rows[0].n;
  for (const metadata of [
    { kind: 'auto_mode_utility', commissionable: 'false' },
    { kind: 'plaid_addon' }
  ]) {
    const addon = sessionFor(addonBuyer, String(addonBuyer.id), {
      mode: 'payment', amount_total: metadata.kind === 'plaid_addon' ? 500 : 1000, metadata
    });
    assert.strictEqual((await webhook('checkout.session.completed', addon)).status, 200);
    assert.strictEqual((await webhook('invoice.payment_succeeded', {
      id: `in_addon_${++seq}`, object: 'invoice', billing_reason: 'subscription_cycle',
      subscription: first.session.subscription, amount_paid: addon.amount_total, metadata
    })).status, 200);
  }
  assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM commissions')).rows[0].n, countBefore);
  assert.strictEqual((await pool.query('SELECT paid_until FROM users WHERE id=$1', [addonBuyer.id])).rows[0].paid_until, null);

  // Unpaid and tampered checkouts do not create commissions.
  const unpaidCheckout = await checkout(addonBuyer, null);
  assert.strictEqual((await webhook('checkout.session.completed',
    sessionFor(addonBuyer, unpaidCheckout.reference, { payment_status: 'unpaid' }))).status, 200);
  const tampered = unpaidCheckout.reference.replace('-m-individual_pro-', '-a-individual_pro-');
  assert.strictEqual((await webhook('checkout.session.completed',
    sessionFor(addonBuyer, tampered, { amount_total: 14990 }))).status, 200);
  assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM commissions')).rows[0].n, countBefore);

  // A renewal creates one commission on the core subscription only.
  const renewal = {
    id: `in_renewal_${++seq}`, object: 'invoice', billing_reason: 'subscription_cycle',
    subscription: first.session.subscription, amount_paid: 2999, currency: 'usd',
    lines: { data: [
      { amount: 1499, description: 'Individual Pro', price: { recurring: { interval: 'month' } } },
      { amount: 1000, description: 'Auto Mode utility fee' },
      { amount: 500, description: 'Plaid add-on' }
    ] }
  };
  assert.strictEqual((await webhook('invoice.payment_succeeded', renewal)).status, 200);
  assert.strictEqual((await webhook('invoice.payment_succeeded', renewal)).status, 200);
  const renewalRows = (await pool.query(
    `SELECT amount_cents, type FROM commissions WHERE subscription_id=$1 AND affiliate_id=$2`,
    [renewal.id, first.a.affiliate]
  )).rows;
  assert.deepStrictEqual(renewalRows, [{ amount_cents: 240, type: 'renewal' }]);

  // Three lifetime strikes prevent new free commissions.
  const struck = [];
  for (const cohort of ['FOUNDER', 'PRIME100']) {
    const m = await member({ heartbeats: false });
    await waive(m, cohort, 3);
    await pool.query('UPDATE users SET referral_code=$2 WHERE id=$1', [m.user, `STRUCK${m.user}`]);
    const c = await customer('struck-buyer');
    await pool.query('UPDATE users SET referred_by_user_id=$2 WHERE id=$1', [c.id, m.user]);
    const co = await checkout(c, null);
    assert.strictEqual((await webhook('checkout.session.completed', sessionFor(c, co.reference))).status, 200);
    assert.strictEqual((await pool.query(
      'SELECT COUNT(*)::int AS n FROM commissions WHERE affiliate_id=$1', [m.affiliate]
    )).rows[0].n, 0);
    struck.push(m);
  }

  // A member who reaches three strikes during vesting is held at approval.
  const laterStruck = affiliates[1];
  await pool.query('UPDATE user_governance_profiles SET strike_count=3 WHERE user_id=$1', [laterStruck.user]);

  const beforeDryRun = await snapshot();
  assert.strictEqual((await request('GET', ENDPOINT, null)).status, 401);
  const dry = await request();
  assert.strictEqual(dry.status, 200, JSON.stringify(dry.data));
  assert.strictEqual(dry.data.mode, 'dry-run');
  assert.deepStrictEqual(await snapshot(), beforeDryRun);

  await pool.query('UPDATE commissions SET earned_at=$1', [ago(30)]);
  const vestedDry = await request();
  assert.strictEqual(vestedDry.data.mode, 'dry-run');
  assert.ok(vestedDry.data.wouldApprove >= 3, JSON.stringify(vestedDry.data));
  for (const a of affiliates) assert.strictEqual(await status(a.commission), 'pending');

  enableLive();
  const approved = await request();
  assert.strictEqual(approved.status, 200, JSON.stringify(approved.data));
  for (const a of affiliates) {
    assert.strictEqual(await status(a.commission), a === laterStruck ? 'pending' : 'approved');
    const u = (await pool.query('SELECT paid_until, subscription_waived FROM users WHERE id=$1', [a.user])).rows[0];
    assert.deepStrictEqual(u, { paid_until: null, subscription_waived: true });
  }

  const { buildAffiliateDashboardPayload } = require('../lib/affiliateWorkspace');
  const dashboard = await buildAffiliateDashboardPayload(pool, affiliates[0].email, 'http://127.0.0.1');
  assert.strictEqual(dashboard.ok, true);
  assert.ok(dashboard.payload.affiliate.approved_balance_cents > 0, JSON.stringify(dashboard.payload));
  assert.ok(dashboard.payload.approved_commissions.some((c) => c.id === affiliates[0].commission));

  // Cancellation updates the user without requiring the legacy subscriptions table.
  const cancelled = await webhook('customer.subscription.deleted', {
    id: first.session.subscription, object: 'subscription', metadata: {}
  });
  assert.strictEqual(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.strictEqual((await pool.query('SELECT subscription_status FROM users WHERE id=$1', [first.c.id])).rows[0].subscription_status, 'cancelled');

  assert.deepStrictEqual((await pool.query(
    `SELECT to_regclass('subscriptions') AS subscriptions, to_regclass('referrals') AS referrals`
  )).rows[0], { subscriptions: null, referrals: null });
  await pool.query('DELETE FROM affiliate_referrals; DELETE FROM partners;');
});

test('production schema: paid referred affiliates activate and earn standard commissions from their referrals', async () => {
  const crypto = require('crypto');
  const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  const migration = require('../migrations/20261227143000_affiliate_registration_placement');
  const placement = require('../modules/mod_affiliate/react-registration');
  const affiliateModule = require('../modules/mod_affiliate');
  assert.strictEqual((await pool.query("SELECT to_regclass('subscriptions') AS t")).rows[0].t, null);

  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS referrer_id INT REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS referred_by_code VARCHAR(64);
    INSERT INTO affiliates (is_master_node, status) VALUES (true, 'active');
  `);

  async function applyMigration() {
    const client = await pool.connect();
    try { await migration.up(client); } finally { client.release(); }
    require('../lib/affiliateWorkspace').clearAffiliateWorkspaceCache();
  }

  async function post(url, body) {
    const res = await fetch(base + url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: res.status, data: await res.json() };
  }

  async function webhook(object, options = {}) {
    const payload = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`, object: 'event',
      type: 'checkout.session.completed', data: { object }
    });
    const signature = options.invalid ? 't=1,v1=invalid' : stripe.webhooks.generateTestHeaderString({
      payload, secret: process.env.STRIPE_WEBHOOK_SECRET, timestamp: Math.floor(Date.now() / 1000)
    });
    const res = await fetch(base + '/api/stripe-webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body: payload
    });
    return { status: res.status, data: await res.json() };
  }

  async function person(label) {
    const n = ++seq;
    const email = `${label.toLowerCase().replace(/\s+/g, '-')}-${n}@example.test`;
    const code = `GHOST${n}`;
    const id = (await pool.query(
      `INSERT INTO users (email, name, password_hash, plan, referral_code, monthly_invites_remaining)
       VALUES ($1, $2, 'test', 'free', $3, 5) RETURNING id`,
      [email, label, code]
    )).rows[0].id;
    return { id, email, code };
  }

  async function referred(label, referrer) {
    const p = await person(label);
    await pool.query('UPDATE users SET invite_metadata=$2 WHERE id=$1', [
      p.id, JSON.stringify({ reactAffiliatePlacement: { status: 'pending', refCode: referrer.code, adminBetaSeat: false } })
    ]);
    const result = await placement.completeReactPlacement(pool, p.id, affiliateModule.handleNewRegistration);
    assert.strictEqual(result.status, 'completed', JSON.stringify(result));
    p.affiliate = (await affiliateOf(p)).id;
    return p;
  }

  async function affiliateOf(p) {
    return (await pool.query('SELECT * FROM affiliates WHERE user_id=$1', [p.id])).rows[0];
  }

  async function sessionFor(p, referrer, extra = {}) {
    const checkout = await post('/api/subscriptions/create', {
      email: p.email, plan: 'individual_pro', plan_type: 'monthly', referral_code: referrer.code
    });
    assert.strictEqual(checkout.status, 200, JSON.stringify(checkout.data));
    const n = ++seq;
    return {
      id: `cs_ghost_${n}`, object: 'checkout.session', mode: 'subscription',
      payment_status: 'paid', currency: 'usd', amount_total: 1499,
      client_reference_id: new URL(checkout.data.payment_url).searchParams.get('client_reference_id'),
      customer: `cus_ghost_${n}`, subscription: `sub_ghost_${n}`,
      customer_details: { email: p.email }, metadata: {}, ...extra
    };
  }

  async function pay(p, referrer) {
    const session = await sessionFor(p, referrer);
    const result = await webhook(session);
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    return session;
  }

  async function earned(p, buyer) {
    return (await pool.query(
      'SELECT id, amount_cents, status, type FROM commissions WHERE affiliate_id=$1 AND source_user_id=$2 ORDER BY id',
      [p.affiliate, buyer.id]
    )).rows;
  }

  const root = await member();
  root.code = `ROOT${root.user}`;
  await pool.query('UPDATE users SET referral_code=$2 WHERE id=$1', [root.user, root.code]);

  // Reproduce the previous PR migration, which lacked ghost_upgraded_at.
  await applyMigration();
  await pool.query('ALTER TABLE affiliates DROP COLUMN ghost_upgraded_at');
  await pool.query('UPDATE affiliates SET affiliate_level=1 WHERE id=$1', [root.affiliate]);

  const early = await referred('Early Payer', root);
  assert.strictEqual((await affiliateOf(early)).is_ghost_slot, true);
  await pay(early, root);
  assert.strictEqual((await affiliateOf(early)).is_ghost_slot, true);
  assert.strictEqual((await earned(root, early)).length, 1);

  await applyMigration();
  assert.strictEqual((await affiliateOf(early)).ghost_upgraded_at, null);

  const payer = await referred('Paying Member', root);
  const initial = await affiliateOf(payer);
  assert.strictEqual(initial.is_ghost_slot, true);
  assert.strictEqual(initial.ghost_upgraded_at, null);

  // Before paying, a standard referred member earns no commission.
  const beforePayment = await referred('Before Payment', payer);
  await pay(beforePayment, payer);
  assert.deepStrictEqual(await earned(payer, beforePayment), []);

  const unpaid = await sessionFor(payer, root, { payment_status: 'unpaid' });
  assert.strictEqual((await webhook(unpaid)).status, 200);
  const pending = await sessionFor(payer, root);
  assert.strictEqual((await webhook(pending, { invalid: true })).status, 400);
  for (const kind of ['plaid_addon', 'auto_mode_utility']) {
    const addon = {
      ...pending, id: `cs_addon_${++seq}`, mode: 'payment', client_reference_id: String(payer.id),
      amount_total: 1000, metadata: { kind }
    };
    assert.strictEqual((await webhook(addon)).status, 200);
  }
  assert.strictEqual((await affiliateOf(payer)).is_ghost_slot, true);
  assert.strictEqual((await affiliateOf(payer)).ghost_upgraded_at, null);

  const paid = await webhook(pending);
  assert.strictEqual(paid.status, 200, JSON.stringify(paid.data));
  const activated = await affiliateOf(payer);
  assert.strictEqual(activated.is_ghost_slot, false);
  assert.strictEqual(activated.status, 'active');
  assert.ok(activated.ghost_upgraded_at);
  assert.ok(activated.good_standing_started_at);
  assert.strictEqual((await earned(root, payer)).length, 1);
  assert.strictEqual((await earned(root, payer))[0].amount_cents, 240);

  // Duplicate payments and rerunning the migration preserve the activation time.
  assert.strictEqual((await webhook(pending)).status, 200);
  await applyMigration();
  assert.deepStrictEqual((await affiliateOf(payer)).ghost_upgraded_at, activated.ghost_upgraded_at);
  assert.strictEqual((await earned(root, payer)).length, 1);

  const afterPayment = await referred('After Payment', payer);
  await pay(afterPayment, payer);
  const commissions = await earned(payer, afterPayment);
  assert.strictEqual(commissions.length, 1, JSON.stringify(commissions));
  assert.strictEqual(commissions[0].amount_cents, 240);
  assert.strictEqual(commissions[0].type, 'initial');
  assert.strictEqual(commissions[0].status, 'pending');
  assert.strictEqual((await affiliateOf(afterPayment)).is_ghost_slot, false);
  assert.ok((await affiliateOf(afterPayment)).ghost_upgraded_at);
  assert.strictEqual((await affiliateOf(payer)).pending_balance_cents, 240);

  const companyId = (await pool.query('SELECT id FROM affiliates WHERE is_master_node = true')).rows[0].id;

  // Every cohort earns from its own referrals, including referrals previously
  // placed under the company by the old split.
  for (const cohort of ['FOUNDER', 'PRIME100', 'STANDARD']) {
    const owner = await member();
    owner.id = owner.user;
    owner.code = `OWNER${owner.user}`;
    await pool.query('UPDATE users SET referral_code=$2, cohort=$3 WHERE id=$1', [owner.user, owner.code, cohort]);
    if (cohort !== 'STANDARD') await waive(owner, cohort, 0);

    const first = await referred(`${cohort} First`, owner);
    assert.strictEqual((await affiliateOf(first)).parent_affiliate_id, owner.affiliate);
    await pay(first, owner);
    assert.strictEqual((await earned(owner, first))[0]?.amount_cents, 240, cohort);

    const previous = await referred(`${cohort} Previous`, owner);
    await pool.query('UPDATE users SET referred_by_affiliate_id=$2 WHERE id=$1', [previous.id, companyId]);
    await pool.query('UPDATE affiliates SET parent_affiliate_id=$2 WHERE user_id=$1', [previous.id, companyId]);
    await pay(previous, owner);
    assert.strictEqual((await earned(owner, previous))[0]?.amount_cents, 240, cohort);
  }

  // Organic signups and company personal invites pay the company.
  for (const companyInvite of [false, true]) {
    const buyer = await person(companyInvite ? 'Company Invite' : 'Organic');
    if (companyInvite) {
      await pool.query(`UPDATE users SET invite_metadata='{"pool":"founder"}' WHERE id=$1`, [buyer.id]);
    }
    const placed = await affiliateModule.handleNewRegistration({ newUserId: buyer.id });
    assert.strictEqual(placed.destination, 'company');
    await pay(buyer, { code: null });
    const rows = (await pool.query(
      'SELECT affiliate_id, amount_cents FROM commissions WHERE source_user_id=$1', [buyer.id]
    )).rows;
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.affiliate_id === companyId), JSON.stringify(rows));
  }

  // After 50 organic users, pooled users generate commissions for the receiving affiliate.
  await pool.query(
    `UPDATE orphan_assignment_events SET next_index=50
      WHERE affiliate_id=$1 AND destination='company' AND next_index IS NOT NULL`,
    [companyId]
  );
  const pooled = await person('Pooled Organic');
  const pooledPlacement = await affiliateModule.handleNewRegistration({ newUserId: pooled.id });
  assert.strictEqual(pooledPlacement.nextIndex, 51);
  assert.strictEqual(pooledPlacement.destination, 'orphan_pool');
  assert.notStrictEqual(pooledPlacement.assignedToId, companyId);
  const unrelated = await member();
  await pool.query('UPDATE users SET referral_code=$2 WHERE id=$1', [unrelated.user, `OTHER${unrelated.user}`]);
  await pay(pooled, { code: `OTHER${unrelated.user}` });
  const pooledCommissions = (await pool.query(
    'SELECT affiliate_id, amount_cents FROM commissions WHERE source_user_id=$1', [pooled.id]
  )).rows;
  assert.ok(pooledCommissions.some((r) =>
    r.affiliate_id === pooledPlacement.assignedToId && r.amount_cents === 240
  ), JSON.stringify(pooledCommissions));
  assert.ok(!pooledCommissions.some((r) => r.affiliate_id === unrelated.affiliate));

  const nextOrganic = await person('Next Organic');
  const nextPlacement = await affiliateModule.handleNewRegistration({ newUserId: nextOrganic.id });
  assert.strictEqual(nextPlacement.nextIndex, 52);
  assert.strictEqual(nextPlacement.destination, 'company');
  await pay(nextOrganic, { code: `OTHER${unrelated.user}` });
  const companyCommissions = (await pool.query(
    'SELECT affiliate_id FROM commissions WHERE source_user_id=$1', [nextOrganic.id]
  )).rows;
  assert.ok(companyCommissions.length > 0);
  assert.ok(companyCommissions.every((r) => r.affiliate_id === companyId));

  const tree = await request('GET', `/api/affiliate/tier-tree?email=${encodeURIComponent(root.email)}`, null);
  assert.strictEqual(tree.status, 200, JSON.stringify(tree.data));
  const node = tree.data.tree.find((n) => n.id === payer.id);
  assert.ok(node, JSON.stringify(tree.data));
  assert.strictEqual(node.slot_status, 'gold');
  assert.ok(node.ghost_upgraded_at);

  await pool.query(
    `UPDATE affiliates SET good_standing_started_at=$2, good_standing_achieved_at=$3, heartbeat_status='active'
      WHERE id=$1`,
    [payer.affiliate, ago(60), ago(30)]
  );
  await pool.query('UPDATE users SET paid_until=$2 WHERE id=$1', [payer.id, new Date(fakeNow + 30 * DAY)]);
  for (const month of ['2026-11', '2026-12', '2027-01']) {
    await pool.query(
      `INSERT INTO affiliate_heartbeats (user_id, month_year, completed_at, signature_confirmed)
       VALUES ($1, $2, $3, true)`,
      [payer.id, month, ago(5)]
    );
  }
  await pool.query('UPDATE commissions SET earned_at=$1 WHERE id=$2', [ago(30), commissions[0].id]);
  const dry = await request();
  assert.strictEqual(dry.status, 200, JSON.stringify(dry.data));
  assert.strictEqual(dry.data.mode, 'dry-run');
  assert.strictEqual(await status(commissions[0].id), 'pending');
  enableLive();
  ok(await run());
  assert.strictEqual(await status(commissions[0].id), 'approved');
});

test('waived members retain free access, join the affiliate program, and generate commissions', async () => {
  assert.ok(serverRuntime && typeof serverRuntime.processCommission === 'function');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, email TEXT, amount_cents INTEGER
    );
    CREATE TABLE IF NOT EXISTS referrals (
      id SERIAL PRIMARY KEY, affiliate_id INTEGER, referred_email TEXT,
      subscription_id TEXT, referral_code TEXT, status TEXT,
      converted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS referred_by_user_id INTEGER,
      ADD COLUMN IF NOT EXISTS referred_by_affiliate_id INTEGER;
    ALTER TABLE affiliates
      ADD COLUMN IF NOT EXISTS is_ghost_slot BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS enrollment_type TEXT,
      ADD COLUMN IF NOT EXISTS enroller_id INTEGER,
      ADD COLUMN IF NOT EXISTS enrolled_at TIMESTAMPTZ;
  `);

  const variants = [
    { cohort: 'FOUNDER', status: 'active', ghost: false },
    { cohort: 'PRIME100', status: 'active', ghost: true },
    { cohort: 'PRIME100', status: 'paused', ghost: false },
    { cohort: 'FOUNDER', status: 'at_risk', ghost: false }
  ];
  const members = [];
  for (const [i, variant] of variants.entries()) {
    const m = await member({ heartbeats: false });
    await waive(m, variant.cohort, 2);
    await pool.query(
      `UPDATE affiliates SET status=$2, is_ghost_slot=$3, heartbeat_status='forfeited' WHERE id=$1`,
      [m.affiliate, variant.status, variant.ghost]
    );
    assert.strictEqual(await serverRuntime.hasProAccess(m.user), true);
    const customerEmail = `customer-${m.user}@example.test`;
    await pool.query(
      `INSERT INTO users (email, name, password_hash, referred_by_user_id)
       VALUES ($1, 'Customer', 'test', $2)`,
      [customerEmail, m.user]
    );
    await pool.query(
      'INSERT INTO subscriptions (id, email, amount_cents) VALUES ($1, $2, 10000)',
      [`waived-subscription-${m.user}-${i}`, customerEmail]
    );
    await serverRuntime.processCommission(`waived-subscription-${m.user}-${i}`, false);
    const rows = (await pool.query(
      'SELECT id, amount_cents, status FROM commissions WHERE affiliate_id=$1', [m.affiliate]
    )).rows;
    assert.strictEqual(rows.length, 1, JSON.stringify(variant));
    assert.strictEqual(rows[0].amount_cents, 1600);
    m.commission = rows[0].id;
    members.push(m);
  }

  await pool.query('UPDATE commissions SET earned_at=$1', [ago(30)]);
  enableLive();
  assert.strictEqual(ok(await run()).approved, members.length);
  for (const m of members) {
    assert.strictEqual(await status(m.commission), 'approved');
    assert.deepStrictEqual(await balances(m), { pending: 0, approved: 1700 });
  }

  const struck = members[0];
  await pool.query('UPDATE user_governance_profiles SET strike_count=3 WHERE user_id=$1', [struck.user]);
  assert.strictEqual(await serverRuntime.hasProAccess(struck.user), false);

  const joiners = [];
  for (const [cohort, strikes] of [['FOUNDER', 2], ['PRIME100', 0], ['PRIME100', 3], ['STANDARD', 0]]) {
    const email = `joiner-${++seq}@example.test`;
    const user = (await pool.query(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, 'Joiner', 'test') RETURNING id`,
      [email]
    )).rows[0].id;
    if (cohort === 'STANDARD') {
      await pool.query('UPDATE users SET paid_until=NULL WHERE id=$1', [user]);
    } else {
      await waive({ user, affiliate: null }, cohort, strikes);
    }
    const res = await fetch(`${base}/api/affiliate/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, accept_terms: true })
    });
    joiners.push({ cohort, strikes, status: res.status, body: await res.json(), user });
  }
  for (const j of joiners) {
    if (j.cohort !== 'STANDARD' && j.strikes < 3) {
      assert.strictEqual(j.status, 200, JSON.stringify(j));
      const a = await pool.query('SELECT status FROM affiliates WHERE user_id=$1', [j.user]);
      assert.deepStrictEqual(a.rows, [{ status: 'active' }]);
    } else {
      assert.strictEqual(j.status, 403, JSON.stringify(j));
    }
  }
});

async function companyMaster(options = {}) {
  const userId = options.userId === undefined ? null : options.userId;
  return (await pool.query(
    `INSERT INTO affiliates
       (user_id, email, status, is_master_node, heartbeat_status, good_standing_achieved_at,
        pending_balance_cents, approved_balance_cents)
     VALUES ($1, $2, 'active', true, NULL, NULL, 0, 0) RETURNING id`,
    [userId, options.email || null]
  )).rows[0].id;
}

async function companyCommission(masterId, amount = 225, days = 30, level = 0) {
  const id = (await pool.query(
    `INSERT INTO commissions (affiliate_id, amount_cents, status, earned_at, level, percentage)
     VALUES ($1, $2, 'pending', $3, $4, $5) RETURNING id`,
    [masterId, amount, ago(days), level, level === 0 ? 15 : 16]
  )).rows[0].id;
  await pool.query('INSERT INTO vesting_entries (commission_id) VALUES ($1)', [id]);
  await pool.query(
    'UPDATE affiliates SET pending_balance_cents = pending_balance_cents + $2 WHERE id = $1',
    [masterId, amount]
  );
  return id;
}

test('company master node with null user_id approves pending company commissions', async () => {
  const masterId = await companyMaster();
  const companyId = await companyCommission(masterId, 225, 30, 0);
  const youngId = await companyCommission(masterId, 100, 10, 0);
  const memberTierOnMaster = await companyCommission(masterId, 50, 30, 1);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 1);
  assert.strictEqual(r.approvedCents, 225);
  assert.strictEqual(r.notVested, 1);
  assert.strictEqual(await status(companyId), 'approved');
  assert.strictEqual(await status(youngId), 'pending');
  assert.strictEqual(await status(memberTierOnMaster), 'pending');
  assert.deepStrictEqual(
    (await pool.query(
      'SELECT pending_balance_cents AS pending, approved_balance_cents AS approved, user_id FROM affiliates WHERE id=$1',
      [masterId]
    )).rows[0],
    { pending: 150, approved: 225, user_id: null }
  );
  assert.strictEqual(emails.length, 0);
});

test('company master node with a linked user is not held as affiliate_ineligible', async () => {
  const m = await member({ heartbeats: false });
  await pool.query('UPDATE users SET paid_until=NULL WHERE id=$1', [m.user]);
  await pool.query(
    `UPDATE affiliates
        SET is_master_node=true, good_standing_achieved_at=NULL, heartbeat_status=NULL
      WHERE id=$1`,
    [m.affiliate]
  );
  const companyId = await companyCommission(m.affiliate, 465, 40, 0);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 1);
  assert.strictEqual(r.held, 0);
  assert.strictEqual(await status(companyId), 'approved');
  assert.deepStrictEqual(await balances(m), { pending: 0, approved: 565 });
  assert.strictEqual(emails.length, 0);
});

test('ordinary affiliates still hit member payout gates while company rows approve', async () => {
  const masterId = await companyMaster();
  const companyId = await companyCommission(masterId, 225, 30, 0);

  const unpaid = await member();
  await pool.query('UPDATE users SET paid_until=NULL WHERE id=$1', [unpaid.user]);
  const unpaidId = await commission(unpaid, 240);

  const noHeartbeat = await member({ heartbeats: false });
  const heartbeatId = await commission(noHeartbeat, 240);

  const noStanding = await member();
  await pool.query('UPDATE affiliates SET good_standing_achieved_at=NULL WHERE id=$1', [noStanding.affiliate]);
  const standingId = await commission(noStanding, 240);

  const revoked = await member();
  await pool.query("UPDATE affiliates SET status='revoked' WHERE id=$1", [revoked.affiliate]);
  const revokedId = await commission(revoked, 240);

  const deleted = await member();
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ');
  await pool.query('UPDATE users SET deleted_at=NOW() WHERE id=$1', [deleted.user]);
  const deletedId = await commission(deleted, 240);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 1);
  assert.strictEqual(await status(companyId), 'approved');
  for (const id of [unpaidId, heartbeatId, standingId, revokedId, deletedId]) {
    assert.strictEqual(await status(id), 'pending');
  }
  assert.deepStrictEqual(await balances({ affiliate: masterId }), { pending: 0, approved: 225 });
  for (const m of [unpaid, noHeartbeat, noStanding, revoked, deleted]) {
    assert.deepStrictEqual(await balances(m), { pending: 240, approved: 100 });
  }
});

test('waterfall allocation amounts stay unchanged and company residual can be approved', async () => {
  const { processCommission } = require('../lib/commissionWaterfall');
  const allocations = processCommission(14.99, [
    { userId: 'member-1', isCompany: false, isActiveAndQualified: true },
    { userId: 'company-root', isCompany: true, isActiveAndQualified: true }
  ], 'company-root');
  assert.deepStrictEqual(allocations.map((row) => ({
    isCompany: row.isCompany, tierIndex: row.tierIndex, rate: row.rate, amount: row.amount
  })), [
    { isCompany: false, tierIndex: 1, rate: 0.16, amount: 2.4 },
    { isCompany: true, tierIndex: null, rate: 0.15, amount: 2.25 }
  ]);

  const referrer = await member();
  const masterId = await companyMaster();
  const memberRow = await commission(referrer, Math.round(allocations[0].amount * 100), 30);
  await pool.query('UPDATE commissions SET level=1, percentage=16 WHERE id=$1', [memberRow]);
  const companyRow = await companyCommission(masterId, Math.round(allocations[1].amount * 100), 30, 0);

  enableLive();
  const r = ok(await run());
  assert.strictEqual(r.approved, 2);
  assert.strictEqual(r.approvedCents, 465);
  assert.strictEqual(await status(memberRow), 'approved');
  assert.strictEqual(await status(companyRow), 'approved');
  assert.deepStrictEqual(
    (await pool.query(
      'SELECT amount_cents, level, percentage::float AS percentage FROM commissions WHERE id=ANY($1) ORDER BY level',
      [[companyRow, memberRow]]
    )).rows,
    [
      { amount_cents: 225, level: 0, percentage: 15 },
      { amount_cents: 240, level: 1, percentage: 16 }
    ]
  );
});

test('legacy heartbeat forfeiture preserves eligible waived members commissions', async () => {
  const waived = await member({ heartbeats: false });
  await waive(waived, 'FOUNDER', 2);
  const struck = await member({ heartbeats: false });
  await waive(struck, 'PRIME100', 3);
  const kept = await commission(waived, 1000);
  const lost = await commission(struck, 1000);
  const heartbeat = require('../jobs/heartbeat-compliance');
  const result = await heartbeat.executeForfeitureRollUp(
    { id: waived.affiliate, email: waived.email }, pool
  );
  assert.strictEqual(result.forfeitedCents, 0);
  assert.strictEqual(await status(kept), 'pending');
  await heartbeat.executeForfeitureRollUp(
    { id: struck.affiliate, user_id: struck.user, email: struck.email }, pool
  );
  assert.strictEqual(await status(lost), 'forfeited');
});
