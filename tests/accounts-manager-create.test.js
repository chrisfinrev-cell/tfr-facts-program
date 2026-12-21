'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../db/pool', () => ({
  pool: {
    query: jest.fn(),
    connect: jest.fn(),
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
  ensureAccountsManagerSchema,
  resetAccountsManagerSchemaCache
} = require('../lib/ensureAccountsManagerSchema');
const { resetBrokerageSchemaCache } = require('../lib/ensureBrokerageSchema');
const { router: loansRouter, creditCardsRouter } = require('../routes/loans');
const { router: giftCardsRouter } = require('../routes/giftCards');
const { bankAccountsRouter } = require('../routes/vault');
const {
  cryptoRouter,
  bindInvestmentsRuntime
} = require('../routes/investments');

function resetCaches() {
  resetAccountsManagerSchemaCache();
  resetBrokerageSchemaCache();
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/bank-accounts', bankAccountsRouter);
  app.use('/api/credit-cards', creditCardsRouter);
  app.use('/api/loans', loansRouter);
  app.use('/api/gift-cards', giftCardsRouter);
  app.use('/api/crypto', cryptoRouter);
  return app;
}

function sqls() {
  return pool.query.mock.calls.map((call) => String(call[0]));
}

function expectEnsureBefore(insertSnippet) {
  const statements = sqls();
  const createAt = statements.findIndex((sql) => sql.includes('CREATE TABLE IF NOT EXISTS'));
  const insertAt = statements.findIndex((sql) => sql.includes(insertSnippet));
  expect(createAt).toBeGreaterThanOrEqual(0);
  expect(insertAt).toBeGreaterThan(createAt);
}

describe('accounts manager schema ensure', () => {
  beforeEach(() => {
    resetCaches();
    pool.query.mockReset();
  });

  it('creates every Accounts Manager ledger table when they are missing', async () => {
    const statements = [];
    const db = {
      query: jest.fn(async (sql) => {
        statements.push(String(sql));
        if (String(sql).includes('to_regclass')) return { rows: [{ transactions: null }] };
        return { rows: [] };
      })
    };

    await expect(ensureAccountsManagerSchema(db)).resolves.toEqual({ ok: true });
    const joined = statements.join('\n');
    for (const table of [
      'bank_accounts',
      'credit_cards',
      'loans',
      'gift_cards',
      'gift_card_transactions',
      'crypto_wallet_connections',
      'crypto_holdings',
      'crypto_price_cache',
      'brokerage_accounts',
      'brokerage_holdings'
    ]) {
      expect(joined).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS institution_name');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS loan_type');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS initial_balance');
    expect(joined).toContain('ADD COLUMN IF NOT EXISTS wallet_connection_id');
  });
});

describe('Accounts Manager create paths', () => {
  const app = buildApp();

  beforeEach(() => {
    resetCaches();
    pool.query.mockReset();
    bindInvestmentsRuntime({ hasProAccess: async () => true });
    pool.query.mockImplementation(async (sql, params) => {
      const text = String(sql);
      if (text.includes('to_regclass')) return { rows: [{ transactions: 'transactions' }] };
      if (text.includes('INSERT INTO bank_accounts')) {
        return {
          rows: [{
            id: 11,
            user_id: params[0],
            name: params[1],
            starting_balance: params[2],
            current_balance: params[3],
            institution_name: params[5],
            account_type: params[6]
          }]
        };
      }
      if (text.includes('INSERT INTO credit_cards')) {
        return {
          rows: [{
            id: 12,
            user_id: params[0],
            name: params[1],
            institution: params[2],
            credit_limit: params[3],
            current_balance: params[4],
            apr: params[5]
          }]
        };
      }
      if (text.includes('INSERT INTO loans')) {
        return {
          rows: [{
            id: 13,
            user_id: params[0],
            name: params[1],
            institution: params[2],
            loan_type: params[3],
            current_balance: params[5]
          }]
        };
      }
      if (text.includes('INSERT INTO gift_cards')) {
        return {
          rows: [{
            id: 14,
            user_id: params[0],
            name: params[1],
            initial_balance: params[2],
            current_balance: params[3],
            notes: params[4]
          }]
        };
      }
      if (text.includes('INSERT INTO crypto_holdings')) {
        return { rows: [{ id: 15 }] };
      }
      if (text.includes('INSERT INTO crypto_wallet_connections')) {
        return { rows: [{ id: 16 }] };
      }
      if (text.includes('FROM crypto_holdings')) return { rows: [] };
      if (text.includes('FROM crypto_wallet_connections')) {
        return { rows: [{ id: 16, wallet_type: 'evm', address: params && params[1], label: 'Main wallet' }] };
      }
      if (text.includes('FROM crypto_price_cache')) return { rows: [] };
      return { rows: [] };
    });
  });

  it.each([
    ['checking', 'Everyday', 250],
    ['savings', 'Reserve cash', 800],
    ['cash', 'Wallet cash', 40]
  ])('creates a %s bank account after ensuring the ledger schema', async (accountType, name, balance) => {
    const res = await request(app)
      .post('/api/bank-accounts')
      .send({
        name,
        institution_name: 'CW',
        account_type: accountType,
        starting_balance: balance
      });

    expect(res.status).toBe(200);
    expect(res.body.bank_account).toMatchObject({
      name,
      institution_name: 'CW',
      account_type: accountType
    });
    expectEnsureBefore('INSERT INTO bank_accounts');
  });

  it('creates a credit card after ensuring the ledger schema', async () => {
    const res = await request(app)
      .post('/api/credit-cards')
      .send({
        name: 'Visa',
        institution: 'CW',
        credit_limit: 5000,
        current_balance: 200,
        apr: 19.9
      });

    expect(res.status).toBe(200);
    expect(res.body.credit_card).toMatchObject({
      name: 'Visa',
      institution: 'CW',
      credit_limit: 5000,
      current_balance: 200
    });
    expectEnsureBefore('INSERT INTO credit_cards');
  });

  it.each(['mortgage', 'auto', 'student', 'personal'])(
    'creates a %s loan after ensuring the ledger schema',
    async (loanType) => {
      const res = await request(app)
        .post('/api/loans')
        .send({
          name: `${loanType} loan`,
          institution: 'CW',
          loan_type: loanType,
          current_balance: 8000,
          interest_rate: 6.5,
          monthly_payment: 250
        });

      expect(res.status).toBe(200);
      expect(res.body.loan).toMatchObject({
        name: `${loanType} loan`,
        loan_type: loanType
      });
      expectEnsureBefore('INSERT INTO loans');
    }
  );

  it('creates a gift card after ensuring the ledger schema', async () => {
    const res = await request(app)
      .post('/api/gift-cards')
      .send({ name: 'Cafe', initial_balance: 25, notes: 'local' });

    expect(res.status).toBe(200);
    expect(res.body.gift_card).toMatchObject({
      name: 'Cafe',
      initial_balance: 25,
      current_balance: 25
    });
    expectEnsureBefore('INSERT INTO gift_cards');
  });

  it('creates a crypto holding after ensuring the ledger schema', async () => {
    const res = await request(app)
      .post('/api/crypto/holdings')
      .send({
        coin_id: 'bitcoin',
        coin_symbol: 'BTC',
        coin_name: 'Bitcoin',
        quantity: 0.1,
        purchase_price_usd: 40000
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.id).toBe(15);
    expectEnsureBefore('INSERT INTO crypto_holdings');
  });

  it('creates a crypto wallet after ensuring the ledger schema', async () => {
    const res = await request(app)
      .post('/api/crypto/wallet')
      .send({
        address: '0x0000000000000000000000000000000000000001',
        label: 'Main wallet'
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.walletId).toBe(16);
    expectEnsureBefore('INSERT INTO crypto_wallet_connections');
  }, 20000);
});
