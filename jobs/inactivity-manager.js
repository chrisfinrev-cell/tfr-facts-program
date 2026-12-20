/**
 * Inactivity Manager
 *
 * Daily job (2 AM UTC) that logs, then deletes, free accounts with no login
 * and no recorded account activity for six months.
 *
 * Paid, granted, admin, and personally marked accounts are never deleted.
 * An account that logged in or recorded activity inside the six months is kept.
 */

const { runInactiveFreeAccountCleanup } = require('../lib/inactiveFreeAccountCleanup');

/**
 * Main job: log matching accounts, then delete only those that still match.
 */
async function runInactivityJob(pool, options = {}) {
  console.log('[Inactivity] Starting inactivity check job');
  const startTime = Date.now();

  try {
    const cleanup = await runInactiveFreeAccountCleanup(pool, {
      now: options.now,
      execute: options.execute,
      log: options.log
    });

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`[Inactivity] Complete in ${duration}s - Candidates: ${cleanup.candidates}, Deleted: ${cleanup.deleted}, Kept: ${cleanup.kept}, Errors: ${cleanup.errors}`);
    return cleanup;
  } catch (err) {
    console.error('[Inactivity] Fatal error:', err);
    throw err;
  }
}

module.exports = { runInactivityJob };
