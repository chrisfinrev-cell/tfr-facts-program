'use strict';

const runtime = require('./runtime');
const {
  runMissedPaymentWarnings,
  hasMissedPaymentSchema
} = require('../../lib/missedPaymentWarnings');

const JOB = 'missed-payment-warnings';
const MODE = 'CRON_MISSED_PAYMENTS_MODE';
const MAX_EMAILS = 500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function counts(stats) {
  return {
    scanned: stats.scanned,
    current: stats.current,
    warned: stats.warned,
    converted: stats.converted,
    recovered: stats.recovered,
    skipped: stats.skipped,
    failed: stats.errors,
    needsReview: stats.needsReview,
    remaining: stats.remaining
  };
}

async function runMissedPayments(pool, options = {}) {
  const live = runtime.isLive(MODE, options.dryRun === true);
  if (runtime.isDisabled()) {
    return { httpStatus: 200, body: { success: true, job: JOB, status: 'skipped', reason: 'disabled' } };
  }
  if (!pool) throw new runtime.CronError('database_unavailable');

  const now = typeof options.now === 'function'
    ? new Date(options.now())
    : (options.now ? new Date(options.now()) : new Date());
  const silent = () => {};

  if (!live) {
    const schemaReady = await runtime.transaction(pool, hasMissedPaymentSchema, true);
    const migrated = await runtime.transaction(pool, runtime.hasCronSchema, true);
    if (!schemaReady) throw new runtime.CronError('missed_payment_schema_missing');
    const stats = await runMissedPaymentWarnings(pool, { now, execute: false, log: silent });
    return {
      httpStatus: 200,
      body: {
        success: true,
        job: JOB,
        mode: 'dry-run',
        status: 'completed',
        migrationApplied: migrated,
        ...counts(stats),
        wouldSend: stats.warned,
        wouldConvert: stats.converted
      }
    };
  }

  if (!(await runtime.hasCronSchema(pool))) throw new runtime.CronError('cron_migration_required');
  if (!(await hasMissedPaymentSchema(pool))) throw new runtime.CronError('missed_payment_schema_missing');

  return runtime.runLiveJob(pool, {
    job: JOB,
    period: now.toISOString().slice(0, 10),
    leaseName: 'financial-jobs',
    budgetMs: options.budgetMs
  }, async (ctx) => {
    const pending = await pool.query(
      `SELECT DISTINCT user_id FROM mod_cron.email_outbox
        WHERE job = $1 AND status IN ('pending', 'sending', 'failed', 'uncertain', 'review')`,
      [JOB]
    );
    const interval = options.emailIntervalMs == null ? 550 : options.emailIntervalMs;
    let attempted = 0;
    let lastSend = 0;
    const stats = await runMissedPaymentWarnings(pool, {
      now,
      execute: true,
      log: silent,
      lease: ctx.lease,
      pendingUserIds: new Set(pending.rows.map((row) => String(row.user_id))),
      shouldStop: () => ctx.shouldStop() || !runtime.isLive(MODE) || attempted >= MAX_EMAILS,
      beforeEmail: async () => {
        if (lastSend && interval > 0) {
          const wait = interval - (Date.now() - lastSend);
          if (wait > 0) await sleep(wait);
        }
        attempted++;
        lastSend = Date.now();
      }
    });
    const summary = { ...counts(stats), sent: stats.warned };
    const status = summary.failed > 0 || summary.needsReview > 0
      ? 'failed'
      : (summary.remaining > 0 ? 'partial' : 'completed');
    return { status, summary };
  });
}

module.exports = { runMissedPayments };
