'use strict';

const runtime = require('./runtime');
const { createMasterCronPgRepository } = require('../../jobs/master-cron-pg-repository');
const {
  monthlyReconciliationSchedule,
  runMonthlyReconciliationJob
} = require('../../jobs/master-cron');

const JOB = 'monthly-reconciliation';
const MODE = 'CRON_MONTHLY_MODE';
const FINANCIAL_LEASE = 'financial-jobs';
const MAX_EMAILS = 500;
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clockFrom(options) {
  if (typeof options.now === 'function') return () => new Date(options.now());
  if (options.now) {
    const fixed = new Date(options.now()).getTime();
    return () => new Date(fixed);
  }
  return () => new Date();
}

function repository(pool) {
  // No billing, payout, or transfer dispatcher is provided to this job.
  return createMasterCronPgRepository(pool, null).monthly;
}

async function deliverNotices(pool, ctx, clock, options, summary) {
  const { deliver } = require('./reminders');
  const rows = (await pool.query(
    `SELECT item_key, user_id, status
       FROM mod_cron.email_outbox
      WHERE job = $1 AND status IN ('pending', 'sending', 'failed', 'uncertain')
      ORDER BY attempts, created_at, item_key`,
    [JOB]
  )).rows;
  const interval = options.emailIntervalMs == null ? 550 : options.emailIntervalMs;
  let attempted = 0;
  let lastSend = 0;

  const fail = (userId) => {
    summary.emailFailed++;
    if (summary.failedUserIds.length < 50 && !summary.failedUserIds.includes(Number(userId))) {
      summary.failedUserIds.push(Number(userId));
    }
  };

  for (let i = 0; i < rows.length; i++) {
    if (ctx.shouldStop() || !runtime.isLive(MODE) || attempted >= MAX_EMAILS) {
      summary.emailsRemaining = rows.length - i;
      break;
    }
    if (lastSend && interval > 0) {
      const wait = interval - (Date.now() - lastSend);
      if (wait > 0) await sleep(wait);
    }
    const key = rows[i].item_key;
    const prepared = await ctx.fenced(async (client) => {
      const existing = (await client.query(
        'SELECT * FROM mod_cron.email_outbox WHERE item_key = $1 FOR UPDATE',
        [key]
      )).rows[0];
      if (!existing || !['pending', 'sending', 'failed', 'uncertain'].includes(existing.status)) {
        return null;
      }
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
    if (ctx.shouldStop() || !runtime.isLive(MODE)) {
      result = { sent: false, definite: true, error: 'stopped_before_send' };
    } else {
      await ctx.fenced(async () => {});
      attempted++;
      lastSend = Date.now();
      result = await deliver(prepared.payload || {}, key);
    }

    await ctx.fenced(async (client) => {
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
    else fail(rows[i].user_id);
  }
}

async function runMonthly(pool, options = {}) {
  const clock = clockFrom(options);
  const now = clock();
  const schedule = monthlyReconciliationSchedule(now);
  const live = runtime.isLive(MODE, options.dryRun === true);
  const mode = live ? 'live' : 'dry-run';

  if (runtime.isDisabled()) {
    return { httpStatus: 200, body: { success: true, job: JOB, status: 'skipped', reason: 'disabled' } };
  }
  if (!pool) throw new runtime.CronError('database_unavailable');
  const monthly = repository(pool);

  const translate = (err) => {
    if (err && err.code === 'monthly_schema_missing') throw new runtime.CronError(err.code);
    throw err;
  };

  // Before the deadline, a dry run can preview the upcoming audit using current data.
  async function previewUpcoming(client) {
    const auditMonth = schedule.enabled ? schedule.currentMonth : '2027-01';
    const preview = await runMonthlyReconciliationJob(
      monthly, client, new Date(`${auditMonth}-08T00:00:00.000Z`), { execute: false }
    );
    return {
      auditMonth,
      collectionMonth: preview.collectionMonth,
      reconciled: preview.reconciled,
      hiatusDeferred: preview.hiatusDeferred,
      strikes: preview.strikes,
      waiversRevoked: preview.waiversRevoked,
      excluded: preview.excluded,
      excludedByReason: preview.excludedByReason
    };
  }

  if (!schedule.enabled) {
    if (!live) {
      try {
        const preview = await runtime.transaction(pool, previewUpcoming, true);
        return {
          httpStatus: 200,
          body: {
            success: true, job: JOB, mode, status: 'skipped',
            reason: 'before_enforcement_start', month: schedule.currentMonth,
            firstAuditMonth: '2027-01', upcomingAuditPreview: preview
          }
        };
      } catch (err) {
        return translate(err);
      }
    }
    return {
      httpStatus: 200,
      body: {
        success: true, job: JOB, mode, status: 'skipped',
        reason: 'before_enforcement_start', month: schedule.currentMonth,
        firstAuditMonth: '2027-01'
      }
    };
  }

  if (!live) {
    try {
      const body = await runtime.transaction(pool, async (client) => {
        const summary = await runMonthlyReconciliationJob(monthly, client, now, { execute: false });
        const migrated = await runtime.hasCronSchema(client);
        let pendingEmails = 0;
        if (migrated) {
          pendingEmails = (await client.query(
            `SELECT COUNT(*)::int AS count FROM mod_cron.email_outbox
              WHERE job = $1 AND status IN ('pending', 'sending', 'failed', 'uncertain')`,
            [JOB]
          )).rows[0].count;
        }
        return {
          success: true, job: JOB, mode: 'dry-run', status: 'completed',
          migrationApplied: migrated,
          ...summary,
          wouldSend: summary.strikes + summary.hiatusStrikes + pendingEmails,
          ...(!schedule.audit ? { upcomingAuditPreview: await previewUpcoming(client) } : {})
        };
      }, true);
      return { httpStatus: 200, body };
    } catch (err) {
      return translate(err);
    }
  }

  try {
    const idle = await runtime.transaction(pool, async (client) => {
      if (!(await runtime.hasCronSchema(client))) throw new runtime.CronError('cron_migration_required');
      await monthly.checkSchema(client);
      const hiatus = await monthly.listOverdueHiatus(client, now);
      if (hiatus.length) return false;
      if (schedule.audit && (await monthly.listAuditCandidates(client, schedule.audit.auditMonth)).length) {
        return false;
      }
      const pending = await client.query(
        `SELECT 1 FROM mod_cron.email_outbox
          WHERE job = $1 AND status IN ('pending', 'sending', 'failed', 'uncertain') LIMIT 1`,
        [JOB]
      );
      return pending.rows.length === 0;
    }, true);

    if (idle) {
      const running = await pool.query(
        `SELECT 1 FROM mod_cron.leases
          WHERE lease_name = $1 AND owner_token IS NOT NULL AND expires_at > clock_timestamp()`,
        [FINANCIAL_LEASE]
      );
      if (running.rows.length) {
        return {
          httpStatus: 409,
          body: { success: false, job: JOB, status: 'running', error: 'overlapping_run' }
        };
      }
      return {
        httpStatus: 200,
        body: {
          success: true, job: JOB, mode, status: 'skipped', reason: 'no_work_due',
          month: schedule.currentMonth,
          auditMonth: schedule.audit ? schedule.audit.auditMonth : null
        }
      };
    }
  } catch (err) {
    return translate(err);
  }

  return runtime.runLiveJob(pool, {
    job: JOB,
    period: schedule.date,
    leaseName: FINANCIAL_LEASE,
    budgetMs: options.budgetMs
  }, async (ctx) => {
    const summary = await runMonthlyReconciliationJob(monthly, pool, now, {
      execute: true,
      fenced: ctx.fenced,
      runId: ctx.lease.runId,
      clock,
      limit: options.limit,
      shouldStop: () => ctx.shouldStop() || !runtime.isLive(MODE)
    });
    Object.assign(summary, { sent: 0, emailFailed: 0, needsReview: 0, emailsRemaining: 0 });
    await deliverNotices(pool, ctx, clock, options, summary);
    const failed = summary.failed > 0 || summary.emailFailed > 0 || summary.needsReview > 0;
    const status = failed
      ? 'failed'
      : (summary.remaining > 0 || summary.emailsRemaining > 0 ? 'partial' : 'completed');
    return { status, summary };
  });
}

module.exports = { runMonthly, FINANCIAL_LEASE };
