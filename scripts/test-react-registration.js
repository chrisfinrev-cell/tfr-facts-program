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

const sources = {
  master: {
    prefix: 'MASTER',
    table: 'beta_codes',
    insert: (code) => pool.query('INSERT INTO beta_codes (code, max_uses, uses_count) VALUES ($1, 1, 0)', [code]),
    used: (r) => r.uses_count === 1
  },
  founder: {
    prefix: 'FOUNDER',
    table: 'beta_invites',
    insert: (code) => pool.query(
      `INSERT INTO beta_invites (code, recipient_metadata) VALUES ($1, '{"pool":"founder","letter":"founder","cohort":"FOUNDER"}')`,
      [code]
    ),
    used: (r) => r.uses_count === 1 && r.claimed_by_user_id != null
  },
  fnd: {
    prefix: 'FND',
    table: 'cohort_invites',
    insert: (code) => pool.query(
      `INSERT INTO cohort_invites (code, cohort_type, invited_email) VALUES ($1, 'FOUNDER', '')`, [code]
    ),
    used: (r) => r.status === 'CLAIMED'
  },
  primeCohort: {
    prefix: 'P100',
    table: 'cohort_invites',
    insert: (code) => pool.query(
      `INSERT INTO cohort_invites (code, cohort_type, invited_email) VALUES ($1, 'PRIME100', '')`, [code]
    ),
    used: (r) => r.status === 'CLAIMED'
  },
  primeShared: {
    prefix: 'P100',
    table: 'invite_codes',
    insert: (code) => pool.query(
      `INSERT INTO invite_codes (code, status, created_by) VALUES ($1, 'ACTIVE', 'admin')`, [code]
    ),
    used: (r) => r.status === 'USED'
  }
};

async function makeCode(kind) {
  seq++;
  const code = `${sources[kind].prefix}-REG-${seq}`;
  await sources[kind].insert(code);
  return code;
}

async function codeRow(kind, code) {
  return (await pool.query(`SELECT * FROM ${sources[kind].table} WHERE code = $1`, [code])).rows[0];
}

async function userRow(email) {
  return (await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email])).rows[0];
}

function newEmail() {
  seq++;
  return `react${seq}@example.test`;
}

async function register(inviteCode, overrides = {}) {
  const email = overrides.email !== undefined ? overrides.email : newEmail();
  const id = String(++seq);
  const res = await fetch(base + '/api/auth/register-beta', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-session': id },
    body: JSON.stringify({ email, password: 'LocalTest12345', name: 'React Tester', inviteCode, ...overrides })
  });
  const data = await res.json();
  return { status: res.status, data, email, session: sessions.get(id) };
}

