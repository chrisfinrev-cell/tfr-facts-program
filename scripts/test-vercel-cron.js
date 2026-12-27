'use strict';

// Full-app and integration tests on a disposable local PostgreSQL cluster.
// Never uses DATABASE_URL from the environment and never sends real email.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const vm = require('vm');
const EventEmitter = require('events');
const { execFileSync } = require('child_process');
const { test, before, beforeEach, after } = require('node:test');

const root = path.join(__dirname, '..');
const SECRET = 'local-test-cron-secret-0123456789';
const ENDPOINT = '/api/admin/cron/send-reminders';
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

function setDay(day, month = 1) {
  fakeNow = RealDate.UTC(2027, month - 1, day, 9, 0, 0);
}

function live() {
  process.env.CRON_REMINDERS_MODE = 'live';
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
  return require('../modules/mod_cron/reminders').runReminders(pool, { emailIntervalMs: 0, ...options });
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

async function complete(label, confirmed = true) {
  const month = new Date().toISOString().slice(0, 7);
  await pool.query(
    `INSERT INTO affiliate_heartbeats (user_id, month_year, completed_at, signature_confirmed)
     VALUES ($1, $2, NOW(), $3)
     ON CONFLICT (user_id, month_year) DO UPDATE SET signature_confirmed = EXCLUDED.signature_confirmed`,
    [users[label].id, month, confirmed]
  );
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
    CREATE TABLE IF NOT EXISTS user_hiatus_periods (
      id SERIAL PRIMARY KEY, user_id INTEGER, target_audit_month CHAR(7), status TEXT
    )
  `);

  app = require('../server');
  await app.ready;
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  setDay(1);
  delete process.env.CRON_REMINDERS_MODE;
  delete process.env.CRON_JOBS_DISABLED;
  delete process.env.DRY_RUN;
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
    DELETE FROM affiliate_heartbeats;
    DELETE FROM user_hiatus_periods;
    DELETE FROM cohort_agreements_signed;
    DELETE FROM cohort_invites;
    DELETE FROM affiliates;
    DELETE FROM users WHERE email LIKE '%@example.test';
  `);

  const leader = await addUser('leader');
  await addUser('child', { parent: leader.affiliate, family: true, level: 5 });
  await addUser('done');
  await addUser('founder', { affiliate: false, cohort: 'FOUNDER', signed: true });
  await addUser('prime', { cohort: 'PRIME100', signed: true });
  await addUser('unsigned', { cohort: 'PRIME100', unsigned: true });
  await addUser('ordinary', { affiliate: false });
  await addUser('forfeited', { status: 'forfeited' });
  await addUser('hiatus');
  await pool.query(
    `INSERT INTO user_hiatus_periods (user_id, target_audit_month, status)
     VALUES ($1, '2027-01', 'ACTIVE'), ($1, '2027-02', 'ACTIVE')`,
    [users.hiatus.id]
  );
  await complete('done');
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

async function cronSnapshot() {
  const result = {};
  for (const table of ['leases', 'runs', 'items', 'email_outbox']) {
    result[table] = (await pool.query(`SELECT * FROM mod_cron.${table} ORDER BY 1`)).rows;
  }
  return result;
}

test('full app authenticates cron requests and allows only GET', async () => {
  live();
  for (const auth of [null, 'Bearer wrong', SECRET, `bearer ${SECRET}`]) {
    const r = await request('GET', ENDPOINT, auth);
    assert.strictEqual(r.status, 401);
    assert.match(r.headers.get('cache-control'), /no-store/);
  }
  assert.strictEqual((await request('GET', `${ENDPOINT}?secret=${SECRET}`, null, { 'user-agent': 'vercel-cron/1.0' })).status, 401);

  delete process.env.CRON_SECRET;
  assert.strictEqual((await request()).status, 401);
  assert.strictEqual((await request('GET', ENDPOINT, 'Bearer ')).status, 401);
  process.env.CRON_SECRET = SECRET;

  for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await request(method);
    // CORS middleware may answer preflight requests itself.
    if (method === 'OPTIONS' && r.status === 204) continue;
    assert.strictEqual(r.status, 405, `${method} returned ${r.status}`);
  }
  assert.strictEqual((await request('GET', '/api/admin/cron/inactive-account-cleanup', null)).status, 401);
  assert.strictEqual((await request('POST', '/api/admin/cron/inactive-account-cleanup')).status, 405);
  assert.strictEqual((await request('GET', '/api/admin/cron/unknown')).status, 404);
  assert.strictEqual((await request('GET', '/api/mod_cron/send-reminders', null)).status, 401);
  assert.strictEqual(emails.length, 0);

  delete process.env.CRON_REMINDERS_MODE;
  const ok = await request();
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
  assert.strictEqual(ok.data.mode, 'dry-run');
  assert.strictEqual(ok.data.wouldSend, 4);
  assert.match(ok.headers.get('cache-control'), /no-store/);
  assert.doesNotMatch(JSON.stringify(ok.data), /@example\.test/);

  const launch = await request('GET', '/api/mod_official_launch/status', null);
  assert.strictEqual(launch.status, 200);
  assert.strictEqual(launch.data.enabled, false);
});

