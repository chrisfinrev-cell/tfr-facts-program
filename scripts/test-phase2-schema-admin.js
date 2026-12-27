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
  delete process.env.RESEND_API_KEY;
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

const migration = require('../migrations/20261227175500_governance_certification_family_schema');

test('baseline schema includes certification and the new columns', async () => {
  const result = await pool.query(`
    SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name IN ('users', 'affiliates', 'household_members')
  `);
  const columns = new Set(result.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const expected = [
    ...['is_facts_certified', 'sovereign_oath_signed', 'sovereign_oath_signed_at',
      'sovereign_oath_legal_name', 'sovereign_oath_version', 'retail_choice_logged',
      'retail_choice_logged_at', 'graduation_modal_shown', 'graduation_modal_shown_at',
      'discovery_scan_completed', 'bank_linked', 'credit_report_uploaded',
      'certification_status', 'certification_date', 'flagged_institutions',
      'date_of_birth', 'affiliate_curriculum_completed',
      'affiliate_usage_milestones_completed', 'affiliate_unlock_notified_at'].map((c) => `users.${c}`),
    ...['is_facts_certified', 'family_household_id', 'is_minor', 'age_verified_at'].map((c) => `affiliates.${c}`),
    'household_members.affiliate_id'
  ];
  for (const column of expected) assert.ok(columns.has(column), column);
  const user = (await pool.query('SELECT * FROM users WHERE id = $1', [memberId])).rows[0];
  assert.strictEqual(user.is_facts_certified, false);
  assert.strictEqual(user.date_of_birth, null);
  assert.deepStrictEqual(user.flagged_institutions, []);
});

test('migration restores governance constraints and preserves existing data', async () => {
  assert.strictEqual(migration, require('../modules/mod_affiliate/migrations/20261227175500_governance_certification_family_schema'));
  const client = await pool.connect();
  const constraints = async () => (await client.query(`
    SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
      FROM pg_constraint
     WHERE conrelid = 'user_governance_profiles'::regclass AND contype = 'c'
     ORDER BY conname
  `)).rows;
  try {
    await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(client);
    await require('../migrations/20261122074000_cohort_waiver_auto_mode_fee').up(client);
    await migration.up(client);
    const original = await constraints();
    assert.ok(original.some((c) => c.conname === 'chk_waiver_permanent_revocation'));
    assert.ok(original.some((c) => c.conname === 'user_governance_profiles_cohort_code_check'));
    assert.ok(original.some((c) => c.conname === 'user_governance_profiles_auto_mode_utility_fee_cents_check'));

    await client.query('ALTER TABLE user_governance_profiles RENAME CONSTRAINT user_governance_profiles_cohort_code_check TO custom_cohort_check');
    await migration.up(client);
    assert.strictEqual((await constraints()).length, original.length, 'existing equivalent constraints are not duplicated');
    await client.query('ALTER TABLE user_governance_profiles RENAME CONSTRAINT custom_cohort_check TO user_governance_profiles_cohort_code_check');

    for (const name of ['chk_waiver_permanent_revocation', 'user_governance_profiles_cohort_code_check',
      'user_governance_profiles_auto_mode_utility_fee_cents_check']) {
      await client.query(`ALTER TABLE user_governance_profiles DROP CONSTRAINT ${name}`);
    }
    await client.query(`INSERT INTO user_governance_profiles (user_id, cohort_code, auto_mode_utility_fee_cents)
                        VALUES ($1, 'INVALID', 0)`, [memberId]);
    await client.query('ALTER TABLE users DROP COLUMN sovereign_oath_signed');
    await assert.rejects(migration.up(client), (err) => err.code === '23514');
    const rolledBack = await client.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'sovereign_oath_signed'`);
    assert.strictEqual(rolledBack.rowCount, 0, 'failed migration rolls back all changes');

    await client.query(`UPDATE user_governance_profiles SET cohort_code = 'FORGERS' WHERE user_id = $1`, [memberId]);
    await client.query('ALTER TABLE affiliates DROP COLUMN family_household_id, DROP COLUMN is_minor, DROP COLUMN age_verified_at');
    await client.query('ALTER TABLE users DROP COLUMN date_of_birth');
    await client.query('UPDATE users SET is_facts_certified = TRUE WHERE id = $1', [memberId]);
    await migration.up(client);
    await migration.up(client);

    const added = await constraints();
    assert.deepStrictEqual(added, original);
    assert.ok(added.every((c) => c.convalidated));
    assert.strictEqual((await client.query('SELECT is_facts_certified FROM users WHERE id = $1', [memberId])).rows[0].is_facts_certified, true);

    for (const change of [
      "cohort_code = 'PRIME100'",
      'auto_mode_utility_fee_cents = -1',
      'waiver_revoked_permanently = TRUE, has_subscription_waiver = TRUE'
    ]) {
      await assert.rejects(
        client.query(`UPDATE user_governance_profiles SET ${change} WHERE user_id = $1`, [memberId]),
        (err) => err.code === '23514', change);
    }
    await client.query(`UPDATE user_governance_profiles
      SET cohort_code = 'PRIME_100', auto_mode_utility_fee_cents = 0 WHERE user_id = $1`, [memberId]);
    await client.query('UPDATE user_governance_profiles SET cohort_code = NULL WHERE user_id = $1', [memberId]);

    await client.query(`UPDATE users SET date_of_birth = '1990-01-02', sovereign_oath_signed = TRUE,
      flagged_institutions = '[{"institution":"Example"}]'::jsonb WHERE id = $1`, [memberId]);
    const household = (await client.query(
      `INSERT INTO households (name, owner_id) VALUES ('Test family', $1) RETURNING id`, [memberId])).rows[0];
    const affiliate = (await client.query(
      `INSERT INTO affiliates (user_id, family_household_id, is_minor, age_verified_at, is_facts_certified)
       VALUES ($1, $2, FALSE, NOW(), TRUE) RETURNING id`, [memberId, household.id])).rows[0];
    await client.query(
      `INSERT INTO household_members (household_id, user_id, affiliate_id) VALUES ($1, $2, $3)`,
      [household.id, memberId, affiliate.id]);
    await client.query('DELETE FROM households WHERE id = $1', [household.id]);
    await client.query('DELETE FROM affiliates WHERE id = $1', [affiliate.id]);
    await client.query('DELETE FROM user_governance_profiles WHERE user_id = $1', [memberId]);
    await client.query(`UPDATE users SET is_facts_certified = FALSE, date_of_birth = NULL,
      sovereign_oath_signed = FALSE, flagged_institutions = '[]' WHERE id = $1`, [memberId]);
  } finally {
    client.release();
  }
});

test('cleanup retains new saved data while allowing default values', async () => {
  const client = await pool.connect();
  try {
    await require('../migrations/20261227143000_affiliate_registration_placement').up(client);
    await require('../migrations/20261030150000_partners_affiliate_referrals_milestones').up(client);
    await require('../migrations/20261213080000_linked_business_personal_workspaces').up(client);
  } finally {
    client.release();
  }
  const { savedDataRetention } = require('../lib/inactiveCleanupSavedData');
  const user = await createUser('retention');
  assert.strictEqual(await savedDataRetention(pool, user), null);
  for (const change of [
    'sovereign_oath_signed = TRUE',
    'retail_choice_logged = TRUE',
    'graduation_modal_shown = TRUE',
    'discovery_scan_completed = TRUE',
    'bank_linked = TRUE',
    "certification_status = 'certified'",
    "flagged_institutions = '[{\"institution\":\"Example\"}]'::jsonb",
    "date_of_birth = '2000-01-01'",
    'affiliate_curriculum_completed = TRUE'
  ]) {
    await pool.query(`UPDATE users SET ${change} WHERE id = $1`, [user.id]);
    assert.strictEqual(await savedDataRetention(pool, user), 'public.users', change);
    const column = change.split(' = ')[0];
    await pool.query(`UPDATE users SET ${column} = DEFAULT WHERE id = $1`, [user.id]);
  }

  await pool.query(`INSERT INTO affiliates (user_id, email, placement_method, status)
                    VALUES ($1, $2, 'orphan_split', 'active')`, [user.id, user.email]);
  const initial = await savedDataRetention(pool, user);
  await pool.query('UPDATE affiliates SET is_facts_certified = TRUE WHERE user_id = $1', [user.id]);
  assert.strictEqual(await savedDataRetention(pool, user), 'public.affiliates');
  await pool.query('UPDATE affiliates SET is_facts_certified = FALSE, family_household_id = 123 WHERE user_id = $1', [user.id]);
  assert.strictEqual(await savedDataRetention(pool, user), 'public.affiliates');
  await pool.query('UPDATE affiliates SET family_household_id = NULL WHERE user_id = $1', [user.id]);
  assert.strictEqual(initial, null);
  await pool.query('DELETE FROM affiliates WHERE user_id = $1', [user.id]);
});

async function recordedGet(url) {
  const original = pool.query;
  const queries = [];
  pool.query = function (sql, ...args) {
    queries.push(typeof sql === 'string' ? sql : (sql && sql.text) || '');
    return original.call(this, sql, ...args);
  };
  try {
    const response = await request('GET', url, undefined, adminId);
    assert.strictEqual(response.status, 200, JSON.stringify(response.data));
    const writes = queries.filter((q) => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(q));
    assert.deepStrictEqual(writes, [], `${url} must only read`);
    return response.data;
  } finally {
    pool.query = original;
  }
}

test('admin invitation GET requests are read-only and POST requests create codes', async () => {
  await pool.query(`INSERT INTO invite_codes (code, status, created_by)
                    VALUES ('FIN-REV-UNTOUCHED', 'ACTIVE', 'admin')`);
  for (const url of ['/api/admin/invite-codes', '/api/admin/beta-pool']) {
    const data = await recordedGet(url);
    assert.deepStrictEqual(data.codes, []);
  }
  const empty = await recordedGet('/api/admin/tracking');
  assert.deepStrictEqual(empty.founderCodes, []);
  assert.ok(empty.letters.length > 0);
  assert.strictEqual((await pool.query("SELECT to_regclass('beta_letter_copy') AS t")).rows[0].t, null);

  assert.strictEqual((await request('POST', '/api/admin/founder-codes/generate')).status, 401);
  assert.strictEqual((await request('POST', '/api/admin/founder-codes/generate', {}, memberId)).status, 403);

  const p100 = await request('POST', '/api/admin/invite-codes/generate', {}, adminId);
  assert.strictEqual(p100.status, 200, JSON.stringify(p100.data));
  assert.strictEqual(p100.data.activeCodes.length, 100);
  const founders = await request('POST', '/api/admin/founder-codes/generate', {}, adminId);
  assert.strictEqual(founders.status, 200, JSON.stringify(founders.data));
  assert.strictEqual(founders.data.generated, 10);

  await pool.query(`UPDATE invite_codes SET status = 'USED'
                    WHERE id = (SELECT MIN(id) FROM invite_codes WHERE code LIKE 'P100-%')`);
  await pool.query(`DELETE FROM beta_invites
                    WHERE id = (SELECT MAX(id) FROM beta_invites WHERE recipient_metadata->>'pool' = 'founder')`);
  assert.strictEqual((await recordedGet('/api/admin/invite-codes')).active, 99);
  assert.strictEqual((await recordedGet('/api/admin/beta-pool')).active, 99);
  assert.strictEqual((await recordedGet('/api/admin/tracking')).founderCodes.length, 9);

  await require('../lib/betaLetterCopy').saveLetterCopy(pool, 'founder', {
    subject: 'Saved subject', disclosure: 'Saved disclosure'
  });
  const tracking = await recordedGet('/api/admin/tracking');
  assert.strictEqual(tracking.letters.find((l) => l.key === 'founder').subject, 'Saved subject');

  await pool.query('ALTER TABLE invite_codes RENAME TO invite_codes_saved');
  try {
    assert.deepStrictEqual((await recordedGet('/api/admin/invite-codes')).codes, []);
    assert.strictEqual((await pool.query("SELECT to_regclass('invite_codes') AS t")).rows[0].t, null);
  } finally {
    await pool.query('ALTER TABLE invite_codes_saved RENAME TO invite_codes');
  }
  const launch = await pool.query("SELECT status, assigned_name FROM invite_codes WHERE code = 'FIN-REV-UNTOUCHED'");
  assert.deepStrictEqual(launch.rows, [{ status: 'ACTIVE', assigned_name: null }]);
});

test('automatic Prime 100 selection skips codes assigned only by name', async () => {
  const invites = require('../lib/inviteCodes');
  const email = require('../lib/betaInviteEmail');
  const originalSend = email.sendBetaInviteEmail;
  email.sendBetaInviteEmail = async () => ({ sent: true });
  try {
    await pool.query("DELETE FROM invite_codes WHERE code LIKE 'P100-%'");
    await pool.query(`
      INSERT INTO invite_codes (code, status, created_by, assigned_name, assigned_email)
      VALUES ('P100-NAMED', 'ACTIVE', 'admin', 'Reserved Person', NULL),
             ('P100-EMAIL', 'ACTIVE', 'admin', NULL, 'reserved@example.test'),
             ('P100-BLANK', 'ACTIVE', 'admin', '   ', NULL)
    `);
    assert.strictEqual((await invites.findNextUnassignedInviteCode(pool)).code, 'P100-BLANK');
    const raced = await invites.assignInviteCodeRecipient(pool, 'P100-NAMED', {
      email: 'other@example.test', onlyUnassigned: true
    });
    assert.strictEqual(raced.ok, false);

    await invites.ensureSharedInvitePool(pool, 'admin');
    const assigned = await request('POST', '/api/admin/beta-pool/assign', {
      email: 'first@example.test', name: 'First'
    }, adminId);
    assert.strictEqual(assigned.status, 200, JSON.stringify(assigned.data));
    assert.strictEqual(assigned.data.code, 'P100-BLANK');

    const sent = await request('POST', '/api/admin/send-beta-invite', {
      letter: 'hundred', email: 'second@example.test'
    }, adminId);
    assert.strictEqual(sent.status, 200, JSON.stringify(sent.data));
    assert.notStrictEqual(sent.data.code, 'P100-NAMED');
    assert.notStrictEqual(sent.data.code, 'P100-EMAIL');

    const named = (await pool.query("SELECT assigned_name, assigned_email FROM invite_codes WHERE code = 'P100-NAMED'")).rows[0];
    assert.deepStrictEqual(named, { assigned_name: 'Reserved Person', assigned_email: null });

    await pool.query("UPDATE invite_codes SET assigned_name = 'Reserved' WHERE code LIKE 'P100-%' AND assigned_email IS NULL");
    assert.strictEqual(await invites.findNextUnassignedInviteCode(pool), null);
    const none = await request('POST', '/api/admin/beta-pool/assign', { email: 'third@example.test' }, adminId);
    assert.strictEqual(none.status, 409);
  } finally {
    email.sendBetaInviteEmail = originalSend;
  }
});

test('Founder email and recall actions match the displayed badge', async () => {
  await pool.query("DELETE FROM beta_invites");
  const cases = [
    ['AVAILABLE', {}, 'Available'],
    ['ASSIGNED', { sent_to_email: 'assigned@example.test' }, 'Assigned'],
    ['NAMED', { sent_to_name: 'Named Person' }, 'Assigned'],
    ['CLAIMTIME', { sent_to_name: 'Claimed', claimed_at: '2026-12-01T00:00:00Z' }, 'Used'],
    ['CLAIMUSER', { sent_to_name: 'Claimed', claimed_by_user_id: memberId }, 'Used'],
    ['PARTIAL', { sent_to_name: 'Partial', max_uses: 3, uses_count: 1 }, 'Partially used'],
    ['FULL', { sent_to_name: 'Full', uses_count: 1 }, 'Used'],
    ['REVOKED', { sent_to_name: 'Revoked', status: 'revoked' }, 'Revoked'],
    ['EXPIRED', { sent_to_name: 'Expired', status: 'expired' }, 'Expired'],
    ['UNKNOWN', { sent_to_name: 'Unknown', status: 'paused' }, 'Unknown']
  ];
  for (const [key, data] of cases) {
    const meta = { pool: 'founder', letter: 'founder', cohort: 'founder' };
    if (data.status) meta.status = data.status;
    await pool.query(`
      INSERT INTO beta_invites (code, sent_to_name, sent_to_email, claimed_at, claimed_by_user_id,
                                max_uses, uses_count, recipient_metadata)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [`FOUNDER-${key}`, data.sent_to_name || null, data.sent_to_email || null,
      data.claimed_at || null, data.claimed_by_user_id || null,
      data.max_uses || 1, data.uses_count || 0, JSON.stringify(meta)]);
  }
  const tracking = (await request('GET', '/api/admin/tracking', undefined, adminId)).data;
  const ui = frontend({ tracking });
  await ui.context.loadBetaInviteTracking();
  const rows = ui.elements.founderCodesBody.innerHTML.split('</tr>');

  for (const [key, , label] of cases) {
    const code = `FOUNDER-${key}`;
    const row = rows.find((r) => r.includes(`<strong>${code}</strong>`));
    assert.ok(row, code);
    assert.ok(row.includes(`>${label}</span>`), `${code}: ${row}`);
    const canEmail = label === 'Available' || label === 'Assigned';
    assert.strictEqual(row.includes('>Email</button>'), canEmail, code);
    assert.strictEqual(row.includes('>Recall</button>'), label === 'Assigned', code);

    if (!canEmail) {
      const beforeRow = (await pool.query('SELECT * FROM beta_invites WHERE code = $1', [code])).rows[0];
      const send = await request('POST', '/api/admin/send-beta-invite', {
        letter: 'founder', code, email: 'other@example.test'
      }, adminId);
      assert.strictEqual(send.status, 409, `${code}: ${JSON.stringify(send.data)}`);
      const recall = await request('POST', '/api/admin/invite-codes/recall', { code, pool: 'founder' }, adminId);
      assert.strictEqual(recall.status, 409, `${code}: ${JSON.stringify(recall.data)}`);
      assert.deepStrictEqual((await pool.query('SELECT * FROM beta_invites WHERE code = $1', [code])).rows[0], beforeRow);
    } else {
      const send = await request('POST', '/api/admin/send-beta-invite', {
        letter: 'founder', code, email: `${key.toLowerCase()}@example.test`
      }, adminId);
      assert.strictEqual(send.status, 200, `${code}: ${JSON.stringify(send.data)}`);
      const recall = await request('POST', '/api/admin/invite-codes/recall', { code, pool: 'founder' }, adminId);
      assert.strictEqual(recall.status, 200, `${code}: ${JSON.stringify(recall.data)}`);
    }
  }
});

