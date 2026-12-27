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
    INSERT INTO cohort_invites (code, cohort_type, invited_email, status, expires_at) VALUES
      ('FND-UI-1', 'FOUNDER', '', 'PENDING', NULL),
      ('P100-UI-COHORT', 'PRIME100', '', 'PENDING', NULL),
      ('FND-UI-PRIME', 'PRIME100', '', 'PENDING', NULL),
      ('FND-UI-USED', 'FOUNDER', '', 'CLAIMED', NULL),
      ('FND-UI-EXPIRED', 'FOUNDER', '', 'PENDING', NOW() - INTERVAL '1 day'),
      ('FND-UI-OVERLAP', 'FOUNDER', '', 'PENDING', NULL),
      ('FIN-REV-UI-1', 'FOUNDER', '', 'PENDING', NULL);
    INSERT INTO invite_codes (code, status, created_by) VALUES
      ('P100-UI-SHARED', 'ACTIVE', 'admin'),
      ('P100-UI-USED', 'USED', 'admin'),
      ('FIN-REV-UI-1', 'ACTIVE', 'admin');
    INSERT INTO beta_invites (code, recipient_metadata) VALUES
      ('FOUNDER-UI-1', '{"pool":"founder"}'),
      ('P100-UI-TARGET', '{"pool":"admin","cohort":"PRIME100"}'),
      ('FND-UI-OVERLAP', '{"letter":"material"}');
    INSERT INTO users (email, password_hash, referral_code, relationship_tag) VALUES
      ('family@example.test', 'existing', 'FACTS-FAMILY', 'FAMILY'),
      ('member@example.test', 'existing', 'FACTS-MEMBER', 'STANDARD');
  `);

  const app = express();
  app.use(express.json());
  app.set('db', pool);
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


async function context(code) {
  const query = code === undefined ? '' : '?code=' + encodeURIComponent(code);
  const res = await fetch(base + '/api/auth/invite-context' + query);
  return { status: res.status, data: await res.json() };
}

const { letterCopy } = require('../lib/disclosureBadges');

test('cohort disclosures follow stored cohort type and accept normalized input', async () => {
  for (const [code, cohort, letter] of [
    ['FND-UI-1', 'FOUNDER', 'founder'],
    ['  fnd–ui–1\n', 'FOUNDER', 'founder'],
    ['\u200Bfnd_ui_1\u00A0', 'FOUNDER', 'founder'],
    ['P100-UI-COHORT', 'PRIME100', 'hundred'],
    ['P100-UI-SHARED', 'PRIME100', 'hundred'],
    ['P100-UI-TARGET', 'PRIME100', 'hundred'],
    ['FOUNDER-UI-1', 'FOUNDER', 'founder'],
    ['FND-UI-PRIME', 'PRIME100', 'hundred']
  ]) {
    const result = await context(code);
    assert.strictEqual(result.status, 200, JSON.stringify(result.data));
    assert.strictEqual(result.data.cohort, cohort, code);
    assert.strictEqual(result.data.letter, letter, code);
    assert.strictEqual(result.data.disclosure, letterCopy(letter).disclosure, code);
    assert.strictEqual(result.data.showPersonalContactDisclosure, false, code);
  }
});

test('targeted Prime 100 invite context ignores stored cohort casing', async () => {
  const variants = ['prime100', 'PRIME100', 'Prime100', 'pRiMe100', 'prime_100'];
  for (const [i, cohort] of variants.entries()) {
    for (const [j, extra] of [{}, { letter: 'hundred' }].entries()) {
      const code = `P100-CASE-${i}-${j}`;
      const metadata = { cohort, ...extra };
      await pool.query('INSERT INTO beta_invites (code, recipient_metadata) VALUES ($1, $2)', [code, JSON.stringify(metadata)]);
      const result = await context(code.toLowerCase());
      assert.strictEqual(result.status, 200, JSON.stringify(result.data));
      assert.strictEqual(result.data.cohort, 'PRIME100', code);
      assert.strictEqual(result.data.letter, 'hundred', code);
      const stored = await pool.query('SELECT recipient_metadata, uses_count FROM beta_invites WHERE code = $1', [code]);
      const saved = stored.rows[0].recipient_metadata;
      assert.deepStrictEqual(typeof saved === 'string' ? JSON.parse(saved) : saved, metadata);
      assert.strictEqual(Number(stored.rows[0].uses_count), 0);
    }
  }

  for (const [i, metadata] of [
    { cohort: 'other' },
    { cohort: null },
    { cohort: 'prime100', letter: 'material' },
    { cohort: 'prime100', letter: 'member' }
  ].entries()) {
    const code = `P100-CASE-OTHER-${i}`;
    await pool.query('INSERT INTO beta_invites (code, recipient_metadata) VALUES ($1, $2)', [code, JSON.stringify(metadata)]);
    assert.strictEqual((await context(code)).data.cohort, null, code);
  }

  await pool.query(`INSERT INTO beta_invites (code, recipient_metadata, uses_count, max_uses, claimed_by_user_id)
    VALUES ('P100-CASE-USED', '{"cohort":"prime100"}', 1, 1, (SELECT id FROM users LIMIT 1)),
           ('FIN-REV-CASE', '{"cohort":"prime100"}', 0, 1, NULL)`);
  assert.strictEqual((await context('P100-CASE-USED')).data.cohort, null);
  assert.strictEqual((await context('FIN-REV-CASE')).status, 400);
});

test('inactive and unknown codes do not produce cohort disclosures', async () => {
  for (const code of ['FND-UI-USED', 'FND-UI-EXPIRED', 'P100-UI-USED', 'UNKNOWN-UI']) {
    const result = await context(code);
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.data.cohort, null, code);
  }
  for (const code of [undefined, '', '   ']) {
    assert.strictEqual((await context(code)).status, 400);
  }
});

test('personal-contact disclosures and lookup priority are preserved', async () => {
  const family = await context(' facts-family ');
  assert.strictEqual(family.data.showPersonalContactDisclosure, true);
  assert.strictEqual(family.data.letter, 'material');
  assert.strictEqual(family.data.disclosure, letterCopy('material').disclosure);

  const overlap = await context('FND-UI-OVERLAP');
  assert.strictEqual(overlap.data.letter, 'material');
  assert.strictEqual(overlap.data.cohort, null);

  const member = await context('FACTS-MEMBER');
  assert.strictEqual(member.data.letter, 'member');
});

test('FIN-REV codes remain blocked and previewing does not consume codes', async () => {
  for (const code of ['FIN-REV-UI-1', ' fin–rev–ui–1 ']) {
    const result = await context(code);
    assert.strictEqual(result.status, 400);
    assert.strictEqual(result.data.code, 'INVITE_RESERVED_FOR_LAUNCH');
  }
  assert.strictEqual((await pool.query("SELECT status FROM invite_codes WHERE code = 'FIN-REV-UI-1'")).rows[0].status, 'ACTIVE');
  assert.strictEqual((await pool.query("SELECT status FROM cohort_invites WHERE code = 'FND-UI-1'")).rows[0].status, 'PENDING');
});

test('frontend normalization matches registration and extracts invite URLs', () => {
  const candidates = [
    path.join(root, 'web', 'node_modules', 'typescript'),
    path.join(root, 'node_modules', 'typescript')
  ];
  const tsPath = candidates.find((p) => fs.existsSync(p));
  if (!tsPath) throw new Error('TypeScript is required to test frontend invite normalization.');
  const ts = require(tsPath);
  const source = fs.readFileSync(path.join(root, 'web', 'lib', 'inviteCode.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', compiled)(mod, mod.exports, require);
  const { normalizeInviteCode, extractInviteCode } = mod.exports;
  const { normalizeInviteCodeInput } = require('../lib/inviteCodes');

  for (const value of ['fnd-ui-1', ' \u200Bfnd–ui_1\n', 'fin_rev_ui_1', 'P100-', '', '---']) {
    assert.strictEqual(normalizeInviteCode(value), normalizeInviteCodeInput(value));
    assert.strictEqual(extractInviteCode(value), normalizeInviteCodeInput(value));
  }
  assert.strictEqual(extractInviteCode('https://app.factsmoney.com/register?ref=OTHER&code=fnd%E2%80%93ui-1'), 'FND-UI-1');
  assert.strictEqual(extractInviteCode('https://app.factsmoney.com/register?code=&ref=p100-ui-shared'), 'P100-UI-SHARED');
  assert.strictEqual(extractInviteCode('/register?code=%20fnd-ui-1%20'), 'FND-UI-1');
  assert.strictEqual(extractInviteCode('www.factsmoney.com/register#code=fnd-ui-1'), 'FND-UI-1');
  assert.strictEqual(extractInviteCode('https://app.factsmoney.com/register?code=fin-rev-ui-1'), 'FIN-REV-UI-1');
  assert.strictEqual(extractInviteCode('https://app.factsmoney.com/register'), '');
});
