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
