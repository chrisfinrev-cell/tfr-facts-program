'use strict';

const runtime = require('./runtime');
const { runInactiveFreeAccountCleanup, MAX_DELETIONS_PER_RUN } = require('../../lib/inactiveFreeAccountCleanup');

const JOB = 'inactive-account-cleanup';
const MODE = 'CRON_CLEANUP_MODE';
const DAY_MS = 24 * 60 * 60 * 1000;

function candidateThreshold() {
  const raw = process.env.CRON_CLEANUP_MAX_CANDIDATES;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,8})$/.test(raw)) return null;
  return Number(raw);
}

function backupIsRecent(backup) {
  if (!backup || backup.verified !== true || !backup.snapshot) return false;
  const now = Date.now();
  const captured = Date.parse(backup.snapshot.capturedAt);
  if (!Number.isFinite(captured) || captured > now || now - captured >= DAY_MS) return false;
  if (backup.snapshot.expiresAt != null) {
    const expires = Date.parse(backup.snapshot.expiresAt);
    if (!Number.isFinite(expires) || expires <= now) return false;
  }
  return true;
}

async function checkBackup(options) {
  try {
    const inspect = options.inspectBackups || require('./backup').inspectBackups;
    const backup = await inspect(options.fetch ? { fetch: options.fetch } : {});
    return {
      verified: backupIsRecent(backup),
      backup,
      error: backupIsRecent(backup) ? null : 'cleanup_backup_required'
    };
  } catch (err) {
    return { verified: false, backup: null, error: runtime.errorCode(err) };
  }
}

function translate(err) {
  if (err && err.code === 'cleanup_protection_schema_missing') {
    const translated = new runtime.CronError(err.code, 503);
    translated.missing = err.missing;
    throw translated;
  }
  throw err;
}

function counts(stats) {
  return {
    scanned: stats.scanned,
    candidates: stats.candidates,
    deleted: stats.deleted,
    kept: stats.kept,
    failed: stats.errors,
    remaining: stats.remaining
  };
}

async function runInactiveCleanup(pool, options = {}) {
  if (runtime.isDisabled()) {
    return { httpStatus: 200, body: { success: true, job: JOB, status: 'skipped', reason: 'disabled' } };
  }
  if (!pool) throw new runtime.CronError('database_unavailable');

  const now = typeof options.now === 'function'
    ? new Date(options.now())
    : (options.now ? new Date(options.now()) : new Date());
  const live = runtime.isLive(MODE, options.dryRun === true);
  const maxCandidates = candidateThreshold();

  if (!live) {
    let stats;
    let migrationApplied;
    try {
      await runtime.transaction(pool, async (client) => {
        migrationApplied = await runtime.hasCronSchema(client);
        const adapter = {
          async connect() {
            return { query: (sql, params) => client.query(sql, params), release() {} };
          }
        };
        stats = await runInactiveFreeAccountCleanup(adapter, {
          secured: true, execute: false, now, maxCandidates
        });
      }, true);
    } catch (err) {
      if (err && err.code === 'cleanup_protection_schema_missing') {
        return {
          httpStatus: 503,
          body: {
            success: false, job: JOB, mode: 'dry-run', status: 'failed',
            error: err.code, missing: err.missing
          }
        };
      }
      throw err;
    }
    const backup = await checkBackup(options);
    const success = stats.errors === 0;
    return {
      httpStatus: success ? 200 : 500,
      body: {
        success,
        job: JOB,
        mode: 'dry-run',
        status: success ? 'completed' : 'failed',
        migrationApplied,
        ...counts(stats),
        wouldDelete: stats.wouldDelete,
        deletionLimit: MAX_DELETIONS_PER_RUN,
        maxCandidates,
        thresholdExceeded: stats.thresholdExceeded,
        backupVerified: backup.verified,
        ...(backup.verified ? {} : { backupError: backup.error })
      }
    };
  }

  if (!(await runtime.hasCronSchema(pool))) throw new runtime.CronError('cron_migration_required');
  const period = now.toISOString().slice(0, 10);

  const result = await runtime.runLiveJob(pool, {
    job: JOB,
    period,
    leaseName: 'financial-jobs',
    budgetMs: options.budgetMs
  }, async (ctx) => {
    const checked = await checkBackup(options);
    if (!checked.verified) {
      return {
        status: 'failed',
        summary: { deleted: 0, blocked: 'cleanup_backup_required', backupError: checked.error }
      };
    }

    let stats;
    try {
      stats = await runInactiveFreeAccountCleanup(pool, {
        secured: true,
        execute: true,
        now,
        period,
        maxCandidates,
        limit: options.limit,
        context: {
          ...ctx,
          shouldStop: () => ctx.shouldStop() || !runtime.isLive(MODE)
            || candidateThreshold() !== maxCandidates
        },
        beforeDelete: async () => {
          if (!backupIsRecent(checked.backup)) {
            throw new runtime.CronError('cleanup_backup_required', 503);
          }
        }
      });
    } catch (err) {
      if (err && err.code === 'cleanup_protection_schema_missing') {
        return { status: 'failed', summary: { deleted: 0, blocked: err.code, missing: err.missing } };
      }
      return translate(err);
    }

    const summary = {
      ...counts(stats),
      deletionLimit: MAX_DELETIONS_PER_RUN,
      maxCandidates,
      backupVerified: true,
      ...(stats.blocked ? { blocked: stats.blocked } : {})
    };
    const status = stats.errors > 0 || stats.blocked
      ? 'failed'
      : (stats.stopped ? 'partial' : 'completed');
    return { status, summary };
  });

  if (result.body.blocked && [
    'cleanup_candidate_threshold_required',
    'cleanup_candidate_threshold_exceeded'
  ].includes(result.body.blocked)) {
    result.httpStatus = 409;
  } else if (result.body.blocked && [
    'cleanup_backup_required',
    'cleanup_protection_schema_missing'
  ].includes(result.body.blocked)) {
    result.httpStatus = 503;
  }
  return result;
}

module.exports = { runInactiveCleanup, candidateThreshold };
