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

function warningKey(user, warningNumber, dueAt) {
  return `missed-payment-${user.id}-${dueAt.toISOString()}-warning-${warningNumber}`;
}

async function sendWarningEmail(user, warningNumber, dueAt, sendEmailFn) {
  const copy = warningCopy(user, warningNumber, dueAt);
  const sender = sendEmailFn || sendEmail;
  return sender({
    to: user.email,
    subject: copy.subject,
    html: copy.html,
    idempotencyKey: warningKey(user, warningNumber, dueAt)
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

const REQUIRED_COLUMNS = [
  'plan', 'paid_until', 'subscription_status', 'pricing_tier',
  'is_admin', 'is_creator', 'role', 'relationship_tag', 'subscription_waived',
  'cohort', 'cohort_authorized_tier', 'missed_payment_due_at',
  'missed_payment_warning_1_sent_at', 'missed_payment_warning_2_sent_at',
  'missed_payment_warning_3_sent_at'
];

async function hasMissedPaymentSchema(client) {
  const result = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'users'`
  );
  const columns = new Set(result.rows.map((row) => row.column_name));
  return REQUIRED_COLUMNS.every((column) => columns.has(column));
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

const JOB = 'missed-payment-warnings';
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

function hasWarningState(user) {
  return !!(user.missed_payment_due_at || warningSentAt(user, 1)
    || warningSentAt(user, 2) || warningSentAt(user, 3));
}

// A later paid_until means the previous cycle was paid, even if that newer
// payment period has also expired before the job observed the recovery.
function startedNewCycle(user) {
  const stored = asDate(user.missed_payment_due_at);
  const paid = asDate(user.paid_until);
  return !!(stored && paid && paid > stored);
}

async function cancelPending(client, userId, keepKey = null) {
  await client.query(
    `UPDATE mod_cron.email_outbox
        SET status = 'cancelled', payload = NULL, updated_at = clock_timestamp()
      WHERE job = $1 AND user_id = $2
        AND status IN ('pending', 'sending', 'failed', 'uncertain', 'review')
        AND ($3::text IS NULL OR item_key <> $3)`,
    [JOB, userId, keepKey]
  );
}

async function lockUser(client, userId, options) {
  if (options.lease) {
    await require('../modules/mod_cron/runtime').assertLease(client, options.lease);
  }
  const result = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
  return result.rows[0] || null;
}

function effectiveUser(user) {
  if (!startedNewCycle(user)) return { ...user };
  return {
    ...user,
    missed_payment_due_at: null,
    missed_payment_warning_1_sent_at: null,
    missed_payment_warning_2_sent_at: null,
    missed_payment_warning_3_sent_at: null
  };
}

// Persist the intended email before contacting the provider, so an interrupted
// attempt remains visible to later runs.
async function prepareOutbox(client, userId, now, options) {
  await client.query('BEGIN');
  try {
    const original = await lockUser(client, userId, options);
    if (original) {
      const user = effectiveUser(original);
      const n = nextWarningDue(user, now);
      if (n) {
        const due = paymentDueAt(user);
        const key = warningKey(user, n, due);
        await cancelPending(client, user.id, key);
        const previous = (await client.query(
          'SELECT status, uncertain_since FROM mod_cron.email_outbox WHERE item_key = $1 FOR UPDATE',
          [key]
        )).rows[0];
        options.preparedEmails.set(key, {
          uncertain: !!previous && (!!previous.uncertain_since
            || previous.status === 'sending' || previous.status === 'uncertain')
        });
        await client.query(
          `INSERT INTO mod_cron.items (item_key, job, period, user_id, status, run_id)
           VALUES ($1, $2, $3, $4, 'pending', $5)
           ON CONFLICT (item_key) DO NOTHING`,
          [key, JOB, now.toISOString().slice(0, 10), user.id, options.lease.runId]
        );
        await client.query(
          `INSERT INTO mod_cron.email_outbox
             (item_key, job, user_id, reminder_type, month_year, status, payload)
           VALUES ($1, $2, $3, $4, $5, 'sending', $6::jsonb)
           ON CONFLICT (item_key) DO UPDATE
             SET status = 'sending',
                 uncertain_since = CASE
                   WHEN mod_cron.email_outbox.status IN ('sending', 'uncertain')
                     THEN COALESCE(mod_cron.email_outbox.uncertain_since, mod_cron.email_outbox.updated_at)
                   ELSE mod_cron.email_outbox.uncertain_since END,
                 payload = COALESCE(mod_cron.email_outbox.payload, EXCLUDED.payload),
                 updated_at = clock_timestamp()
           WHERE mod_cron.email_outbox.status IN ('pending', 'sending', 'failed', 'uncertain', 'cancelled')`,
          [key, JOB, user.id, `warning-${n}`, now.toISOString().slice(0, 7),
            JSON.stringify({ to: user.email, ...warningCopy(user, n, due) })]
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function sendFromOutbox(client, user, n, due, options) {
  const key = warningKey(user, n, due);
  const row = (await client.query(
    'SELECT * FROM mod_cron.email_outbox WHERE item_key = $1 FOR UPDATE', [key]
  )).rows[0];
  if (!row) throw new Error('Missed-payment email record is missing.');
  if (row.status === 'sent') return { sent: true, recordedAt: asDate(row.sent_at) };
  if (row.status === 'review') return { sent: false, review: true };

  const prepared = options.preparedEmails && options.preparedEmails.get(key);
  const uncertain = prepared ? prepared.uncertain
    : (!!row.uncertain_since || row.status === 'sending' || row.status === 'uncertain');
  if (uncertain) {
    const age = await client.query(
      `SELECT EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(uncertain_since, updated_at))) * 1000 AS ms
         FROM mod_cron.email_outbox WHERE item_key = $1`, [key]
    );
    if (Number(age.rows[0].ms) >= RETRY_WINDOW_MS) {
      await client.query(
        `UPDATE mod_cron.email_outbox
            SET status = 'review', last_error = 'idempotency_window_expired', updated_at = clock_timestamp()
          WHERE item_key = $1`, [key]
      );
      return { sent: false, review: true };
    }
  }

  // Keep the original payload for uncertain retries because Resend requires
  // identical requests with the same idempotency key.
  const payload = uncertain && row.payload
    ? row.payload
    : { to: user.email, ...warningCopy(user, n, due) };
  const deliver = options.deliver || require('../modules/mod_cron/reminders').deliver;
  const result = await deliver(payload, key);
  const status = result.sent ? 'sent'
    : (result.definite && !uncertain ? 'failed' : 'uncertain');
  await client.query(
    `UPDATE mod_cron.email_outbox
        SET status = $2,
            payload = CASE WHEN $2 = 'sent' THEN NULL ELSE $3::jsonb END,
            attempts = attempts + 1,
            uncertain_since = CASE
              WHEN $2 = 'uncertain' THEN COALESCE(uncertain_since, clock_timestamp())
              ELSE NULL END,
            provider_id = $4,
            last_error = $5,
            sent_at = CASE WHEN $2 = 'sent' THEN clock_timestamp() ELSE sent_at END,
            updated_at = clock_timestamp()
      WHERE item_key = $1`,
    [key, status, JSON.stringify(payload), result.sent ? (result.id || null) : null,
      result.sent ? null : (result.error || 'email_delivery_failed')]
  );
  await client.query(
    `UPDATE mod_cron.items SET status = $2, updated_at = clock_timestamp() WHERE item_key = $1`,
    [key, status]
  );
  return result;
}

async function processUser(client, original, now, execute, options, stats, log) {
  if (!original) return;
  const user = effectiveUser(original);
  const outbox = execute && !!options.lease;

  if (isProtectedFromConversion(user)) {
    if (String(user.plan || '').toLowerCase() === 'paid') stats.skipped += 1;
    if (outbox) await cancelPending(client, user.id);
    return;
  }
  if (!isOrdinaryPaidAccount(user)) {
    if (outbox) await cancelPending(client, user.id);
    return;
  }

  if (isCurrentWithPayments(user, now)) {
    stats.current += 1;
    if (hasWarningState(original)) {
      if (execute) await clearWarningState(client, user.id);
      stats.recovered += 1;
      stats.actions.push({ id: user.id, action: 'recovered' });
      log(`[MissedPayment] Payment recovered for user ${user.id}; warnings stopped`);
    }
    if (outbox) await cancelPending(client, user.id);
    return;
  }

  if (!hasMissedPayment(user, now)) {
    if (outbox) await cancelPending(client, user.id);
    return;
  }

  const due = paymentDueAt(user);
  if (execute && !user.missed_payment_due_at && due) {
    if (startedNewCycle(original)) await clearWarningState(client, user.id);
    await client.query(
      `UPDATE users SET missed_payment_due_at = $1, updated_at = NOW() WHERE id = $2`,
      [due, user.id]
    );
    user.missed_payment_due_at = due;
  }

  const warningNumber = nextWarningDue(user, now);
  if (warningNumber) {
    log(`[MissedPayment] Would send warning ${warningNumber} to user ${user.id}`);
    let sentAt = now;
    if (execute) {
      let sent;
      if (outbox) {
        if (options.beforeEmail) await options.beforeEmail();
        sent = await sendFromOutbox(client, user, warningNumber, due, options);
      } else {
        sent = await sendWarningEmail(user, warningNumber, due, options.sendEmail);
      }
      if (!sent || sent.sent === false) {
        stats.errors += 1;
        if (sent && sent.review) stats.needsReview += 1;
        return;
      }
      if (sent.recordedAt) sentAt = sent.recordedAt;
      await client.query(
        `UPDATE users SET missed_payment_warning_${warningNumber}_sent_at = $1, updated_at = NOW() WHERE id = $2`,
        [sentAt, user.id]
      );
    }
    stats.warned += 1;
    stats.actions.push({ id: user.id, action: 'warning', warningNumber });
    return;
  }

  if (shouldConvertToFree(user, now)) {
    log(`[MissedPayment] Would convert user ${user.id} to free`);
    if (execute) {
      await convertPaidAccountToFree(client, user.id);
      if (outbox) {
        await cancelPending(client, user.id);
        await client.query(
          `INSERT INTO mod_cron.items (item_key, job, period, user_id, status, run_id)
           VALUES ($1, $2, $3, $4, 'completed', $5)
           ON CONFLICT (item_key) DO NOTHING`,
          [`missed-payment-${user.id}-${due.toISOString()}-convert`, JOB,
            now.toISOString().slice(0, 10), user.id, options.lease.runId]
        );
      }
    }
    stats.converted += 1;
    stats.actions.push({ id: user.id, action: 'convert' });
  }
}

/**
 * Process missed payments. Does not delete user rows or wipe account data.
 */
async function runMissedPaymentWarnings(pool, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const execute = options.execute !== false;
  const log = options.log || console.log;
  const stats = {
    scanned: 0,
    current: 0,
    warned: 0,
    converted: 0,
    recovered: 0,
    skipped: 0,
    errors: 0,
    needsReview: 0,
    remaining: 0,
    actions: []
  };

  options = { ...options, preparedEmails: new Map() };
  const client = await pool.connect();
  let broken;
  try {
    if (execute && !options.lease) await ensureMissedPaymentSchema(client);
    if (!execute) await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const users = (await client.query('SELECT * FROM users ORDER BY id')).rows;

    for (let i = 0; i < users.length; i++) {
      const candidate = users[i];
      if (!execute) {
        stats.scanned += 1;
        await processUser(client, candidate, now, false, options, stats, log);
        continue;
      }

      // Only paid accounts, or accounts with pending warning emails, need a lock.
      if (!isPaidPlan(candidate) && !options.lease) {
        stats.scanned += 1;
        continue;
      }
      if (!isPaidPlan(candidate) && !options.pendingUserIds?.has(String(candidate.id))) {
        stats.scanned += 1;
        continue;
      }

      if (options.shouldStop && options.shouldStop()) {
        stats.remaining = users.length - i;
        break;
      }
      stats.scanned += 1;

      const local = { ...stats, actions: [] };
      try {
        if (options.lease && nextWarningDue(effectiveUser(candidate), now)) {
          await prepareOutbox(client, candidate.id, now, options);
        }
        await client.query('BEGIN');
        const current = await lockUser(client, candidate.id, options);
        await processUser(client, current, now, true, options, local, log);
        await client.query('COMMIT');
        Object.assign(stats, local, { actions: stats.actions.concat(local.actions) });
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          broken = rollbackErr;
          throw err;
        }
        if (err && err.code === 'lease_lost') throw err;
        stats.errors += 1;
        console.error(`[MissedPayment] Error processing user ${candidate.id}:`, err.code || 'processing_error');
      }
    }
    if (!execute) await client.query('ROLLBACK');
  } catch (err) {
    if (!execute) {
      try { await client.query('ROLLBACK'); } catch (rollbackErr) { broken = rollbackErr; }
    }
    throw err;
  } finally {
    client.release(broken || undefined);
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
  convertPaidAccountToFree,
  hasMissedPaymentSchema
};
