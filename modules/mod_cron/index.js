'use strict';

const express = require('express');
const { isAuthorized } = require('./auth');
const runtime = require('./runtime');

function createRouter(options = {}) {
  const router = express.Router();

  function getDb(req) {
    if (options.pool) return options.pool;
    const db = req.app && req.app.get('db');
    if (db) return db;
    return require('../../db/pool').pool;
  }

  router.use(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isAuthorized(req)) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (req.path !== '/send-reminders' && req.path !== '/daily-backup') {
      return res.status(404).json({ success: false, error: 'Not found' });
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    const job = req.path === '/daily-backup' ? 'daily-backup' : 'send-reminders';
    try {
      const dryRun = req.query && Object.prototype.hasOwnProperty.call(req.query, 'dryRun')
        && req.query.dryRun !== 'false';
      const run = job === 'daily-backup'
        ? require('./backup').runBackup
        : require('./reminders').runReminders;
      const result = await run(getDb(req), {
        dryRun,
        ...(options.now ? { now: options.now } : {})
      });
      console.log('[mod_cron]', JSON.stringify({
        job,
        verified: result.body.verified,
        snapshotId: result.body.snapshot ? result.body.snapshot.id : undefined,
        mode: result.body.mode,
        status: result.body.status,
        runId: result.body.runId,
        sent: result.body.sent,
        wouldSend: result.body.wouldSend,
        failed: result.body.failed
      }));
      return res.status(result.httpStatus).json(result.body);
    } catch (err) {
      const code = runtime.errorCode(err);
      console.error(`[mod_cron] ${job} failed: ${code}`);
      return res.status(err instanceof runtime.CronError ? err.status : 500)
        .json({ success: false, job, error: code });
    }
  });
  return router;
}

const router = createRouter();

module.exports = {
  routes: router,
  aliasRouter: router,
  aliasPath: '/api/admin/cron',
  createRouter,
  metadata: {
    name: 'Scheduled Jobs',
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true
  },
  healthCheck: async (db) => {
    try {
      const pool = db || require('../../db/pool').pool;
      const migrated = await runtime.hasCronSchema(pool);
      return {
        module: 'mod_cron',
        status: migrated ? 'ok' : 'degraded',
        version: '1.0.0',
        lastMigration: migrated ? 'cron_runs' : null,
        remindersMode: runtime.isLive('CRON_REMINDERS_MODE') ? 'live' : 'dry-run',
        backupMode: runtime.isLive('CRON_BACKUP_MODE') ? 'live' : 'dry-run'
      };
    } catch (err) {
      return { module: 'mod_cron', status: 'error', version: '1.0.0', error: runtime.errorCode(err) };
    }
  }
};
