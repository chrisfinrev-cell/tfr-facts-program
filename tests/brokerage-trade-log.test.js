'use strict';

const fs = require('fs');
const path = require('path');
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
const { resetBrokerageSchemaCache } = require('../lib/ensureBrokerageSchema');
const {
  parseTradeInput,
  parseCashMoveInput,
  defaultCashEffect
} = require('../lib/brokerageTradeLog');
const { brokerageAccountsRouter } = require('../routes/investments');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/brokerage-accounts', brokerageAccountsRouter);
  return app;
}

describe('brokerage trade parsing', () => {
  it('defaults buy cash effect to a debit and sell cash effect to a credit', () => {
    expect(defaultCashEffect('buy', 2, 10)).toBe(-20);
    expect(defaultCashEffect('sell', 2, 10)).toBe(20);
    const buy = parseTradeInput({ activity_type: 'buy', symbol: 'spy', quantity: 2, price: 10 });
    expect(buy.symbol).toBe('SPY');
    expect(buy.cashEffect).toBe(-20);
    const option = parseTradeInput({
      activity_type: 'option_open',
      symbol: 'SPY250117C00500000',
      quantity: 1,
      price: 1.25,
      cash_effect: -125
    });
    expect(option.cashEffect).toBe(-125);
  });

  it('treats deposits and withdrawals as cash moves, not trades', () => {
    expect(parseCashMoveInput({ amount: 50 }, 'deposit').cashEffect).toBe(50);
    expect(parseCashMoveInput({ amount: 50 }, 'withdrawal').cashEffect).toBe(-50);
    expect(() => parseTradeInput({ activity_type: 'deposit', symbol: 'CASH', quantity: 1, price: 1 })).toThrow(/buy, sell/);
  });
});

describe('POST /api/brokerage-accounts/:id/trades', () => {
  const app = buildApp();

  beforeEach(() => {
    resetBrokerageSchemaCache();
    pool.query.mockReset();
    pool.connect.mockReset();
    pool.query.mockImplementation(async () => ({ rows: [] }));
  });

  it('rejects a trade that is missing a symbol before touching account cash', async () => {
    const res = await request(app)
      .post('/api/brokerage-accounts/7/trades')
      .send({ activity_type: 'buy', quantity: 1, price: 10, cash_effect: -10 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Symbol is required/);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe('Accounts Manager trade log UI', () => {
  it('lets each brokerage pocket account log trades, deposits, and withdrawals', () => {
    const manager = fs.readFileSync(
      path.join(__dirname, '..', 'web', 'components', 'AccountsManager.tsx'),
      'utf8'
    );
    const panel = fs.readFileSync(
      path.join(__dirname, '..', 'web', 'components', 'BrokerageTradePanel.tsx'),
      'utf8'
    );
    expect(manager).toContain('Log trades');
    expect(panel).toContain('/trades');
    expect(panel).toContain("cashMove === 'deposit' ? 'deposits' : 'withdrawals'");
    expect(panel).toContain('/${path}');
    expect(panel).toContain('option_open');
    expect(panel).toContain('option_close');
    expect(panel).toContain('Cash effect');
  });
});
