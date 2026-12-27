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
let seq = 0;
let fault = null;
let barrier = null;
const queries = [];
const sessions = new Map();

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


let rootAffiliate, referrer, admin;
async function makeReferrer(email, code, quota, isAdmin = false) {
  const user = (await pool.query(
    `INSERT INTO users (email, password_hash, referral_code, is_admin, monthly_invites_remaining)
     VALUES ($1, 'existing', $2, $3, 5) RETURNING id`,
    [email, code, isAdmin]
  )).rows[0];
  const aff = (await pool.query(
    `INSERT INTO affiliates (user_id, email, referral_code, status, beta_invites_remaining, current_phase)
     VALUES ($1, $2, $3, 'active', $4, 10) RETURNING id`,
    [user.id, email, code, quota]
  )).rows[0];
  return { id: user.id, affiliateId: aff.id, code };
}

async function makeCode(kind) {
  const n = ++seq;
  if (kind === 'founder') {
    const code = `FND-PLACE-${n}`;
    await pool.query(`INSERT INTO cohort_invites (code, cohort_type, invited_email) VALUES ($1, 'FOUNDER', '')`, [code]);
    return code;
  }
  if (kind === 'founderTargeted') {
    const code = `FOUNDER-PLACE-${n}`;
    await pool.query(`INSERT INTO beta_invites (code, recipient_metadata) VALUES ($1, '{"pool":"founder"}')`, [code]);
    return code;
  }
  if (kind === 'prime') {
    const code = `P100-PLACE-${n}`;
    await pool.query(`INSERT INTO invite_codes (code, status, created_by) VALUES ($1, 'ACTIVE', 'admin')`, [code]);
    return code;
  }
  if (kind === 'primeCohort') {
    const code = `P100-COHORT-${n}`;
    await pool.query(`INSERT INTO cohort_invites (code, cohort_type, invited_email) VALUES ($1, 'PRIME100', '')`, [code]);
    return code;
  }
  const code = `MASTER-PLACE-${n}`;
  await pool.query('INSERT INTO beta_codes (code, max_uses, uses_count) VALUES ($1, 5, 0)', [code]);
  return code;
}

async function request(url, body, userId) {
  const headers = { 'content-type': 'application/json' };
  if (userId) headers['x-test-user'] = String(userId);
  const res = await fetch(base + url, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  return { status: res.status, data: await res.json() };
}

async function signup(code, overrides = {}, flow = 'react') {
  const email = overrides.email || `placement${++seq}@example.test`;
  let result;
  if (flow === 'react') {
    result = await request('/api/auth/register-beta', {
      email, password: 'LocalTest12345', name: 'Placement Tester', inviteCode: code, ...overrides
    });
  } else {
    const { refCode, ...rest } = overrides;
    result = await request('/api/auth/signup', {
      email, password: 'LocalTest12345', name: 'Placement Tester', invite_code: code,
      ref_code: refCode, ...rest
    });
  }
  const user = (await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email])).rows[0];
  if (flow === 'static' && result.status === 200) {
    // Static signup performs these two operations asynchronously after responding.
    for (let i = 0; i < 100; i++) {
      const found = await pool.query(
        `SELECT 1 FROM orphan_pool WHERE user_id = $1
         UNION ALL SELECT 1 FROM affiliates WHERE user_id = $1`, [user.id]
      );
      if (found.rows.length) break;
      await new Promise(r => setTimeout(r, 20));
    }
    const placed = await request('/api/mod_affiliate/on-register', { ref_code: overrides.refCode || null }, user.id);
    assert.strictEqual(placed.status, 200, JSON.stringify(placed.data));
  }
  return { ...result, email, user };
}

