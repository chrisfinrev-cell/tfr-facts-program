'use strict';

const {
  nextWarningDue,
  shouldConvertToFree,
  isCurrentWithPayments,
  runMissedPaymentWarnings
} = require('../lib/missedPaymentWarnings');

const DUE = new Date('2026-11-01T00:00:00.000Z');

function daysAfterDue(days) {
  return new Date(DUE.getTime() + days * 24 * 60 * 60 * 1000);
}

function paidAccount(overrides = {}) {
  return Object.assign({
    id: 1,
    email: 'paid@example.com',
    name: 'Pat',
    plan: 'paid',
    paid_until: DUE.toISOString(),
    subscription_status: 'past_due',
    pricing_tier: 'tfr_pro',
    is_admin: false,
    is_creator: false,
    role: 'member',
    relationship_tag: 'STANDARD',
    subscription_waived: false,
    cohort: 'STANDARD',
    cohort_authorized_tier: 'NONE',
    missed_payment_due_at: DUE.toISOString(),
    missed_payment_warning_1_sent_at: null,
    missed_payment_warning_2_sent_at: null,
    missed_payment_warning_3_sent_at: null
  }, overrides);
}

describe('missed payment warning schedule', () => {
  test('current paid account is unchanged', () => {
    const account = paidAccount({
      paid_until: daysAfterDue(20).toISOString(),
      subscription_status: 'active',
      missed_payment_due_at: null
    });
    const now = daysAfterDue(10);
    expect(isCurrentWithPayments(account, now)).toBe(true);
    expect(nextWarningDue(account, now)).toBe(null);
    expect(shouldConvertToFree(account, now)).toBe(false);
  });

  test('first warning is due one week past due', () => {
    const account = paidAccount();
    expect(nextWarningDue(account, daysAfterDue(6))).toBe(null);
    expect(nextWarningDue(account, daysAfterDue(7))).toBe(1);
  });

  test('second and third warnings are one week apart', () => {
    const afterFirst = paidAccount({
      missed_payment_warning_1_sent_at: daysAfterDue(7).toISOString()
    });
    expect(nextWarningDue(afterFirst, daysAfterDue(13))).toBe(null);
    expect(nextWarningDue(afterFirst, daysAfterDue(14))).toBe(2);

    const afterSecond = paidAccount({
      missed_payment_warning_1_sent_at: daysAfterDue(7).toISOString(),
      missed_payment_warning_2_sent_at: daysAfterDue(14).toISOString()
    });
    expect(nextWarningDue(afterSecond, daysAfterDue(20))).toBe(null);
    expect(nextWarningDue(afterSecond, daysAfterDue(21))).toBe(3);
  });

  test('does not convert before one week after the third warning', () => {
    const account = paidAccount({
      missed_payment_warning_1_sent_at: daysAfterDue(7).toISOString(),
      missed_payment_warning_2_sent_at: daysAfterDue(14).toISOString(),
      missed_payment_warning_3_sent_at: daysAfterDue(21).toISOString()
    });
    expect(shouldConvertToFree(account, daysAfterDue(27))).toBe(false);
  });

  test('converts to free one week after the third warning', () => {
    const account = paidAccount({
      missed_payment_warning_1_sent_at: daysAfterDue(7).toISOString(),
      missed_payment_warning_2_sent_at: daysAfterDue(14).toISOString(),
      missed_payment_warning_3_sent_at: daysAfterDue(21).toISOString()
    });
    expect(shouldConvertToFree(account, daysAfterDue(28))).toBe(true);
  });

  test('unpaid Founder stays on Founder rules', () => {
    const account = paidAccount({
      id: 41,
      email: 'founder-unpaid@example.com',
      plan: 'free',
      paid_until: null,
      subscription_waived: true,
      cohort: 'FOUNDER',
      missed_payment_due_at: DUE.toISOString()
    });
    expect(nextWarningDue(account, daysAfterDue(7))).toBe(null);
    expect(shouldConvertToFree(account, daysAfterDue(28))).toBe(false);
  });

  test('unpaid Prime 100 stays on Prime 100 rules', () => {
    const account = paidAccount({
      id: 42,
      email: 'prime-unpaid@example.com',
      plan: 'free',
      paid_until: null,
      subscription_waived: true,
      cohort: 'PRIME100',
      missed_payment_due_at: DUE.toISOString()
    });
    expect(nextWarningDue(account, daysAfterDue(7))).toBe(null);
    expect(shouldConvertToFree(account, daysAfterDue(28))).toBe(false);
  });

  test('waived Founder stays on Founder rules even if marked paid', () => {
    const account = paidAccount({
      id: 45,
      email: 'founder-waived@example.com',
      plan: 'paid',
      subscription_waived: true,
      cohort: 'FOUNDER'
    });
    expect(nextWarningDue(account, daysAfterDue(7))).toBe(null);
    expect(shouldConvertToFree(account, daysAfterDue(28))).toBe(false);
  });

  test('paid Founder follows the missed-payment schedule', () => {
    const account = paidAccount({
      id: 43,
      email: 'founder-paid@example.com',
      cohort: 'FOUNDER',
      subscription_waived: false
    });
    expect(nextWarningDue(account, daysAfterDue(7))).toBe(1);
    const ready = paidAccount({
      id: 43,
      email: 'founder-paid@example.com',
      cohort: 'FOUNDER',
      missed_payment_warning_1_sent_at: daysAfterDue(7).toISOString(),
      missed_payment_warning_2_sent_at: daysAfterDue(14).toISOString(),
      missed_payment_warning_3_sent_at: daysAfterDue(21).toISOString()
    });
    expect(shouldConvertToFree(ready, daysAfterDue(27))).toBe(false);
    expect(shouldConvertToFree(ready, daysAfterDue(28))).toBe(true);
  });

  test('paid Prime 100 follows the missed-payment schedule', () => {
    const account = paidAccount({
      id: 44,
      email: 'prime-paid@example.com',
      cohort: 'PRIME100',
      subscription_waived: false
    });
    expect(nextWarningDue(account, daysAfterDue(7))).toBe(1);
    const current = paidAccount({
      id: 44,
      email: 'prime-paid@example.com',
      cohort: 'PRIME100',
      paid_until: daysAfterDue(20).toISOString(),
      subscription_status: 'active',
      missed_payment_due_at: null
    });
    expect(isCurrentWithPayments(current, daysAfterDue(10))).toBe(true);
    expect(nextWarningDue(current, daysAfterDue(10))).toBe(null);
  });

  test('payment during the window cancels conversion', () => {
    const account = paidAccount({
      paid_until: daysAfterDue(40).toISOString(),
      subscription_status: 'active',
      missed_payment_warning_1_sent_at: daysAfterDue(7).toISOString(),
      missed_payment_warning_2_sent_at: daysAfterDue(14).toISOString(),
      missed_payment_warning_3_sent_at: daysAfterDue(21).toISOString()
    });
    expect(isCurrentWithPayments(account, daysAfterDue(28))).toBe(true);
    expect(shouldConvertToFree(account, daysAfterDue(28))).toBe(false);
    expect(nextWarningDue(account, daysAfterDue(28))).toBe(null);
  });
});

