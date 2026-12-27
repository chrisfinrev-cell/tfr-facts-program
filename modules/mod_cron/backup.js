'use strict';

// Neon already creates a daily snapshot of production. This job only reads
// Neon and records verification results; it never creates or changes snapshots.
const runtime = require('./runtime');

const JOB = 'daily-backup';
const PROJECT_ID = 'little-wildflower-58723797';
const BRANCH_ID = 'br-winter-pond-awbnqeky';
const API_BASE = `https://console.neon.tech/api/v2/projects/${PROJECT_ID}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_SECONDS = 35 * 24 * 60 * 60;
const MANUAL_SNAPSHOT_LIMIT = 100;

function configuration() {
  const key = String(process.env.NEON_API_KEY || '').trim();
  if (!key) throw new runtime.CronError('neon_api_key_missing');
  if (process.env.NEON_PROJECT_ID && process.env.NEON_PROJECT_ID !== PROJECT_ID) {
    throw new runtime.CronError('neon_project_mismatch');
  }
  if (process.env.NEON_BACKUP_BRANCH_ID && process.env.NEON_BACKUP_BRANCH_ID !== BRANCH_ID) {
    throw new runtime.CronError('neon_branch_mismatch');
  }
  return key;
}

async function neonGet(path, key, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${API_BASE}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    });
  } catch (_) {
    throw new runtime.CronError('neon_api_unavailable', 502);
  }
  if (!response.ok) {
    throw new runtime.CronError(`neon_api_http_${Number(response.status) || 0}`, 502);
  }
  try {
    return await response.json();
  } catch (_) {
    throw new runtime.CronError('neon_api_invalid_response', 502);
  }
}

function parseTime(value) {
  if (typeof value !== 'string' || !value) return NaN;
  return Date.parse(value);
}

async function inspectBackups(options = {}) {
  const key = configuration();
  const fetchImpl = options.fetch || global.fetch;
  const [scheduleData, snapshotData] = await Promise.all([
    neonGet(`/branches/${BRANCH_ID}/backup_schedule`, key, fetchImpl),
    neonGet('/snapshots', key, fetchImpl)
  ]);

  if (!scheduleData || !Array.isArray(scheduleData.schedule)
      || !snapshotData || !Array.isArray(snapshotData.snapshots)) {
    throw new runtime.CronError('neon_api_invalid_response', 502);
  }

  const now = options.now ? new Date(typeof options.now === 'function' ? options.now() : options.now).getTime() : Date.now();
  const dailySchedule = scheduleData.schedule.find((entry) => entry
    && entry.frequency === 'daily'
    && entry.hour === 0
    && (entry.retention_seconds == null ? RETENTION_SECONDS : entry.retention_seconds) === RETENTION_SECONDS);

  let latest = null;
  let scheduledCount = 0;
  let manualCount = 0;
  for (const snapshot of snapshotData.snapshots) {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new runtime.CronError('neon_api_invalid_response', 502);
    }
    if (snapshot.manual === true) manualCount++;
    if (snapshot.source_branch_id !== BRANCH_ID || snapshot.manual !== false) continue;
    scheduledCount++;
    if (typeof snapshot.id !== 'string' || !/^snap-[a-z0-9-]{1,55}$/.test(snapshot.id)) continue;

    const captured = snapshot.timestamp != null ? parseTime(snapshot.timestamp) : parseTime(snapshot.created_at);
    const created = parseTime(snapshot.created_at);
    if (!Number.isFinite(captured) || !Number.isFinite(created)) continue;
    if (captured > now || created > now) continue;

    let expiresAt = null;
    if (snapshot.expires_at != null) {
      const expires = parseTime(snapshot.expires_at);
      if (!Number.isFinite(expires) || expires <= now) continue;
      expiresAt = new Date(expires).toISOString();
    }

    // Use the earlier timestamp so neither value can make an old snapshot appear recent.
    const effective = Math.min(captured, created);
    if (now - effective >= DAY_MS) continue;
    if (!latest || effective > latest.effective) {
      latest = {
        effective,
        id: snapshot.id,
        capturedAt: new Date(effective).toISOString(),
        expiresAt
      };
    }
  }

  const errors = [];
  if (!dailySchedule) errors.push('neon_backup_schedule_mismatch');
  if (!latest) errors.push('neon_daily_snapshot_missing');

  return {
    projectId: PROJECT_ID,
    branchId: BRANCH_ID,
    verified: errors.length === 0,
    scheduleMatches: Boolean(dailySchedule),
    snapshot: latest ? {
      id: latest.id,
      capturedAt: latest.capturedAt,
      expiresAt: latest.expiresAt,
      ageMinutes: Math.floor((now - latest.effective) / 60000)
    } : null,
    scheduledSnapshots: scheduledCount,
    manualSnapshots: manualCount,
    manualSnapshotLimit: MANUAL_SNAPSHOT_LIMIT,
    errors
  };
}

async function runBackup(pool, options = {}) {
  if (runtime.isDisabled()) {
    return { httpStatus: 200, body: { success: true, job: JOB, status: 'skipped', reason: 'disabled' } };
  }
  const live = runtime.isLive('CRON_BACKUP_MODE', options.dryRun === true);

  if (!live) {
    const result = await inspectBackups(options);
    let migrationApplied = null;
    if (pool) {
      migrationApplied = await runtime.transaction(pool, (client) => runtime.hasCronSchema(client), true);
    }
    return {
      httpStatus: result.verified ? 200 : 503,
      body: {
        success: result.verified,
        job: JOB,
        mode: 'dry-run',
        status: result.verified ? 'completed' : 'failed',
        migrationApplied,
        ...result
      }
    };
  }

  if (!pool) throw new runtime.CronError('database_unavailable');
  const now = options.now ? new Date(typeof options.now === 'function' ? options.now() : options.now) : new Date();
  const period = now.toISOString().slice(0, 10);

  return runtime.runLiveJob(pool, { job: JOB, period }, async (ctx) => {
    const result = await inspectBackups(options);
    if (!result.verified) {
      return { status: 'failed', summary: result };
    }
    await ctx.fenced(async (client) => {
      if (!runtime.isLive('CRON_BACKUP_MODE')) throw new runtime.CronError('backup_job_stopped', 409);
      await client.query(
        `INSERT INTO mod_cron.items (item_key, job, period, status, run_id)
         VALUES ($1, $2, $3, 'completed', $4)
         ON CONFLICT (item_key) DO UPDATE
           SET status = 'completed', run_id = EXCLUDED.run_id, updated_at = clock_timestamp()`,
        [`${JOB}:${BRANCH_ID}:${result.snapshot.id}`, JOB, period, ctx.lease.runId]
      );
    });
    return { status: 'completed', summary: result };
  });
}

module.exports = { runBackup, inspectBackups, PROJECT_ID, BRANCH_ID };