async function state(userId) {
  const user = (await pool.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  return {
    referredBy: user.referred_by_user_id,
    affiliates: (await pool.query('SELECT * FROM affiliates WHERE user_id = $1', [userId])).rows,
    events: (await pool.query('SELECT * FROM orphan_assignment_events WHERE new_user_id = $1', [userId])).rows,
    orphans: (await pool.query('SELECT * FROM orphan_pool WHERE user_id = $1', [userId])).rows,
    allocations: (await pool.query('SELECT * FROM user_allocations WHERE user_id = $1', [userId])).rows
  };
}

before(async () => {
  pgBin = findPostgresBin();
  if (!pgBin) throw new Error('Local PostgreSQL binaries are required for React registration tests.');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'react-registration-pg-'));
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
  process.env.BETA_INVITE_ONLY = 'true';

  const express = require('express');
  pool = require('../db/pool').pool;
  await pool.query(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await require('../lib/ensureAuthSchema').ensureAuthSchema(pool);
  await require('../lib/inviteCodes').ensureBetaInviteTables(pool);
  await require('../modules/mod_cohort_invites/store').ensureTables(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS affiliate_houses (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      house_number INT NOT NULL,
      status VARCHAR(20),
      UNIQUE (user_id, house_number)
    )
  `);
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS referrer_id INT REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS referred_by_code VARCHAR(64)
  `);
  await pool.query(`INSERT INTO users (email, password_hash) VALUES ('existing@example.test', 'existing')`);

  // Expected failures are asserted through responses and database state.
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => {
    if (args[0] === 'Beta registration error:') return;
    originalError(...args);
  };
  console.warn = (...args) => {
    if (String(args[0]).startsWith('Attribution columns missing')
        || String(args[0]).startsWith('affiliate_houses bootstrap skipped')) return;
    originalWarn(...args);
  };


  await pool.query(`
    ALTER TABLE affiliates
      ADD COLUMN IF NOT EXISTS email TEXT,
      ADD COLUMN IF NOT EXISTS referral_code VARCHAR(64),
      ADD COLUMN IF NOT EXISTS status VARCHAR(32) DEFAULT 'active',
      ADD COLUMN IF NOT EXISTS parent_affiliate_id INTEGER,
      ADD COLUMN IF NOT EXISTS affiliate_level INTEGER,
      ADD COLUMN IF NOT EXISTS placement_method VARCHAR(32),
      ADD COLUMN IF NOT EXISTS is_ghost_slot BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS leg_position INTEGER,
      ADD COLUMN IF NOT EXISTS current_phase INTEGER DEFAULT 1,
      ADD COLUMN IF NOT EXISTS personal_recruit_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS beta_invites_remaining INTEGER,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    CREATE UNIQUE INDEX affiliates_user_unique ON affiliates(user_id);
    CREATE TABLE IF NOT EXISTS orphan_pool (
      id SERIAL PRIMARY KEY,
      user_id INTEGER UNIQUE REFERENCES users(id),
      status VARCHAR(32),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    INSERT INTO affiliates (is_master_node, status) VALUES (TRUE, 'active');
    INSERT INTO categories (slug, name) VALUES
      ('necessities','Necessities'), ('reserve','Reserve'), ('velocity','Velocity'),
      ('growth','Growth'), ('lifestyle','Lifestyle'), ('legacy','Legacy')
    ON CONFLICT (slug) DO NOTHING;
  `);
  rootAffiliate = (await pool.query('SELECT id FROM affiliates WHERE is_master_node')).rows[0].id;
  referrer = await makeReferrer('referrer@example.test', 'FACTS-REF001', null);
  admin = await makeReferrer('admin@example.test', 'FACTS-ADMIN1', null, true);

  const app = express();
  app.use(express.json());
  app.set('db', pool);
  app.use((req, res, next) => {
    req.session = { save(cb) { if (cb) cb(); } };
    if (req.headers['x-test-user']) req.session.userId = Number(req.headers['x-test-user']);
    next();
  });
  app.use(require('../routes/betaNda').router);
  app.use('/api/auth', require('../routes/auth').router);
  app.use('/api/mod_affiliate', require('../modules/mod_affiliate').routes);
  server = await new Promise(resolve => {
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


for (const kind of ['founder', 'founderTargeted', 'prime', 'primeCohort', 'master']) {
  test(`${kind}: React and static signup create the same placement`, async () => {
    const code = await makeCode(kind);
    const react = await signup(code);
    const legacy = await signup(await makeCode(kind), {}, 'static');
    assert.strictEqual(react.status, 201, JSON.stringify(react.data));
    assert.strictEqual(legacy.status, 200, JSON.stringify(legacy.data));
    assert.strictEqual(react.data.affiliatePlacement.status, 'completed');

    for (const result of [react, legacy]) {
      const current = await state(result.user.id);
      assert.strictEqual(current.referredBy, null);
      assert.strictEqual(current.affiliates.length, 1);
      assert.strictEqual(current.affiliates[0].parent_affiliate_id, rootAffiliate);
      assert.strictEqual(current.events.length, 1);
      assert.strictEqual(current.events[0].destination, 'company');
      assert.strictEqual(current.orphans.length, 1);
      assert.strictEqual(current.allocations.length, 6);
    }
  });
}

test('Founder and Prime 100 seats do not attribute a separate referral', async () => {
  for (const kind of ['founder', 'founderTargeted', 'prime', 'primeCohort']) {
    for (const flow of ['react', 'static']) {
      const result = await signup(await makeCode(kind), { refCode: referrer.code }, flow);
      assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
      const current = await state(result.user.id);
      // Company-issued Founder and Prime 100 seats belong to the company in both flows.
      const expectedReferrer = null;
      assert.strictEqual(current.referredBy, expectedReferrer, `${kind} ${flow}`);
      assert.notStrictEqual(current.referredBy, admin.id);
      assert.strictEqual(current.affiliates.length, 1);
      assert.strictEqual(current.affiliates[0].parent_affiliate_id, rootAffiliate);
      assert.strictEqual(current.orphans.length, expectedReferrer ? 0 : 1);
    }
  }
});

test('separate permitted referrals link and consume affiliate quota in both flows', async () => {
  const ref = await makeReferrer('quota@example.test', 'FACTS-QUOTA1', 3);
  await pool.query('UPDATE affiliates SET orphans_assigned_count = 50 WHERE id = $1', [ref.affiliateId]);
  for (const flow of ['react', 'static']) {
    const result = await signup(await makeCode('master'), { refCode: ref.code }, flow);
    assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
    const current = await state(result.user.id);
    assert.strictEqual(current.referredBy, ref.id);
    assert.strictEqual(current.affiliates.length, 1);
    assert.strictEqual(current.events.length, 1);
    assert.strictEqual(current.events[0].affiliate_id, ref.affiliateId);
    assert.strictEqual(current.orphans.length, 0);
  }
  assert.strictEqual((await pool.query('SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId])).rows[0].beta_invites_remaining, 1);

  await pool.query('UPDATE affiliates SET beta_invites_remaining = 0 WHERE id = $1', [ref.affiliateId]);
  for (const flow of ['react', 'static']) {
    const result = await signup(await makeCode('master'), { refCode: ref.code }, flow);
    const current = await state(result.user.id);
    assert.strictEqual(current.referredBy, ref.id);
    assert.strictEqual(current.orphans.length, 0);
    assert.strictEqual(current.events.length, 1);
    assert.strictEqual(current.events[0].destination, 'affiliate');
    assert.strictEqual(current.affiliates[0].parent_affiliate_id, ref.affiliateId);
  }
  assert.strictEqual((await pool.query('SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId])).rows[0].beta_invites_remaining, 0);
});

test('member referral used as the invite code retains its permitted referrer', async () => {
  process.env.BETA_INVITE_ONLY = 'false';
  try {
    const result = await signup(referrer.code);
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    const current = await state(result.user.id);
    assert.strictEqual(current.referredBy, referrer.id);
    assert.strictEqual(current.events[0].affiliate_id, referrer.affiliateId);
  } finally {
    process.env.BETA_INVITE_ONLY = 'true';
  }
  const closed = await signup(referrer.code);
  assert.strictEqual(closed.status, 403);
});

test('invite codes, launch codes, unknown codes, and admin referrals do not create attribution', async () => {
  const master = await makeCode('master');
  for (const refCode of [master, 'FIN-REV-PLACE-1', 'UNKNOWN-REF', admin.code]) {
    const result = await signup(master, { refCode });
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    const current = await state(result.user.id);
    assert.strictEqual(current.referredBy, null, refCode);
    assert.strictEqual(current.events[0].destination, 'company', refCode);
    assert.strictEqual(current.orphans.length, 1);
  }
  const blocked = await signup('FIN-REV-PLACE-1', { refCode: referrer.code });
  assert.strictEqual(blocked.status, 400);
  assert.strictEqual(blocked.user, undefined);
});

test('excluded personal and creator accounts do not receive affiliate profiles', async () => {
  const personal = await signup(await makeCode('prime'), {
    email: 'ecci2760f@gmail.com', refCode: referrer.code
  });
  assert.strictEqual(personal.status, 201, JSON.stringify(personal.data));
  let current = await state(personal.user.id);
  assert.strictEqual(current.affiliates.length, 0);
  assert.strictEqual(current.events.length, 0);
  assert.strictEqual(current.referredBy, null);
  assert.strictEqual(current.allocations.length, 6);
  assert.strictEqual(personal.data.affiliatePlacement.status, 'skipped');

  const previous = process.env.CREATOR_EMAIL;
  process.env.CREATOR_EMAIL = 'creator-placement@example.test';
  try {
    const creator = await signup(await makeCode('master'), {
      email: 'creator-placement@example.test', refCode: referrer.code
    });
    assert.strictEqual(creator.status, 201, JSON.stringify(creator.data));
    current = await state(creator.user.id);
    assert.strictEqual(current.affiliates.length, 0);
    assert.strictEqual(current.orphans.length, 0);
    assert.strictEqual(current.referredBy, null);
    assert.strictEqual(current.allocations.length, 6);
  } finally {
    if (previous === undefined) delete process.env.CREATOR_EMAIL;
    else process.env.CREATOR_EMAIL = previous;
  }
});

test('failed registration creates no placement and consumes no referral quota', async () => {
  const ref = await makeReferrer('failed-ref@example.test', 'FACTS-FAIL01', 2);
  const code = await makeCode('master');
  const before = (await pool.query('SELECT count(*)::int AS n FROM orphan_assignment_events')).rows[0].n;
  const result = await signup(code, { email: 'existing@example.test', refCode: ref.code });
  assert.strictEqual(result.status, 500);
  assert.strictEqual((await pool.query('SELECT count(*)::int AS n FROM orphan_assignment_events')).rows[0].n, before);
  assert.strictEqual((await pool.query('SELECT uses_count FROM beta_codes WHERE code = $1', [code])).rows[0].uses_count, 0);
  assert.strictEqual((await pool.query('SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId])).rows[0].beta_invites_remaining, 2);
});

test('placement failure preserves the account and concurrent retries complete it once', async () => {
  const ref = await makeReferrer('retry-ref@example.test', 'FACTS-RETRY1', 2);
  const code = await makeCode('master');
  await pool.query(`
    CREATE FUNCTION fail_placement() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'simulated placement failure'; END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_placement BEFORE INSERT ON orphan_assignment_events
      FOR EACH ROW EXECUTE FUNCTION fail_placement();
  `);
  let result;
  try {
    result = await signup(code, { refCode: ref.code });
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    assert.strictEqual(result.data.affiliatePlacement.status, 'failed');
    assert.ok(result.user);
    assert.strictEqual((await request('/api/mod_affiliate/on-register', {})).status, 401);
    assert.strictEqual((await request('/api/mod_affiliate/on-register', {}, result.user.id)).status, 503);
  } finally {
    await pool.query('DROP TRIGGER fail_placement ON orphan_assignment_events; DROP FUNCTION fail_placement();');
  }

  const retries = await Promise.all([
    request('/api/mod_affiliate/on-register', { ref_code: admin.code }, result.user.id),
    request('/api/mod_affiliate/on-register', {}, result.user.id),
    request('/api/mod_affiliate/on-register', {}, result.user.id)
  ]);
  for (const retry of retries) assert.strictEqual(retry.status, 200, JSON.stringify(retry.data));
  const current = await state(result.user.id);
  assert.strictEqual(current.referredBy, ref.id);
  assert.strictEqual(current.affiliates.length, 1);
  assert.strictEqual(current.events.length, 1);
  assert.strictEqual(current.events[0].affiliate_id, ref.affiliateId);
  assert.strictEqual(current.allocations.length, 6);
  assert.strictEqual((await pool.query('SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId])).rows[0].beta_invites_remaining, 1);
  assert.strictEqual((await pool.query('SELECT uses_count FROM beta_codes WHERE code = $1', [code])).rows[0].uses_count, 1);
  assert.strictEqual((await pool.query('SELECT 1 FROM users WHERE email = $1', [result.email])).rows.length, 1);
  assert.strictEqual(pool.idleCount, pool.totalCount);
});

test('referral linking failure can be retried without losing the referral', async () => {
  const ref = await makeReferrer('link-retry@example.test', 'FACTS-LINK01', 2);
  await pool.query(`
    CREATE FUNCTION fail_link() RETURNS trigger AS $$
    BEGIN
      IF NEW.referred_by_user_id IS NOT NULL THEN RAISE EXCEPTION 'simulated link failure'; END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_link BEFORE UPDATE ON users
      FOR EACH ROW EXECUTE FUNCTION fail_link();
  `);
  let result;
  try {
    result = await signup(await makeCode('master'), { refCode: ref.code });
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    assert.strictEqual(result.data.affiliatePlacement.status, 'failed');
  } finally {
    await pool.query('DROP TRIGGER fail_link ON users; DROP FUNCTION fail_link();');
  }
  const retry = await request('/api/mod_affiliate/on-register', {}, result.user.id);
  assert.strictEqual(retry.status, 200, JSON.stringify(retry.data));
  assert.strictEqual((await state(result.user.id)).referredBy, ref.id);
});

test('existing users are not backfilled into the React placement flow', async () => {
  const existing = (await pool.query("SELECT * FROM users WHERE email = 'existing@example.test'")).rows[0];
  const current = await state(existing.id);
  assert.strictEqual(current.affiliates.length, 0);
  assert.strictEqual(current.orphans.length, 0);
  assert.strictEqual(existing.invite_metadata?.reactAffiliatePlacement, undefined);
});

test('production schema: static referred signup persists before and after the placement migration', async () => {
  const ref = await makeReferrer('production-ref@example.test', 'FACTS-PROD01', null);
  const plain = (await pool.query(
    `INSERT INTO users (email, password_hash, referral_code) VALUES ('plain-ref@example.test', 'existing', 'FACTS-PLAIN1') RETURNING id`
  )).rows[0].id;

  await pool.query(`
    DROP TABLE orphan_pool;
    ALTER TABLE affiliates
      DROP COLUMN email,
      DROP COLUMN referral_code,
      DROP COLUMN parent_affiliate_id,
      DROP COLUMN affiliate_level,
      DROP COLUMN placement_method,
      DROP COLUMN is_ghost_slot,
      DROP COLUMN leg_position,
      DROP COLUMN current_phase,
      DROP COLUMN personal_recruit_count,
      DROP COLUMN beta_invites_remaining;
  `);

  async function staticSignup(refCode) {
    const email = `production-static-${++seq}@example.test`;
    const result = await request('/api/auth/signup', {
      email, password: 'LocalTest12345', name: 'Static Tester',
      invite_code: await makeCode('master'), ref_code: refCode, disclaimer_accepted: true
    });
    const user = (await pool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
    return { ...result, email, user };
  }

  const beforeMigration = await staticSignup(ref.code);
  assert.strictEqual(beforeMigration.status, 200, JSON.stringify(beforeMigration.data));
  assert.ok(beforeMigration.user, 'referred static signup must persist the account');
  assert.strictEqual(beforeMigration.user.referred_by_user_id, ref.id);

  const plainSignup = await staticSignup('FACTS-PLAIN1');
  assert.strictEqual(plainSignup.status, 200, JSON.stringify(plainSignup.data));
  assert.strictEqual(plainSignup.user.referred_by_user_id, plain);

  const failedReact = await signup(await makeCode('master'), { refCode: ref.code });
  assert.strictEqual(failedReact.status, 201, JSON.stringify(failedReact.data));
  assert.strictEqual(failedReact.data.affiliatePlacement.status, 'failed');

  const migration = require('../migrations/20261227143000_affiliate_registration_placement');
  const beforeAffiliates = (await pool.query('SELECT id, user_id, status, is_master_node FROM affiliates ORDER BY id')).rows;
  const client = await pool.connect();
  try {
    await migration.up(client);
    await pool.query('UPDATE affiliates SET beta_invites_remaining = 3, orphans_assigned_count = 50 WHERE id = $1', [ref.affiliateId]);
    await migration.up(client);
  } finally {
    client.release();
  }
  assert.deepStrictEqual(
    (await pool.query('SELECT id, user_id, status, is_master_node FROM affiliates ORDER BY id')).rows,
    beforeAffiliates
  );
  assert.strictEqual((await pool.query(
    'SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId]
  )).rows[0].beta_invites_remaining, 3);

  const retry = await request('/api/mod_affiliate/on-register', {}, failedReact.user.id);
  assert.strictEqual(retry.status, 200, JSON.stringify(retry.data));
  assert.strictEqual((await state(failedReact.user.id)).referredBy, ref.id);

  for (const kind of ['founder', 'prime', 'master']) {
    const result = await signup(await makeCode(kind));
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    assert.strictEqual(result.data.affiliatePlacement.status, 'completed', JSON.stringify(result.data));
    const current = await state(result.user.id);
    assert.strictEqual(current.affiliates.length, 1);
    assert.strictEqual(current.affiliates[0].parent_affiliate_id, rootAffiliate);
    assert.strictEqual(current.orphans.length, 1);
  }

  const referredReact = await signup(await makeCode('master'), { refCode: ref.code });
  assert.strictEqual(referredReact.status, 201, JSON.stringify(referredReact.data));
  assert.strictEqual(referredReact.data.affiliatePlacement.status, 'completed', JSON.stringify(referredReact.data));
  assert.strictEqual((await state(referredReact.user.id)).referredBy, ref.id);

  const afterMigration = await signup(await makeCode('master'), { refCode: ref.code }, 'static');
  assert.strictEqual(afterMigration.status, 200, JSON.stringify(afterMigration.data));
  assert.ok(afterMigration.user);
  assert.strictEqual((await state(afterMigration.user.id)).referredBy, ref.id);
  assert.strictEqual((await pool.query(
    'SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId]
  )).rows[0].beta_invites_remaining, 0);

  const exhausted = await signup(await makeCode('master'), { refCode: ref.code }, 'static');
  assert.strictEqual(exhausted.status, 200, JSON.stringify(exhausted.data));
  assert.ok(exhausted.user);
  assert.strictEqual(exhausted.user.referred_by_user_id, ref.id);

  // An unexpected quota error rolls back only the referral attempt and still links the account.
  await pool.query(`
    UPDATE affiliates SET beta_invites_remaining = 3 WHERE id = ${Number(ref.affiliateId)};
    CREATE FUNCTION fail_quota() RETURNS trigger AS $$
    BEGIN
      IF NEW.beta_invites_remaining IS DISTINCT FROM OLD.beta_invites_remaining THEN
        RAISE EXCEPTION 'simulated quota failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_quota BEFORE UPDATE ON affiliates
      FOR EACH ROW EXECUTE FUNCTION fail_quota();
  `);
  try {
    const fallback = await staticSignup(ref.code);
    assert.strictEqual(fallback.status, 200, JSON.stringify(fallback.data));
    assert.ok(fallback.user);
    assert.strictEqual(fallback.user.referred_by_user_id, ref.id);
    assert.strictEqual((await pool.query(
      'SELECT beta_invites_remaining FROM affiliates WHERE id = $1', [ref.affiliateId]
    )).rows[0].beta_invites_remaining, 3);
  } finally {
    await pool.query('DROP TRIGGER fail_quota ON affiliates; DROP FUNCTION fail_quota();');
  }

  const unknown = await staticSignup('UNKNOWN-REF');
  assert.strictEqual(unknown.status, 200, JSON.stringify(unknown.data));
  assert.ok(unknown.user);
  assert.strictEqual(unknown.user.referred_by_user_id, null);
});

test('Founders, Prime 100 members, and standard affiliates keep every referral in both signup flows', async () => {
  const { routeOrphanUser } = require('../modules/mod_affiliate/orphan-router');
  for (const cohort of ['FOUNDER', 'PRIME100', 'STANDARD']) {
    const code = `OWN-${cohort.replace('_', '')}`;
    const ref = await makeReferrer(`own-${cohort.toLowerCase()}@example.test`, code, 0);
    await pool.query('UPDATE users SET cohort = $2 WHERE id = $1', [ref.id, cohort]);
    await pool.query('UPDATE affiliates SET current_phase = 1, orphans_assigned_count = 0 WHERE id = $1', [ref.affiliateId]);

    for (let i = 0; i < 6; i++) {
      const flow = i % 2 === 0 ? 'react' : 'static';
      const result = await signup(await makeCode('master'), { refCode: code }, flow);
      assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
      const current = await state(result.user.id);
      assert.strictEqual(current.referredBy, ref.id, `${cohort} ${flow} ${i}`);
      assert.strictEqual((await pool.query(
        'SELECT referred_by_affiliate_id FROM users WHERE id = $1', [result.user.id]
      )).rows[0].referred_by_affiliate_id, ref.affiliateId);
      assert.strictEqual(current.affiliates.length, 1);
      assert.strictEqual(current.affiliates[0].parent_affiliate_id, ref.affiliateId);
      assert.strictEqual(current.events[0].destination, 'affiliate');
      assert.strictEqual(current.orphans.length, 0);
    }

    // Cross the old per-affiliate threshold of 50.
    await pool.query('UPDATE affiliates SET orphans_assigned_count = 50 WHERE id = $1', [ref.affiliateId]);
    for (const flow of ['react', 'static']) {
      const result = await signup(await makeCode('master'), { refCode: code }, flow);
      const current = await state(result.user.id);
      assert.strictEqual(current.affiliates[0].parent_affiliate_id, ref.affiliateId);
      assert.strictEqual(current.events[0].destination, 'affiliate');
    }
  }

  // A member who has never opened the affiliate dashboard still keeps referrals.
  const plain = (await pool.query(
    `INSERT INTO users (email, password_hash, referral_code, affiliate_code)
     VALUES ('no-profile@example.test', 'existing', 'NO-PROFILE', 'ALT-PROFILE') RETURNING id`
  )).rows[0].id;
  for (const [flow, code] of [['react', 'NO-PROFILE'], ['static', 'ALT-PROFILE']]) {
    const result = await signup(await makeCode('master'), { refCode: code }, flow);
    assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
    const current = await state(result.user.id);
    const affiliate = (await pool.query('SELECT id FROM affiliates WHERE user_id = $1', [plain])).rows;
    assert.strictEqual(affiliate.length, 1);
    assert.strictEqual(current.referredBy, plain);
    assert.strictEqual(current.affiliates[0].parent_affiliate_id, affiliate[0].id);
    assert.strictEqual(current.orphans.length, 0);
  }

  // A later placement request cannot replace the referral saved at signup.
  const saved = await signup(await makeCode('master'), { refCode: 'OWN-STANDARD' }, 'static');
  const replay = await routeOrphanUser(pool, { newUserId: saved.user.id, refCode: 'OWN-FOUNDER' });
  assert.strictEqual(replay.replayed, true);
  assert.strictEqual(replay.destination, 'affiliate');
});

test('only organic signups are split after the company collects the first 50', async () => {
  const { routeOrphanUser, decidePlacement } = require('../modules/mod_affiliate/orphan-router');
  const organicCount = async () => (await pool.query(
    `SELECT COUNT(*)::int AS n FROM orphan_assignment_events
      WHERE affiliate_id = $1 AND destination IN ('company', 'orphan_pool') AND next_index IS NOT NULL`,
    [rootAffiliate]
  )).rows[0].n;

  async function organic() {
    const n = ++seq;
    return (await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'test') RETURNING id`,
      [`organic-${n}@example.test`]
    )).rows[0].id;
  }

  // Fill the shared organic sequence to 48 without creating unnecessary accounts through HTTP.
  while (await organicCount() < 48) {
    const id = await organic();
    const placed = await routeOrphanUser(pool, { newUserId: id });
    assert.strictEqual(placed.destination, 'company');
    assert.strictEqual(placed.assignedToId, rootAffiliate);
  }

  const recipient = await makeReferrer('orphan-recipient@example.test', 'ORPHAN-RECIPIENT', null);
  await pool.query(
    `UPDATE affiliates SET is_ghost_slot = false, orphans_assigned_count = 0 WHERE id = $1`,
    [recipient.affiliateId]
  );

  const results = [];
  for (const flow of ['react', 'static', 'react', 'static', 'static', 'react']) {
    const result = await signup(await makeCode('master'), {}, flow);
    assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
    if (flow === 'react') assert.strictEqual(result.data.affiliatePlacement.status, 'completed');
    results.push({ flow, user: result.user, current: await state(result.user.id) });
  }

  for (const [i, item] of results.entries()) {
    const index = 49 + i;
    const event = item.current.events[0];
    assert.strictEqual(event.next_index, index, JSON.stringify(item));
    const expected = decidePlacement(index, null, rootAffiliate).destination;
    if (index <= 50 || expected === 'company') {
      assert.strictEqual(event.destination, 'company');
      assert.strictEqual(item.current.affiliates[0].parent_affiliate_id, rootAffiliate);
      assert.strictEqual(item.current.orphans[0].status, 'corp_placed');
    } else {
      assert.strictEqual(event.destination, 'orphan_pool');
      assert.strictEqual(item.current.orphans.length, 1);
      assert.notStrictEqual(item.current.affiliates[0].parent_affiliate_id, rootAffiliate);
    }
  }

  // Company personal invites remain with the company after the organic threshold.
  const before = await organicCount();
  for (const flow of ['react', 'static']) {
    for (const kind of ['founder', 'prime', 'primeCohort']) {
      const result = await signup(await makeCode(kind), { refCode: 'OWN-STANDARD' }, flow);
      assert.ok([200, 201].includes(result.status), JSON.stringify(result.data));
      const current = await state(result.user.id);
      assert.strictEqual(current.referredBy, null, `${kind} ${flow}`);
      assert.strictEqual(current.events[0].destination, 'company');
      assert.strictEqual(current.affiliates[0].parent_affiliate_id, rootAffiliate);
    }
  }
  assert.strictEqual(await organicCount(), before);

  // Referred signups after the threshold still belong to their referrer.
  const referred = await signup(await makeCode('master'), { refCode: 'OWN-PRIME100' });
  assert.strictEqual((await state(referred.user.id)).events[0].destination, 'affiliate');
  assert.strictEqual(await organicCount(), before);
});
