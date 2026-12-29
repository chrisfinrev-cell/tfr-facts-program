'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const settingsOverview = require('../lib/settingsOverview');
const certificationSweep = require('../lib/certificationSweep');
const { computeReserveIndex, computeHealthScore } = require('../modules/mod_legacy_lens/health-score');
const { clearTransactionColumnsCache } = require('../lib/transaction-columns');

const testUrl = process.env.SETTINGS_TEST_DATABASE_URL
  || process.env.CERTIFICATION_TEST_DATABASE_URL
  || process.env.DELETION_TEST_DATABASE_URL;
if (testUrl && !['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname)) {
  throw new Error('Settings and certification tests must use a local database.');
}

// Registers one route exactly as written in server.js and returns a caller for it.
function mountRoute(method, route, deps) {
  const start = serverSource.indexOf(`app.${method}('${route}'`);
  assert.ok(start >= 0, `${route} is missing`);
  const end = serverSource.slice(start).search(/\r?\n\}\);/);
  assert.ok(end > 0, `${route} has no end`);
  let handler;
  const constants = new Proxy({
    ...deps,
    requireAuth: () => {},
    app: { [method]: (_path, _auth, fn) => { handler = fn; } },
    console: { log() {}, error() {}, warn() {} },
    Object, Set, JSON, parseInt, Array, Error, Date
  }, {
    has: (t, k) => k in t || (typeof k === 'string' && /^[A-Z0-9_]+$/.test(k)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : (k in t ? t[k] : 0))
  });
  vm.runInNewContext(serverSource.slice(start, start + end) + '\n});', constants);
  return async (userId, body = {}) => {
    const out = { status: 200 };
    const res = {
      status(code) { out.status = code; return res; },
      json(payload) { out.body = JSON.parse(JSON.stringify(payload)); return res; }
    };
    await handler({ userId, body }, res);
    return out;
  };
}