async function assertFailed(result, status) {
  assert.strictEqual(result.status, status, JSON.stringify(result.data));
  assert.strictEqual(result.session.userId, undefined);
  if (typeof result.email === 'string') {
    assert.strictEqual(await userRow(result.email), undefined);
  }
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
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orphan_pool (
      id SERIAL PRIMARY KEY,
      user_id INTEGER UNIQUE REFERENCES users(id),
      status VARCHAR(32),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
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

  const db = {
    query: (sql, params) => {
      queries.push({ sql, transaction: false });
      return pool.query(sql, params);
    },
    connect: async () => {
      // Synchronize only the initial registration transactions; placement opens
      // another transaction after the successful registration commits.
      if (barrier && barrier.arrived < barrier.total) {
        const current = barrier;
        current.arrived++;
        if (current.arrived === current.total) current.release();
        await current.promise;
      }
      const client = await pool.connect();
      return {
        query: async (sql, params) => {
          queries.push({ sql, transaction: true });
          if (fault && fault.match.test(sql)) {
            const current = fault;
            if (current.action === 'skip') {
              return { rows: [], rowCount: 0, command: 'UPDATE' };
            }
            if (current.action === 'after') {
              await client.query(sql, params);
            }
            // Run a real SQL error so PostgreSQL marks the transaction as aborted.
            return client.query('SELECT * FROM injected_missing_registration_table');
          }
          return client.query(sql, params);
        },
        release: (err) => client.release(err)
      };
    }
  };

  const app = express();
  app.use(express.json());
  app.set('db', db);
  app.use((req, res, next) => {
    const id = req.headers['x-test-session'];
    const session = {};
    Object.defineProperty(session, 'userId', {
      enumerable: true,
      configurable: true,
      get() { return this._userId; },
      set(value) {
        this._userId = value;
        this.committedBeforeSession = queries.some((q) => q.sql === 'COMMIT');
      }
    });
    req.session = session;
    sessions.set(id, session);
    next();
  });
  app.use(require('../routes/betaNda').router);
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

const redemptionPatterns = {
  master: /UPDATE beta_codes/,
  founder: /UPDATE beta_invites/,
  fnd: /UPDATE cohort_invites/,
  primeCohort: /UPDATE cohort_invites/,
  primeShared: /UPDATE invite_codes/
};

for (const kind of Object.keys(sources)) {
  test(`${kind}: successful registration creates the user and consumes the code once`, async () => {
    const code = await makeCode(kind);
    queries.length = 0;
    const result = await register(code);
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    const user = await userRow(result.email);
    assert.ok(user);
    assert.strictEqual(result.session.userId, user.id);
    assert.strictEqual(result.session.committedBeforeSession, true);
    assert.ok(await require('bcrypt').compare('LocalTest12345', user.password_hash));
    assert.ok(sources[kind].used(await codeRow(kind, code)));
    assert.strictEqual((await pool.query('SELECT 1 FROM user_profiles WHERE user_id = $1', [user.id])).rows.length, 1);
    assert.strictEqual((await pool.query('SELECT 1 FROM affiliate_houses WHERE user_id = $1', [user.id])).rows.length, 2);
    assert.ok(queries.filter((q) => /INSERT INTO users|UPDATE (beta_codes|beta_invites|cohort_invites|invite_codes)/.test(q.sql))
      .every((q) => q.transaction));
    assert.ok(queries.filter((q) => /DO \$cohort\$/.test(q.sql)).every((q) => !q.transaction));

    const exhausted = await register(code);
    await assertFailed(exhausted, 400);
    assert.strictEqual(pool.idleCount, pool.totalCount);
  });

  test(`${kind}: duplicate email and invalid input leave the code available`, async () => {
    const code = await makeCode(kind);
    const beforeCode = await codeRow(kind, code);
    queries.length = 0;
    const duplicate = await register(code, { email: 'EXISTING@example.test' });
    assert.strictEqual(duplicate.status, 500);
    assert.strictEqual(duplicate.session.userId, undefined);
    assert.strictEqual(queries.filter((q) => /INSERT INTO users/.test(q.sql)).length, 1);
    assert.deepStrictEqual(await codeRow(kind, code), beforeCode);

    for (const overrides of [
      { email: '   ' },
      { email: { invalid: true } },
      { password: { invalid: true } },
      { password: '' }
    ]) {
      const invalid = await register(code, overrides);
      assert.strictEqual(invalid.status, 400, JSON.stringify(invalid.data));
      assert.strictEqual(invalid.session.userId, undefined);
    }
    assert.deepStrictEqual(await codeRow(kind, code), beforeCode);
    const retry = await register(code);
    assert.strictEqual(retry.status, 201, JSON.stringify(retry.data));
  });

  test(`${kind}: failures after user insertion roll back and allow a retry`, async () => {
    const code = await makeCode(kind);
    const beforeCode = await codeRow(kind, code);
    for (const [action, status] of [['before', 500], ['after', 500], ['skip', 400]]) {
      fault = { match: redemptionPatterns[kind], action };
      try {
        const result = await register(code);
        await assertFailed(result, status);
      } finally {
        fault = null;
      }
      assert.deepStrictEqual(await codeRow(kind, code), beforeCode);
      assert.strictEqual(pool.idleCount, pool.totalCount);
    }
    const retry = await register(code);
    assert.strictEqual(retry.status, 201, JSON.stringify(retry.data));
    assert.ok(sources[kind].used(await codeRow(kind, code)));
  });

  test(`${kind}: concurrent registrations for the last use create one account`, async () => {
    const code = await makeCode(kind);
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    barrier = { total: 2, arrived: 0, promise, release };
    const timer = setTimeout(release, 5000);
    let results;
    try {
      results = await Promise.all([register(code), register(code)]);
      assert.strictEqual(barrier.arrived, 2);
    } finally {
      clearTimeout(timer);
      barrier = null;
    }
    assert.deepStrictEqual(results.map((r) => r.status).sort(), [201, 400]);
    for (const result of results) {
      if (result.status === 201) {
        assert.ok(await userRow(result.email));
        assert.ok(result.session.userId);
      } else {
        await assertFailed(result, 400);
      }
    }
    assert.ok(sources[kind].used(await codeRow(kind, code)));
    assert.strictEqual(pool.idleCount, pool.totalCount);
  });
}

test('invalid codes and FIN-REV codes are rejected without changing existing data', async () => {
  await assertFailed(await register('UNKNOWN-CODE'), 400);

  await pool.query(`INSERT INTO invite_codes (code, status, created_by) VALUES ('FIN-REV-REG-1', 'ACTIVE', 'admin')`);
  await pool.query(`INSERT INTO beta_invites (code) VALUES ('FIN-REV-REG-2')`);
  await pool.query(`INSERT INTO cohort_invites (code, cohort_type, invited_email) VALUES ('FIN-REV-REG-3', 'FOUNDER', '')`);
  await pool.query(`INSERT INTO beta_codes (code, max_uses, uses_count) VALUES ('FIN-REV-REG-4', 5, 2)`);

  const snapshot = async () => {
    const result = {};
    for (const table of ['invite_codes', 'beta_invites', 'cohort_invites', 'beta_codes']) {
      result[table] = (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
    }
    return result;
  };
  const beforeData = await snapshot();
  for (const code of ['FIN-REV-REG-1', ' fin–rev–reg–2 ', 'FIN-REV-REG-3', 'FIN_REV_REG_4']) {
    const result = await register(code);
    await assertFailed(result, 400);
    assert.strictEqual(result.data.code, 'INVITE_RESERVED_FOR_LAUNCH');
  }
  assert.deepStrictEqual(await snapshot(), beforeData);
});

test('existing lookup order is preserved when a code exists in multiple tables', async () => {
  const code = 'P100-REG-OVERLAP';
  for (const kind of ['primeShared', 'founder', 'primeCohort', 'master']) {
    await sources[kind].insert(code);
  }
  const first = await register(code);
  assert.strictEqual(first.status, 201, JSON.stringify(first.data));
  assert.ok(sources.primeShared.used(await codeRow('primeShared', code)));
  for (const kind of ['founder', 'primeCohort', 'master']) {
    assert.ok(!sources[kind].used(await codeRow(kind, code)));
  }
  await assertFailed(await register(code), 400);
});

test('multi-use master codes preserve historical counts and increment only on success', async () => {
  await pool.query(`INSERT INTO beta_codes (code, max_uses, uses_count) VALUES ('MASTER-HISTORICAL', 5, 3)`);
  const duplicate = await register('MASTER-HISTORICAL', { email: 'existing@example.test' });
  assert.strictEqual(duplicate.status, 500);
  assert.strictEqual((await codeRow('master', 'MASTER-HISTORICAL')).uses_count, 3);
  assert.strictEqual((await register('MASTER-HISTORICAL')).status, 201);
  assert.strictEqual((await register('MASTER-HISTORICAL')).status, 201);
  await assertFailed(await register('MASTER-HISTORICAL'), 400);
  assert.strictEqual((await codeRow('master', 'MASTER-HISTORICAL')).uses_count, 5);
});

test('optional profile and affiliate writes can fail without aborting registration', async () => {
  const code = await makeCode('master');
  await pool.query(`
    CREATE FUNCTION fail_optional_registration() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'simulated optional write failure'; END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_optional_profile BEFORE INSERT ON user_profiles
      FOR EACH ROW EXECUTE FUNCTION fail_optional_registration();
    CREATE TRIGGER fail_optional_house BEFORE INSERT ON affiliate_houses
      FOR EACH ROW EXECUTE FUNCTION fail_optional_registration();
  `);
  try {
    const result = await register(code);
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    const user = await userRow(result.email);
    assert.ok(user);
    assert.ok(sources.master.used(await codeRow('master', code)));
    assert.strictEqual((await pool.query('SELECT 1 FROM user_profiles WHERE user_id = $1', [user.id])).rows.length, 0);
    assert.strictEqual((await pool.query('SELECT 1 FROM affiliate_houses WHERE user_id = $1', [user.id])).rows.length, 0);
  } finally {
    await pool.query(`
      DROP TRIGGER fail_optional_profile ON user_profiles;
      DROP TRIGGER fail_optional_house ON affiliate_houses;
      DROP FUNCTION fail_optional_registration();
    `);
  }
});

test('missing attribution columns use the base user insert', async () => {
  const code = await makeCode('master');
  await pool.query('ALTER TABLE users RENAME COLUMN relationship_tag TO relationship_tag_legacy');
  try {
    const result = await register(code);
    assert.strictEqual(result.status, 201, JSON.stringify(result.data));
    assert.ok(await userRow(result.email));
    assert.ok(sources.master.used(await codeRow('master', code)));
  } finally {
    await pool.query('ALTER TABLE users RENAME COLUMN relationship_tag_legacy TO relationship_tag');
  }
});

test('member referral quota is restored after failure and enforced concurrently', async () => {
  const referrer = (await pool.query(`
    INSERT INTO users (email, password_hash, referral_code, monthly_invites_remaining)
    VALUES ('referrer@example.test', 'existing', 'FACTS-REF001', 1)
    RETURNING id
  `)).rows[0];
  const remaining = async () => (await pool.query(
    'SELECT monthly_invites_remaining FROM users WHERE id = $1', [referrer.id]
  )).rows[0].monthly_invites_remaining;

  const closed = await register('FACTS-REF001');
  await assertFailed(closed, 403);

  process.env.BETA_INVITE_ONLY = 'false';
  try {
    const duplicate = await register('FACTS-REF001', { email: 'existing@example.test' });
    assert.strictEqual(duplicate.status, 500);
    assert.strictEqual(await remaining(), 1);

    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    barrier = { total: 2, arrived: 0, promise, release };
    const timer = setTimeout(release, 5000);
    let results;
    try {
      results = await Promise.all([register('FACTS-REF001'), register('FACTS-REF001')]);
    } finally {
      clearTimeout(timer);
      barrier = null;
    }
    assert.deepStrictEqual(results.map((r) => r.status).sort(), [201, 400]);
    assert.strictEqual(await remaining(), 0);
  } finally {
    process.env.BETA_INVITE_ONLY = 'true';
  }
});