test('dry runs are read-only and live mode requires production configuration', async () => {
  const beforeState = await cronSnapshot();
  for (const [mode, env] of [
    [undefined, 'production'], ['dry-run', 'production'], ['LIVE', 'production'],
    ['live', 'preview'], ['live', 'development'], ['live', undefined]
  ]) {
    if (mode === undefined) delete process.env.CRON_REMINDERS_MODE;
    else process.env.CRON_REMINDERS_MODE = mode;
    if (env === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env;
    const r = await request('GET', `${ENDPOINT}?live=true&dryRun=false`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.data.mode, 'dry-run');
  }
  live();
  assert.strictEqual((await request('GET', `${ENDPOINT}?dryRun=true`)).data.mode, 'dry-run');
  process.env.DRY_RUN = 'true';
  assert.strictEqual((await run()).body.mode, 'dry-run');
  delete process.env.DRY_RUN;

  process.env.CRON_JOBS_DISABLED = 'true';
  const disabled = await request();
  assert.strictEqual(disabled.status, 200);
  assert.strictEqual(disabled.data.reason, 'disabled');

  assert.strictEqual(emails.length, 0);
  assert.deepStrictEqual(await cronSnapshot(), beforeState);
});

test('missing migration allows dry runs and blocks live runs', async () => {
  await pool.query('DROP SCHEMA mod_cron CASCADE');
  const dry = await request();
  assert.strictEqual(dry.status, 200);
  assert.strictEqual(dry.data.migrationApplied, false);
  live();
  const r = await request();
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.data.error, 'cron_migration_required');
  assert.strictEqual(emails.length, 0);
});

test('opening reminders deduplicate users and skip completed, unsigned, and hiatus accounts', async () => {
  live();
  await complete('founder', false);
  const r = await run();
  assert.strictEqual(r.httpStatus, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.sent, 4);
  assert.deepStrictEqual(
    emails.map((e) => e.to[0]).sort(),
    ['child', 'founder', 'leader', 'prime'].map((n) => `${n}@example.test`)
  );
  assert.match(emails[0].html, /7 days/);
  assert.match(emails.find((e) => e.to[0] === 'founder@example.test').html, /freedom-engine\/monthly-audit/);

  const duplicate = await run();
  assert.strictEqual(duplicate.httpStatus, 200);
  assert.strictEqual(duplicate.body.reason, 'already_completed');

  setDay(4);
  await addUser('late');
  const catchup = await run();
  assert.strictEqual(catchup.body.sent, 1);
  assert.strictEqual(emails[4].to[0], 'late@example.test');
  assert.match(emails[4].html, /4 days/);

  const legacy = await require('../jobs/heartbeat-compliance').runDay1Reminders(pool, { emailIntervalMs: 0 });
  assert.strictEqual(legacy.sent, 0);
  assert.strictEqual(emails.length, 5);

  setDay(1, 2);
  await complete('done');
  const nextMonth = await run();
  assert.strictEqual(nextMonth.body.sent, 5);
});