describe('missed payment warning job', () => {
  function createMockPool(users) {
    const updates = [];
    const emails = [];
    const client = {
      async query(sql, params) {
        const text = String(sql);
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return { rows: [], rowCount: 0 };
        if (/ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment/i.test(text)) {
          return { rows: [], rowCount: 0 };
        }
        if (/FROM users/i.test(text)) {
          return { rows: users.map((user) => Object.assign({}, user)) };
        }
        if (/SET missed_payment_due_at = \$1/i.test(text)) {
          updates.push({ type: 'due', id: params[1] });
          return { rowCount: 1, rows: [] };
        }
        if (/missed_payment_warning_1_sent_at = \$1/i.test(text)) {
          updates.push({ type: 'warning', n: 1, id: params[1] });
          const user = users.find((row) => row.id === params[1]);
          if (user) user.missed_payment_warning_1_sent_at = params[0];
          return { rowCount: 1, rows: [] };
        }
        if (/missed_payment_warning_2_sent_at = \$1/i.test(text)) {
          updates.push({ type: 'warning', n: 2, id: params[1] });
          return { rowCount: 1, rows: [] };
        }
        if (/missed_payment_warning_3_sent_at = \$1/i.test(text)) {
          updates.push({ type: 'warning', n: 3, id: params[1] });
          return { rowCount: 1, rows: [] };
        }
        if (/plan = 'free'/i.test(text)) {
          updates.push({ type: 'convert', id: params[0] });
          return { rowCount: 1, rows: [] };
        }
        if (/missed_payment_due_at = NULL/i.test(text)) {
          updates.push({ type: 'clear', id: params[0] });
          return { rowCount: 1, rows: [] };
        }
        throw new Error('Unexpected query: ' + text);
      },
      release() {}
    };
    return {
      updates,
      emails,
      pool: { async connect() { return client; } },
      sendEmail: async (message) => {
        emails.push(message);
        return { sent: true };
      }
    };
  }

  test('job leaves a current paid account unchanged', async () => {
    const mock = createMockPool([
      paidAccount({
        paid_until: daysAfterDue(15).toISOString(),
        subscription_status: 'active',
        missed_payment_due_at: null
      })
    ]);
    const stats = await runMissedPaymentWarnings(mock.pool, {
      now: daysAfterDue(8),
      execute: true,
      sendEmail: mock.sendEmail,
      log() {}
    });
    expect(stats.current).toBe(1);
    expect(stats.warned).toBe(0);
    expect(stats.converted).toBe(0);
    expect(mock.emails).toEqual([]);
    expect(mock.updates).toEqual([]);
  });

  test('job sends each warning once', async () => {
    const users = [paidAccount()];
    const mock = createMockPool(users);
    const first = await runMissedPaymentWarnings(mock.pool, {
      now: daysAfterDue(7),
      execute: true,
      sendEmail: mock.sendEmail,
      log() {}
    });
    const repeat = await runMissedPaymentWarnings(mock.pool, {
      now: daysAfterDue(7),
      execute: true,
      sendEmail: mock.sendEmail,
      log() {}
    });
    expect(first.warned).toBe(1);
    expect(repeat.warned).toBe(0);
    expect(mock.emails).toHaveLength(1);
  });
});

