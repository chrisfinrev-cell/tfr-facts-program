'use strict';

const runtime = require('./runtime');

const JOB = 'affiliate-commissions';
const MODE = 'CRON_AFFILIATE_MODE';
const MAX_EMAILS = 500;
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function translate(err) {
  if (err && ['affiliate_commission_schema_missing', 'affiliate_commission_waiver_schema_missing', 'cron_migration_required'].includes(err.code)) {
    throw new runtime.CronError(err.code, 503);
  }
  throw err;
}

async function deliverApprovalEmails(pool, ctx, options = {}) {
  const { deliver } = require('./reminders');
  const fenced = ctx ? ctx.fenced : (fn) => runtime.transaction(pool, fn);
  const stopped = () => runtime.isDisabled()
    || (ctx && (ctx.shouldStop() || !runtime.isLive(MODE)));
  const summary = { sent: 0, emailFailed: 0, needsReview: 0, emailsRemaining: 0 };
  const keys = options.keys || null;
  if (keys && !keys.length) return summary;

  const rows = (await pool.query(
    `SELECT item_key
       FROM mod_cron.email_outbox
      WHERE job = $1 AND status IN ('pending', 'sending', 'failed', 'uncertain')
        AND ($2::text[] IS NULL OR item_key = ANY($2::text[]))
      ORDER BY attempts, created_at, item_key`,
    [JOB, keys]
  )).rows;
  const interval = options.emailIntervalMs == null ? 550 : options.emailIntervalMs;
  let attempted = 0;
  let lastSend = 0;

  for (let i = 0; i < rows.length; i++) {
    if (stopped() || attempted >= MAX_EMAILS) {
      summary.emailsRemaining = rows.length - i;
      break;
    }
    if (lastSend && interval > 0) {
      const wait = interval - (Date.now() - lastSend);
      if (wait > 0) await sleep(wait);
    }
    const key = rows[i].item_key;
    const prepared = await fenced(async (client) => {
      const existing = (await client.query(
        'SELECT * FROM mod_cron.email_outbox WHERE item_key = $1 FOR UPDATE',
        [key]
      )).rows[0];
      if (!existing || !['pending', 'sending', 'failed', 'uncertain'].includes(existing.status)) return null;
      // Manual callers only claim notifications that have not started sending.
      if (!ctx && existing.status !== 'pending') return null;

      const uncertain = Boolean(existing.uncertain_since)
        || existing.status === 'sending' || existing.status === 'uncertain';
      if (uncertain) {
        const age = await client.query(
          `SELECT EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(uncertain_since, updated_at))) * 1000 AS ms
             FROM mod_cron.email_outbox WHERE item_key = $1`,
          [key]
        );
        if (Number(age.rows[0].ms) >= RETRY_WINDOW_MS) {
          await client.query(
            `UPDATE mod_cron.email_outbox
                SET status = 'review', last_error = 'idempotency_window_expired', updated_at = clock_timestamp()
              WHERE item_key = $1`,
            [key]
          );
          return { review: true };
        }
      }
      await client.query(
        `UPDATE mod_cron.email_outbox
            SET status = 'sending', attempts = attempts + 1,
                uncertain_since = COALESCE(uncertain_since, clock_timestamp()),
                updated_at = clock_timestamp()
          WHERE item_key = $1`,
        [key]
      );
      return { payload: existing.payload, uncertain };
    });
    if (!prepared) continue;
    if (prepared.review) {
      summary.needsReview++;
      continue;
    }

    let result;
    if (stopped()) {
      result = { sent: false, definite: true, error: 'stopped_before_send' };
    } else {
      if (ctx) await ctx.fenced(async () => {});
      attempted++;
      lastSend = Date.now();
      result = await deliver(prepared.payload || {}, key);
    }

    await fenced(async (client) => {
      const status = result.sent
        ? 'sent'
        : (result.definite && !prepared.uncertain ? 'failed' : 'uncertain');
      await client.query(
        `UPDATE mod_cron.email_outbox
            SET status = $2,
                payload = CASE WHEN $2 = 'sent' THEN NULL ELSE payload END,
                uncertain_since = CASE WHEN $2 IN ('sent', 'failed') THEN NULL ELSE uncertain_since END,
                provider_id = $3,
                last_error = $4,
                sent_at = CASE WHEN $2 = 'sent' THEN clock_timestamp() ELSE sent_at END,
                updated_at = clock_timestamp()
          WHERE item_key = $1`,
        [key, status, result.sent ? result.id : null, result.sent ? null : result.error]
      );
    });

    if (result.error === 'stopped_before_send') {
      summary.emailsRemaining = rows.length - i;
      break;
    }
    if (result.sent) summary.sent++;
    else summary.emailFailed++;
  }
  return summary;
}

