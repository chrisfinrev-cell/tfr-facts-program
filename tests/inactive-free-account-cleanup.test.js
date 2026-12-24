'use strict';

const fs = require('fs');
const path = require('path');
const {
  selectInactiveFreeAccounts,
  shouldDeleteInactiveFreeAccount,
  runInactiveFreeAccountCleanup
} = require('../lib/inactiveFreeAccountCleanup');
const { runInactivityJob, runPaidInactivityWipe } = require('../jobs/inactivity-manager');

jest.mock('../lib/mailer', () => ({
  sendEmail: jest.fn(async () => ({ sent: true }))
}));

const NOW = new Date('2026-12-20T02:00:00.000Z');

function monthsAgo(months, extraDays = 0) {
  const date = new Date(NOW.getTime());
  date.setUTCMonth(date.getUTCMonth() - months);
  date.setUTCDate(date.getUTCDate() - extraDays);
  return date.toISOString();
}

function daysAgo(days) {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

function freeInactiveAccount(overrides = {}) {
  return Object.assign({
    id: 1,
    email: 'free-inactive@example.com',
    plan: 'free',
    pricing_tier: 'none',
    last_login: monthsAgo(7),
    created_at: monthsAgo(12),
    is_admin: false,
    is_creator: false,
    role: 'member',
    relationship_tag: 'STANDARD'
  }, overrides);
}

describe('inactive free account cleanup selection', () => {
  test('selects a free account inactive for six months', () => {
    const account = freeInactiveAccount();
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(true);
    expect(selectInactiveFreeAccounts([account], NOW).map((row) => row.id)).toEqual([1]);
  });

  test('keeps a free account that was active inside six months', () => {
    const account = freeInactiveAccount({
      id: 2,
      email: 'free-active@example.com',
      last_login: monthsAgo(2)
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
    expect(selectInactiveFreeAccounts([account], NOW)).toEqual([]);
  });

  test('keeps a free account inactive for 90 days, which is past 60 days and before six months', () => {
    const account = freeInactiveAccount({
      id: 7,
      email: 'free-90-days@example.com',
      last_login: daysAgo(90),
      created_at: daysAgo(120)
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
    expect(selectInactiveFreeAccounts([account], NOW)).toEqual([]);
  });

  test('keeps a free account that recorded activity again inside six months', () => {
    const account = freeInactiveAccount({
      id: 3,
      email: 'free-returned@example.com',
      last_login: monthsAgo(8),
      last_transaction_at: monthsAgo(1)
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
  });

  test('keeps a paid account inactive for six months', () => {
    const account = freeInactiveAccount({
      id: 4,
      email: 'paid-inactive@example.com',
      plan: 'paid',
      paid_until: monthsAgo(-2),
      pricing_tier: 'tfr_pro'
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
    expect(selectInactiveFreeAccounts([account], NOW)).toEqual([]);
  });

  test('keeps an admin account inactive for six months', () => {
    const account = freeInactiveAccount({
      id: 5,
      email: 'admin-inactive@example.com',
      is_admin: true
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
    expect(selectInactiveFreeAccounts([account], NOW)).toEqual([]);
  });

  test('keeps a personally marked account inactive for six months', () => {
    const account = freeInactiveAccount({
      id: 6,
      email: 'family-inactive@example.com',
      relationship_tag: 'FAMILY'
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
  });

  test('keeps a creator account inactive for six months', () => {
    const account = freeInactiveAccount({
      id: 8,
      email: 'creator-inactive@example.com',
      is_creator: true
    });
    expect(shouldDeleteInactiveFreeAccount(account, NOW)).toBe(false);
  });
});

describe('scheduled inactivity job source', () => {
  test('PR job no longer wipes free accounts after 60 days', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../jobs/inactivity-manager.js'),
      'utf8'
    );
    expect(src).not.toContain('FREE_GRACE_DAYS');
    expect(src).toContain('PAID_GRACE_DAYS');
    expect(src).toContain('deleteUserData');
    expect(src).toContain('runInactiveFreeAccountCleanup');
  });
});

describe('inactive free account cleanup job', () => {
  function createMockPool(users) {
    const deleted = [];
    const logs = [];
    const client = {
      async query(sql, params) {
        const text = String(sql);
        if (/DELETE FROM users WHERE id = \$1/i.test(text)) {
          deleted.push(params[0]);
          return { rowCount: 1, rows: [] };
        }
        if (/DELETE FROM (transactions|user_allocations|subcategories)/i.test(text)) {
          return { rowCount: 1, rows: [] };
        }
        if (/UPDATE users SET scheduled_deletion_at/i.test(text)
            || /UPDATE users SET inactivity_warnings_sent/i.test(text)
            || /INSERT INTO inactivity_notifications/i.test(text)) {
          return { rowCount: 1, rows: [] };
        }
        if (/FROM users/i.test(text) && /INTERVAL '69 days'/i.test(text)) {
          return { rows: users.map((user) => Object.assign({}, user)) };
        }
        if (/FROM users/i.test(text) && /WHERE id = \$1/i.test(text)) {
          const row = users.find((user) => user.id === params[0]);
          return { rows: row ? [Object.assign({}, row)] : [] };
        }
        if (/FROM users/i.test(text)) {
          return { rows: users.map((user) => Object.assign({}, user)) };
        }
        if (/FROM user_events/i.test(text) || /FROM transactions/i.test(text)) {
          const user = users.find((row) => row.id === params[0]) || {};
          const maxAt = /user_events/i.test(text)
            ? user.last_user_event_at || null
            : user.last_transaction_at || null;
          return { rows: [{ max_at: maxAt }] };
        }
        throw new Error('Unexpected query: ' + text);
      },
      release() {}
    };
    return {
      deleted,
      logs,
      pool: {
        async connect() { return client; }
      },
      log(message) { logs.push(message); }
    };
  }

  test('logs candidates and deletes only matching free inactive accounts', async () => {
    const users = [
      freeInactiveAccount({ id: 11, email: 'delete-me@example.com' }),
      freeInactiveAccount({ id: 12, email: 'keep-active@example.com', last_login: monthsAgo(1) }),
      freeInactiveAccount({ id: 13, email: 'keep-paid@example.com', plan: 'paid', pricing_tier: 'tfr_pro' }),
      freeInactiveAccount({ id: 14, email: 'keep-admin@example.com', is_admin: true })
    ];
    const mock = createMockPool(users);

    const stats = await runInactiveFreeAccountCleanup(mock.pool, {
      now: NOW,
      execute: true,
      log: mock.log
    });

    expect(stats.candidates).toBe(1);
    expect(stats.deleted).toBe(1);
    expect(mock.deleted).toEqual([11]);
    expect(mock.logs.some((line) => /Would delete free account id=11/.test(line))).toBe(true);
    expect(mock.logs.some((line) => /id=12|id=13|id=14/.test(line))).toBe(false);
  });

  test('scheduled job keeps a free account inactive for 90 days', async () => {
    const users = [
      freeInactiveAccount({
        id: 21,
        email: 'keep-90-days@example.com',
        last_login: daysAgo(90),
        created_at: daysAgo(120)
      })
    ];
    const mock = createMockPool(users);
    const stats = await runInactivityJob(mock.pool, {
      now: NOW,
      execute: true,
      log: mock.log
    });
    expect(stats.deleted).toBe(0);
    expect(mock.deleted).toEqual([]);
  });

  test('paid account inactive for 90 days keeps the users row and gets the data wipe', async () => {
    const wiped = [];
    const users = [
      freeInactiveAccount({
        id: 31,
        email: 'paid-90-days@example.com',
        plan: 'paid',
        pricing_tier: 'tfr_pro',
        last_login: daysAgo(91),
        created_at: daysAgo(200),
        scheduled_deletion_at: null,
        inactivity_warnings_sent: 0
      })
    ];
    const mock = createMockPool(users);
    const originalQuery = (await mock.pool.connect()).query;
    mock.pool.connect = async () => ({
      query: async (sql, params) => {
        if (/DELETE FROM transactions/i.test(String(sql))) wiped.push(params[0]);
        return originalQuery(sql, params);
      },
      release() {}
    });

    const paid = await runPaidInactivityWipe(mock.pool, { now: NOW, execute: true });
    expect(paid.wipedIds).toEqual([31]);
    expect(wiped).toEqual([31]);
    expect(mock.deleted).toEqual([]);
    expect(shouldDeleteInactiveFreeAccount(users[0], NOW)).toBe(false);
  });
});