test('unrecognized and partially used invitations are not displayed as available', async () => {
  const targetedInvites = [
    { id: 1, code: 'T-NEW', max_uses: 1, uses_count: 0 },
    { id: 2, code: 'T-MULTI', max_uses: 5, uses_count: 0 },
    { id: 3, code: 'T-PARTIAL', max_uses: 5, uses_count: 2 },
    { id: 4, code: 'T-PARTIAL-ASSIGNED', max_uses: 5, uses_count: 2, sent_to_email: 'a@example.test' },
    { id: 5, code: 'T-FULL', max_uses: 5, uses_count: 5 },
    { id: 6, code: 'T-UNKNOWN', max_uses: 1, uses_count: 0, recipient_metadata: { status: '<paused>' } },
    { id: 7, code: 'T-REVOKED', max_uses: 5, uses_count: 2, recipient_metadata: { status: 'revoked' } }
  ];
  const ui = frontend({ tracking: { targetedInvites } });
  await ui.context.loadBetaInviteTracking();
  const labels = [...ui.elements.targetedInvitesBody.innerHTML.matchAll(/invite-status-badge [^"]+">([^<]+)</g)].map((m) => m[1]);
  assert.deepStrictEqual(labels, ['Available', 'Available', 'Partially used', 'Partially used', 'Used', 'Unknown', 'Revoked']);
  const status = (invite) => ui.context.inviteDisplayStatus(invite, false)[0];
  assert.strictEqual(status({ status: 'PAUSED' }), 'Unknown');
  assert.strictEqual(status({ status: 'available', inviteStatus: 'PAUSED' }), 'Unknown');
  assert.strictEqual(status({ status: 'ACTIVE' }), 'Available');
  assert.strictEqual(status({ status: 'available' }), 'Available');
});

test('existing unclaimed Founder and targeted invitations remain assigned and actionable', async () => {
  await pool.query('DELETE FROM beta_invites');
  const insert = async (code, status, founder) => {
    const metadata = founder
      ? { pool: 'founder', letter: 'founder', cohort: 'founder', status }
      : { status };
    await pool.query(`
      INSERT INTO beta_invites (code, sent_to_name, sent_to_email, max_uses, uses_count, recipient_metadata)
      VALUES ($1, 'Existing Recipient', $2, 1, 0, $3::jsonb)`,
    [code, `${code.toLowerCase()}@example.test`, JSON.stringify(metadata)]);
  };
  for (let i = 1; i <= 10; i++) await insert(`FOUNDER-EXISTING-${i}`, 'invited_unclaimed', true);
  for (let i = 1; i <= 5; i++) await insert(`TARGET-EXISTING-${i}`, 'invited_unclaimed', false);
  await insert('TARGET-EXISTING-6', 'verified_unclaimed', false);

  const tracking = (await request('GET', '/api/admin/tracking', undefined, adminId)).data;
  assert.strictEqual(tracking.founderCodes.length, 10);
  assert.strictEqual(tracking.targetedInvites.length, 6);
  assert.ok(tracking.founderCodes.every((code) => code.status === 'assigned'));

  const ui = frontend({ tracking });
  await ui.context.loadBetaInviteTracking();
  const labels = (html) => [...html.matchAll(/invite-status-badge [^"]+">([^<]+)</g)].map((m) => m[1]);
  assert.deepStrictEqual(labels(ui.elements.founderCodesBody.innerHTML), Array(10).fill('Assigned'));
  assert.deepStrictEqual(labels(ui.elements.targetedInvitesBody.innerHTML), Array(6).fill('Assigned'));
  for (const row of ui.elements.founderCodesBody.innerHTML.split('</tr>').filter((r) => r.includes('<tr>'))) {
    assert.ok(row.includes('>Email</button>'), row);
    assert.ok(row.includes('>Recall</button>'), row);
  }

  for (const [code, status] of [
    ['FOUNDER-EXISTING-1', 'invited_unclaimed'],
    ['FOUNDER-EXISTING-2', 'verified_unclaimed']
  ]) {
    await pool.query(
      `UPDATE beta_invites SET recipient_metadata = recipient_metadata || $2::jsonb WHERE code = $1`,
      [code, JSON.stringify({ status })]);
    const send = await request('POST', '/api/admin/send-beta-invite', {
      letter: 'founder', code, email: 'resent@example.test'
    }, adminId);
    assert.strictEqual(send.status, 200, JSON.stringify(send.data));
    const recall = await request('POST', '/api/admin/invite-codes/recall', { code, pool: 'founder' }, adminId);
    assert.strictEqual(recall.status, 200, JSON.stringify(recall.data));

    const recalled = (await request('GET', '/api/admin/tracking', undefined, adminId)).data
      .founderCodes.find((item) => item.code === code);
    assert.strictEqual(recalled.status, 'available');
    assert.strictEqual(ui.context.inviteDisplayStatus(recalled, false)[0], 'Available');

    await pool.query('UPDATE beta_invites SET claimed_at = NOW(), sent_to_name = $2 WHERE code = $1',
      [code, 'Claimed Recipient']);
    const claimed = (await request('GET', '/api/admin/tracking', undefined, adminId)).data
      .founderCodes.find((item) => item.code === code);
    assert.strictEqual(claimed.status, 'signed_up');
    assert.strictEqual(ui.context.inviteDisplayStatus(claimed, false)[0], 'Used');
    assert.strictEqual((await request('POST', '/api/admin/send-beta-invite', {
      letter: 'founder', code, email: 'other@example.test'
    }, adminId)).status, 409);
    assert.strictEqual((await request('POST', '/api/admin/invite-codes/recall', {
      code, pool: 'founder'
    }, adminId)).status, 409);
  }
  assert.strictEqual(ui.context.inviteDisplayStatus({
    sent_to_name: 'Recipient', recipient_metadata: { status: 'unexpected_unclaimed' }
  }, false)[0], 'Unknown');
});

test('both family invitation creation routes fill the required code column', async () => {
  const owner = await createUser('family-owner');
  const household = (await pool.query(
    `INSERT INTO households (name, owner_id, is_incubator) VALUES ('Invitation family', $1, TRUE) RETURNING id`,
    [owner.id])).rows[0];
  await pool.query('ALTER TABLE household_invites ALTER COLUMN code SET NOT NULL');

  const source = fs.readFileSync(path.join(root, 'routes', 'family.js'), 'utf8');
  const handlers = {};
  const sent = [];
  const errors = [];
  const context = {
    householdsRouter: {
      post(route, auth, handler) { handlers[route] = handler; }
    },
    requireAuth() {},
    pool,
    crypto: require('crypto'),
    require,
    process,
    HOUSEHOLD_MAX_MEMBERS: 6,
    INCUBATOR_MAX_SUB_ACCOUNTS: 5,
    hasProAccess: async () => true,
    sendHouseholdInviteEmail: async (email) => { sent.push(email); },
    console: { log() {}, error(...args) { errors.push(args); } }
  };
  vm.createContext(context);
  for (const startMarker of [
    "householdsRouter.post('/:id/invite',",
    "householdsRouter.post('/:id/invite-sub-account',"
  ]) {
    const start = source.indexOf(startMarker);
    assert.ok(start >= 0, startMarker);
    const end = source.indexOf('\n});', start);
    assert.ok(end > start, startMarker);
    vm.runInContext(source.slice(start, end + 4), context);
  }

  async function invoke(route, userId, body) {
    let status = 200;
    let data;
    const res = {
      status(value) { status = value; return this; },
      json(value) { data = value; return this; }
    };
    await handlers[route]({ params: { id: String(household.id) }, userId, body }, res);
    return { status, data };
  }

  try {
    for (const [route, email] of [
      ['/:id/invite', 'family-adult@example.test'],
      ['/:id/invite-sub-account', 'family-sub@example.test']
    ]) {
      const denied = await invoke(route, memberId, { email });
      assert.strictEqual(denied.status, 403, JSON.stringify(errors));
      const created = await invoke(route, owner.id, { email });
      assert.strictEqual(created.status, 200, JSON.stringify({ created, errors }));
      assert.strictEqual(created.data.success, true);
      const saved = (await pool.query(
        'SELECT * FROM household_invites WHERE household_id = $1 AND email = $2 AND status = $3',
        [household.id, email, 'pending'])).rows;
      assert.strictEqual(saved.length, 1);
      assert.ok(saved[0].code);
      assert.strictEqual(saved[0].code, saved[0].invite_code);
      assert.ok(created.data.invite_url.includes(saved[0].token));
    }
    assert.strictEqual(sent.length, 2);

    const replacement = await invoke('/:id/invite', owner.id, { email: 'family-adult@example.test' });
    assert.strictEqual(replacement.status, 200);
    const rows = (await pool.query(
      `SELECT code, status FROM household_invites
        WHERE household_id = $1 AND email = 'family-adult@example.test' ORDER BY id`,
      [household.id])).rows;
    assert.deepStrictEqual(rows.map((r) => r.status), ['cancelled', 'pending']);
    assert.notStrictEqual(rows[0].code, rows[1].code);
  } finally {
    await pool.query('DELETE FROM households WHERE id = $1', [household.id]);
    await pool.query('ALTER TABLE household_invites ALTER COLUMN code DROP NOT NULL');
  }
});
