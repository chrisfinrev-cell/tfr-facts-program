'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { importTxnToCoreLedger } = require('../modules/mod_plaid');
const { clearTransactionColumnsCache } = require('../lib/transaction-columns');
const { matchInstitutionKeyword } = require('../lib/certificationSweep');

const testUrl = process.env.PLAID_IMPORT_TEST_DATABASE_URL
  || process.env.SETTINGS_TEST_DATABASE_URL
  || process.env.CERTIFICATION_TEST_DATABASE_URL;
if (testUrl && !['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname)) {
  throw new Error('Plaid import tests must use a local database.');
}

describe('Certification keyword matching', () => {
  it('ignores generic payment phrases and keeps named debt payments', () => {
    assert.equal(matchInstitutionKeyword('CREDIT CARD PAYMENT', ''), null);
    assert.equal(matchInstitutionKeyword('MORTGAGE PAYMENT', ''), null);
    assert.equal(matchInstitutionKeyword('STUDENT LOAN', ''), null);
    assert.equal(matchInstitutionKeyword('CHASE CREDIT CARD PAYMENT', ''), 'chase');
    assert.equal(matchInstitutionKeyword('NAVIENT STUDENT LOAN', 'Navient'), 'navient');
    assert.equal(matchInstitutionKeyword('UPLIFTING YOGA', ''), null);
    assert.equal(matchInstitutionKeyword('CARD PMT', 'Capital One'), 'capital one');
  });
});

describe('mod_plaid ledger import', { skip: !testUrl }, () => {
  let admin, pool, dbName;

  before(async () => {
    const { Pool } = require('pg');
    dbName = `plaid_import_${process.pid}_${Date.now()}`;
    admin = new Pool({ connectionString: testUrl, ssl: false });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(testUrl);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString(), ssl: false });
    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL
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
      CREATE TABLE mod_plaid.synced_transactions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        plaid_transaction_id TEXT UNIQUE,
        core_transaction_id INTEGER
      );
    `);
    clearTransactionColumnsCache();
  });

  after(async () => {
    clearTransactionColumnsCache();
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    }
  });

  it('inserts amount_cents on the production-shaped transactions table', async () => {
    const user = await pool.query(
      `INSERT INTO users (email) VALUES ('import@example.test') RETURNING id`
    );
    const userId = user.rows[0].id;
    const result = await importTxnToCoreLedger(pool, userId, {
      transaction_id: 'txn-live-1',
      amount: 42.5,
      name: 'GROCERY STORE',
      merchant_name: 'Grocery Store',
      date: '2026-12-01',
      pending: false
    }, { account_subtype: 'checking' });

    assert.ok(result.core_transaction_id);
    const row = (await pool.query(
      `SELECT user_id, amount_cents, amount, type, description, transaction_date::text AS transaction_date
         FROM transactions WHERE id = $1`,
      [result.core_transaction_id]
    )).rows[0];
    assert.equal(row.user_id, userId);
    assert.equal(row.amount_cents, 4250);
    assert.equal(Number(row.amount), 42.5);
    assert.equal(row.type, 'expense');
    assert.equal(row.description, 'GROCERY STORE');
    assert.equal(row.transaction_date, '2026-12-01');
  });

  it('does not name payment_method or updated_at on the live-shaped insert path', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'modules/mod_plaid/index.js'), 'utf8');
    assert.match(source, /add\('amount_cents', amountCents\)/);
    assert.match(source, /add\('payment_method', 'Plaid Sync'\)/);
    assert.match(source, /if \(!cols\[column\]\) return;/);
    assert.doesNotMatch(
      source,
      /INSERT INTO transactions\s+\(user_id, amount, type, description, transaction_date, payment_method, created_at, updated_at\)/
    );
  });

  it('records income when Plaid amount is negative', async () => {
    const user = await pool.query(
      `INSERT INTO users (email) VALUES ('income@example.test') RETURNING id`
    );
    const result = await importTxnToCoreLedger(pool, user.rows[0].id, {
      transaction_id: 'txn-live-2',
      amount: -10,
      name: 'PAYROLL',
      date: '2026-12-02',
      pending: false
    }, { account_subtype: 'checking' });
    const row = (await pool.query(
      'SELECT amount_cents, type FROM transactions WHERE id = $1',
      [result.core_transaction_id]
    )).rows[0];
    assert.equal(row.amount_cents, 1000);
    assert.equal(row.type, 'income');
  });
});
