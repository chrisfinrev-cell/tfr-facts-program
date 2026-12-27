'use strict';

// Full-app and integration tests on a disposable local PostgreSQL cluster.
// Never uses DATABASE_URL from the environment and never sends real email.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');
const { test, before, after } = require('node:test');

const root = path.join(__dirname, '..');
const SECRET = 'local-test-cron-secret-0123456789';
const ENDPOINT = '/api/admin/cron/monthly-reconciliation';

let tempDir, pgBin, started = false, pool, server, base, app;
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

  const migrationClient = await pool.connect();
  try {
    await require('../modules/mod_affiliate/migrations/20261227143000_affiliate_registration_placement').up(migrationClient);
  } finally {
    migrationClient.release();
  }
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS referred_by_user_id INTEGER,
      ADD COLUMN IF NOT EXISTS referred_by_affiliate_id INTEGER,
      ADD COLUMN IF NOT EXISTS referrer_id INTEGER,
      ADD COLUMN IF NOT EXISTS affiliate_code VARCHAR(64),
      ADD COLUMN IF NOT EXISTS affiliate_tier VARCHAR(64),
      ADD COLUMN IF NOT EXISTS is_affiliate_disabled BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS income_programs_blocked BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS is_facts_certified BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS sovereign_oath_signed BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS sovereign_oath_signed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS retail_choice_logged BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS retail_choice_logged_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS date_of_birth DATE;
    ALTER TABLE affiliates
      ADD COLUMN IF NOT EXISTS is_minor BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS age_verified_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS family_household_id INTEGER;
  `);
  process.env.BETA_INVITE_ONLY = 'false';
  delete process.env.INTERNAL_SECRET;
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

let seq = 0;
let company;
let passwordHash;

async function call(method, url, body, cookie) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual'
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return { status: res.status, data, cookie: cookies.map((c) => c.split(';')[0]).join('; ') };
}

async function user(options = {}) {
  const n = ++seq;
  if (!passwordHash) passwordHash = await require('bcrypt').hash('LocalTest12345', 4);
  const email = options.email || `phase2-${n}@example.test`;
  const code = `P2USER${n}`;
  const row = (await pool.query(
    `INSERT INTO users (email, name, password_hash, referral_code, plan, paid_until,
                        referred_by_user_id, invite_metadata, is_admin, is_facts_certified)
     VALUES ($1, $2, $3, $4, 'paid', NOW() + INTERVAL '1 year', $5, $6, $7, TRUE)
     RETURNING id, email, referral_code`,
    [email, `Member ${n}`, passwordHash, code, options.referrer || null,
      JSON.stringify(options.metadata || {}), !!options.admin]
  )).rows[0];
  if (options.personal) {
    await pool.query(
      `UPDATE users SET affiliate_tier = 'EXCLUDED', is_affiliate_disabled = TRUE WHERE id = $1`,
      [row.id]
    );
  }
  if (options.affiliate) {
    row.affiliate = (await pool.query(
      `INSERT INTO affiliates (user_id, email, referral_code, status, affiliate_level, current_phase, is_ghost_slot)
       VALUES ($1, $2, $3, 'active', 1, 1, FALSE) RETURNING id`,
      [row.id, email, code]
    )).rows[0].id;
  }
  return row;
}

async function login(u) {
  const r = await call('POST', '/api/auth/login', { email: u.email, password: 'LocalTest12345' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.cookie, 'login should set a session cookie');
  return r.cookie;
}

async function placement(id) {
  const affiliates = (await pool.query('SELECT * FROM affiliates WHERE user_id = $1', [id])).rows;
  const events = (await pool.query('SELECT * FROM orphan_assignment_events WHERE new_user_id = $1', [id])).rows;
  return { affiliates, events, affiliate: affiliates[0], event: events[0] };
}

async function signup(body = {}) {
  const email = `phase2-signup-${++seq}@example.test`;
  const r = await call('POST', '/api/auth/signup', {
    email, password: 'LocalTest12345', name: 'Signup Member', ...body
  });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  const row = (await pool.query('SELECT id, email FROM users WHERE email = $1', [email])).rows[0];
  return { ...row, ...(await placement(row.id)) };
}

test('legacy enrollment keeps every member referral with the referring member', async () => {
  await pool.query('DELETE FROM affiliates');
  company = (await pool.query(
    `INSERT INTO affiliates (is_master_node, status, affiliate_level) VALUES (TRUE, 'active', 0) RETURNING id`
  )).rows[0].id;

  const referrer = await user({ affiliate: true });
  // Fill the referrer's previous capacity limit.
  for (let i = 0; i < 5; i++) {
    const child = await user({ affiliate: true });
    await pool.query('UPDATE affiliates SET parent_affiliate_id = $1 WHERE id = $2', [referrer.affiliate, child.affiliate]);
  }

  const first = await user({ referrer: referrer.id });
  const joined = await call('POST', '/api/affiliate/join', { email: first.email, accept_terms: true });
  assert.strictEqual(joined.status, 200, JSON.stringify(joined.data));

  const second = await user({ referrer: referrer.id });
  const future = await call('POST', '/api/future-generations/join', {}, await login(second));
  assert.strictEqual(future.status, 200, JSON.stringify(future.data));

  const third = await user({ referrer: referrer.id });
  const graduated = await call('POST', '/api/affiliate/graduate', { signature_name: 'Member Three' }, await login(third));
  assert.strictEqual(graduated.status, 200, JSON.stringify(graduated.data));

  const fourth = await user({ referrer: referrer.id });
  const dashboard = await call('GET', `/api/affiliate/dashboard?email=${encodeURIComponent(fourth.email)}`);
  assert.strictEqual(dashboard.status, 200, JSON.stringify(dashboard.data));

  for (const u of [first, second, third, fourth]) {
    const p = await placement(u.id);
    assert.strictEqual(p.affiliates.length, 1);
    assert.strictEqual(p.affiliate.parent_affiliate_id, referrer.affiliate);
    assert.strictEqual(p.events.length, 1);
    assert.strictEqual(p.event.destination, 'affiliate');
  }

  const newReferrer = await user();
  const fifth = await user({ referrer: newReferrer.id });
  const r = await call('POST', '/api/future-generations/join', {}, await login(fifth));
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  const parent = await placement(newReferrer.id);
  assert.strictEqual((await placement(fifth.id)).affiliate.parent_affiliate_id, parent.affiliate.id);

  const again = await call('POST', '/api/affiliate/join', { email: first.email, accept_terms: true });
  assert.strictEqual(again.status, 200);
  assert.strictEqual((await placement(first.id)).events.length, 1);
});

test('legacy signup assigns member referrals, company invitations, and organic users', async () => {
  const referrer = await user({ affiliate: true });
  const referred = await signup({ ref_code: referrer.referral_code });
  assert.strictEqual(referred.event.destination, 'affiliate');
  assert.strictEqual(referred.affiliate.parent_affiliate_id, referrer.affiliate);

  const admin = await user({ admin: true });
  const invited = await signup({ ref_code: admin.referral_code });
  assert.strictEqual(invited.event.destination, 'company');
  assert.strictEqual(invited.event.next_index, null);
  assert.strictEqual(invited.affiliate.parent_affiliate_id, company);
  assert.strictEqual((await placement(admin.id)).affiliates.length, 0);

  const organic = await signup();
  assert.strictEqual(organic.event.destination, 'company');
  assert.strictEqual(organic.event.next_index, 1);
});

async function organicCount() {
  return (await pool.query(
    `SELECT COALESCE(MAX(next_index), 0)::int AS n FROM orphan_assignment_events
      WHERE affiliate_id = $1 AND destination IN ('company','orphan_pool') AND next_index IS NOT NULL`,
    [company]
  )).rows[0].n;
}

async function assertOrganic(id, expectedIndex, excludedId) {
  const p = await placement(id);
  assert.strictEqual(p.events.length, 1);
  assert.strictEqual(p.event.next_index, expectedIndex);
  assert.strictEqual(p.event.destination, expectedIndex <= 50 || (expectedIndex - 51) % 2 === 1 ? 'company' : 'orphan_pool');
  const u = (await pool.query('SELECT referred_by_user_id, referrer_id, invite_metadata FROM users WHERE id = $1', [id])).rows[0];
  assert.notStrictEqual(u.referred_by_user_id, excludedId);
  assert.notStrictEqual(u.referrer_id, excludedId);
  assert.notStrictEqual((u.invite_metadata || {}).companyInvite, true);
  return p;
}

test('excluded personal referrals before the first 50 count as organic users', async () => {
  const personal = await user({ personal: true });
  const before = await organicCount();
  const signed = await signup({ ref_code: personal.referral_code });
  const p = await assertOrganic(signed.id, before + 1, personal.id);
  assert.strictEqual(p.affiliate.parent_affiliate_id, company);
  assert.strictEqual((await placement(personal.id)).affiliates.length, 0);
});

test('legacy flows share the first-50 organic sequence and then split with the orphan pool', async () => {
  const current = (await pool.query(
    `SELECT COALESCE(MAX(next_index), 0)::int AS n FROM orphan_assignment_events
      WHERE affiliate_id = $1 AND destination IN ('company','orphan_pool') AND next_index IS NOT NULL`,
    [company]
  )).rows[0].n;

  for (let i = current + 1; i <= 50; i++) {
    const u = await user();
    if (i === 2 || i === 50) {
      const r = await call('POST', '/api/affiliate/join', { email: u.email, accept_terms: true });
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    } else {
      await require('../modules/mod_affiliate/legacy-placement').enroll(pool, u.id);
    }
    const p = await placement(u.id);
    assert.strictEqual(p.event.destination, 'company', `organic ${i}`);
    assert.strictEqual(p.event.next_index, i);
    assert.strictEqual(p.affiliate.parent_affiliate_id, company);
  }

  const companyInvite = await user({ metadata: { pool: 'founder' } });
  const invited = await call('POST', '/api/affiliate/join', { email: companyInvite.email, accept_terms: true });
  assert.strictEqual(invited.status, 200, JSON.stringify(invited.data));
  assert.strictEqual((await placement(companyInvite.id)).event.destination, 'company');
  assert.strictEqual((await placement(companyInvite.id)).event.next_index, null);

  const fiftyFirst = await signup();
  assert.strictEqual(fiftyFirst.event.destination, 'orphan_pool');
  assert.strictEqual(fiftyFirst.event.next_index, 51);

  const fiftySecond = await user();
  await pool.query(`INSERT INTO orphan_pool (user_id, status) VALUES ($1, 'waiting_upgrade')`, [fiftySecond.id]);
  // The upgrade path is exercised through the shared adapter below.
  const upgraded = await require('../modules/mod_affiliate/legacy-placement').place(pool, fiftySecond.id);
  assert.strictEqual(upgraded.destination, 'company');
  assert.strictEqual((await placement(fiftySecond.id)).event.next_index, 52);

  const referrer = await user({ affiliate: true });
  const referred = await user({ referrer: referrer.id });
  const r = await call('POST', '/api/affiliate/join', { email: referred.email, accept_terms: true });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual((await placement(referred.id)).affiliate.parent_affiliate_id, referrer.affiliate);
});

test('admin and personal accounts do not receive automatically created affiliate profiles', async () => {
  const accounts = [
    await user({ admin: true }),
    await user({ personal: true }),
    await user({ email: 'ecci2760f@gmail.com' })
  ];
  const creator = await user();
  await pool.query('UPDATE users SET is_creator = TRUE WHERE id = $1', [creator.id]);
  accounts.push(creator);

  for (const u of accounts) {
    const dashboard = await call('GET', `/api/affiliate/dashboard?email=${encodeURIComponent(u.email)}`);
    assert.strictEqual(dashboard.status, 404, JSON.stringify(dashboard.data));
    const tree = await call('GET', `/api/affiliate/tier-tree?email=${encodeURIComponent(u.email)}`);
    assert.strictEqual(tree.status, 404, JSON.stringify(tree.data));

    const join = await call('POST', '/api/affiliate/join', { email: u.email, accept_terms: true });
    assert.strictEqual(join.status, 403, JSON.stringify(join.data));

    const cookie = await login(u);
    const sovereign = await call('GET', '/api/affiliate/sovereign-dashboard', undefined, cookie);
    assert.strictEqual(sovereign.status, 200, JSON.stringify(sovereign.data));
    assert.strictEqual(sovereign.data.is_affiliate, false);

    const future = await call('POST', '/api/future-generations/join', {}, cookie);
    assert.strictEqual(future.status, 403, JSON.stringify(future.data));
    const graduate = await call('POST', '/api/affiliate/graduate', { signature_name: 'Excluded User' }, cookie);
    assert.strictEqual(graduate.status, 403, JSON.stringify(graduate.data));
    const partner = await call('POST', '/api/mod_affiliate/register', { userId: u.id }, cookie);
    assert.strictEqual(partner.status, 403, JSON.stringify(partner.data));

    const p = await placement(u.id);
    assert.strictEqual(p.affiliates.length, 0);
    assert.strictEqual(p.events.length, 0);
  }

  // Existing records are preserved.
  const existing = await user({ admin: true, affiliate: true });
  const r = await call('GET', `/api/affiliate/dashboard?email=${encodeURIComponent(existing.email)}`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual((await placement(existing.id)).affiliates.length, 1);

  const member = await user();
  const dashboard = await call('GET', `/api/affiliate/dashboard?email=${encodeURIComponent(member.email)}`);
  assert.strictEqual(dashboard.status, 200, JSON.stringify(dashboard.data));
  assert.strictEqual((await placement(member.id)).events.length, 1);
});

test('legacy upgrades and admin placement preserve shared referral rules', async () => {
  const vm = require('vm');
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = source.indexOf('async function processOrphanUpgrade(');
  const end = source.indexOf('// ─── GHOST SLOT CREATION', start);
  assert.ok(start >= 0 && end > start);
  const upgrade = vm.runInNewContext(source.slice(start, end) + '\nprocessOrphanUpgrade', {
    pool, console, require: (name) => require(path.join(root, name))
  });

  const referrer = await user({ affiliate: true });
  const waiting = await user({ referrer: referrer.id });
  await pool.query(`INSERT INTO orphan_pool (user_id, status) VALUES ($1, 'waiting_upgrade')`, [waiting.id]);
  await upgrade(waiting.id);
  assert.strictEqual((await placement(waiting.id)).affiliate.parent_affiliate_id, referrer.affiliate);
  assert.strictEqual((await placement(waiting.id)).event.destination, 'affiliate');

  const organic = await user();
  await pool.query(`INSERT INTO orphan_pool (user_id, status) VALUES ($1, 'waiting_upgrade')`, [organic.id]);
  await upgrade(organic.id);
  const organicPlacement = await placement(organic.id);
  assert.strictEqual(organicPlacement.events.length, 1);
  assert.strictEqual(organicPlacement.event.next_index, 54);

  const creator = await user();
  await pool.query('UPDATE users SET is_creator = TRUE WHERE id = $1', [creator.id]);
  const cookie = await login(creator);
  const other = await user({ affiliate: true });
  const recruit = await user();
  const r = await call('POST', '/api/admin/legacy-placement', {
    recruit_user_id: recruit.id,
    enroller_user_id: referrer.id,
    placement_parent_id: other.affiliate
  }, cookie);
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual((await placement(recruit.id)).affiliate.parent_affiliate_id, referrer.affiliate);

  const conflict = await user({ referrer: other.id });
  const denied = await call('POST', '/api/admin/legacy-placement', {
    recruit_user_id: conflict.id,
    enroller_user_id: referrer.id,
    placement_parent_id: other.affiliate
  }, cookie);
  assert.strictEqual(denied.status, 409, JSON.stringify(denied.data));
});

test('excluded personal referrals after 50 split with the orphan pool while admin referrals stay with the company', async () => {
  const router = require('../modules/mod_affiliate/orphan-router');
  const personal = await user({ personal: true });
  const admin = await user({ admin: true });

  let count = await organicCount();
  const signed = await signup({ ref_code: personal.referral_code });
  await assertOrganic(signed.id, ++count, personal.id);

  const adminSignup = await signup({ ref_code: admin.referral_code });
  assert.strictEqual(adminSignup.event.destination, 'company');
  assert.strictEqual(adminSignup.event.next_index, null);
  assert.strictEqual(adminSignup.affiliate.parent_affiliate_id, company);

  const savedAdmin = await user({ referrer: admin.id });
  await router.routeOrphanUser(pool, { newUserId: savedAdmin.id });
  assert.strictEqual((await placement(savedAdmin.id)).event.destination, 'company');
  assert.strictEqual((await placement(savedAdmin.id)).event.next_index, null);

  const allowlisted = await user({ email: 'admin@factsmoney.com' });
  const allowlistedSignup = await user({ referrer: allowlisted.id });
  await router.routeOrphanUser(pool, { newUserId: allowlistedSignup.id });
  assert.strictEqual((await placement(allowlistedSignup.id)).event.next_index, null);
  assert.strictEqual((await placement(allowlistedSignup.id)).event.destination, 'company');
  assert.strictEqual(await organicCount(), count);

  const variants = [
    { sql: "UPDATE users SET is_affiliate_disabled = TRUE WHERE id = $1" },
    { sql: "UPDATE users SET affiliate_tier = 'EXCLUDED' WHERE id = $1" },
    { sql: "UPDATE users SET income_programs_blocked = TRUE WHERE id = $1" },
    { sql: "UPDATE users SET is_admin = TRUE, is_affiliate_disabled = TRUE WHERE id = $1" },
    { sql: "UPDATE users SET is_admin = TRUE, affiliate_tier = 'EXCLUDED' WHERE id = $1" }
  ];
  const destinations = new Set([signed.event.destination]);
  for (const variant of variants) {
    const referrer = await user({ affiliate: true });
    await pool.query(variant.sql, [referrer.id]);
    const byCode = await user();
    await require('../modules/mod_affiliate/legacy-placement').place(pool, byCode.id, { refCode: referrer.referral_code });
    destinations.add((await assertOrganic(byCode.id, ++count, referrer.id)).event.destination);

    const saved = await user({ referrer: referrer.id });
    await pool.query('UPDATE users SET referrer_id = $1 WHERE id = $2', [referrer.id, saved.id]);
    await router.routeOrphanUser(pool, { newUserId: saved.id });
    destinations.add((await assertOrganic(saved.id, ++count, referrer.id)).event.destination);
  }
  assert.deepStrictEqual([...destinations].sort(), ['company', 'orphan_pool']);

  // An admin blocked only from income programs remains an admin referrer.
  const blockedAdmin = await user({ admin: true });
  await pool.query('UPDATE users SET income_programs_blocked = TRUE WHERE id = $1', [blockedAdmin.id]);
  const blockedAdminChild = await user({ referrer: blockedAdmin.id });
  await router.routeOrphanUser(pool, { newUserId: blockedAdminChild.id });
  assert.strictEqual((await placement(blockedAdminChild.id)).event.next_index, null);
  assert.strictEqual((await placement(blockedAdminChild.id)).event.destination, 'company');

  // A company-issued seat remains a company invitation.
  const seat = await user({ metadata: { pool: 'founder' } });
  await router.routeOrphanUser(pool, { newUserId: seat.id, refCode: personal.referral_code });
  assert.strictEqual((await placement(seat.id)).event.destination, 'company');
  assert.strictEqual((await placement(seat.id)).event.next_index, null);

  // React registration also uses the organic split.
  const react = await user({ metadata: { reactAffiliatePlacement: { status: 'pending', refCode: personal.referral_code } } });
  const result = await require('../modules/mod_affiliate/react-registration').completeReactPlacement(
    pool, react.id, (args) => router.routeOrphanUser(pool, args)
  );
  // This fixture has no default allocation categories; verify the placement itself.
  assert.strictEqual(result.referredByCode, null);
  await assertOrganic(react.id, ++count, personal.id);

  // Existing assignments are preserved.
  const previous = await user();
  await pool.query(
    `INSERT INTO orphan_assignment_events
       (affiliate_id, new_user_id, assigned_to_id, tier_level, destination, split_label, next_index, created_at)
     VALUES ($1, $2, $1, 1, 'company', 'company', NULL, NOW())`,
    [company, previous.id]
  );
  await pool.query('UPDATE users SET referred_by_user_id = $1 WHERE id = $2', [personal.id, previous.id]);
  await router.routeOrphanUser(pool, { newUserId: previous.id });
  assert.strictEqual((await placement(previous.id)).event.next_index, null);
  assert.strictEqual(
    (await pool.query('SELECT referred_by_user_id FROM users WHERE id = $1', [previous.id])).rows[0].referred_by_user_id,
    personal.id
  );

  assert.strictEqual(await organicCount(), count);
  assert.strictEqual((await placement(personal.id)).affiliates.length, 0);
});