async function runAffiliateCommissions(pool, options = {}) {
  if (runtime.isDisabled()) {
    return { httpStatus: 200, body: { success: true, job: JOB, status: 'skipped', reason: 'disabled' } };
  }
  if (!pool) throw new runtime.CronError('database_unavailable');

  const { approveCommissions, getCommissionApprovalSchema } = require('../../jobs/affiliate-jobs');
  const now = typeof options.now === 'function'
    ? new Date(options.now())
    : (options.now ? new Date(options.now()) : new Date());
  const live = runtime.isLive(MODE, options.dryRun === true);

  try {
    if (!live) {
      const summary = await approveCommissions(pool, {
        now, execute: false, trackGoodStanding: true, commissionLimit: options.commissionLimit
      });
      const migrated = await runtime.hasCronSchema(pool);
      let pendingEmails = 0;
      let needsReview = 0;
      if (migrated) {
        const result = await pool.query(
          `SELECT COUNT(*) FILTER (WHERE status IN ('pending', 'sending', 'failed', 'uncertain'))::int AS pending,
                  COUNT(*) FILTER (WHERE status = 'review')::int AS review
             FROM mod_cron.email_outbox WHERE job = $1`,
          [JOB]
        );
        pendingEmails = result.rows[0].pending;
        needsReview = result.rows[0].review;
      }
      return {
        httpStatus: 200,
        body: {
          success: true,
          job: JOB,
          mode: 'dry-run',
          status: 'completed',
          migrationApplied: migrated,
          ...summary,
          wouldApprove: summary.approved,
          wouldApproveCents: summary.approvedCents,
          wouldSend: summary.affiliatesApproved + pendingEmails,
          needsReview
        }
      };
    }

    if (!(await runtime.hasCronSchema(pool))) throw new runtime.CronError('cron_migration_required');
    const schema = await getCommissionApprovalSchema(pool);
    if (!schema.columns.affiliates.has('good_standing_started_at')) {
      throw new runtime.CronError('affiliate_commission_schema_missing');
    }
  } catch (err) {
    return translate(err);
  }

  return runtime.runLiveJob(pool, {
    job: JOB,
    period: now.toISOString().slice(0, 10),
    leaseName: 'financial-jobs',
    budgetMs: options.budgetMs
  }, async (ctx) => {
    const shouldStop = () => ctx.shouldStop() || !runtime.isLive(MODE);
    const summary = await approveCommissions(pool, {
      now,
      execute: true,
      requireOutbox: true,
      trackGoodStanding: true,
      deferEmail: true,
      lease: ctx.lease,
      shouldStop,
      limit: options.limit,
      commissionLimit: options.commissionLimit
    });
    const delivery = await deliverApprovalEmails(pool, ctx, { emailIntervalMs: options.emailIntervalMs });
    const review = await pool.query(
      `SELECT COUNT(*)::int AS count FROM mod_cron.email_outbox WHERE job = $1 AND status = 'review'`,
      [JOB]
    );
    Object.assign(summary, delivery, { needsReview: review.rows[0].count });
    const status = summary.failed > 0 || summary.emailFailed > 0 || summary.needsReview > 0
      ? 'failed'
      : (summary.remaining > 0 || summary.remainingAffiliates > 0 || summary.emailsRemaining > 0
        ? 'partial' : 'completed');
    return { status, summary };
  });
}

module.exports = { runAffiliateCommissions, deliverApprovalEmails };