describe('missed payment warning cron endpoint', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const net = require('net');
  const { execFileSync } = require('child_process');
  const { Pool } = require('pg');
  const express = require('express');

  const SECRET = 'local-test-cron-secret-0123456789';
  const ENDPOINT = '/api/admin/cron/missed-payment-warnings';
  const ENV_KEYS = ['CRON_SECRET', 'CRON_MISSED_PAYMENTS_MODE', 'CRON_JOBS_DISABLED',
    'DRY_RUN', 'VERCEL_ENV', 'RESEND_API_KEY', 'EMAIL_FROM'];
  let savedEnv, tempDir, pgBin, started = false, pool, server, base;
  let day = 7;
  let emails, emailMode, emailHook;
  const realFetch = global.fetch;
  let seq = 0;

  jest.setTimeout(30000);

  beforeAll(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    const candidates = [];
    if (fs.existsSync('/usr/lib/postgresql')) {
      for (const v of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) {
        candidates.push(path.join('/usr/lib/postgresql', v, 'bin'));
      }
    }
    candidates.push(...String(process.env.PATH || '').split(path.delimiter));
    pgBin = candidates.find((dir) => fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'pg_ctl')));
    if (!pgBin) throw new Error('Local PostgreSQL binaries are required.');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'missed-payment-pg-'));
    const port = await new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    execFileSync(pgBin + '/initdb', ['-D', path.join(tempDir, 'data'), '-U', 'postgres', '--auth=trust', '-E', 'UTF8'], { stdio: 'ignore' });
    execFileSync(pgBin + '/pg_ctl', ['-D', path.join(tempDir, 'data'), '-o', `-h 127.0.0.1 -p ${port} -k ${tempDir}`,
      '-l', path.join(tempDir, 'log'), '-w', 'start'], { stdio: 'ignore' });
    started = true;
    pool = new Pool({ connectionString: `postgresql://postgres@localhost:${port}/postgres` });
    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        name TEXT,
        plan TEXT,
        paid_until TIMESTAMPTZ,
        subscription_status TEXT,
        pricing_tier TEXT,
        is_admin BOOLEAN DEFAULT FALSE,
        is_creator BOOLEAN DEFAULT FALSE,
        role TEXT DEFAULT 'member',
        relationship_tag TEXT DEFAULT 'STANDARD',
        subscription_waived BOOLEAN DEFAULT FALSE,
        cohort TEXT DEFAULT 'STANDARD',
        cohort_authorized_tier TEXT DEFAULT 'NONE',
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE user_data (user_id INTEGER REFERENCES users(id), content TEXT);
    `);
    const client = await pool.connect();
    try {
      await require('../migrations/20261220023000_missed_payment_warning_columns').up(client);
      await require('../migrations/20261227010000_cron_runs').up(client);
    } finally {
      client.release();
    }

    const missed = require('../modules/mod_cron/missed-payments');
    const original = missed.runMissedPayments;
    jest.spyOn(missed, 'runMissedPayments').mockImplementation((db, options) =>
      original(db, { ...options, emailIntervalMs: 0 }));
    const app = express();
    app.set('db', pool);
    app.use('/api/admin/cron', require('../modules/mod_cron').createRouter({ now: () => daysAfterDue(day) }));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}`;

    global.fetch = async (url, init = {}) => {
      if (String(url) === 'https://api.resend.com/emails') {
        const email = { ...JSON.parse(init.body), key: init.headers['Idempotency-Key'] };
        emails.push(email);
        if (emailHook) await emailHook(email);
        if (emailMode === 'failed') return new Response(JSON.stringify({ message: 'rejected' }), { status: 422 });
        if (emailMode === 'uncertain') return new Response(JSON.stringify({ message: 'unavailable' }), { status: 503 });
        return new Response(JSON.stringify({ id: `email-${emails.length}` }), { status: 200 });
      }
      if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init);
      throw new Error('External fetch is disabled in tests');
    };
  });

  afterAll(async () => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
    if (started) {
      execFileSync(pgBin + '/pg_ctl', ['-D', path.join(tempDir, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  beforeEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.CRON_SECRET = SECRET;
    process.env.RESEND_API_KEY = 'local-test';
    process.env.VERCEL_ENV = 'production';
    await pool.query('TRUNCATE users, user_data, mod_cron.email_outbox, mod_cron.items, mod_cron.runs, mod_cron.leases CASCADE');
    day = 7;
    emails = [];
    emailMode = null;
    emailHook = null;
  });

  async function addUser(overrides = {}) {
    const values = {
      email: `user-${++seq}@example.test`,
      name: 'Pat',
      plan: 'paid',
      paid_until: DUE,
      subscription_status: 'past_due',
      pricing_tier: 'tfr_pro',
      ...overrides
    };
    const keys = Object.keys(values);
    const result = await pool.query(
      `INSERT INTO users (${keys.join(',')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`,
      Object.values(values)
    );
    const id = result.rows[0].id;
    await pool.query("INSERT INTO user_data (user_id, content) VALUES ($1, 'keep me')", [id]);
    return id;
  }

  const user = async (id) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  const live = () => { process.env.CRON_MISSED_PAYMENTS_MODE = 'live'; };

  async function request({ method = 'GET', query = '', auth = `Bearer ${SECRET}` } = {}) {
    const headers = {};
    if (auth !== null) headers.authorization = auth;
    const res = await realFetch(base + ENDPOINT + query, { method, headers, redirect: 'manual' });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, headers: res.headers };
  }

  async function snapshot() {
    const result = {};
    for (const table of ['users', 'user_data', 'mod_cron.leases', 'mod_cron.runs', 'mod_cron.items', 'mod_cron.email_outbox']) {
      result[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
    }
    result.columns = (await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' ORDER BY column_name`
    )).rows;
    return result;
  }

  const readyToConvert = () => ({
    missed_payment_due_at: DUE,
    missed_payment_warning_1_sent_at: daysAfterDue(7),
    missed_payment_warning_2_sent_at: daysAfterDue(14),
    missed_payment_warning_3_sent_at: daysAfterDue(21)
  });

  test('requires the cron secret and accepts only GET', async () => {
    await addUser();
    live();
    const before = await snapshot();
    expect((await request({ auth: null })).status).toBe(401);
    expect((await request({ auth: 'Bearer wrong' })).status).toBe(401);
    expect((await request({ auth: null, query: `?secret=${SECRET}` })).status).toBe(401);
    expect((await request({ method: 'POST' })).status).toBe(405);
    delete process.env.CRON_SECRET;
    expect((await request()).status).toBe(401);
    expect(await snapshot()).toEqual(before);
    expect(emails).toHaveLength(0);
  });

  test('dry runs leave the database unchanged and send no email', async () => {
    await addUser();
    await addUser(readyToConvert());
    await addUser({ ...readyToConvert(), paid_until: daysAfterDue(60) });
    day = 28;
    const before = await snapshot();

    for (const mode of [undefined, 'dry-run', 'LIVE']) {
      if (mode === undefined) delete process.env.CRON_MISSED_PAYMENTS_MODE;
      else process.env.CRON_MISSED_PAYMENTS_MODE = mode;
      const result = await request({ query: '?dryRun=false&execute=true' });
      expect(result.status).toBe(200);
      expect(result.data).toMatchObject({ mode: 'dry-run', wouldSend: 1, wouldConvert: 1, recovered: 1 });
      expect(JSON.stringify(result.data)).not.toContain('@example.test');
      expect(result.headers.get('cache-control')).toBe('no-store');
    }
    live();
    expect((await request({ query: '?dryRun=true' })).data.mode).toBe('dry-run');
    process.env.DRY_RUN = 'true';
    expect((await request()).data.mode).toBe('dry-run');
    delete process.env.DRY_RUN;
    process.env.VERCEL_ENV = 'preview';
    expect((await request()).data.mode).toBe('dry-run');
    process.env.CRON_JOBS_DISABLED = 'true';
    expect((await request()).data).toMatchObject({ status: 'skipped', reason: 'disabled' });

    expect(await snapshot()).toEqual(before);
    expect(emails).toHaveLength(0);
  });

  test('missing schema is reported without creating columns', async () => {
    await addUser();
    await pool.query('ALTER TABLE users RENAME COLUMN missed_payment_due_at TO saved_missed_payment_due_at');
    try {
      const before = await snapshot();
      expect((await request()).status).toBe(503);
      const direct = await runMissedPaymentWarnings(pool, { now: daysAfterDue(7), execute: false, log() {} });
      expect(direct.errors).toBe(0);
      live();
      expect((await request()).status).toBe(503);
      expect(await snapshot()).toEqual(before);
      expect(emails).toHaveLength(0);
    } finally {
      await pool.query('ALTER TABLE users RENAME COLUMN saved_missed_payment_due_at TO missed_payment_due_at');
    }
  });

  test('sends three spaced warnings and converts to free without deleting data', async () => {
    const id = await addUser();
    live();
    day = 6;
    expect((await request()).data.sent).toBe(0);
    for (const [d, count] of [[7, 1], [13, 1], [14, 2], [20, 2], [21, 3], [27, 3]]) {
      day = d;
      const result = await request();
      expect(result.status).toBe(200);
      expect(emails).toHaveLength(count);
      expect((await user(id)).plan).toBe('paid');
    }
    day = 28;
    const converted = await request();
    expect(converted.status).toBe(200);
    expect(converted.data.converted).toBe(1);
    expect(await user(id)).toMatchObject({ plan: 'free', subscription_status: 'cancelled', paid_until: null });
    expect((await pool.query('SELECT content FROM user_data WHERE user_id = $1', [id])).rows).toEqual([{ content: 'keep me' }]);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n).toBe(1);
  });

  test('failed email delivery is retried and does not count as a warning', async () => {
    const id = await addUser();
    live();
    emailMode = 'failed';
    const failed = await request();
    expect(failed.status).toBe(500);
    expect(failed.data).toMatchObject({ success: false, failed: 1, sent: 0 });
    expect((await user(id)).missed_payment_warning_1_sent_at).toBeNull();

    emailMode = null;
    const retry = await request();
    expect(retry.status).toBe(200);
    expect(retry.data.sent).toBe(1);
    expect(emails).toHaveLength(2);
    expect(emails[1].key).toBe(emails[0].key);
    expect((await user(id)).missed_payment_warning_1_sent_at).not.toBeNull();

    day = 13;
    expect((await request()).data.sent).toBe(0);
  });

  test('uncertain email delivery beyond the retry window requires review', async () => {
    const id = await addUser();
    live();
    emailMode = 'uncertain';
    expect((await request()).status).toBe(500);
    await pool.query("UPDATE mod_cron.email_outbox SET uncertain_since = NOW() - INTERVAL '24 hours'");
    emailMode = null;
    day = 8;
    const result = await request();
    expect(result.status).toBe(500);
    expect(result.data.needsReview).toBe(1);
    expect(emails).toHaveLength(1);
    expect((await user(id)).missed_payment_warning_1_sent_at).toBeNull();
  });

  test('duplicate and concurrent runs send one warning', async () => {
    await addUser();
    live();
    let release;
    let entered;
    const startedEmail = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    emailHook = async () => { entered(); await gate; };
    const first = request();
    await startedEmail;
    const overlap = await request();
    expect(overlap.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    emailHook = null;

    const duplicate = await request();
    expect(duplicate.status).toBe(200);
    expect(duplicate.data).toMatchObject({ status: 'skipped', reason: 'already_completed' });
    await runMissedPaymentWarnings(pool, {
      now: daysAfterDue(day), execute: true, log() {},
      sendEmail: async (message) => { emails.push(message); return { sent: true }; }
    });
    expect(emails).toHaveLength(1);
  });

  test('payment recovers the account and a later missed payment starts a new cycle', async () => {
    const id = await addUser();
    live();
    expect((await request()).data.sent).toBe(1);
    const firstKey = emails[0].key;

    day = 10;
    await pool.query("UPDATE users SET paid_until = $2, subscription_status = 'active' WHERE id = $1", [id, daysAfterDue(30)]);
    const recovered = await request();
    expect(recovered.data.recovered).toBe(1);
    expect(await user(id)).toMatchObject({
      plan: 'paid', missed_payment_due_at: null, missed_payment_warning_1_sent_at: null
    });

    day = 37;
    expect((await request()).data.sent).toBe(1);
    expect(emails).toHaveLength(2);
    expect(emails[1].key).not.toBe(firstKey);
    expect(emails[1].key).toContain(daysAfterDue(30).toISOString());
    expect(emails[1].subject).toContain('1 of 3');
  });

  test('a new expired cycle resets old warnings even if recovery was not observed', async () => {
    const id = await addUser({ ...readyToConvert(), paid_until: daysAfterDue(25) });
    live();
    day = 32;
    const result = await request();
    expect(result.status).toBe(200);
    expect(result.data).toMatchObject({ converted: 0, sent: 1 });
    const current = await user(id);
    expect(current.plan).toBe('paid');
    expect(new Date(current.missed_payment_due_at).toISOString()).toBe(daysAfterDue(25).toISOString());
    expect(current.missed_payment_warning_3_sent_at).toBeNull();
  });

  test('payment committed while conversion waits for the user lock prevents conversion', async () => {
    const first = await addUser({ paid_until: daysAfterDue(21) });
    const id = await addUser(readyToConvert());
    live();
    day = 28;
    const payment = await pool.connect();
    try {
      await payment.query('BEGIN');
      await payment.query("UPDATE users SET paid_until = $2, subscription_status = 'active' WHERE id = $1",
        [id, daysAfterDue(60)]);
      const pending = request();
      let waiting = false;
      for (let i = 0; i < 100; i++) {
        const locks = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM users WHERE id%FOR UPDATE%'"
        );
        if (locks.rows.length) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await payment.query('COMMIT');
      const result = await pending;
      expect(result.status).toBe(200);
      expect(result.data.converted).toBe(0);
      expect(result.data.recovered).toBe(1);
      expect((await user(id)).plan).toBe('paid');
      expect((await user(first)).missed_payment_warning_1_sent_at).not.toBeNull();
    } finally {
      await payment.query('ROLLBACK');
      payment.release();
    }
  });

  test('protected accounts receive no warnings and are not converted', async () => {
    const protectedUsers = [
      { is_admin: true },
      { is_creator: true },
      { role: 'ADMIN' },
      { email: 'ecci2760f@gmail.com' },
      { relationship_tag: 'FAMILY' },
      { relationship_tag: 'CLOSE_CONTACT' },
      { cohort: 'FOUNDER', subscription_waived: true },
      { cohort: 'PRIME100', subscription_waived: true },
      { cohort: 'FOUNDER', plan: 'free' },
      { cohort: 'PRIME100', plan: 'free' }
    ];
    for (const overrides of protectedUsers) {
      await addUser({ ...readyToConvert(), ...overrides });
      await addUser(overrides);
    }
    const before = (await pool.query('SELECT * FROM users ORDER BY id')).rows;
    live();
    day = 28;
    const result = await request();
    expect(result.status).toBe(200);
    expect(result.data).toMatchObject({ sent: 0, converted: 0 });
    expect(emails).toHaveLength(0);
    expect((await pool.query('SELECT * FROM users ORDER BY id')).rows).toEqual(before);
  });

  test('schedule and extended timeout include the new endpoint', () => {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
    expect(config.crons).toContainEqual({ path: ENDPOINT, schedule: '0 13 * * *' });
    const { isExtendedCronRequest } = require('../modules/mod_cron/auth');
    expect(isExtendedCronRequest({ method: 'GET', path: ENDPOINT, headers: { authorization: `Bearer ${SECRET}` } })).toBe(true);
    expect(isExtendedCronRequest({ method: 'GET', path: ENDPOINT, headers: {} })).toBe(false);
  });
});