test('final reminders include squad and family alerts and stop after day 7', async () => {
  live();
  setDay(5);
  await complete('leader');
  const r = await run();
  assert.strictEqual(r.httpStatus, 200, JSON.stringify(r.body));
  const types = (await pool.query(`SELECT reminder_type, user_id FROM mod_cron.email_outbox ORDER BY reminder_type`)).rows;
  assert.strictEqual(types.filter((t) => t.reminder_type === 'final').length, 3);
  assert.strictEqual(types.filter((t) => t.reminder_type === 'squad').length, 1);
  assert.strictEqual(types.filter((t) => t.reminder_type === 'family').length, 1);
  assert.ok(emails.every((e) => !/2 Days Left/.test(e.subject)));
  assert.match(emails.find((e) => e.key.includes(':final:')).subject, /3 days left/);

  setDay(7);
  await addUser('seventh');
  const seventh = await run();
  assert.strictEqual(seventh.body.sent, 1);
  assert.match(emails[emails.length - 1].subject, /1 day left/);

  const count = emails.length;
  for (const day of [8, 15, 31]) {
    setDay(day);
    const none = await run();
    assert.strictEqual(none.httpStatus, 200);
    assert.strictEqual(none.body.reason, 'outside_reminder_window');
  }
  assert.strictEqual(emails.length, count);
});

test('failed emails return errors and retry without resending successful messages', async () => {
  live();
  emailHandler = async (email) => {
    if (email.to[0] === 'child@example.test') {
      return new Response(JSON.stringify({ message: 'Rejected child@example.test' }), { status: 429 });
    }
  };
  const failed = await run();
  assert.strictEqual(failed.httpStatus, 500);
  assert.strictEqual(failed.body.failed, 1);
  assert.strictEqual(failed.body.sent, 3);
  assert.deepStrictEqual(failed.body.failedUserIds, [users.child.id]);
  assert.doesNotMatch(JSON.stringify(failed.body), /@example\.test/);

  emailHandler = null;
  setDay(2);
  const retry = await run();
  assert.strictEqual(retry.httpStatus, 200, JSON.stringify(retry.body));
  assert.strictEqual(retry.body.sent, 1);
  assert.strictEqual(emails.length, 4);
  assert.match(emails[3].html, /6 days/);
});

test('uncertain deliveries reuse the original payload and stop after the idempotency window', async () => {
  live();
  const attempts = [];
  emailHandler = async (email) => {
    if (email.to[0] === 'child@example.test') {
      attempts.push(email);
      throw new Error('network failure');
    }
  };
  assert.strictEqual((await run()).httpStatus, 500);
  fakeNow += 60 * 60 * 1000;
  assert.strictEqual((await run()).httpStatus, 500);
  assert.deepStrictEqual(attempts[0], attempts[1]);

  setDay(2);
  await pool.query(`UPDATE mod_cron.email_outbox
    SET uncertain_since = clock_timestamp() - INTERVAL '24 hours'
    WHERE status = 'uncertain'`);
  const expired = await run();
  assert.strictEqual(expired.httpStatus, 500);
  assert.strictEqual(expired.body.needsReview, 1);
  assert.strictEqual(attempts.length, 2);
  const row = (await pool.query(`SELECT status FROM mod_cron.email_outbox WHERE user_id = $1`, [users.child.id])).rows[0];
  assert.strictEqual(row.status, 'review');
});

test('concurrent runs are rejected and expired workers cannot overwrite newer runs', async () => {
  live();
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const startedGate = new Promise((resolve) => { entered = resolve; });
  emailHandler = async () => {
    emailHandler = null;
    entered();
    await gate;
  };
  const first = run();
  await startedGate;
  const overlap = await request();
  assert.strictEqual(overlap.status, 409);
  release();
  assert.strictEqual((await first).httpStatus, 200);
  assert.strictEqual(emails.length, 4);

  setDay(5);
  let releaseOld;
  let enteredOld;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const oldStarted = new Promise((resolve) => { enteredOld = resolve; });
  emailHandler = async () => {
    emailHandler = null;
    enteredOld();
    await oldGate;
  };
  const old = run();
  await oldStarted;
  await pool.query(`UPDATE mod_cron.leases SET expires_at = clock_timestamp() - INTERVAL '1 second'`);

  // A replacement worker owns the lease while the expired worker resumes.
  await pool.query(`UPDATE mod_cron.leases SET owner_token = gen_random_uuid(), expires_at = clock_timestamp() + INTERVAL '5 minutes'`);
  releaseOld();
  const stale = await old;
  assert.strictEqual(stale.httpStatus, 409);
  assert.strictEqual(stale.body.error, 'lease_lost');
  const lease = (await pool.query('SELECT owner_token FROM mod_cron.leases')).rows[0];
  assert.ok(lease.owner_token);

  await pool.query(`UPDATE mod_cron.leases SET expires_at = clock_timestamp() - INTERVAL '1 second'`);
  // The expired worker sent its email, but could not record success.
  // Mark that uncertain delivery for review here would hide recovery; instead
  // verify that recovery uses the same idempotency key.
  const keys = [];
  emailHandler = async (email) => { keys.push(email.key); };
  const recovered = await run();
  assert.strictEqual(recovered.httpStatus, 200, JSON.stringify(recovered.body));
  const previousKey = emails[4].key;
  assert.ok(keys.includes(previousKey));
  const abandoned = await pool.query(`SELECT count(*)::int AS n FROM mod_cron.runs WHERE status = 'abandoned'`);
  assert.strictEqual(abandoned.rows[0].n, 1);
});

