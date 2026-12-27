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

async function packet(code, cohort, email, status = 'PENDING', sender = adminId) {
  const result = await pool.query(
    `INSERT INTO cohort_invites (code, cohort_type, invited_name, invited_email, status, invited_by_user_id)
     VALUES ($1, $2, 'Invited Person', $3, $4, $5) RETURNING *`,
    [code, cohort, email, status, sender]
  );
  return result.rows[0];
}

function renderPrimeRows(codes) {
  const vm = require('vm');
  const html = fs.readFileSync(path.join(root, 'public', 'admin.html'), 'utf8');
  const start = html.indexOf('    function inviteHasRecipient(invite) {');
  const end = html.indexOf('    async function recallPrime100Code(code, sentTo) {');
  assert.ok(start >= 0 && end > start);
  const body = { innerHTML: '' };
  const elements = { poolCodesBody: body };
  const context = {
    document: { getElementById: (id) => elements[id] || null },
    window: {},
    POOL_STATUS_LABELS: { ACTIVE: 'Available', USED: 'Used', REVOKED: 'Revoked' },
    adminJson: async () => ({ success: true, codes }),
    escHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    codeRowEliteBusinessButtons: () => '',
    formatCodeAccountType: (value) => value || '—'
  };
  vm.createContext(context);
  vm.runInContext(html.slice(start, end), context);
  return context.loadBetaPool().then(() => {
    const result = {};
    for (const row of body.innerHTML.split('</tr>')) {
      const match = row.match(/<code>(.*?)<\/code>/);
      if (match) result[match[1]] = row.split('</td>')[3].replace(/^<td>/, '');
    }
    return result;
  });
}

test('Prime 100 Used By resolves the redeeming user and preserves stored IDs and counts', async () => {
  const full = await createUser('full', { name: 'Alice <Admin>' });
  const emailOnly = await createUser('email', { name: null });
  const nameOnly = await createUser('name', { name: 'Name Only' });
  await pool.query("UPDATE users SET email = '' WHERE id = $1", [nameOnly.id]);
  const legacy = await createUser('legacy', { name: 'Legacy Person' });
  const empty = await createUser('empty', { name: '' });
  await pool.query("UPDATE users SET email = ' ' WHERE id = $1", [empty.id]);

  const rows = [
    ['P100-FULL', 'USED', String(full.id)],
    ['P100-EMAIL', 'USED', String(emailOnly.id)],
    ['P100-NAME', 'USED', String(nameOnly.id)],
    ['P100-LEGACY', 'USED', legacy.email.toUpperCase()],
    ['P100-MISSING', 'USED', '99999999'],
    ['P100-EMPTY', 'USED', String(empty.id)],
    ['P100-ASSIGNED', 'ACTIVE', null],
    ['FIN-REV-HIDDEN', 'USED', String(full.id)]
  ];
  for (const [code, status, usedBy] of rows) {
    await pool.query(
      `INSERT INTO invite_codes (code, status, created_by, used_by, assigned_email, assigned_name)
       VALUES ($1, $2, 'admin', $3, 'assigned@example.test', 'Assigned Person')`,
      [code, status, usedBy]
    );
  }

  await require('../lib/inviteCodes').ensureSharedInvitePool(pool, 'admin');
  const response = await request('GET', '/api/admin/invite-codes', undefined, adminId);
  assert.strictEqual(response.status, 200);
  const byCode = Object.fromEntries(response.data.codes.map((c) => [c.code, c]));
  assert.strictEqual(byCode['P100-FULL'].usedBy, String(full.id));
  assert.strictEqual(byCode['P100-FULL'].used_by_name, 'Alice <Admin>');
  assert.strictEqual(byCode['P100-FULL'].used_by_email, full.email);
  assert.strictEqual(byCode['FIN-REV-HIDDEN'], undefined);
  assert.strictEqual(response.data.used, 6);
  assert.strictEqual(response.data.assigned, 1);
  assert.strictEqual(response.data.available, 99);

  const rendered = await renderPrimeRows(response.data.codes);
  assert.strictEqual(rendered['P100-FULL'], `Alice &lt;Admin&gt;<br><small>${full.email}</small>`);
  assert.strictEqual(rendered['P100-EMAIL'], emailOnly.email);
  assert.strictEqual(rendered['P100-NAME'], 'Name Only');
  assert.strictEqual(rendered['P100-LEGACY'], `Legacy Person<br><small>${legacy.email}</small>`);
  assert.strictEqual(rendered['P100-MISSING'], 'Unknown user');
  assert.strictEqual(rendered['P100-EMPTY'], 'Unknown user');
  assert.strictEqual(rendered['P100-ASSIGNED'], '—');

  const { attachInviteCodeRedeemers } = require('../lib/inviteCodeUsers');
  const original = [{ code: 'P100-FAIL', status: 'USED', usedBy: '12' }];
  const warn = console.warn;
  console.warn = () => {};
  try {
    const fallback = await attachInviteCodeRedeemers({ query: async () => { throw new Error('unavailable'); } }, original);
    assert.deepStrictEqual(fallback, original);
    assert.strictEqual((await renderPrimeRows(fallback))['P100-FAIL'], 'Unknown user');
  } finally {
    console.warn = warn;
  }
});

