'use strict';

/**
 * Core FACTS money-loop smoke against a running server.
 * Usage: node scripts/smoke-money-loop.js http://localhost:3000
 *
 * Seeds a throwaway user directly on DATABASE_URL (FACTS), logs in via API,
 * then: allocations → income → expense → bucket-dashboard.
 */

require('../config/loadEnv')();

const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { ensureAuthSchema } = require('../lib/ensureAuthSchema');

const BASE = process.argv[2] || 'http://localhost:3000';

class CookieJar {
  constructor() { this._cookies = {}; }
  ingest(res) {
    const headers = res.headers.getSetCookie?.() || [];
    for (const header of headers) {
      const [pair] = header.split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      this._cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  }
  header() {
    return Object.entries(this._cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

async function api(method, path, body, jar) {
  const headers = { 'Content-Type': 'application/json' };
  const ch = jar && jar.header();
  if (ch) headers.Cookie = ch;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined
  });
  if (jar) jar.ingest(res);
  let data = null;
  try { data = await res.json(); } catch (_) { data = null; }
  return { status: res.status, data };
}

function assert(cond, name, detail) {
  if (cond) {
    console.log(`  ✅ ${name}`);
    return true;
  }
  console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
  return false;
}

async function seedUser(pool) {
  await ensureAuthSchema(pool);
  const ts = Date.now();
  const email = `money-loop-${ts}@facts-dev.invalid`;
  const password = `MoneyLoop!${ts}`;
  const hash = await bcrypt.hash(password, 10);
  const r = await pool.query(
    `INSERT INTO users (email, name, password_hash, is_beta_tester, onboarding_completed, relationship_tag)
     VALUES ($1, $2, $3, TRUE, TRUE, 'STANDARD')
     RETURNING id`,
    [email, `Money Loop ${ts}`, hash]
  );
  return { id: r.rows[0].id, email, password };
}

async function main() {
  console.log(`\nMoney-loop smoke → ${BASE}`);
  console.log(`DB host → ${((process.env.DATABASE_URL || '').match(/@(ep-[a-z0-9-]+)/i) || [])[1] || 'unknown'}`);

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || '')
      ? false
      : { rejectUnauthorized: false }
  });

  let failed = 0;
  const jar = new CookieJar();
  let user;

  try {
    user = await seedUser(pool);
    console.log(`Seeded user ${user.email} (#${user.id})`);

    const login = await api('POST', '/api/auth/login', {
      email: user.email,
      password: user.password
    }, jar);
    if (!assert(login.status === 200 && !login.data?.requires_2fa, 'login → 200', JSON.stringify(login.data))) {
      failed++;
      process.exit(1);
    }

    const cats = await api('GET', '/api/categories', null, jar);
    if (!assert(cats.status === 200, 'GET /api/categories → 200', JSON.stringify(cats.data))) failed++;
    let categories = cats.data?.categories || [];
    if (!categories.length) {
      // Force default FACTS setup via permanent allocations using known slugs.
      const defaults = [
        { slug: 'necessities', percentage: 50 },
        { slug: 'reserve', percentage: 10 },
        { slug: 'velocity', percentage: 10 },
        { slug: 'growth', percentage: 10 },
        { slug: 'lifestyle', percentage: 10 },
        { slug: 'legacy', percentage: 10 }
      ];
      const save = await api('PUT', '/api/allocations/permanent', { allocations: defaults }, jar);
      if (!assert(save.status === 200, 'seed permanent allocations via slugs', JSON.stringify(save.data))) failed++;
      const cats2 = await api('GET', '/api/categories', null, jar);
      categories = cats2.data?.categories || [];
    }
    if (!assert(categories.length >= 6, 'categories exist (≥6)', `count=${categories.length}`)) failed++;

    const allocPayload = {
      allocations: categories.slice(0, 6).map((c) => ({
        category_id: c.id,
        percentage: parseFloat(c.percentage || 0) || (c.slug === 'necessities' ? 50 : 10)
      }))
    };
    // Normalize to 100
    const sum = allocPayload.allocations.reduce((s, a) => s + a.percentage, 0);
    if (Math.abs(sum - 100) > 0.01 && allocPayload.allocations.length) {
      allocPayload.allocations[0].percentage += (100 - sum);
    }
    const saveAlloc = await api('PUT', '/api/allocations/permanent', allocPayload, jar);
    if (!assert(saveAlloc.status === 200, 'PUT /api/allocations/permanent → 200', JSON.stringify(saveAlloc.data))) failed++;

    const today = new Date().toISOString().slice(0, 10);
    const income = await api('POST', '/api/transactions', {
      type: 'income',
      amount: 1000,
      description: 'Money-loop smoke income',
      transaction_date: today
    }, jar);
    if (!assert(income.status === 201, 'POST income → 201', JSON.stringify(income.data))) failed++;

    const firstCat = categories[0];
    const expense = await api('POST', '/api/transactions', {
      type: 'expense',
      amount: 50,
      description: 'Money-loop smoke expense',
      category_id: firstCat.id,
      transaction_date: today
    }, jar);
    if (!assert(expense.status === 201, 'POST expense → 201', JSON.stringify(expense.data))) failed++;

    const dash = await api('GET', '/api/mod_sweep/bucket-dashboard', null, jar);
    if (!assert(dash.status === 200, 'GET /api/mod_sweep/bucket-dashboard → 200', JSON.stringify(dash.data))) failed++;
    const buckets = dash.data?.buckets || {};
    const keys = Object.keys(buckets);
    if (!assert(keys.length >= 6, 'dashboard has 6 buckets', keys.join(','))) failed++;
    const deposited = keys.reduce((s, k) => s + (parseInt(buckets[k].deposited_cents, 10) || 0), 0);
    const spent = keys.reduce((s, k) => s + (parseInt(buckets[k].spent_cents, 10) || 0), 0);
    if (!assert(deposited > 0, 'deposited_cents > 0 after income', `total=${deposited}`)) failed++;
    if (!assert(spent > 0, 'spent_cents > 0 after expense', `total=${spent}`)) failed++;

    console.log(failed ? `\n🔴 Money-loop smoke FAILED (${failed})` : '\n🟢 Money-loop smoke PASSED');
    process.exit(failed ? 1 : 0);
  } catch (err) {
    console.error('💥', err.message);
    process.exit(1);
  } finally {
    if (user?.id) {
      try {
        await pool.query('DELETE FROM transactions WHERE user_id = $1', [user.id]);
        await pool.query('DELETE FROM user_bucket_state WHERE user_id = $1', [user.id]);
        await pool.query('DELETE FROM user_allocations WHERE user_id = $1', [user.id]);
        await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
      } catch (_) { /* best-effort cleanup */ }
    }
    await pool.end().catch(() => {});
  }
}

main();
