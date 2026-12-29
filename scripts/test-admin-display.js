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



before(async () => {
  pgBin = findPostgresBin();
  if (!pgBin) throw new Error('Local PostgreSQL binaries are required for admin invite tests.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-invites-pg-'));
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

  await pool.query(fs.readFileSync(path.join(root, 'db', '004_users_cohort_attributes.sql'), 'utf8'));
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS last_login TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS relationship_tag TEXT DEFAULT 'STANDARD',
      ADD COLUMN IF NOT EXISTS is_affiliate_disabled BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS affiliate_tier TEXT,
      ADD COLUMN IF NOT EXISTS income_programs_blocked BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS promo_code_used TEXT,
      ADD COLUMN IF NOT EXISTS promo_grace_expired BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS trial_expires_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS paid_until TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS is_beta_tester BOOLEAN DEFAULT TRUE
  `);
  const users = await pool.query(`
    INSERT INTO users (email, password_hash, is_admin, name)
    VALUES ('admin-test@example.test', 'existing', TRUE, 'Local Admin'),
           ('member-test@example.test', 'existing', FALSE, 'Member')
    RETURNING id
  `);
  [adminId, memberId] = users.rows.map((r) => r.id);

  const app = express();
  app.use(express.json());
  app.set('db', pool);
  app.use((req, res, next) => {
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

async function createUser(label, options = {}) {
  seq++;
  const email = `${label}${seq}@example.test`;
  const result = await pool.query(
    `INSERT INTO users (email, name, password_hash, invite_metadata, cohort, created_at, last_login)
     VALUES ($1, $2, 'existing', $3::jsonb, $4, NOW() - INTERVAL '12 months', NOW() - INTERVAL '8 months')
     RETURNING *`,
    [email, Object.prototype.hasOwnProperty.call(options, 'name') ? options.name : label,
      JSON.stringify(options.meta || {}), options.cohort || 'STANDARD']
  );
  return result.rows[0];
}

const vm = require('vm');

async function compareCounts(expected) {
  const beta = await request('GET', '/api/admin/beta-pool', undefined, adminId);
  const invites = await request('GET', '/api/admin/invite-codes', undefined, adminId);
  assert.strictEqual(beta.status, 200, JSON.stringify(beta.data));
  assert.strictEqual(invites.status, 200, JSON.stringify(invites.data));
  for (const response of [beta, invites]) {
    for (const [key, value] of Object.entries(expected)) {
      assert.strictEqual(response.data[key], value, `${key}: ${JSON.stringify(response.data).slice(0, 500)}`);
    }
    assert.ok(response.data.codes.every((code) => /^P100-/i.test(code.code)));
  }
  for (const key of ['available', 'assigned', 'used', 'active']) {
    assert.strictEqual(beta.data[key], invites.data[key], key);
  }
  return { beta: beta.data, invites: invites.data };
}

function frontend(data = {}) {
  const html = fs.readFileSync(path.join(root, 'public', 'admin.html'), 'utf8');
  const start = html.indexOf('    function inviteHasRecipient(invite) {');
  const end = html.indexOf('    async function recallPrime100Code(code, sentTo) {');
  assert.ok(start >= 0 && end > start);
  const elements = {};
  for (const id of ['poolCodesBody', 'pool-available', 'pool-assigned', 'pool-signed-up',
    'masterCodesBody', 'targetedInvitesBody', 'lineageBody', 'founderCodesBody', 'betaLetters']) {
    elements[id] = { innerHTML: '', textContent: '' };
  }
  const context = {
    document: { getElementById: (id) => elements[id] || null },
    window: {},
    console,
    adminJson: async (url) => url === '/api/admin/tracking'
      ? { success: true, ...data.tracking }
      : { success: true, ...data },
    escHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    codeRowEliteBusinessButtons: () => '',
    formatCodeAccountType: (value) => value || '—'
  };
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  const trackingStart = html.indexOf('    async function loadBetaInviteTracking() {');
  const trackingEnd = html.indexOf('    async function setIncomeEligibility(', trackingStart);
  assert.ok(trackingStart >= 0 && trackingEnd > trackingStart);
  vm.runInContext(html.slice(trackingStart, trackingEnd), context);
  return { context, elements };
}

test('admin invite endpoints reject anonymous and non-admin requests', async () => {
  for (const url of ['/api/admin/beta-pool', '/api/admin/invite-codes', '/api/admin/tracking']) {
    assert.strictEqual((await request('GET', url)).status, 401);
    assert.strictEqual((await request('GET', url, undefined, memberId)).status, 403);
  }
});

test('both admin endpoints count assignments consistently and exclude launch codes', async () => {
  await pool.query(`
    INSERT INTO invite_codes (code, status, created_by, assigned_name)
    VALUES ('FIN-REV-DISPLAY', 'ACTIVE', 'admin', 'Launch Recipient')
  `);
  await require('../lib/inviteCodes').ensureSharedInvitePool(pool, 'admin');
  const initial = await compareCounts({ available: 100, assigned: 0, used: 0, active: 100 });
  const codes = initial.beta.codes.map((c) => c.code);

  await pool.query(
    `UPDATE invite_codes SET assigned_email = 'email@example.test' WHERE code = $1`, [codes[0]]);
  await compareCounts({ available: 99, assigned: 1, used: 0 });

  await pool.query(
    `UPDATE invite_codes SET assigned_name = 'Name Only' WHERE code = $1`, [codes[1]]);
  await pool.query(
    `UPDATE invite_codes SET assigned_name = '   ', assigned_email = '' WHERE code = $1`, [codes[2]]);
  await pool.query(
    `UPDATE invite_codes SET status = 'USED', used_by = $2, used_at = NOW(),
       assigned_name = 'Used Recipient' WHERE code = $1`, [codes[3], String(memberId)]);
  await pool.query(
    `UPDATE invite_codes SET status = 'REVOKED', assigned_email = 'revoked@example.test'
     WHERE code = $1`, [codes[4]]);
  await compareCounts({ available: 96, assigned: 2, used: 1, active: 98 });
  const generated = await request('POST', '/api/admin/invite-codes/generate', {}, adminId);
  assert.strictEqual(generated.status, 200, JSON.stringify(generated.data));

  const result = await compareCounts({ available: 98, assigned: 2, used: 1, active: 100 });
  assert.strictEqual(result.invites.revoked, 1);
  const byCode = Object.fromEntries(result.beta.codes.map((c) => [c.code, c]));
  assert.strictEqual(byCode[codes[0]].status, 'assigned');
  assert.strictEqual(byCode[codes[1]].status, 'assigned');
  assert.strictEqual(byCode[codes[2]].status, 'available');
  assert.strictEqual(byCode[codes[3]].status, 'signed_up');
  assert.strictEqual(byCode[codes[4]].status, 'revoked');

  for (const data of [result.beta, result.invites]) {
    const { context, elements } = frontend({ codes: data.codes });
    const beforeRows = JSON.stringify(data.codes);
    await context.loadBetaPool();
    assert.strictEqual(elements['pool-assigned'].textContent, 2);
    assert.strictEqual(elements['pool-available'].textContent, 98);
    assert.strictEqual(elements['pool-signed-up'].textContent, 1);
    assert.match(elements.poolCodesBody.innerHTML, /badge-blue">Assigned/);
    assert.match(elements.poolCodesBody.innerHTML, /badge-green">Used/);
    assert.match(elements.poolCodesBody.innerHTML, /badge-red">Revoked/);
    assert.strictEqual(JSON.stringify(data.codes), beforeRows);
  }

  const launch = await pool.query("SELECT status, assigned_name FROM invite_codes WHERE code = 'FIN-REV-DISPLAY'");
  assert.deepStrictEqual(launch.rows, [{ status: 'ACTIVE', assigned_name: 'Launch Recipient' }]);

  const recalled = await request('POST', '/api/admin/invite-codes/recall',
    { code: codes[1], pool: 'hundred' }, adminId);
  assert.strictEqual(recalled.status, 200, JSON.stringify(recalled.data));
  await compareCounts({ available: 99, assigned: 1, used: 1 });
});

test('empty invite lists return zero counts and render empty fallback counts', async () => {
  const source = fs.readFileSync(path.join(root, 'routes', 'admin.js'), 'utf8');
  const start = source.indexOf('function inviteCodeHasRecipient(code) {');
  const end = source.indexOf("// Generate / top up the shared list", start);
  const betaStart = source.indexOf("router.get('/beta-pool'");
  const betaEnd = source.indexOf('// Emails a shared ACTIVE code.', betaStart);
  assert.ok(start >= 0 && end > start && betaStart >= 0 && betaEnd > betaStart);
  const handlers = {};
  const context = {
    require(name) {
      if (name === '../lib/accountType') return { attachAccountTypesToInviteCodes: async (db, codes) => codes };
      if (name === '../lib/inviteCodeUsers') return { attachInviteCodeRedeemers: async (db, codes) => codes };
      throw new Error('Unexpected module: ' + name);
    },
    router: { get(url, auth, handler) { handlers[url] = handler; } },
    requireAdmin() {},
    getDb() { return pool; },
    loadAdminUser: async () => ({}),
    adminCreatedBy: () => 'admin',
    readInviteCodes: async () => [],
    readPrime100BetaInvites: async () => [],
    appBaseUrl: () => 'http://localhost',
    signupUrlForCode: () => '',
    INVITE_STATUS: require('../lib/inviteCodes').INVITE_STATUS,
    ADMIN_POOL_SIZE: 100,
    INVITE_CODE_PREFIX: 'P100',
    console
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end) + '\n' + source.slice(betaStart, betaEnd), context);
  for (const url of ['/beta-pool', '/invite-codes']) {
    let data;
    await handlers[url]({ query: {} }, { json(value) { data = value; } });
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.available, 0);
    assert.strictEqual(data.assigned, 0);
    assert.strictEqual(data.used, 0);
  }
  const { context: ui, elements } = frontend({ codes: [] });
  await ui.loadBetaPool();
  assert.strictEqual(elements['pool-assigned'].textContent, 0);
  assert.strictEqual(elements['pool-available'].textContent, 0);
  assert.match(elements.poolCodesBody.innerHTML, /No codes yet/);
});

test('Founder, Prime 100, targeted, and cohort invites render consistent display badges', async () => {
  const time = '2026-12-01T18:00:00.000Z';
  const { context, elements } = frontend({
    tracking: {
      founderCodes: [
        { code: 'FOUNDER-AVAILABLE', status: 'available' },
        { code: 'FOUNDER-NAMED', status: 'available', sent_to_name: 'Named Recipient' },
        { code: 'FOUNDER-CLAIMED', status: 'available', claimed_by_user_id: null, claimed_at: time },
        { code: 'FOUNDER-REVOKED', status: 'available', recipient_metadata: { status: 'revoked' } }
      ],
      targetedInvites: [
        { id: 1, code: 'TARGET-AVAILABLE', max_uses: 1, uses_count: 0 },
        { id: 2, code: 'TARGET-ASSIGNED', sent_to_name: 'Recipient', max_uses: 1, uses_count: 0 },
        { id: 3, code: 'TARGET-CLAIMED', claimed_at: time, claimed_by_user_id: null, max_uses: 1, uses_count: 0 },
        { id: 4, code: 'TARGET-USER', claimed_by_user_id: 42, claimed_at: time, max_uses: 1, uses_count: 1 },
        { id: 5, code: 'TARGET-REVOKED', recipient_metadata: '{"status":"REVOKED"}', max_uses: 1, uses_count: 0 }
      ]
    }
  });
  const status = (invite, cohort = false) => context.inviteDisplayStatus(invite, cohort)[0];
  assert.strictEqual(status({ status: 'ACTIVE' }), 'Available');
  assert.strictEqual(status({ status: 'ACTIVE', assignedName: 'Name' }), 'Assigned');
  assert.strictEqual(status({ status: 'USED' }), 'Used');
  assert.strictEqual(status({ status: 'revoked', inviteStatus: 'REVOKED' }), 'Revoked');
  assert.strictEqual(status({ status: 'ACTIVE', usedAt: time }), 'Used');

  const used = context.inviteDisplayBadge({ status: 'USED', used_by_name: '<Alice>', usedBy: '7', usedAt: time });
  assert.match(used, /&lt;Alice&gt;/);
  assert.match(used, /User #7/);
  assert.ok(used.includes(new Date(time).toLocaleString()));

  await context.loadBetaInviteTracking();
  const labels = (html) => [...html.matchAll(/invite-status-badge [^"]+">([^<]+)</g)].map((m) => m[1]);
  assert.deepStrictEqual(labels(elements.founderCodesBody.innerHTML), ['Available', 'Assigned', 'Used', 'Revoked']);
  assert.deepStrictEqual(labels(elements.targetedInvitesBody.innerHTML), ['Available', 'Assigned', 'Used', 'Used', 'Revoked']);
  assert.match(elements.targetedInvitesBody.innerHTML, /User #42/);
  assert.ok(elements.founderCodesBody.innerHTML.includes(new Date(time).toLocaleString()));

  assert.strictEqual(status({ status: 'CLAIMED' }, true), 'Claimed — awaiting signature');
  assert.strictEqual(status({ status: 'SIGNED' }, true), 'Signed');
  assert.strictEqual(status({ status: 'EXPIRED' }, true), 'Expired');
  assert.strictEqual(status({ status: 'REVOKED' }, true), 'Revoked');
});

test('certification migration defaults users to uncertified and cleanup retains certified users', async () => {
  const migration = require('../migrations/20261227163000_users_is_facts_certified');
  assert.strictEqual(migration, require('../modules/mod_affiliate/migrations/20261227163000_users_is_facts_certified'));
  const certified = await createUser('certified');
  const ordinary = await createUser('ordinary');
  await pool.query('ALTER TABLE users DROP COLUMN IF EXISTS is_facts_certified');
  const client = await pool.connect();
  try {
    await migration.up(client);
    const defaults = await pool.query(
      'SELECT is_facts_certified FROM users WHERE id = ANY($1::int[])', [[certified.id, ordinary.id]]);
    assert.deepStrictEqual(defaults.rows.map((r) => r.is_facts_certified), [false, false]);
    await pool.query('UPDATE users SET is_facts_certified = TRUE WHERE id = $1', [certified.id]);
    await migration.up(client);
    await require('../migrations/20261227143000_affiliate_registration_placement').up(client);
    await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(client);
    await require('../migrations/20261030150000_partners_affiliate_referrals_milestones').up(client);
    await require('../migrations/20261213080000_linked_business_personal_workspaces').up(client);
    await client.query(`CREATE TABLE IF NOT EXISTS bank_accounts (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL
    )`);
  } finally {
    client.release();
  }
  const saved = await pool.query('SELECT is_facts_certified FROM users WHERE id = $1', [certified.id]);
  assert.strictEqual(saved.rows[0].is_facts_certified, true);

  const { savedDataRetention } = require('../lib/inactiveCleanupSavedData');
  assert.strictEqual(await savedDataRetention(pool, certified), 'public.users');
  assert.strictEqual(await savedDataRetention(pool, ordinary), null);

  const { runInactiveFreeAccountCleanup } = require('../lib/inactiveFreeAccountCleanup');
  const dry = await runInactiveFreeAccountCleanup(pool, { execute: false, log() {} });
  assert.strictEqual(dry.errors, 0);
  const candidates = new Set(dry.candidatesDetail.map((c) => c.id));
  assert.ok(!candidates.has(certified.id));
  assert.ok(candidates.has(ordinary.id));

  const deleted = [];
  const simulated = {
    async connect() {
      const c = await pool.connect();
      return {
        async query(sql, params) {
          if (/^\s*DELETE FROM users/i.test(sql)) {
            deleted.push(Number(params[0]));
            return { rowCount: 1, rows: [] };
          }
          return c.query(sql, params);
        },
        release() { c.release(); }
      };
    }
  };
  const executed = await runInactiveFreeAccountCleanup(simulated, { execute: true, log() {} });
  assert.strictEqual(executed.errors, 0);
  assert.ok(!deleted.includes(certified.id));
  assert.ok(deleted.includes(ordinary.id));
});

test('affiliate phase-status returns the migrated certification value', async () => {
  const user = await createUser('phase');
  await pool.query('INSERT INTO affiliates (user_id, email) VALUES ($1, $2)', [user.id, user.email]);
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = source.indexOf("app.get('/api/affiliate/phase-status'");
  const end = source.indexOf('// Enter orphan queue', start);
  assert.ok(start >= 0 && end > start);
  let handler;
  const errors = [];
  vm.runInNewContext(source.slice(start, end), {
    app: { get(url, fn) { handler = fn; } },
    pool,
    checkLegDepth: async () => ({ maxDepth: 0 }),
    getOrphanSlotForPhase: () => null,
    console: { error(...args) { errors.push(args); } }
  });
  async function call() {
    let status = 200;
    let data;
    const res = {
      status(value) { status = value; return res; },
      json(value) { data = value; return res; }
    };
    await handler({ query: { email: user.email } }, res);
    return { status, data };
  }
  let result = await call();
  assert.strictEqual(result.status, 200, errors.map((e) => e.map(String).join(' ')).join('\n'));
  assert.strictEqual(result.data.is_facts_certified, false);
  await pool.query('UPDATE users SET is_facts_certified = TRUE WHERE id = $1', [user.id]);
  result = await call();
  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.data.is_facts_certified, true);
});

test('server-rendered and exported React pages no longer request the missing error-logging script', () => {
  const { injectInactivityGuard } = require('../lib/inactivityPageGuard');
  const html = injectInactivityGuard('<html><body><p>Register</p></body></html>', '/register');
  const layout = fs.readFileSync(path.join(root, 'web', 'app', 'layout.tsx'), 'utf8');
  assert.ok(!html.includes('/js/live-error-log.js'));
  assert.ok(!layout.includes('/js/live-error-log.js'));
  assert.ok(html.includes('/report-issue.js'));
  assert.ok(layout.includes('/report-issue.js'));
});
