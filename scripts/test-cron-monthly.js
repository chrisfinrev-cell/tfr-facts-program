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
const ENDPOINT = '/api/admin/cron/monthly-reconciliation';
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
  return require('../modules/mod_cron/monthly').runMonthly(pool, { emailIntervalMs: 0, ...options });
}

async function addUser(label, options = {}) {
  const email = `${label}@example.test`;
  const u = (await pool.query(
    `INSERT INTO users (email, name, password_hash, cohort)
     VALUES ($1, $2, 'existing', $3) RETURNING id`,
    [email, options.name || label, options.cohort || 'STANDARD']
  )).rows[0].id;
  let affiliate = null;
  if (options.affiliate !== false) {
    affiliate = (await pool.query(
      `INSERT INTO affiliates (user_id, email, status, heartbeat_status, parent_affiliate_id, referral_link_mode, affiliate_level)
       VALUES ($1, $2, $3, 'active', $4, $5, $6) RETURNING id`,
      [u, email, options.status || 'active', options.parent || null, options.family ? 'family_legacy' : 'general', options.level || 1]
    )).rows[0].id;
  }
  if (options.signed || options.unsigned) {
    const cohort = options.cohort === 'FOUNDER' ? 'FOUNDER' : 'PRIME100';
    const invite = (await pool.query(
      `INSERT INTO cohort_invites (code, cohort_type, invited_email, status)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [`TEST-${label}`, cohort, email, options.signed ? 'SIGNED' : 'CLAIMED']
    )).rows[0].id;
    if (options.signed) {
      await pool.query(
        `INSERT INTO cohort_agreements_signed
           (invite_id, user_id, cohort_type, full_legal_name, signer_email, agreement_version, agreement_text, signature_text)
         VALUES ($1, $2, $3, $4, $5, 'test', 'test', 'test')`,
        [invite, u, cohort, label, email]
      );
    }
  }
  users[label] = { id: u, affiliate, email };
  return users[label];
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

  app = require('../server');
  await app.ready;
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

async function setLaunch(enabled, launchedAt) {
  const store = require('../modules/mod_official_launch/store');
  await store.ensureSchema(pool);
  await pool.query('DELETE FROM mod_official_launch.admin_events');
  await pool.query(
    'UPDATE mod_official_launch.settings SET enabled = $1, updated_at = $2 WHERE id = 1',
    [enabled, launchedAt || null]
  );
  if (launchedAt) {
    await pool.query(
      `INSERT INTO mod_official_launch.admin_events (action, created_at) VALUES ('enabled', $1)`,
      [launchedAt]
    );
  }
}

beforeEach(async () => {
  fakeNow = RealDate.parse('2027-01-08T05:00:00Z');
  // Existing enforcement tests simulate a system that has already launched.
  await setLaunch(true, '2026-12-01T00:00:00Z');
  for (const key of ['CRON_MONTHLY_MODE', 'CRON_REMINDERS_MODE', 'CRON_BACKUP_MODE', 'CRON_JOBS_DISABLED', 'DRY_RUN']) {
    delete process.env[key];
  }
  process.env.VERCEL_ENV = 'production';
  process.env.CRON_SECRET = SECRET;
  emails = [];
  emailHandler = null;
  users = {};

  await pool.query('DROP SCHEMA IF EXISTS mod_cron CASCADE');
  const client = await pool.connect();
  try {
    await require('../migrations/20261227010000_cron_runs').up(client);
  } finally {
    client.release();
  }
  await pool.query(`
    TRUNCATE commission_allocations, billing_statement_line_items, billing_statements,
             user_hiatus_periods, user_strike_logs, user_governance_profiles CASCADE;
    DELETE FROM affiliate_heartbeats;
    DELETE FROM cohort_agreements_signed;
    DELETE FROM cohort_invites;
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

async function member(label, options = {}) {
  const cohort = options.cohort || 'PRIME100';
  const u = await addUser(label, {
    affiliate: options.affiliate === true,
    cohort,
    signed: cohort !== 'STANDARD' && !options.unsigned,
    unsigned: options.unsigned
  });
  await pool.query("UPDATE users SET created_at = '2026-11-01T00:00:00Z', subscription_waived = $2 WHERE id = $1",
    [u.id, cohort !== 'STANDARD']);
  await pool.query(
    `UPDATE cohort_agreements_signed SET signed_at = $2 WHERE user_id = $1`,
    [u.id, options.signedAt || '2026-12-01T00:00:00Z']
  );
  await pool.query(
    `INSERT INTO user_governance_profiles (user_id, cohort, has_subscription_waiver, strike_count)
     VALUES ($1, $2, $3, $4)`,
    [u.id, cohort === 'STANDARD' ? 'standard' : cohort === 'FOUNDER' ? 'forger' : 'prime_100',
      cohort !== 'STANDARD', options.strikes || 0]
  );
  return u;
}

async function commission(label, collectionMonth = '2026-12') {
  const id = users[label].id;
  const statement = (await pool.query(
    `INSERT INTO billing_statements (user_id, external_statement_id, billing_cycle_month, captured_at_utc)
     VALUES ($1, $2, $3, NOW()) RETURNING id`,
    [id, `${label}-${collectionMonth}-${Date.now()}-${Math.random()}`, collectionMonth]
  )).rows[0].id;
  return (await pool.query(
    `INSERT INTO commission_allocations
       (source_statement_id, payer_user_id, recipient_user_id, rate, amount_cents,
        collection_month, audit_window_start_utc, audit_window_end_utc, payout_delivery_utc)
     VALUES ($1, $2, $2, 0.10, 1000, $3, NOW(), NOW(), NOW()) RETURNING id`,
    [statement, id, collectionMonth]
  )).rows[0].id;
}

async function commissionStatus(id) {
  return (await pool.query('SELECT status FROM commission_allocations WHERE id = $1', [id])).rows[0].status;
}

async function hiatus(label, auditMonth = '2027-01') {
  const start = `${auditMonth}-01T00:00:00Z`;
  const [y, m] = auditMonth.split('-').map(Number);
  const end = new Date(RealDate.UTC(y, m, 1)).toISOString();
  await pool.query(
    `INSERT INTO user_hiatus_periods
       (user_id, target_audit_month, audit_notice_sent_at_utc, requested_at_utc,
        hiatus_start_utc, hiatus_end_utc, reconciliation_deadline_utc)
     VALUES ($1, $2, $3, $3, $3, $3::timestamptz + INTERVAL '30 days', $4)`,
    [users[label].id, auditMonth, start, end]
  );
}

async function heartbeat(label, month, completedAt, confirmed = true) {
  await pool.query(
    `INSERT INTO affiliate_heartbeats (user_id, month_year, completed_at, signature_confirmed)
     VALUES ($1, $2, $3, $4)`,
    [users[label].id, month, completedAt, confirmed]
  );
}

async function state(label) {
  const id = users[label].id;
  const g = (await pool.query(
    `SELECT g.strike_count, g.has_subscription_waiver, g.waiver_revoked_permanently, u.subscription_waived
       FROM user_governance_profiles g JOIN users u ON u.id = g.user_id WHERE u.id = $1`,
    [id]
  )).rows[0];
  const logs = (await pool.query(
    'SELECT TRIM(collection_month) AS month, strike_number, reason FROM user_strike_logs WHERE user_id = $1 ORDER BY collection_month',
    [id]
  )).rows;
  return { ...g, logs };
}

async function snapshot() {
  const result = {};
  for (const table of [
    'user_governance_profiles', 'user_strike_logs', 'user_hiatus_periods', 'commission_allocations',
    'affiliate_heartbeats', 'mod_cron.leases', 'mod_cron.runs', 'mod_cron.items', 'mod_cron.email_outbox'
  ]) {
    result[table] = (await pool.query(`SELECT to_jsonb(t) AS data FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
  }
  result.users = (await pool.query('SELECT id, subscription_waived FROM users ORDER BY id')).rows;
  return result;
}

function ok(r) {
  assert.strictEqual(r.httpStatus, 200, JSON.stringify(r.body));
  return r.body;
}

test('full app secures the monthly endpoint and preserves existing schedules', async () => {
  live();
  await member('missed');
  for (const auth of [null, 'Bearer wrong', SECRET]) {
    const r = await request('GET', ENDPOINT, auth);
    assert.strictEqual(r.status, 401);
    assert.match(r.headers.get('cache-control'), /no-store/);
  }
  assert.strictEqual((await request('GET', `${ENDPOINT}?secret=${SECRET}`, null, { 'user-agent': 'vercel-cron/1.0' })).status, 401);
  delete process.env.CRON_SECRET;
  assert.strictEqual((await request()).status, 401);
  process.env.CRON_SECRET = SECRET;
  for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.strictEqual((await request(method)).status, 405);
  }
  assert.strictEqual((await request('GET', '/api/mod_cron/monthly-reconciliation', null)).status, 401);

  delete process.env.CRON_MONTHLY_MODE;
  const r = await request();
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual(r.data.mode, 'dry-run');
  assert.strictEqual(r.data.strikes, 1);
  assert.doesNotMatch(JSON.stringify(r.data), /@example\.test/);
  assert.strictEqual((await state('missed')).strike_count, 0);

  const crons = require('../vercel.json').crons;
  assert.deepStrictEqual(crons, [
    { path: '/api/admin/cron/send-reminders', schedule: '0 9 * * *' },
    { path: '/api/admin/cron/daily-backup', schedule: '0 3 * * *' },
    { path: ENDPOINT, schedule: '0 5 * * *' },
    { path: '/api/admin/cron/missed-payment-warnings', schedule: '0 13 * * *' },
    { path: '/api/admin/cron/affiliate-commissions', schedule: '0 11 * * *' },
    { path: '/api/admin/cron/inactive-account-cleanup', schedule: '0 15 * * *' }
  ]);
  const missedPath = '/api/admin/cron/missed-payment-warnings';
  assert.strictEqual((await request('GET', missedPath, null)).status, 401);
  const missed = await request('GET', missedPath);
  assert.strictEqual(missed.status, 200, JSON.stringify(missed.data));
  assert.strictEqual(missed.data.mode, 'dry-run');
  assert.strictEqual(missed.data.job, 'missed-payment-warnings');
  const { isExtendedCronRequest } = require('../modules/mod_cron/auth');
  assert.strictEqual(isExtendedCronRequest({
    method: 'GET', path: ENDPOINT, headers: { authorization: `Bearer ${SECRET}` }
  }), true);
  await setLaunch(false);
  const launch = await request('GET', '/api/mod_official_launch/status', null);
  assert.strictEqual(launch.data.enabled, false);
});

test('dry runs are read-only and only explicit production live mode writes', async () => {
  await member('missed');
  await member('hiatus');
  await hiatus('hiatus');
  fakeNow = RealDate.parse('2027-02-08T05:00:00Z');
  const beforeState = await snapshot();
  for (const [mode, env] of [
    [undefined, 'production'], ['dry-run', 'production'], ['LIVE', 'production'],
    ['live', 'preview'], ['live', 'development'], ['live', undefined]
  ]) {
    if (mode === undefined) delete process.env.CRON_MONTHLY_MODE;
    else process.env.CRON_MONTHLY_MODE = mode;
    if (env === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env;
    const r = await request('GET', `${ENDPOINT}?live=true&dryRun=false`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.mode, 'dry-run');
    assert.strictEqual(r.data.hiatusStrikes, 1);
  }
  live();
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
  delete process.env.CRON_MONTHLY_MODE;
  assert.strictEqual(ok(await run()).migrationApplied, false);
  live();
  await assert.rejects(run(), (err) => err.code === 'cron_migration_required');
  assert.strictEqual((await state('missed')).strike_count, 0);
});

test('audit starts exactly after January 7 and never applies earlier months', async () => {
  await member('missed');
  for (const date of [
    '2026-12-08T05:00:00Z', '2026-12-31T23:59:59Z',
    '2027-01-01T00:00:00Z', '2027-01-07T23:59:59Z'
  ]) {
    fakeNow = RealDate.parse(date);
    delete process.env.CRON_MONTHLY_MODE;
    const preview = ok(await run());
    assert.strictEqual(preview.upcomingAuditPreview.auditMonth, '2027-01');
    assert.strictEqual(preview.upcomingAuditPreview.strikes, 1);
    live();
    const r = ok(await run());
    assert.strictEqual(r.status, 'skipped', JSON.stringify(r));
    assert.strictEqual((await state('missed')).strike_count, 0);
  }
  const monthly = require('../jobs/master-cron-pg-repository').createMasterCronPgRepository(pool, null).monthly;
  await assert.rejects(
    monthly.applyAudit(pool, users.missed.id, '2027-01', { now: new Date('2027-01-07T23:59:59Z') }),
    (err) => err.code === 'monthly_audit_window_open'
  );
  await assert.rejects(
    monthly.applyAudit(pool, users.missed.id, '2026-12', { now: new Date('2027-01-08T00:00:00Z') }),
    (err) => err.code === 'monthly_audit_window_open'
  );

  fakeNow = RealDate.parse('2027-01-08T00:00:00Z');
  const r = ok(await run());
  assert.strictEqual(r.collectionMonth, '2026-12');
  assert.strictEqual(r.auditMonth, '2027-01');
  assert.strictEqual(r.strikes, 1);
  assert.deepStrictEqual((await state('missed')).logs, [
    { month: '2026-12', strike_number: 1, reason: 'MISSED_7TH_AUDIT_DEADLINE' }
  ]);
});

test('saved completions without affiliate records count; unsigned and late records do not', async () => {
  await member('founder', { cohort: 'FOUNDER' });
  await member('prime', { cohort: 'PRIME100' });
  await member('affiliate', { cohort: 'STANDARD', affiliate: true });
  await member('unconfirmed');
  await member('late');
  await member('wrongmonth');
  await member('missed');

  const founderCommission = await commission('founder');
  const affiliateCommission = await commission('affiliate');
  const missedCommission = await commission('missed');

  fakeNow = RealDate.parse('2027-01-07T23:59:59Z');
  const { persistAffiliateHeartbeatAfterAudit } = require('../modules/mod_affiliate/monthly-audit');
  for (const label of ['founder', 'prime', 'affiliate']) {
    await persistAffiliateHeartbeatAfterAudit(pool, { userId: users[label].id });
  }
  // The test clock does not change PostgreSQL's clock, so align the saved timestamps.
  await pool.query("UPDATE affiliate_heartbeats SET completed_at = '2027-01-07T23:59:59Z'");
  const saved = (await pool.query(
    'SELECT user_id, month_year, signature_confirmed FROM affiliate_heartbeats ORDER BY user_id'
  )).rows;
  assert.strictEqual(saved.length, 3);
  assert.ok(saved.every((r) => r.month_year === '2027-01' && r.signature_confirmed === true));
  assert.strictEqual((await pool.query(
    'SELECT COUNT(*)::int AS n FROM affiliates WHERE user_id = ANY($1::int[])',
    [[users.founder.id, users.prime.id]]
  )).rows[0].n, 0);

  await heartbeat('unconfirmed', '2027-01', '2027-01-03T00:00:00Z', false);
  await heartbeat('late', '2027-01', '2027-01-08T00:00:00Z', true);
  await heartbeat('wrongmonth', '2026-12', '2027-01-03T00:00:00Z', true);

  fakeNow = RealDate.parse('2027-01-08T05:00:00Z');
  const legacy = await require('../jobs/master-cron-pg-repository')
    .createMasterCronPgRepository(pool, null).getAuditCandidatesForCollectionMonth('2026-12');
  assert.strictEqual(legacy.find((r) => r.userId === String(users.founder.id)).reconciledByDeadline, true);

  live();
  const r = ok(await run());
  assert.strictEqual(r.reconciled, 3, JSON.stringify(r));
  assert.strictEqual(r.strikes, 4, JSON.stringify(r));
  for (const label of ['founder', 'prime', 'affiliate']) assert.strictEqual((await state(label)).strike_count, 0);
  for (const label of ['unconfirmed', 'late', 'wrongmonth', 'missed']) assert.strictEqual((await state(label)).strike_count, 1);
  assert.strictEqual(await commissionStatus(founderCommission), 'APPROVED_FOR_PAYOUT');
  assert.strictEqual(await commissionStatus(affiliateCommission), 'APPROVED_FOR_PAYOUT');
  assert.strictEqual(await commissionStatus(missedCommission), 'FORFEITED');
  assert.strictEqual(emails.length, 4);
});

test('unsigned, new, admin, and personal accounts are excluded', async () => {
  await member('unsigned', { unsigned: true });
  await member('new', { signedAt: '2027-01-01T00:00:01Z' });
  await member('boundary', { signedAt: '2027-01-01T00:00:00Z' });
  await member('admin');
  await member('creator');
  await member('personal');
  await member('excludedaffiliate');
  await member('root');
  await member('deleted');
  await member('revokedinvite');
  await pool.query('UPDATE users SET is_admin = TRUE WHERE id = $1', [users.admin.id]);
  await pool.query('UPDATE users SET is_creator = TRUE WHERE id = $1', [users.creator.id]);
  await pool.query("UPDATE users SET relationship_tag = 'FAMILY' WHERE id = $1", [users.personal.id]);
  await pool.query('UPDATE users SET is_affiliate_disabled = TRUE WHERE id = $1', [users.excludedaffiliate.id]);
  await pool.query('UPDATE user_governance_profiles SET is_company_root = TRUE WHERE user_id = $1', [users.root.id]);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT FALSE');
  await pool.query('UPDATE users SET is_deleted = TRUE WHERE id = $1', [users.deleted.id]);
  await pool.query("UPDATE cohort_invites SET status = 'REVOKED' WHERE code = 'TEST-revokedinvite'");

  const excluded = ['unsigned', 'new', 'admin', 'creator', 'personal', 'excludedaffiliate', 'root', 'deleted', 'revokedinvite'];
  const commissions = [];
  for (const label of excluded) commissions.push(await commission(label));

  live();
  const r = ok(await run());
  assert.strictEqual(r.strikes, 1, JSON.stringify(r));
  assert.strictEqual(r.excluded, excluded.length, JSON.stringify(r));
  assert.strictEqual((await state('boundary')).strike_count, 1);
  for (const label of excluded) assert.strictEqual((await state(label)).strike_count, 0, label);
  for (const id of commissions) assert.strictEqual(await commissionStatus(id), 'CLEARING');
  assert.strictEqual(emails.length, 1);

  fakeNow = RealDate.parse('2027-02-08T05:00:00Z');
  ok(await run());
  assert.strictEqual((await state('new')).strike_count, 1);
});

test('catch-up, repeated runs, and strikes one through three revoke both waiver flags', async () => {
  await member('member', { cohort: 'FOUNDER' });
  live();
  for (const [index, date] of ['2027-01-12T05:00:00Z', '2027-02-08T05:00:00Z', '2027-03-31T05:00:00Z'].entries()) {
    fakeNow = RealDate.parse(date);
    const r = ok(await run());
    assert.strictEqual(r.strikes, 1, JSON.stringify(r));
    const s = await state('member');
    assert.strictEqual(s.strike_count, index + 1);
    assert.strictEqual(s.has_subscription_waiver, index < 2);
    assert.strictEqual(s.subscription_waived, index < 2);
    assert.strictEqual(s.waiver_revoked_permanently, index === 2);
    assert.strictEqual(ok(await run()).status, 'skipped');
    fakeNow += 0;
  }
  fakeNow = RealDate.parse('2027-03-31T06:00:00Z');
  assert.strictEqual(emails.length, 3);
  assert.match(emails[2].subject, /Permanently Revoked/);
  assert.strictEqual(new Set(emails.map((e) => e.key)).size, 3);
});

test('hiatus defers reconciliation and overdue cutoffs are enforced once', async () => {
  await member('defaulted', { strikes: 2 });
  await member('reconciled');
  await member('original');
  await member('historical');
  await member('admin');
  for (const label of ['defaulted', 'reconciled', 'original', 'admin']) await hiatus(label);
  await hiatus('historical', '2026-12');
  await heartbeat('historical', '2027-01', '2027-01-04T00:00:00Z');
  await pool.query('UPDATE users SET is_admin = TRUE WHERE id = $1', [users.admin.id]);
  const defaulted = await commission('defaulted');
  const reconciled = await commission('reconciled');
  const otherMonth = await commission('defaulted', '2027-01');
  await heartbeat('original', '2027-01', '2027-01-04T00:00:00Z');

  live();
  const first = ok(await run());
  assert.strictEqual(first.hiatusDeferred, 2, JSON.stringify(first));
  assert.strictEqual(first.reconciled, 2);
  assert.strictEqual(await commissionStatus(defaulted), 'PENDING_HIATUS_RECONCILIATION');
  assert.strictEqual(await commissionStatus(reconciled), 'PENDING_HIATUS_RECONCILIATION');

  fakeNow = RealDate.parse('2027-01-20T05:00:00Z');
  const handler = require('../lib/reconcileHiatusBacklog').createReconcileHiatusBacklogHandler(pool);
  let response;
  const res = {
    status(code) { this.code = code; return this; },
    json(body) { response = { code: this.code || 200, body }; return this; }
  };
  await handler({ userId: String(users.reconciled.id), body: { targetAuditMonth: '2027-01' } }, res);
  assert.strictEqual(response.code, 200, JSON.stringify(response));
  assert.strictEqual(await commissionStatus(reconciled), 'APPROVED_FOR_PAYOUT');

  fakeNow = RealDate.parse('2027-02-01T05:00:00Z');
  const cutoff = ok(await run());
  assert.strictEqual(cutoff.hiatusStrikes, 1, JSON.stringify(cutoff));
  assert.strictEqual(cutoff.strikes, 0);
  const s = await state('defaulted');
  assert.strictEqual(s.strike_count, 3);
  assert.strictEqual(s.has_subscription_waiver, false);
  assert.strictEqual(s.subscription_waived, false);
  assert.deepStrictEqual(s.logs, [
    { month: '2026-12', strike_number: 3, reason: 'MISSED_HIATUS_1ST_BACKLOG_CUTOFF' }
  ]);
  assert.strictEqual(await commissionStatus(defaulted), 'FORFEITED');
  assert.strictEqual(await commissionStatus(otherMonth), 'CLEARING');
  for (const label of ['reconciled', 'original', 'historical', 'admin']) {
    assert.strictEqual((await state(label)).strike_count, 0, label);
  }
  fakeNow = RealDate.parse('2027-02-02T05:00:00Z');
  assert.strictEqual(ok(await run()).status, 'skipped');
  assert.strictEqual(emails.length, 1);
});

test('concurrent and duplicate runs record one strike and send one notice', async () => {
  await member('one');
  await member('two');
  await member('duplicate');
  await pool.query(
    `INSERT INTO user_strike_logs (user_id, collection_month, strike_number, reason)
     VALUES ($1, '2026-12', 1, 'MISSED_7TH_AUDIT_DEADLINE')`,
    [users.duplicate.id]
  );
  await pool.query('UPDATE user_governance_profiles SET strike_count = 1 WHERE user_id = $1', [users.duplicate.id]);
  const duplicateCommission = await commission('duplicate');
  await hiatus('duplicate');

  live();
  const results = await Promise.all([run(), run()]);
  assert.ok(results.some((r) => r.httpStatus === 200), JSON.stringify(results));
  assert.ok(results.every((r) => [200, 409].includes(r.httpStatus)), JSON.stringify(results));
  assert.strictEqual((await state('one')).strike_count, 1);
  assert.strictEqual((await state('two')).strike_count, 1);

  fakeNow = RealDate.parse('2027-02-01T05:00:00Z');
  ok(await run());
  assert.strictEqual((await state('duplicate')).strike_count, 1);
  assert.strictEqual(await commissionStatus(duplicateCommission), 'CLEARING');
  assert.strictEqual(emails.length, 2);

  const repo = require('../jobs/master-cron-pg-repository').createMasterCronPgRepository(pool, null);
  const direct = await Promise.all([1, 2].map(() => repo.recordStrikeAndForfeitCommissions({
    userId: String(users.one.id), collectionMonth: '2027-01'
  })));
  assert.strictEqual(direct.filter((r) => r.recorded).length, 1);
  assert.strictEqual((await state('one')).strike_count, 2);
});

test('shared financial lease, expired leases, and partial runs are handled', async () => {
  await member('one');
  await member('two');
  live();
  await pool.query(
    `INSERT INTO mod_cron.leases (lease_name, owner_token, expires_at)
     VALUES ('financial-jobs', gen_random_uuid(), clock_timestamp() + INTERVAL '5 minutes')`
  );
  assert.strictEqual((await run()).httpStatus, 409);
  assert.strictEqual((await state('one')).strike_count, 0);
  await pool.query("UPDATE mod_cron.leases SET expires_at = clock_timestamp() - INTERVAL '1 second'");

  const partial = await run({ limit: 1 });
  assert.strictEqual(partial.body.status, 'partial', JSON.stringify(partial));
  assert.strictEqual(partial.body.strikes, 1);
  const rest = ok(await run());
  assert.strictEqual(rest.strikes, 1);
  assert.strictEqual((await state('one')).strike_count, 1);
  assert.strictEqual((await state('two')).strike_count, 1);
  assert.strictEqual(emails.length, 2);
});

test('failed notices retry without repeating strikes', async () => {
  await member('one');
  live();
  emailHandler = async () => new Response(JSON.stringify({ message: 'rejected' }), { status: 400 });
  const failed = await run();
  assert.strictEqual(failed.httpStatus, 500, JSON.stringify(failed));
  assert.strictEqual(failed.body.emailFailed, 1);
  assert.strictEqual((await state('one')).strike_count, 1);

  emailHandler = null;
  fakeNow = RealDate.parse('2027-01-09T05:00:00Z');
  const retry = ok(await run());
  assert.strictEqual(retry.sent, 1);
  assert.strictEqual((await state('one')).strike_count, 1);
  assert.strictEqual(emails.length, 1);
  fakeNow = RealDate.parse('2027-01-10T05:00:00Z');
  assert.strictEqual(ok(await run()).status, 'skipped');
  assert.strictEqual(emails.length, 1);
});

test('a failed strike transaction rolls back and does not queue a notice', async () => {
  await member('one', { strikes: 2 });
  live();
  await pool.query(`
    CREATE OR REPLACE FUNCTION fail_monthly_waiver() RETURNS trigger AS $$
    BEGIN
      IF OLD.subscription_waived = TRUE AND NEW.subscription_waived = FALSE THEN
        RAISE EXCEPTION 'simulated failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_monthly_waiver BEFORE UPDATE ON users
      FOR EACH ROW EXECUTE PROCEDURE fail_monthly_waiver();
  `);
  try {
    const r = await run();
    assert.strictEqual(r.httpStatus, 500, JSON.stringify(r));
    const s = await state('one');
    assert.strictEqual(s.strike_count, 2);
    assert.strictEqual(s.logs.length, 0);
    assert.strictEqual((await pool.query('SELECT COUNT(*)::int AS n FROM mod_cron.email_outbox')).rows[0].n, 0);
  } finally {
    await pool.query('DROP TRIGGER fail_monthly_waiver ON users');
  }
  assert.strictEqual(ok(await run()).strikes, 1);
});

test('monthly reconciliation never calls billing, payouts, or transfers', async () => {
  await member('one');
  const master = require('../jobs/master-cron');
  const originalFirst = master.runFirstOfMonthJob;
  const repoModule = require('../jobs/master-cron-pg-repository');
  const originalCreate = repoModule.createMasterCronPgRepository;
  let calls = 0;
  const forbidden = () => { calls++; throw new Error('Unexpected financial operation'); };
  master.runFirstOfMonthJob = forbidden;
  repoModule.createMasterCronPgRepository = (...args) => {
    const repo = originalCreate(...args);
    for (const name of [
      'runMonthlySubscriptionAndUtilityBilling', 'deliverApprovedPayouts',
      'dispatchZeroCustodyTransferInstruction', 'enforceHiatusFirstOfMonthDeadlines'
    ]) repo[name] = forbidden;
    return repo;
  };
  try {
    live();
    const paid = await commission('one');
    await pool.query("UPDATE commission_allocations SET status = 'APPROVED_FOR_PAYOUT' WHERE id = $1", [paid]);
    ok(await run());
    assert.strictEqual(calls, 0);
    assert.strictEqual(await commissionStatus(paid), 'APPROVED_FOR_PAYOUT');
  } finally {
    master.runFirstOfMonthJob = originalFirst;
    repoModule.createMasterCronPgRepository = originalCreate;
  }
});

test('beta strikes begin only in the first full reconciliation window after Official Launch', async () => {
  await setLaunch(false);
  await member('founder', { cohort: 'FOUNDER', strikes: 2 });
  await member('prime', { cohort: 'PRIME100', strikes: 2 });
  await member('resting', { cohort: 'PRIME100', strikes: 2 });
  await member('completed', { cohort: 'FOUNDER' });
  await hiatus('resting', '2027-01');
  await heartbeat('completed', '2027-01', '2027-01-03T00:00:00Z');
  const pending = await commission('prime', '2026-12');
  const completed = await commission('completed', '2026-12');

  const legacy = require('../jobs/master-cron-pg-repository').createMasterCronPgRepository(pool, null);
  const blocked = await legacy.recordStrikeAndForfeitCommissions({
    userId: String(users.prime.id), collectionMonth: '2026-12'
  });
  assert.strictEqual(blocked.recorded, false);

  for (const date of ['2027-01-08T05:00:00Z', '2027-02-08T05:00:00Z']) {
    fakeNow = RealDate.parse(date);
    delete process.env.CRON_MONTHLY_MODE;
    const beforeState = await snapshot();
    const dry = ok(await run());
    assert.strictEqual(dry.strikes, 0, JSON.stringify(dry));
    assert.strictEqual(dry.hiatusStrikes, 0, JSON.stringify(dry));
    assert.deepStrictEqual(await snapshot(), beforeState);
    live();
    ok(await run());
  }

  // Launch during March: March is a partial window and still does not count.
  await setLaunch(true, '2027-03-03T12:00:00Z');
  fakeNow = RealDate.parse('2027-03-08T05:00:00Z');
  live();
  ok(await run());
  for (const label of ['founder', 'prime', 'resting']) {
    const s = await state(label);
    assert.strictEqual(s.strike_count, 2, label);
    assert.strictEqual(s.has_subscription_waiver, true, label);
    assert.strictEqual(s.subscription_waived, true, label);
  }
  assert.strictEqual(await commissionStatus(pending), 'CLEARING');
  assert.strictEqual(await commissionStatus(completed), 'APPROVED_FOR_PAYOUT');
  assert.strictEqual(emails.length, 0);

  const retroactive = await legacy.recordStrikeAndForfeitCommissions({
    userId: String(users.prime.id), collectionMonth: '2027-01'
  });
  assert.strictEqual(retroactive.recorded, false);

  // Temporarily disabling launch pauses enforcement without consuming the month.
  await pool.query("UPDATE mod_official_launch.settings SET enabled = false WHERE id = 1");
  fakeNow = RealDate.parse('2027-04-08T05:00:00Z');
  const paused = ok(await run());
  assert.strictEqual(paused.strikes, 0, JSON.stringify(paused));

  await pool.query("UPDATE mod_official_launch.settings SET enabled = true, updated_at = '2027-04-09T00:00:00Z' WHERE id = 1");
  await pool.query("INSERT INTO mod_official_launch.admin_events (action, created_at) VALUES ('enabled', '2027-04-09T00:00:00Z')");
  fakeNow = RealDate.parse('2027-04-09T05:00:00Z');
  const enforced = ok(await run());
  assert.strictEqual(enforced.strikes, 4, JSON.stringify(enforced));
  for (const label of ['founder', 'prime', 'resting']) {
    const s = await state(label);
    assert.strictEqual(s.strike_count, 3, label);
    assert.strictEqual(s.has_subscription_waiver, false, label);
  }
  assert.strictEqual((await state('completed')).strike_count, 1);
});

test('launch at the start of a window counts that window; missing launch settings fail closed', async () => {
  const gate = require('../lib/reconciliationLaunchGate');
  await setLaunch(true, '2027-03-01T00:00:00Z');
  assert.strictEqual(await gate.strikeExclusion(pool, '2027-03'), null);
  assert.strictEqual(await gate.strikeExclusion(pool, '2027-02'), 'before_official_launch');

  await pool.query('DELETE FROM mod_official_launch.admin_events');
  await pool.query('UPDATE mod_official_launch.settings SET updated_at = NULL WHERE id = 1');
  assert.strictEqual(await gate.strikeExclusion(pool, '2027-04'), 'before_official_launch');

  await member('founder', { cohort: 'FOUNDER' });
  await pool.query('ALTER SCHEMA mod_official_launch RENAME TO mod_official_launch_hidden');
  try {
    fakeNow = RealDate.parse('2027-04-08T05:00:00Z');
    live();
    const r = ok(await run());
    assert.strictEqual(r.strikes, 0, JSON.stringify(r));
    assert.strictEqual((await state('founder')).strike_count, 0);
  } finally {
    await pool.query('ALTER SCHEMA mod_official_launch_hidden RENAME TO mod_official_launch');
  }
});

test('internal audit sweep fails closed without a configured secret', async () => {
  const original = process.env.INTERNAL_SECRET;
  try {
    for (const value of [undefined, '', '   ']) {
      if (value === undefined) delete process.env.INTERNAL_SECRET;
      else process.env.INTERNAL_SECRET = value;
      const r = await request('POST', '/api/internal/audit-sweep', null, { 'x-internal-secret': 'anything' });
      assert.strictEqual(r.status, 503, JSON.stringify(r.data));
    }
    process.env.INTERNAL_SECRET = 'local-internal-test-secret';
    assert.strictEqual((await request('POST', '/api/internal/audit-sweep', null)).status, 401);
    assert.strictEqual((await request('POST', '/api/internal/audit-sweep', null, {
      'x-internal-secret': 'wrong'
    })).status, 403);
    const valid = await request('POST', '/api/internal/audit-sweep', null, {
      'x-internal-secret': 'local-internal-test-secret'
    });
    assert.strictEqual(valid.status, 200, JSON.stringify(valid.data));
  } finally {
    if (original === undefined) delete process.env.INTERNAL_SECRET;
    else process.env.INTERNAL_SECRET = original;
  }
});
