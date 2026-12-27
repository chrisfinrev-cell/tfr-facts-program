/**
 * Inactivity Manager
 *
 * Daily job (2 AM UTC) that:
 * 1. Runs missed-payment warnings for ordinary paid accounts
 * 2. Logs, then deletes, free accounts with no login and no recorded activity for six months
 *
 * Free accounts are not wiped at 60 days. Paid accounts are not deleted by the six-month rule.
 * The old 90-day paid inactivity data wipe is replaced by the missed-payment schedule.
 */

const { runInactiveCleanup } = require('../modules/mod_cron/inactive-cleanup');
const { runMissedPaymentWarnings } = require('../lib/missedPaymentWarnings');

/**
 * Main job: missed-payment warnings, then six-month free-account deletion.
 */
async function runInactivityJob(pool, options = {}) {
  console.log('[Inactivity] Starting inactivity check job');
  const startTime = Date.now();

  try {
    const missed = await runMissedPaymentWarnings(pool, options);
    // Legacy schedulers and manual triggers use the same cleanup safeguards.
    const result = await runInactiveCleanup(pool, {
      now: options.now,
      dryRun: options.execute === false
    });
    const body = result.body;
    const cleanup = {
      scanned: body.scanned || 0,
      candidates: body.candidates || 0,
      deleted: body.deleted || 0,
      kept: body.kept || 0,
      errors: (body.failed || 0) + (result.httpStatus >= 400 && !body.failed ? 1 : 0),
      candidatesDetail: [],
      mode: body.mode,
      status: body.status
    };

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`[Inactivity] Complete in ${duration}s - Missed-payment warnings: ${missed.warned}, Converted: ${missed.converted}, Free candidates: ${cleanup.candidates}, Free deleted: ${cleanup.deleted}, Kept: ${cleanup.kept}, Errors: ${missed.errors + cleanup.errors}`);
    return Object.assign({}, cleanup, { missed });
  } catch (err) {
    console.error('[Inactivity] Fatal error:', err);
    throw err;
  }
}

module.exports = { runInactivityJob };