test('bounded runs resume and stop when the reminder window ends', async () => {
  live();
  const partial = await run({ budgetMs: 0 });
  assert.strictEqual(partial.httpStatus, 500);
  assert.strictEqual(partial.body.status, 'partial');
  assert.strictEqual(partial.body.remaining, 4);
  assert.strictEqual(emails.length, 0);

  setDay(7);
  emailHandler = async () => {
    setDay(8);
  };
  const ending = await run();
  assert.strictEqual(emails.length, 1);
  assert.strictEqual(ending.body.status, 'partial');
  assert.strictEqual(ending.body.remaining, 5);
});

test('legacy reminder functions respect dry-run mode', async () => {
  const hb = require('../jobs/heartbeat-compliance');
  assert.strictEqual((await hb.runDay1Reminders(pool)).mode, 'dry-run');
  setDay(5);
  assert.strictEqual((await hb.runDay5Jobs(pool)).mode, 'dry-run');
  assert.strictEqual(emails.length, 0);
});

test('only authenticated GET requests to known cron endpoints get the extended timeout', () => {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = source.indexOf('app.use(function requestTimeoutGuard');
  const end = source.indexOf("const { SAFE_MODE, safeModeMiddleware }", start);
  assert.ok(start >= 0 && end > start);

  function check(method, urlPath, authorized, expected) {
    let guard;
    let delay;
    const context = {
      app: { use(fn) { guard = fn; } },
      isProduction: true,
      require(name) {
        assert.strictEqual(name, './modules/mod_cron/auth');
        return require('../modules/mod_cron/auth');
      },
      setTimeout(_fn, ms) { delay = ms; return 1; },
      clearTimeout() {},
      console
    };
    vm.runInNewContext(source.slice(start, end), context);
    const res = new EventEmitter();
    guard({
      method,
      path: urlPath,
      originalUrl: urlPath,
      headers: authorized ? { authorization: `Bearer ${SECRET}` } : {}
    }, res, () => {});
    assert.strictEqual(delay, expected, `${method} ${urlPath}`);
  }

  check('GET', ENDPOINT, true, 290000);
  check('GET', ENDPOINT, false, 10000);
  check('POST', ENDPOINT, true, 10000);
  check('HEAD', ENDPOINT, true, 10000);
  check('GET', '/api/admin/cron/unknown', true, 10000);
  check('GET', '/api/admin/users', true, 10000);
});