test('cohort packet listing requires an administrator and is read-only', async () => {
  const url = '/api/invites/admin/packets';
  assert.strictEqual((await request('GET', url)).status, 401);
  assert.strictEqual((await request('GET', url, undefined, memberId)).status, 403);
  const empty = await request('GET', url, undefined, adminId);
  assert.strictEqual(empty.status, 200);
  assert.deepStrictEqual(empty.data.invites, []);

  const claimant = await createUser('claimant', { name: 'Actual Claimant' });
  const claimed = await packet('P100-CLAIM1', 'PRIME100', 'different@example.test');
  await require('../lib/inviteCodes').bindCohortInviteToUser(pool, claimed.id, claimant.id, claimant.email);
  await packet('FND-PEND01', 'FOUNDER', 'pending@example.test');
  const expired = await packet('FND-EXP001', 'FOUNDER', 'expired@example.test');
  await pool.query("UPDATE cohort_invites SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1", [expired.id]);
  await packet('P100-REV001', 'PRIME100', 'revoked@example.test', 'REVOKED');
  await packet('FIN-REV-COHORT', 'PRIME100', 'launch@example.test');

  const signer = await createUser('signer', { name: 'Signed Person' });
  const signed = await packet('FND-SIGN01', 'FOUNDER', signer.email, 'SIGNED');
  await pool.query(
    `INSERT INTO cohort_agreements_signed
       (invite_id, user_id, cohort_type, full_legal_name, signer_email, agreement_version, agreement_text, signature_text)
     VALUES ($1, $2, 'FOUNDER', 'Signed Person', $3, 'test', 'agreement', 'Signed Person')`,
    [signed.id, signer.id, signer.email]
  );

  const beforeRows = (await pool.query('SELECT * FROM cohort_invites ORDER BY id')).rows;
  const response = await request('GET', url, undefined, adminId);
  assert.strictEqual(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const byCode = Object.fromEntries(response.data.invites.map((i) => [i.code, i]));
  assert.deepStrictEqual(Object.keys(byCode).sort(),
    ['FND-EXP001', 'FND-PEND01', 'FND-SIGN01', 'P100-CLAIM1', 'P100-REV001']);
  assert.strictEqual(byCode['P100-CLAIM1'].status, 'CLAIMED');
  assert.strictEqual(byCode['P100-CLAIM1'].account.email, claimant.email);
  assert.strictEqual(byCode['FND-PEND01'].account, null);
  assert.strictEqual(byCode['FND-EXP001'].status, 'EXPIRED');
  assert.strictEqual(byCode['FND-SIGN01'].account.name, 'Signed Person');
  assert.deepStrictEqual((await pool.query('SELECT * FROM cohort_invites ORDER BY id')).rows, beforeRows);

  const { listAdminCohortInvites } = require('../modules/mod_cohort_invites/adminList');
  const missing = await listAdminCohortInvites({
    query: async () => ({ rows: [{ invites: false, agreements: false }] })
  });
  assert.deepStrictEqual(missing, []);
});

test('inactive unsigned Founder and Prime 100 accounts are retained without granting benefits', async () => {
  const { runInactiveFreeAccountCleanup } = require('../lib/inactiveFreeAccountCleanup');
  const cleanupClient = await pool.connect();
  try {
    await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(cleanupClient);
    await require('../migrations/20261030150000_partners_affiliate_referrals_milestones').up(cleanupClient);
    await require('../migrations/20261213080000_linked_business_personal_workspaces').up(cleanupClient);
    await cleanupClient.query(`CREATE TABLE IF NOT EXISTS bank_accounts (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL
    )`);
  } finally {
    cleanupClient.release();
  }
  const { requireSignedCohortGate } = require('../modules/mod_cohort_invites/handlers');
  const { resolveUserPlaid } = require('../modules/mod_plaid');

  const protectedUsers = [];
  for (const cohort of ['FOUNDER', 'PRIME100', 'PRIME_100']) {
    protectedUsers.push(await createUser('meta', { meta: { cohort } }));
  }
  protectedUsers.push(await createUser('founderpool', { meta: { pool: 'founder' } }));

  for (const cohort of ['FOUNDER', 'PRIME100']) {
    const user = await createUser('packet');
    const inv = await packet(`${cohort === 'FOUNDER' ? 'FND' : 'P100'}-OLD${user.id}`, cohort, user.email.toUpperCase());
    await pool.query("UPDATE cohort_invites SET expires_at = NOW() - INTERVAL '7 months', status = 'EXPIRED' WHERE id = $1", [inv.id]);
    protectedUsers.push(user);

    const other = await createUser('different');
    const bound = await packet(`${cohort === 'FOUNDER' ? 'FND' : 'P100'}-BND${other.id}`, cohort, `original${other.id}@example.test`);
    await require('../lib/inviteCodes').bindCohortInviteToUser(pool, bound.id, other.id, other.email);
    protectedUsers.push(other);
  }

  const shared = await createUser('shared');
  await pool.query(
    `INSERT INTO invite_codes (code, status, created_by, used_by) VALUES ('P100-CLEAN1', 'USED', 'admin', $1)`,
    [String(shared.id)]
  );
  protectedUsers.push(shared);

  const founder = await createUser('founder');
  await pool.query(
    `INSERT INTO beta_invites (code, recipient_metadata, claimed_by_user_id, uses_count)
     VALUES ('FOUNDER-CLEAN1', '{"pool":"founder"}', $1, 1)`,
    [founder.id]
  );
  protectedUsers.push(founder);
  protectedUsers.push(await createUser('signed', { cohort: 'FOUNDER' }));

  const ordinary = await createUser('ordinary');
  const launch = await createUser('launch', { meta: { pool: 'official_launch', officialLaunchCode: 'FIN-REV-CLEAN1' } });
  await pool.query(
    `INSERT INTO invite_codes (code, status, created_by, used_by) VALUES ('FIN-REV-CLEAN1', 'USED', 'admin', $1)`,
    [String(launch.id)]
  );
  const master = await createUser('master', { meta: { pool: 'admin', letter: 'master' } });
  const revoked = await createUser('revoked');
  await packet('P100-REVCLEAN', 'PRIME100', revoked.email, 'REVOKED');
  const assigned = await createUser('assigned');
  await pool.query(
    `INSERT INTO invite_codes (code, status, created_by, assigned_email)
     VALUES ('P100-ASSIGNCLEAN', 'ACTIVE', 'admin', $1)`,
    [assigned.email]
  );

  const ids = protectedUsers.map((u) => u.id);
  const beforeUsers = (await pool.query('SELECT * FROM users WHERE id = ANY($1::int[]) ORDER BY id', [ids])).rows;
  const dry = await runInactiveFreeAccountCleanup(pool, { execute: false, log() {} });
  assert.strictEqual(dry.errors, 0);
  const candidates = new Set(dry.candidatesDetail.map((c) => c.id));
  for (const user of protectedUsers) assert.ok(!candidates.has(user.id), `protected ${user.email}`);
  for (const user of [ordinary, launch, master, revoked, assigned]) {
    assert.ok(candidates.has(user.id), `eligible ${user.email}`);
  }

  // Simulate deletion and add an invite between the initial scan and the recheck.
  const deleted = [];
  let raceChecks = 0;
  const simulated = {
    async connect() {
      const client = await pool.connect();
      return {
        async query(sql, params) {
          if (/^\s*DELETE FROM users/i.test(sql)) {
            deleted.push(params[0]);
            return { rowCount: 1, rows: [] };
          }
          if (/^\s*SELECT\s+id, email, name, plan/i.test(sql) && /WHERE id = \$1/.test(sql)
              && params[0] === ordinary.id && raceChecks++ === 0) {
            await client.query(
              `UPDATE users SET invite_metadata = '{"cohort":"PRIME100"}'::jsonb WHERE id = $1`,
              [ordinary.id]
            );
          }
          return client.query(sql, params);
        },
        release() { client.release(); }
      };
    }
  };
  const executed = await runInactiveFreeAccountCleanup(simulated, { execute: true, log() {} });
  assert.strictEqual(executed.errors, 0);
  assert.ok(!deleted.includes(ordinary.id));
  assert.ok(deleted.includes(launch.id));
  for (const id of ids) assert.ok(!deleted.includes(id));

  const afterUsers = (await pool.query('SELECT * FROM users WHERE id = ANY($1::int[]) ORDER BY id', [ids])).rows;
  assert.deepStrictEqual(afterUsers, beforeUsers);
  for (const user of protectedUsers.filter((u) => u.cohort === 'STANDARD')) {
    const row = afterUsers.find((u) => u.id === user.id);
    assert.strictEqual(row.subscription_waived, false);
    // Normal signup records metadata. The shared and Founder fixtures above
    // intentionally omit it to verify the independent redemption-table lookup.
    if (user.id !== shared.id && user.id !== founder.id) {
      const gate = await requireSignedCohortGate(pool, user.id);
      assert.strictEqual(gate.allowed, false, `unsigned gate ${user.email}`);
    }
    const { entitlement } = await resolveUserPlaid(pool, row);
    const ordinaryEntitlement = (await resolveUserPlaid(pool, launch)).entitlement;
    assert.deepStrictEqual(entitlement, ordinaryEntitlement, `Plaid entitlement for ${user.email}`);
  }
});

test('cleanup keeps an account when its invitation lookup fails', async () => {
  const { runInactiveFreeAccountCleanup } = require('../lib/inactiveFreeAccountCleanup');
  const user = await createUser('lookupfailure');
  const deleted = [];
  const failing = {
    async connect() {
      const client = await pool.connect();
      return {
        async query(sql, params) {
          if (sql.includes('/* invited-beta-cleanup */') && params[0] === user.id) {
            const err = new Error('temporary lookup failure');
            err.code = '08006';
            throw err;
          }
          if (/^\s*DELETE FROM users/i.test(sql)) {
            deleted.push(params[0]);
            return { rowCount: 1, rows: [] };
          }
          return client.query(sql, params);
        },
        release() { client.release(); }
      };
    }
  };
  const error = console.error;
  console.error = () => {};
  try {
    const stats = await runInactiveFreeAccountCleanup(failing, { execute: true, log() {} });
    assert.strictEqual(stats.errors, 1);
    assert.ok(!deleted.includes(user.id));
  } finally {
    console.error = error;
  }
});
