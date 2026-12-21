'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

jest.mock('../db/pool', () => ({
  pool: {
    query: jest.fn(),
    on: jest.fn(),
    end: jest.fn()
  }
}));

jest.mock('../routes/auth', () => ({
  requireAuth: (req, res, next) => {
    req.userId = 42;
    next();
  }
}));

const { pool } = require('../db/pool');
const {
  ensureBrokerageSchema,
  resetBrokerageSchemaCache
} = require('../lib/ensureBrokerageSchema');
const { brokerageAccountsRouter } = require('../routes/investments');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/brokerage-accounts', brokerageAccountsRouter);
  return app;
}

describe('brokerage schema ensure', () => {
  beforeEach(() => {
    resetBrokerageSchemaCache();
    pool.query.mockReset();
  });

  it('creates brokerage account and holdings tables when they are missing', async () => {
    const statements = [];
    const db = {
      query: jest.fn(async (sql) => {
        statements.push(String(sql));
        return { rows: [] };
      })
    };

    await expect(ensureBrokerageSchema(db)).resolves.toEqual({ ok: true });
    const joined = statements.join('\n');
    expect(joined).toContain('CREATE TABLE IF NOT EXISTS brokerage_accounts');
    expect(joined).toContain('CREATE TABLE IF NOT EXISTS brokerage_holdings');
    expect(joined).toContain('CREATE TABLE IF NOT EXISTS brokerage_account_trades');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS cash_balance');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS account_type');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS institution');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS current_balance');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS created_at');
  });

  it('skips when no database handle is available', async () => {
    await expect(ensureBrokerageSchema(null)).resolves.toEqual({ skipped: true });
  });
});

describe('POST /api/brokerage-accounts', () => {
  const app = buildApp();

  beforeEach(() => {
    resetBrokerageSchemaCache();
    pool.query.mockReset();
    pool.query.mockImplementation(async (sql, params) => {
      const text = String(sql);
      if (text.includes('INSERT INTO brokerage_accounts')) {
        return {
          rows: [{
            id: 7,
            user_id: params[0],
            name: params[1],
            institution: params[2],
            account_type: params[3],
            current_balance: params[4]
          }]
        };
      }
      return { rows: [] };
    });
  });

  it.each([
    ['brokerage', 'Taxable', 'CW', 1200],
    ['ira', 'Traditional', 'CW', 3400],
    ['roth_ira', 'Roth', 'CW', 67000]
  ])('creates a %s account after ensuring the ledger schema', async (accountType, name, institution, balance) => {
    const res = await request(app)
      .post('/api/brokerage-accounts')
      .send({
        name,
        institution,
        account_type: accountType,
        current_balance: balance
      });

    expect(res.status).toBe(200);
    expect(res.body.brokerage_account).toMatchObject({
      name,
      institution,
      account_type: accountType,
      current_balance: balance
    });

    const sqls = pool.query.mock.calls.map((call) => String(call[0]));
    const createAt = sqls.findIndex((sql) => sql.includes('CREATE TABLE IF NOT EXISTS brokerage_accounts'));
    const insertAt = sqls.findIndex((sql) => sql.includes('INSERT INTO brokerage_accounts'));
    expect(createAt).toBeGreaterThanOrEqual(0);
    expect(insertAt).toBeGreaterThan(createAt);
  });

  it('still rejects a missing account name', async () => {
    const res = await request(app)
      .post('/api/brokerage-accounts')
      .send({ institution: 'CW', account_type: 'roth_ira', current_balance: 67000 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Name is required');
  });
});

describe('Accounts Manager brokerage types', () => {
  it('offers brokerage, IRA, and Roth IRA on the investment holdings form', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'web', 'components', 'AccountsManager.tsx'),
      'utf8'
    );
    expect(src).toContain('Brokerage & investment holdings');
    expect(src).toContain("api.post('/api/brokerage-accounts'");
    expect(src).toContain('<option value="brokerage">Brokerage</option>');
    expect(src).toContain('<option value="ira">IRA</option>');
    expect(src).toContain('<option value="roth_ira">Roth IRA</option>');
    expect(src).toContain('Log trades');
    expect(src).toContain('BrokerageTradePanel');
  });
});