test('signed members without affiliate records save audit completion and stop receiving reminders', async () => {
  const prime = await addUser('prime-unplaced', { affiliate: false, cohort: 'PRIME100', signed: true });
  const unsigned = await addUser('unsigned-unplaced', { affiliate: false, cohort: 'FOUNDER', unsigned: true });
  const founder = users.founder;

  await pool.query(`
    ALTER TABLE transactions
      ADD COLUMN IF NOT EXISTS transaction_date DATE,
      ADD COLUMN IF NOT EXISTS category_id INTEGER,
      ADD COLUMN IF NOT EXISTS is_split BOOLEAN DEFAULT FALSE
  `);

  const jwt = require('jsonwebtoken');
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'local-test-jwt-secret-0123456789abcdef0123456789abcdef0123456789abcdef';

  async function submit(user, overrides = {}) {
    const headers = { 'content-type': 'application/json' };
    if (user) {
      headers.authorization = `Bearer ${jwt.sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: 300 })}`;
    }
    const res = await fetch(`${base}/api/audit/complete`, {
      method: 'POST',
      headers,
      redirect: 'manual',
      body: JSON.stringify({
        auditMonth: new Date().toISOString().slice(0, 7),
        incomeConfirmed: true,
        ...overrides
      })
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = text; }
    return { status: res.status, data };
  }

  async function records(user) {
    return (await pool.query(
      `SELECT month_year, signature_confirmed, completed_at
         FROM affiliate_heartbeats WHERE user_id = $1 ORDER BY month_year`,
      [user.id]
    )).rows;
  }

  try {
    const initial = await request();
    assert.strictEqual(initial.status, 200);
    assert.strictEqual(initial.data.wouldSend, 5);

    assert.strictEqual((await submit(null)).status, 401);
    assert.strictEqual((await submit(founder, { incomeConfirmed: false })).status, 400);
    assert.deepStrictEqual(await records(founder), []);

    await pool.query(
      `INSERT INTO transactions (user_id, amount_cents, type, description, occurred_at)
       VALUES ($1, 1000, 'expense', 'Uncategorized test expense', '2026-12-15T12:00:00Z')`,
      [founder.id]
    );
    assert.strictEqual((await submit(founder)).status, 400);
    assert.deepStrictEqual(await records(founder), []);
    await pool.query('DELETE FROM transactions WHERE user_id = $1', [founder.id]);

    // An earlier unconfirmed row must become a confirmed completion.
    await complete('founder', false);
    for (const user of [founder, prime, users.leader]) {
      const result = await submit(user);
      assert.strictEqual(result.status, 200, JSON.stringify(result.data));
      const saved = await records(user);
      assert.strictEqual(saved.length, 1);
      assert.strictEqual(saved[0].month_year, '2027-01');
      assert.strictEqual(saved[0].signature_confirmed, true);
      assert.ok(saved[0].completed_at);
    }

    assert.strictEqual((await submit(founder)).status, 200);
    assert.strictEqual((await records(founder)).length, 1);

    for (const user of [unsigned, users.ordinary]) {
      const result = await submit(user);
      assert.strictEqual(result.status, 200, JSON.stringify(result.data));
      assert.deepStrictEqual(await records(user), []);
    }

    const affiliates = await pool.query(
      'SELECT id FROM affiliates WHERE user_id = ANY($1::int[])',
      [[founder.id, prime.id]]
    );
    assert.strictEqual(affiliates.rows.length, 0);

    const dry = await request();
    assert.strictEqual(dry.status, 200);
    assert.strictEqual(dry.data.mode, 'dry-run');
    assert.strictEqual(dry.data.wouldSend, 2);
    assert.strictEqual(emails.length, 0);
    assert.strictEqual((await request('GET', ENDPOINT, null)).status, 401);

    // Simulated live delivery uses only the mocked email service.
    live();
    const opening = await run();
    assert.strictEqual(opening.httpStatus, 200, JSON.stringify(opening.body));
    assert.deepStrictEqual(emails.map((e) => e.to[0]).sort(), ['child@example.test', 'prime@example.test']);

    emails = [];
    setDay(5);
    const final = await run();
    assert.strictEqual(final.httpStatus, 200, JSON.stringify(final.body));
    assert.ok(emails.every((e) => e.to[0] !== founder.email && e.to[0] !== prime.email));

    delete process.env.CRON_REMINDERS_MODE;
    setDay(1, 2);
    const nextMonth = await request();
    assert.strictEqual(nextMonth.data.mode, 'dry-run');
    assert.strictEqual(nextMonth.data.wouldSend, 6);

    // A failed save must not report a successful audit to these members.
    await pool.query(`
      ALTER TABLE affiliate_heartbeats
      ADD CONSTRAINT test_reject_completion CHECK (month_year <> '2027-02')
    `);
    try {
      const failed = await submit(founder);
      assert.strictEqual(failed.status, 500);
      assert.strictEqual((await records(founder)).length, 1);
    } finally {
      await pool.query('ALTER TABLE affiliate_heartbeats DROP CONSTRAINT test_reject_completion');
    }

    setDay(8, 2);
    assert.strictEqual((await submit(founder)).status, 400);
    assert.strictEqual((await records(founder)).length, 1);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});

test('existing Vercel reminder schedule is preserved', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.deepStrictEqual(
    config.crons.filter((cron) => cron.path === ENDPOINT),
    [{ path: ENDPOINT, schedule: '0 9 * * *' }]
  );
});
