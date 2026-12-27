'use strict';

const crypto = require('crypto');

const LEASE_SECONDS = 360;
const WORK_BUDGET_MS = 240 * 1000;

class CronError extends Error {
  constructor(code, status = 503) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function errorCode(err) {
  const code = err && err.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'cron_error';
}

function isDisabled() {
  return process.env.CRON_JOBS_DISABLED === 'true';
}

function isLive(modeVariable, forceDryRun = false) {
  return !forceDryRun
    && !isDisabled()
    && process.env[modeVariable] === 'live'
    && process.env.VERCEL_ENV === 'production'
    && process.env.DRY_RUN !== 'true';
}

async function transaction(pool, fn, readOnly = false) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query(readOnly ? 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await fn(client);
    await client.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr;
    }
    throw err;
  } finally {
    client.release(broken || undefined);
  }
}

async function hasCronSchema(db) {
  const { rows } = await db.query(`
    SELECT to_regclass('mod_cron.leases') IS NOT NULL
       AND to_regclass('mod_cron.runs') IS NOT NULL
       AND to_regclass('mod_cron.items') IS NOT NULL
       AND to_regclass('mod_cron.email_outbox') IS NOT NULL AS ready
  `);
  return rows[0].ready === true;
}

async function assertLease(client, lease) {
  const { rows } = await client.query(
    `SELECT lease_name FROM mod_cron.leases
      WHERE lease_name = $1 AND owner_token = $2 AND expires_at > clock_timestamp()
      FOR UPDATE`,
    [lease.name, lease.owner]
  );
  if (!rows.length) throw new CronError('lease_lost', 409);
}

async function acquire(pool, { job, period, leaseName = job }) {
  const owner = crypto.randomUUID();
  return transaction(pool, async (client) => {
    // Active workers lock the lease row while processing a user. Read it first
    // so an overlapping request returns immediately instead of waiting.
    const active = await client.query(
      `SELECT 1 FROM mod_cron.leases
        WHERE lease_name = $1 AND owner_token IS NOT NULL AND expires_at > clock_timestamp()`,
      [leaseName]
    );
    if (active.rows.length) {
      return { httpStatus: 409, body: { success: false, job, status: 'running', error: 'overlapping_run' } };
    }
    const acquired = await client.query(
      `INSERT INTO mod_cron.leases (lease_name, owner_token, expires_at)
       VALUES ($1, $2, clock_timestamp() + ($3 * INTERVAL '1 second'))
       ON CONFLICT (lease_name) DO UPDATE
         SET owner_token = EXCLUDED.owner_token,
             expires_at = EXCLUDED.expires_at,
             updated_at = clock_timestamp()
       WHERE mod_cron.leases.owner_token IS NULL
          OR mod_cron.leases.expires_at <= clock_timestamp()
       RETURNING lease_name`,
      [leaseName, owner, LEASE_SECONDS]
    );
    if (!acquired.rows.length) {
      return { httpStatus: 409, body: { success: false, job, status: 'running', error: 'overlapping_run' } };
    }

    // The lease is shared by all entry points of this job.
    await client.query(
      `UPDATE mod_cron.runs SET status = 'abandoned', finished_at = clock_timestamp()
        WHERE job = $1 AND status = 'running'`,
      [job]
    );

    const completed = await client.query(
      `SELECT id FROM mod_cron.runs
        WHERE job = $1 AND period = $2 AND status = 'completed'
        ORDER BY id DESC LIMIT 1`,
      [job, period]
    );
    if (completed.rows.length) {
      await client.query(
        `UPDATE mod_cron.leases SET owner_token = NULL, expires_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE lease_name = $1 AND owner_token = $2`,
        [leaseName, owner]
      );
      return {
        httpStatus: 200,
        body: { success: true, job, status: 'skipped', reason: 'already_completed', runId: String(completed.rows[0].id) }
      };
    }

    const run = await client.query(
      `INSERT INTO mod_cron.runs (job, period, status, owner_token)
       VALUES ($1, $2, 'running', $3) RETURNING id`,
      [job, period, owner]
    );
    return { lease: { name: leaseName, owner, runId: String(run.rows[0].id) } };
  });
}

async function finish(pool, lease, status, summary) {
  await transaction(pool, async (client) => {
    await assertLease(client, lease);
    await client.query(
      `UPDATE mod_cron.runs
          SET status = $3, summary = $4::jsonb, finished_at = clock_timestamp()
        WHERE id = $1 AND owner_token = $2`,
      [lease.runId, lease.owner, status, JSON.stringify(summary)]
    );
    await client.query(
      `UPDATE mod_cron.leases
          SET owner_token = NULL, expires_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE lease_name = $1 AND owner_token = $2`,
      [lease.name, lease.owner]
    );
  });
}

async function runLiveJob(pool, options, work) {
  if (!pool) throw new CronError('database_unavailable');
  if (!(await hasCronSchema(pool))) throw new CronError('cron_migration_required');
  const acquired = await acquire(pool, options);
  if (!acquired.lease) return acquired;

  const lease = acquired.lease;
  const started = Date.now();
  const budgetMs = options.budgetMs == null ? WORK_BUDGET_MS : options.budgetMs;
  const context = {
    lease,
    shouldStop: () => isDisabled() || Date.now() - started >= budgetMs,
    fenced: (fn) => transaction(pool, async (client) => {
      await assertLease(client, lease);
      return fn(client);
    })
  };

  try {
    const result = await work(context);
    const status = result.status || 'completed';
    await finish(pool, lease, status, result.summary);
    const success = status === 'completed';
    return {
      httpStatus: success ? 200 : 500,
      body: { success, job: options.job, mode: 'live', status, runId: lease.runId, ...result.summary }
    };
  } catch (err) {
    const code = errorCode(err);
    try {
      await finish(pool, lease, 'failed', { error: code });
    } catch (_) {
      // A newer owner or an expired lease must not be overwritten.
    }
    console.error(`[mod_cron] ${options.job} run ${lease.runId} failed: ${code}`);
    return {
      httpStatus: err instanceof CronError ? err.status : 500,
      body: { success: false, job: options.job, mode: 'live', status: 'failed', runId: lease.runId, error: code }
    };
  }
}

module.exports = {
  CronError,
  assertLease,
  LEASE_SECONDS,
  WORK_BUDGET_MS,
  errorCode,
  isDisabled,
  isLive,
  transaction,
  hasCronSchema,
  runLiveJob
};
