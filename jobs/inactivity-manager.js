/**
 * Inactivity Manager
 *
 * Daily job (2 AM UTC) that:
 * 1. Keeps the previous paid-account behavior: warn, then wipe paid data after 90 days
 * 2. Logs, then deletes, free accounts with no login and no recorded activity for six months
 *
 * Free accounts are not wiped at 60 days. Paid accounts are not deleted by the six-month rule.
 */

const { sendEmail } = require('../lib/mailer');
const { runInactiveFreeAccountCleanup } = require('../lib/inactiveFreeAccountCleanup');

const PAID_GRACE_DAYS = 90;
const WARNING_START_PAID = 69;
const WARNING_INTERVAL = 7;

async function sendInactivityWarning(email, userName, plan, daysInactive, gracePeriodDays) {
  const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
  const daysRemaining = Math.max(0, gracePeriodDays - daysInactive);

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2>Your FACTS Account Will Be Deleted Soon</h2>
      <p>Hi ${userName || 'there'},</p>
      <p>We haven't seen you log in for <strong>${daysInactive} days</strong>. To help protect your privacy and keep our servers running efficiently, we automatically delete data for inactive accounts.</p>

      <div style="background-color: #f5f5f5; padding: 20px; border-radius: 5px; margin: 20px 0;">
        <p><strong>Your account status:</strong></p>
        <p>Plan: <strong>${plan === 'free' ? 'Free' : 'Paid'}</strong></p>
        <p>Data will be deleted in: <strong>${daysRemaining} days</strong> (${new Date(Date.now() + daysRemaining * 24 * 60 * 60 * 1000).toLocaleDateString()})</p>
      </div>

      <p><strong>What happens if you don't log in:</strong></p>
      <ul>
        <li>All your transactions and financial data will be permanently deleted</li>
        <li>Your account will be closed</li>
        <li>This action cannot be undone</li>
      </ul>

      <p><strong>How to keep your account:</strong></p>
      <p>Simply <a href="${appUrl}/login" style="color: #0066cc;">log in to FACTS</a> before the deletion date. Logging in will reset your inactivity timer and cancel the scheduled deletion.</p>

      <p>If you no longer use FACTS or have any questions, please reply to this email and we'll help.</p>

      <p style="color: #666; font-size: 12px; margin-top: 40px;">
        FACTS Finance • Automated Account Cleanup<br>
        This is an automated message. Please don't reply with sensitive information.
      </p>
    </div>
  `;

  try {
    const result = await sendEmail({
      to: email,
      subject: `Action Required: Your FACTS Account Will Be Deleted in ${daysRemaining} Days`,
      html: html
    });

    if (!result.sent) {
      console.error(`[Inactivity] Email send failed for ${email}:`, result.error);
      return false;
    }

    console.log(`[Inactivity] Warning email sent to ${email} (${daysInactive} days inactive)`);
    return true;
  } catch (err) {
    console.error(`[Inactivity] Error sending email to ${email}:`, err.message);
    return false;
  }
}

async function deleteUserData(client, userId) {
  console.log(`[Inactivity] Deleting all data for user ${userId}`);

  try {
    await client.query('DELETE FROM transactions WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_allocations WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM subcategories WHERE user_id = $1', [userId]);
    console.log(`[Inactivity] Data deleted for user ${userId}`);
    return true;
  } catch (err) {
    console.error(`[Inactivity] Error deleting data for user ${userId}:`, err.message);
    return false;
  }
}

function isPaidPlan(user) {
  return String((user && user.plan) || 'free').trim().toLowerCase() !== 'free';
}

function paidDaysInactive(user, now) {
  const last = user.last_login || user.created_at;
  if (!last) return 0;
  const then = last instanceof Date ? last : new Date(last);
  if (Number.isNaN(then.getTime())) return 0;
  return Math.floor((now.getTime() - then.getTime()) / (24 * 60 * 60 * 1000));
}

async function optionalQuery(client, sql, params) {
  try {
    return await client.query(sql, params);
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return { rows: [], rowCount: 0 };
    throw err;
  }
}

/**
 * Previous paid inactivity behavior from main, without the 60-day free wipe.
 */
async function runPaidInactivityWipe(pool, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const execute = options.execute !== false;
  const stats = { scanned: 0, warned: 0, wiped: 0, errors: 0, wipedIds: [] };

  const client = await pool.connect();
  try {
    const inactiveResult = await client.query(`
      SELECT
        id,
        email,
        name,
        plan,
        last_login,
        created_at,
        scheduled_deletion_at,
        inactivity_warnings_sent
      FROM users
      WHERE
        (last_login IS NULL OR last_login < NOW() - INTERVAL '69 days')
        AND (scheduled_deletion_at IS NULL OR scheduled_deletion_at > NOW())
      ORDER BY last_login ASC NULLS FIRST
    `);

    for (const user of inactiveResult.rows) {
      stats.scanned += 1;
      if (!isPaidPlan(user)) continue;

      const daysInactive = paidDaysInactive(user, now);
      try {
        if (daysInactive >= PAID_GRACE_DAYS) {
          console.log(`[Inactivity] Paid user ${user.id} (${user.email}) reached 90-day grace (${daysInactive}/${PAID_GRACE_DAYS} days)`);
          if (!execute) {
            stats.wiped += 1;
            stats.wipedIds.push(user.id);
            continue;
          }

          await deleteUserData(client, user.id);
          await optionalQuery(
            client,
            `UPDATE users SET scheduled_deletion_at = NOW() WHERE id = $1`,
            [user.id]
          );
          await optionalQuery(
            client,
            `INSERT INTO inactivity_notifications (user_id, notification_type, day_of_inactivity, plan)
             VALUES ($1, $2, $3, $4)`,
            [user.id, 'deleted', daysInactive, user.plan || 'paid']
          );
          stats.wiped += 1;
          stats.wipedIds.push(user.id);
          await sendInactivityWarning(
            user.email,
            user.name,
            user.plan || 'paid',
            daysInactive,
            PAID_GRACE_DAYS
          );
        } else if (daysInactive >= WARNING_START_PAID) {
          const shouldSendWarning = (daysInactive - WARNING_START_PAID) % WARNING_INTERVAL === 0;
          if (!shouldSendWarning) continue;

          const sent = await sendInactivityWarning(
            user.email,
            user.name,
            user.plan || 'paid',
            daysInactive,
            PAID_GRACE_DAYS
          );
          if (sent) {
            await optionalQuery(
              client,
              `INSERT INTO inactivity_notifications (user_id, notification_type, day_of_inactivity, plan)
               VALUES ($1, $2, $3, $4)`,
              [user.id, 'warning', daysInactive, user.plan || 'paid']
            );
            await optionalQuery(
              client,
              `UPDATE users SET inactivity_warnings_sent = inactivity_warnings_sent + 1 WHERE id = $1`,
              [user.id]
            );
            stats.warned += 1;
          } else {
            stats.errors += 1;
          }
        }
      } catch (err) {
        stats.errors += 1;
        console.error(`[Inactivity] Error processing paid user ${user.id}:`, err.message);
      }
    }
  } finally {
    client.release();
  }

  return stats;
}

/**
 * Main job: restore paid 90-day data wipe, then apply six-month free-account deletion.
 */
async function runInactivityJob(pool, options = {}) {
  console.log('[Inactivity] Starting inactivity check job');
  const startTime = Date.now();

  try {
    const paid = await runPaidInactivityWipe(pool, options);
    const cleanup = await runInactiveFreeAccountCleanup(pool, {
      now: options.now,
      execute: options.execute,
      log: options.log
    });

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`[Inactivity] Complete in ${duration}s - Paid wiped: ${paid.wiped}, Free candidates: ${cleanup.candidates}, Free deleted: ${cleanup.deleted}, Kept: ${cleanup.kept}, Errors: ${paid.errors + cleanup.errors}`);
    return Object.assign({}, cleanup, { paid });
  } catch (err) {
    console.error('[Inactivity] Fatal error:', err);
    throw err;
  }
}

module.exports = {
  runInactivityJob,
  runPaidInactivityWipe,
  deleteUserData,
  isPaidPlan,
  PAID_GRACE_DAYS
};