// Column names and types follow the production schema.
const SCHEMA = `
  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    name VARCHAR(255),
    password_hash VARCHAR(255),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    pricing_tier VARCHAR(64),
    subscription_tier VARCHAR(64),
    plan VARCHAR(64),
    referral_code VARCHAR(64),
    is_creator BOOLEAN DEFAULT FALSE,
    paid_until TIMESTAMPTZ,
    promo_code_used TEXT,
    promo_grace_expired BOOLEAN DEFAULT FALSE,
    two_factor_enabled BOOLEAN DEFAULT FALSE,
    display_name VARCHAR(255),
    avatar_url TEXT,
    avatar_color VARCHAR(32),
    credit_report_uploaded BOOLEAN DEFAULT FALSE,
    is_facts_certified BOOLEAN DEFAULT FALSE,
    sovereign_oath_signed BOOLEAN DEFAULT FALSE,
    discovery_scan_completed BOOLEAN DEFAULT FALSE,
    bank_linked BOOLEAN DEFAULT FALSE,
    certification_status VARCHAR(32),
    certification_date TIMESTAMPTZ,
    flagged_institutions JSONB DEFAULT '[]'::jsonb
  );
  CREATE TABLE households (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    co_admin_id INTEGER,
    is_incubator BOOLEAN NOT NULL DEFAULT FALSE,
    cancelled_at TIMESTAMPTZ,
    cancellation_grace_ends_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE household_members (
    id SERIAL PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role VARCHAR(32) NOT NULL DEFAULT 'member',
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    is_sub_account BOOLEAN NOT NULL DEFAULT FALSE,
    broke_away_at TIMESTAMPTZ,
    commission_eligible BOOLEAN NOT NULL DEFAULT FALSE,
    affiliate_id INTEGER
  );
  CREATE TABLE transactions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL,
    type VARCHAR(32) NOT NULL DEFAULT 'income',
    description TEXT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    category_id INTEGER,
    transaction_date DATE,
    is_split BOOLEAN DEFAULT FALSE,
    amount NUMERIC,
    import_batch_id INTEGER,
    source VARCHAR(64),
    bank_account_id INTEGER,
    brokerage_account_id INTEGER,
    subcategory VARCHAR(64)
  );
  CREATE SCHEMA mod_plaid;
  CREATE TABLE mod_plaid.user_items (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL UNIQUE,
    access_token_encrypted TEXT NOT NULL,
    institution_name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    session_id VARCHAR(128),
    institution_id TEXT,
    transactions_sync_cursor TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE mod_plaid.account_balances (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT,
    account_id TEXT,
    current_cents INTEGER,
    available_cents INTEGER,
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_item_id INTEGER REFERENCES mod_plaid.user_items(id) ON DELETE CASCADE,
    account_name TEXT,
    official_name TEXT,
    account_type VARCHAR(32),
    account_subtype VARCHAR(32),
    current_balance NUMERIC(14,2),
    available_balance NUMERIC(14,2),
    currency_code VARCHAR(3) DEFAULT 'USD',
    last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, account_id)
  );
  CREATE TABLE mod_plaid.synced_transactions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plaid_transaction_id TEXT UNIQUE,
    amount_cents INTEGER,
    name TEXT,
    date DATE,
    pending BOOLEAN DEFAULT FALSE,
    user_item_id INTEGER REFERENCES mod_plaid.user_items(id) ON DELETE CASCADE,
    account_id TEXT,
    amount NUMERIC(12,2),
    transaction_date DATE,
    merchant_name TEXT,
    category JSONB,
    ledger_entry_id INTEGER,
    core_transaction_id INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

describe('Legacy plaid_accounts reads', () => {
  it('are gone from the settings, sweep and Reserve Index code', () => {
    for (const file of ['lib/settingsOverview.js', 'lib/certificationSweep.js', 'modules/mod_legacy_lens/health-score.js']) {
      const src = fs.readFileSync(path.join(root, file), 'utf8');
      assert.doesNotMatch(src, /FROM\s+plaid_(accounts|transactions)/);
      assert.doesNotMatch(src, /access_token/);
    }
    assert.match(serverSource, /settingsOverview\.loadSettingsUser\(pool, userId\)/);
    assert.match(serverSource, /certificationSweep\.runCertificationAISweep\(pool, userId\)/);
  });
});

describe('Production-shaped schema', { skip: !testUrl }, () => {
  let admin, pool, dbName, seq = 0;
  let settings, certification, acknowledge;

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const user = async (plan = 'paid') => (await one(
    `INSERT INTO users (email, name, password_hash, plan, paid_until)
     VALUES ($1, 'Test', 'hash-secret', $2, NOW() + INTERVAL '30 days') RETURNING id`,
    [`u${++seq}@example.test`, plan]
  )).id;
  const link = async (userId, institution = 'Ally Bank', status = 'active') => (await one(
    `INSERT INTO mod_plaid.user_items (user_id, item_id, access_token_encrypted, institution_name, status)
     VALUES ($1, $2, 'token-secret', $3, $4) RETURNING id`,
    [userId, `item-${++seq}`, institution, status]
  )).id;
  const account = (userId, itemId, current, type = 'depository', available = current) => pool.query(
    `INSERT INTO mod_plaid.account_balances
       (user_id, user_item_id, account_id, account_name, account_type, current_balance, available_balance)
     VALUES ($1, $2, $3, 'Checking', $4, $5, $6)`,
    [userId, itemId, `acct-${++seq}`, type, current, available]
  );
  const synced = (userId, itemId, name, amount, daysAgo = 5, merchant = null) => pool.query(
    `INSERT INTO mod_plaid.synced_transactions
       (user_id, user_item_id, plaid_transaction_id, account_id, amount, transaction_date, name, merchant_name)
     VALUES ($1, $2, $3, 'acct', $4, CURRENT_DATE - $5::int, $6, $7)`,
    [userId, itemId, `txn-${++seq}`, amount, daysAgo, name, merchant]
  );
  const ledger = (userId, dollars, type = 'expense', daysAgo = 10, centsOnly = false) => pool.query(
    `INSERT INTO transactions (user_id, amount_cents, amount, type, transaction_date, occurred_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN NULL ELSE CURRENT_DATE - $6::int END,
             NOW() - make_interval(days => $6::int))`,
    [userId, Math.round(dollars * 100), centsOnly ? null : dollars, type, centsOnly, daysAgo]
  );

  before(async () => {
    const { Pool } = require('pg');
    dbName = `settings_test_${process.pid}_${Date.now()}`;
    admin = new Pool({ connectionString: testUrl, ssl: false });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(testUrl);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString(), ssl: false });
    await pool.query(SCHEMA);
    clearTransactionColumnsCache();

    const hasProAccess = async (u) => {
      const row = typeof u === 'object' ? u : await one('SELECT plan FROM users WHERE id = $1', [u]);
      return row.plan === 'paid';
    };
    const deps = {
      pool,
      hasProAccess,
      settingsOverview,
      certificationSweep,
      runCertificationAISweep: (id) => certificationSweep.runCertificationAISweep(pool, id)
    };
    settings = mountRoute('get', '/api/settings/all', deps);
    certification = mountRoute('get', '/api/certification/status', deps);
    acknowledge = mountRoute('post', '/api/certification/acknowledge-sweep', deps);
  });

  after(async () => {
    clearTransactionColumnsCache();
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    }
  });

  describe('GET /api/settings/all', () => {
    it('loads for a free user with defaults', async () => {
      const id = await user('free');
      await account(id, await link(id), 100);
      const r = await settings(id);
      assert.equal(r.status, 200);
      assert.equal(r.body.user.id, id);
      assert.equal(r.body.user.subscription_plan_type, 'monthly');
      assert.equal(r.body.notification_prefs.bill_due_reminders, true);
      assert.equal(r.body.notification_prefs.product_updates, false);
      assert.equal(r.body.subscription, null);
      assert.deepEqual(r.body.plaid_accounts, []);
    });

    it('returns only active accounts for a Pro user and no secrets', async () => {
      const id = await user();
      const other = await user();
      await account(id, await link(id, 'Ally Bank'), 250);
      await account(id, await link(id, 'Old Bank', 'revoked'), 900);
      await account(other, await link(other, 'Other Bank'), 50);
      const hh = await one(`INSERT INTO households (name, owner_id) VALUES ('Home', $1) RETURNING id`, [id]);
      await pool.query(`INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'owner')`, [hh.id, id]);

      const r = await settings(id);
      assert.equal(r.status, 200);
      assert.equal(r.body.has_pro, true);
      assert.equal(r.body.plaid_accounts.length, 1);
      assert.equal(r.body.plaid_accounts[0].institution_name, 'Ally Bank');
      assert.equal(r.body.plaid_accounts[0].account_mask, null);
      assert.equal(Number(r.body.plaid_accounts[0].current_balance), 250);
      assert.equal(r.body.family.is_owner, true);
      const text = JSON.stringify(r.body);
      assert.doesNotMatch(text, /token-secret|hash-secret|access_token/);
    });

    it('returns 404 for an unknown user', async () => {
      assert.equal((await settings(999999)).status, 404);
    });

    it('still uses the optional columns and subscriptions table where they exist', async () => {
      const id = await user();
      await pool.query(`
        ALTER TABLE users ADD COLUMN notification_prefs JSONB, ADD COLUMN subscription_plan_type VARCHAR(32);
        CREATE TABLE subscriptions (
          id SERIAL PRIMARY KEY, user_id INTEGER, plan TEXT, amount_cents INTEGER, status TEXT,
          started_at TIMESTAMPTZ, expires_at TIMESTAMPTZ, stripe_payment_link TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW()
        );`);
      try {
        await pool.query(
          `UPDATE users SET notification_prefs = '{"product_updates": true}', subscription_plan_type = 'annual' WHERE id = $1`,
          [id]
        );
        await pool.query(`INSERT INTO subscriptions (user_id, plan, amount_cents, status) VALUES ($1, 'pro', 14990, 'completed')`, [id]);
        const r = await settings(id);
        assert.equal(r.status, 200);
        assert.equal(r.body.user.subscription_plan_type, 'annual');
        assert.equal(r.body.notification_prefs.product_updates, true);
        assert.equal(r.body.subscription.amount_cents, 14990);
      } finally {
        await pool.query(`
          DROP TABLE subscriptions;
          ALTER TABLE users DROP COLUMN notification_prefs, DROP COLUMN subscription_plan_type;`);
      }
    });
  });

  describe('Certification sweep', () => {
    const gate = (id) => pool.query(
      `UPDATE users SET discovery_scan_completed = TRUE, credit_report_uploaded = TRUE,
         sovereign_oath_signed = TRUE WHERE id = $1`,
      [id]
    );

    it('flags recent outgoing payments to unlinked institutions', async () => {
      const id = await user();
      const item = await link(id, 'Ally Bank');
      const revoked = await link(id, 'Capital One', 'revoked');
      const other = await user();
      await synced(id, item, 'ALLY BANK TRANSFER', 100);
      await synced(id, item, 'CARD PMT', 75, 3, 'Capital One');
      await synced(id, item, 'CAPITAL ONE PMT', 60, 10);
      await synced(id, item, 'VANGUARD DEPOSIT', -500);
      await synced(id, item, 'FIDELITY', 200, 120);
      await synced(id, revoked, 'ROBINHOOD', 40);
      await synced(other, await link(other), 'SCHWAB', 30);

      const alerts = await certificationSweep.runCertificationAISweep(pool, id);
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].institution, 'Capital One');
      assert.equal(alerts[0].keyword, 'capital one');
      assert.equal(Number(alerts[0].amount), 75);
      assert.ok(alerts[0].date);
      assert.equal(alerts[0].transaction_name, 'CARD PMT');
    });

    it('blocks certification until the alert is acknowledged', async () => {
      const id = await user();
      await gate(id);
      await synced(id, await link(id), 'NAVIENT PAYMENT', 120);

      const first = (await certification(id)).body.certification;
      assert.equal(first.pendingSweepCount, 1);
      assert.equal(first.allGatesMet, false);
      assert.equal(first.status, 'incomplete');

      assert.equal((await acknowledge(id, { institutionName: 'NAVIENT PAYMENT' })).status, 200);
      const second = (await certification(id)).body.certification;
      assert.equal(second.pendingSweepCount, 0);
      assert.equal(second.status, 'certified');
    });

    it('downgrades a certified user when a new alert appears', async () => {
      const id = await user();
      await gate(id);
      const item = await link(id, '');
      assert.equal((await certification(id)).body.certification.status, 'certified');
      await synced(id, item, 'KLARNA', 25);
      const r = (await certification(id)).body.certification;
      assert.equal(r.pendingSweepCount, 1);
      assert.equal(r.status, 'incomplete');
      assert.equal((await one('SELECT is_facts_certified FROM users WHERE id = $1', [id])).is_facts_certified, false);
    });

    it('runs only for users with an active link', async () => {
      const id = await user();
      await synced(id, await link(id, 'Ally Bank', 'revoked'), 'NAVIENT', 50);
      const r = (await certification(id)).body.certification;
      assert.equal(r.gates.bankLinked, false);
      assert.equal(r.pendingSweepCount, 0);
    });

    it('does not alert on generic debt-payment phrases alone', async () => {
      const id = await user();
      const item = await link(id, 'Ally Bank');
      await synced(id, item, 'CREDIT CARD PAYMENT', 80);
      await synced(id, item, 'MORTGAGE PAYMENT', 1400);
      await synced(id, item, 'STUDENT LOAN', 220);
      await synced(id, item, 'CAR PAYMENT', 310);
      await synced(id, item, 'LOAN PAYMENT', 90);

      assert.deepEqual(await certificationSweep.runCertificationAISweep(pool, id), []);
    });

    it('still alerts when a generic phrase names an unlinked institution', async () => {
      const id = await user();
      const item = await link(id, 'Ally Bank');
      await synced(id, item, 'CHASE CREDIT CARD PAYMENT', 80);
      await synced(id, item, 'WELLS FARGO MORTGAGE PAYMENT', 1400);
      await synced(id, item, 'NAVIENT STUDENT LOAN', 220);

      const alerts = await certificationSweep.runCertificationAISweep(pool, id);
      assert.deepEqual(alerts.map((alert) => alert.keyword).sort(), [
        'chase',
        'navient',
        'wells fargo'
      ]);
    });

    it('does not treat a linked institution payment as undeclared', async () => {
      const id = await user();
      const item = await link(id, 'Chase');
      await synced(id, item, 'CHASE CREDIT CARD PAYMENT', 80);
      assert.deepEqual(await certificationSweep.runCertificationAISweep(pool, id), []);
    });

    it('does not match institution keywords inside unrelated words', async () => {
      const id = await user();
      const item = await link(id, 'Ally Bank');
      await synced(id, item, 'UPLIFTING YOGA', 25);
      await synced(id, item, 'MARCUSWELL CAFE', 12);
      await synced(id, item, 'ASPIREVISION LLC', 18);
      assert.deepEqual(await certificationSweep.runCertificationAISweep(pool, id), []);
    });

    it('keeps a later description acknowledged for the same institution', async () => {
      const id = await user();
      await gate(id);
      const item = await link(id);
      await synced(id, item, 'NAVIENT PAYMENT', 120);
      assert.equal((await acknowledge(id, { institutionName: 'NAVIENT PAYMENT' })).status, 200);
      await synced(id, item, 'NAVIENT AUTOPAY', 120, 2);
      const after = (await certification(id)).body.certification;
      assert.equal(after.pendingSweepCount, 0);
      assert.equal(after.status, 'certified');
    });

    it('keeps query failures non-fatal', async () => {
      const original = console.error;
      console.error = () => {};
      try {
        const broken = { query: async () => { throw new Error('boom'); } };
        assert.deepEqual(await certificationSweep.runCertificationAISweep(broken, 1), []);
      } finally {
        console.error = original;
      }
    });
  });

  describe('Reserve Index', () => {
    it('scores liquid balances against ledger expenses', async () => {
      const id = await user();
      const item = await link(id);
      await account(id, item, 4000);
      await account(id, item, null, 'depository', 2000);
      await account(id, item, 9000, 'credit');
      await account(id, await link(id, 'Old', 'revoked'), 50000);
      await ledger(id, 6000);
      await ledger(id, 6000, 'expense', 20, true);
      await ledger(id, 99999, 'income');
      await ledger(id, 99999, 'expense', 400);
      await ledger(id, 99999, 'expense', 400, true);

      const r = await computeReserveIndex(id, pool);
      assert.equal(r.reserve_balance, 6000);
      assert.equal(r.monthly_burn, 1000);
      assert.equal(r.months_covered, 6);
      assert.equal(r.score, 50);
      assert.equal(r.status, 'building');
    });

    it('reaches optimal and critical from real values', async () => {
      const rich = await user();
      await account(rich, await link(rich), 24000);
      await ledger(rich, 12000);
      assert.equal((await computeReserveIndex(rich, pool)).status, 'optimal');

      const low = await user();
      await account(low, await link(low), 0);
      await ledger(low, 12000);
      const r = await computeReserveIndex(low, pool);
      assert.equal(r.score, 0);
      assert.equal(r.status, 'critical');
    });

    it('reports no_data without balances or without spending', async () => {
      const empty = await user();
      const noSpend = await user();
      await account(noSpend, await link(noSpend), 5000);
      const noBalance = await user();
      await ledger(noBalance, 1000);
      const expected = { score: 50, label: 'The Shield', status: 'no_data' };
      for (const id of [empty, noSpend, noBalance]) {
        assert.deepEqual(await computeReserveIndex(id, pool), expected);
      }
    });

    it('feeds the composite score', async () => {
      const id = await user();
      await account(id, await link(id), 12000);
      await ledger(id, 12000);
      const score = await computeHealthScore(id, pool);
      assert.equal(score.reserve_index.score, 100);
      assert.equal(score.reserve_index.status, 'optimal');
    });

    it('logs and rethrows unexpected query errors', async () => {
      const logged = [];
      const original = console.error;
      console.error = (...args) => logged.push(args.join(' '));
      try {
        const broken = { query: async () => { throw new Error('connection lost'); } };
        await assert.rejects(computeHealthScore(1, broken), /connection lost/);
      } finally {
        console.error = original;
      }
      assert.ok(logged.some((l) => l.includes('Reserve Index query failed: connection lost')));
    });
  });
});
