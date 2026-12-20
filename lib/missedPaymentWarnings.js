'use strict';

/**
 * Missed-payment warnings for ordinary paid accounts.
 *
 * Current paid accounts are left alone.
 * After the due date: warning 1 at day 7, warning 2 at day 14, warning 3 at day 21.
 * One week after warning 3: convert to free, keeping the user row and data.
 * Payment during the window clears the warning state and keeps the paid account.
 */

const { sendEmail } = require('./mailer');
const { userIsAdminAccount } = require('../config/adminAccess');
const { isPersonalContactTag } = require('./relationshipTags');

const WARNING_OFFSETS_DAYS = [7, 14, 21];
const CONVERT_AFTER_THIRD_WARNING_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const STRIPE_EXEMPT_EMAILS = new Set([
  'dianes3cps@gmail.com',
  'ecci2760@gmail.com',
  'ecci2760f@gmail.com'
]);

function asDate(value) {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function truthyFlag(value) {
  return value === true || value === 1 || value === '1'
    || String(value).toLowerCase() === 't'
    || String(value).toLowerCase() === 'true';
}

function daysBetween(later, earlier) {
  return Math.floor((later.getTime() - earlier.getTime()) / DAY_MS);
}

function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

function isFounderOrPrime100(user) {
  const cohort = String((user && user.cohort) || '').trim().toUpperCase();
  return cohort === 'FOUNDER' || cohort === 'PRIME100' || cohort === 'PRIME_100';
}

function isPaidPlan(user) {
  return String((user && user.plan) || '').trim().toLowerCase() === 'paid';
}

function isProtectedFromConversion(user) {
  if (!user) return true;
  if (userIsAdminAccount(user)) return true;
  if (truthyFlag(user.is_admin) || truthyFlag(user.is_creator)) return true;
  if (isPersonalContactTag(user.relationship_tag)) return true;
  const email = String(user.email || '').trim().toLowerCase();
  if (email && STRIPE_EXEMPT_EMAILS.has(email)) return true;
  // Unpaid Founder / Prime 100 stay on their own seat rules.
  // A waiver means the seat is not yet a paying account.
  if (isFounderOrPrime100(user) && (truthyFlag(user.subscription_waived) || !isPaidPlan(user))) {
    return true;
  }
  if (!isPaidPlan(user) && truthyFlag(user.subscription_waived)) {
    return true;
  }
  if (!isPaidPlan(user)) {
    const cohortTier = String(user.cohort_authorized_tier || 'NONE').trim().toUpperCase();
    if (cohortTier === 'ELITE' || cohortTier === 'BUSINESS') return true;
  }
  return false;
}

function isOrdinaryPaidAccount(user) {
  if (!user || isProtectedFromConversion(user)) return false;
  return isPaidPlan(user);
}

function isCurrentWithPayments(user, now = new Date()) {
  if (!isOrdinaryPaidAccount(user)) return false;
  const paidUntil = asDate(user.paid_until);
  return !!(paidUntil && paidUntil > now);
}

function paymentDueAt(user) {
  return asDate(user.missed_payment_due_at) || asDate(user.paid_until);
}

function hasMissedPayment(user, now = new Date()) {
  if (!isOrdinaryPaidAccount(user)) return false;
  if (isCurrentWithPayments(user, now)) return false;
  const due = paymentDueAt(user);
  return !!(due && due <= now);
}

function warningSentAt(user, warningNumber) {
  return asDate(user['missed_payment_warning_' + warningNumber + '_sent_at']);
}

function nextWarningDue(user, now = new Date()) {
  if (!hasMissedPayment(user, now)) return null;
  const due = paymentDueAt(user);
  const daysPastDue = daysBetween(now, due);

  for (let n = 1; n <= 3; n += 1) {
    if (warningSentAt(user, n)) continue;
    if (daysPastDue < WARNING_OFFSETS_DAYS[n - 1]) return null;
    if (n > 1) {
      const previousSent = warningSentAt(user, n - 1);
      if (!previousSent) return null;
      if (daysBetween(now, previousSent) < 7) return null;
    }
    return n;
  }
  return null;
}

function shouldConvertToFree(user, now = new Date()) {
  if (!hasMissedPayment(user, now)) return false;
  const thirdSent = warningSentAt(user, 3);
  if (!thirdSent) return false;
  if (!warningSentAt(user, 1) || !warningSentAt(user, 2)) return false;
  return daysBetween(now, thirdSent) >= CONVERT_AFTER_THIRD_WARNING_DAYS;
}

function warningCopy(user, warningNumber, dueAt) {
  const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
  const dueLabel = dueAt ? dueAt.toLocaleDateString('en-US') : 'the due date';
  return {
    subject: `Payment reminder ${warningNumber} of 3: your FACTS paid account`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>Your FACTS payment is past due</h2>
        <p>Hi ${user.name || 'there'},</p>
        <p>We did not receive the payment that was due on <strong>${dueLabel}</strong>.</p>
        <p>This is warning <strong>${warningNumber} of 3</strong>. If payment is still missing one week after the third warning, the account will become a free account. Your data stays in place.</p>
        <p><a href="${appUrl}/pricing.html">Update payment</a> to keep the paid account.</p>
      </div>
    `
  };
}

async function sendWarningEmail(user, warningNumber, dueAt, sendEmailFn) {
  const copy = warningCopy(user, warningNumber, dueAt);
  const sender = sendEmailFn || sendEmail;
  return sender({
    to: user.email,
    subject: copy.subject,
    html: copy.html,
    idempotencyKey: `missed-payment-${user.id}-warning-${warningNumber}`
  });
}

async function ensureMissedPaymentSchema(client) {
  const statements = [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_due_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_warning_1_sent_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_warning_2_sent_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_warning_3_sent_at TIMESTAMPTZ`
  ];
  for (const sql of statements) {
    try {
      await client.query(sql);
    } catch (err) {
      console.warn('[MissedPayment] schema ensure skipped:', err.message);
    }
  }
}

const USER_SELECT = `
  SELECT
    id, email, name, plan, paid_until, subscription_status, pricing_tier,
    is_admin, is_creator, role, relationship_tag, subscription_waived,
    cohort, cohort_authorized_tier,
    missed_payment_due_at,
    missed_payment_warning_1_sent_at,
    missed_payment_warning_2_sent_at,
    missed_payment_warning_3_sent_at
  FROM users
`;

async function loadUsers(client) {
  try {
    const result = await client.query(USER_SELECT);
    return result.rows;
  } catch (err) {
    if (!err || err.code !== '42703') throw err;
    const fallback = await client.query(`
      SELECT id, email, name, plan, paid_until, subscription_status, pricing_tier,
             is_admin, is_creator, role, relationship_tag
      FROM users
    `);
    return fallback.rows;
  }
}

async function clearWarningState(client, userId) {
  await client.query(
    `UPDATE users
     SET missed_payment_due_at = NULL,
         missed_payment_warning_1_sent_at = NULL,
         missed_payment_warning_2_sent_at = NULL,
         missed_payment_warning_3_sent_at = NULL,
         updated_at = NOW()
     WHERE id = $1`,
    [userId]
  );
}

async function convertPaidAccountToFree(client, userId) {
  await client.query(
    `UPDATE users
     SET plan = 'free',
         subscription_status = 'cancelled',
         paid_until = NULL,
         pricing_tier = 'none',
         missed_payment_due_at = NULL,
         missed_payment_warning_1_sent_at = NULL,
         missed_payment_warning_2_sent_at = NULL,
         missed_payment_warning_3_sent_at = NULL,
         updated_at = NOW()
     WHERE id = $1`,
    [userId]
  );
}

/**
 * Process missed payments. Does not delete user rows or wipe account data.
 */
async function runMissedPaymentWarnings(pool, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const execute = options.execute !== false;
  const sendEmailFn = options.sendEmail;
  const log = options.log || console.log;
  const stats = {
    scanned: 0,
    current: 0,
    warned: 0,
    converted: 0,
    recovered: 0,
    skipped: 0,
    errors: 0,
    actions: []
  };

  const client = await pool.connect();
  try {
    await ensureMissedPaymentSchema(client);
    const users = await loadUsers(client);

    for (const user of users) {
      stats.scanned += 1;
      try {
        if (isProtectedFromConversion(user)) {
          if (String(user.plan || '').toLowerCase() === 'paid') stats.skipped += 1;
          continue;
        }
        if (!isOrdinaryPaidAccount(user)) continue;

        if (isCurrentWithPayments(user, now)) {
          stats.current += 1;
          if (user.missed_payment_due_at || warningSentAt(user, 1) || warningSentAt(user, 2) || warningSentAt(user, 3)) {
            if (execute) await clearWarningState(client, user.id);
            stats.recovered += 1;
            stats.actions.push({ id: user.id, action: 'recovered' });
            log(`[MissedPayment] Payment recovered for user ${user.id}; warnings stopped`);
          }
          continue;
        }

        if (!hasMissedPayment(user, now)) {
          continue;
        }

        const due = paymentDueAt(user);
        if (execute && !user.missed_payment_due_at && due) {
          await client.query(
            `UPDATE users SET missed_payment_due_at = $1, updated_at = NOW() WHERE id = $2`,
            [due, user.id]
          );
          user.missed_payment_due_at = due;
        }

        const warningNumber = nextWarningDue(user, now);
        if (warningNumber) {
          log(`[MissedPayment] Would send warning ${warningNumber} to user ${user.id}`);
          if (execute) {
            const sent = await sendWarningEmail(user, warningNumber, due, sendEmailFn);
            if (!sent || sent.sent === false) {
              stats.errors += 1;
              continue;
            }
            await client.query(
              `UPDATE users SET missed_payment_warning_${warningNumber}_sent_at = $1, updated_at = NOW() WHERE id = $2`,
              [now, user.id]
            );
            user['missed_payment_warning_' + warningNumber + '_sent_at'] = now;
          }
          stats.warned += 1;
          stats.actions.push({ id: user.id, action: 'warning', warningNumber });
          continue;
        }

        if (shouldConvertToFree(user, now)) {
          log(`[MissedPayment] Would convert user ${user.id} to free`);
          if (execute) await convertPaidAccountToFree(client, user.id);
          stats.converted += 1;
          stats.actions.push({ id: user.id, action: 'convert' });
        }
      } catch (err) {
        stats.errors += 1;
        console.error(`[MissedPayment] Error processing user ${user.id}:`, err.message);
      }
    }
  } finally {
    client.release();
  }

  log(`[MissedPayment] scanned=${stats.scanned} current=${stats.current} warned=${stats.warned} converted=${stats.converted} recovered=${stats.recovered} errors=${stats.errors}`);
  return stats;
}

module.exports = {
  WARNING_OFFSETS_DAYS,
  CONVERT_AFTER_THIRD_WARNING_DAYS,
  isFounderOrPrime100,
  isProtectedFromConversion,
  isOrdinaryPaidAccount,
  isCurrentWithPayments,
  hasMissedPayment,
  nextWarningDue,
  shouldConvertToFree,
  runMissedPaymentWarnings,
  convertPaidAccountToFree
};
