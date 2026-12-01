'use strict';

/**
 * Master cron CLI runner (1st / 7th / schedule) with Resend + optional SMS webhook.
 *
 * Usage:
 *   node jobs/master-cron-runner.js --mode=first-of-month
 *   node jobs/master-cron-runner.js --mode=seventh-of-month
 *   node jobs/master-cron-runner.js --mode=schedule
 *
 * Env:
 *   DATABASE_URL (required) — or FINANCIAL_REVOLUTION_DATABASE_URL for TFR surface
 *   APP_SURFACE=financial_revolution (optional; affiliate/TFR cron hosts)
 *   RESEND_API_KEY (required for live email; missing → notices return sent:false)
 *   RESEND_FROM_EMAIL | RESEND_FROM | EMAIL_FROM
 *   SMS_DISPATCH_WEBHOOK_URL (optional; dry-run log if unset)
 *   SMS_DISPATCH_API_KEY (optional Bearer)
 *   APP_BASE_URL (optional portal links)
 */

require('../config/loadEnv')({ tfrJob: true });

const { Pool } = require('pg');
const {
  createMasterCronPgRepository
} = require('./master-cron-pg-repository');
const {
  createNoopPayoutBatchDispatcher
} = require('./payout-batch-dispatcher');
const {
  createNoticeRecipientLookupPgRepo
} = require('./master-cron-notice-lookup');
const {
  createNotificationHelper
} = require('../lib/createNotificationHelper');
const {
  runFirstOfMonthMasterCronWithNotices,
  runSeventhOfMonthMasterCronWithNotices
} = require('../lib/masterCronWithNoticesRunners');

/** @typedef {'first-of-month'|'seventh-of-month'|'schedule'} RunnerMode */

/**
 * @param {string} flag
 * @returns {string|undefined}
 */
function getArgValue(flag) {
  const prefix = `${flag}=`;
  const direct = process.argv.find((arg) => arg.startsWith(prefix));
  if (direct) {
    return direct.slice(prefix.length).trim();
  }
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1].trim();
  }
  return undefined;
}

/** @returns {RunnerMode} */
function parseMode() {
  const raw = (
    getArgValue('--mode') ||
    process.env.MASTER_CRON_MODE ||
    'first-of-month'
  ).toLowerCase();
  if (
    raw === 'first-of-month' ||
    raw === 'seventh-of-month' ||
    raw === 'schedule'
  ) {
    return raw;
  }
  throw new Error(
    `Invalid --mode "${raw}". Expected one of: first-of-month, seventh-of-month, schedule.`
  );
}

/**
 * @param {string} name
 * @returns {string}
 */
function requireEnv(name) {
  const val = process.env[name] && String(process.env[name]).trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function createSmsSender() {
  const webhookUrl =
    process.env.SMS_DISPATCH_WEBHOOK_URL &&
    process.env.SMS_DISPATCH_WEBHOOK_URL.trim();
  const apiKey =
    process.env.SMS_DISPATCH_API_KEY &&
    process.env.SMS_DISPATCH_API_KEY.trim();

  /**
   * Matches createNotificationHelper sendSms shape.
   * @param {{ toPhone: string, body: string, idempotencyKey: string }} params
   */
  return async function sendSms(params) {
    const toE164 = params.toPhone;
    const message = params.body;

    if (!webhookUrl) {
      console.warn(
        `[SMS DRY-RUN] No SMS_DISPATCH_WEBHOOK_URL configured; skipped SMS to ${toE164}: ${message}`
      );
      return { sent: false, error: 'SMS_DISPATCH_WEBHOOK_URL not configured' };
    }

    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': params.idempotencyKey || `sms-${Date.now()}`
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: toE164,
        body: message,
        idempotencyKey: params.idempotencyKey
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      return {
        sent: false,
        error: `SMS dispatch failed (${response.status}): ${errText}`
      };
    }

    const data = await response.json().catch(() => ({}));
    return {
      sent: true,
      messageId: data.id || data.messageId || data.sid
    };
  };
}

/**
 * @param {Exclude<RunnerMode, 'schedule'>} mode
 * @param {object} repo
 * @param {object} notifications
 * @param {object} lookup
 * @param {Date} [nowUtc]
 */
async function executeOnce(
  mode,
  repo,
  notifications,
  lookup,
  nowUtc = new Date()
) {
  if (mode === 'first-of-month') {
    const summary = await runFirstOfMonthMasterCronWithNotices(
      repo,
      notifications,
      lookup,
      nowUtc
    );
    console.log(
      '[MasterCron] 1st-of-month run complete:',
      JSON.stringify(summary)
    );
    return summary;
  }

  const summary = await runSeventhOfMonthMasterCronWithNotices(
    repo,
    notifications,
    lookup,
    nowUtc
  );
  console.log(
    '[MasterCron] 7th-of-month run complete:',
    JSON.stringify(summary)
  );
  return summary;
}

/**
 * @param {object} repo
 * @param {object} notifications
 * @param {object} lookup
 */
async function runScheduleLoop(repo, notifications, lookup) {
  const ranKeys = new Set();
  console.log(
    '[MasterCron] Schedule watcher started (checking every 60s in UTC).'
  );

  while (true) {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const day = now.getUTCDate();
    const hour = now.getUTCHours();
    const minute = now.getUTCMinutes();
    const stamp = `${year}-${month}`;

    if (day === 1 && hour === 0 && minute === 5) {
      const key = `1st:${stamp}`;
      if (!ranKeys.has(key)) {
        ranKeys.add(key);
        await executeOnce(
          'first-of-month',
          repo,
          notifications,
          lookup,
          now
        );
      }
    }

    if (day === 7 && hour === 23 && minute === 59) {
      const key = `7th:${stamp}`;
      if (!ranKeys.has(key)) {
        ranKeys.add(key);
        await executeOnce(
          'seventh-of-month',
          repo,
          notifications,
          lookup,
          now
        );
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

async function main() {
  const mode = parseMode();
  const databaseUrl = requireEnv('DATABASE_URL');
  // Resend key is optional at boot (helper returns sent:false); warn loudly if missing
  if (!process.env.RESEND_API_KEY || !String(process.env.RESEND_API_KEY).trim()) {
    console.warn(
      '[MasterCron] RESEND_API_KEY is not set — email notices will be skipped.'
    );
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl:
      process.env.PGSSLMODE === 'disable'
        ? false
        : { rejectUnauthorized: false }
  });

  const dispatcher = createNoopPayoutBatchDispatcher();
  const repo = createMasterCronPgRepository(pool, dispatcher);
  const lookup = createNoticeRecipientLookupPgRepo(pool);
  const sendSms = createSmsSender();

  const notifications = createNotificationHelper({
    resendApiKey: process.env.RESEND_API_KEY,
    fromEmail:
      process.env.RESEND_FROM_EMAIL ||
      process.env.RESEND_FROM ||
      process.env.EMAIL_FROM ||
      'FACTS Money <notices@factsmoney.com>',
    replyToEmail: process.env.RESEND_REPLY_TO || undefined,
    portalBaseUrl:
      process.env.APP_BASE_URL ||
      process.env.APP_URL ||
      'https://factsmoney.com',
    sendSms
  });

  const shutdown = async (signal) => {
    console.log(`[MasterCron] Received ${signal}, closing PostgreSQL pool...`);
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    if (mode === 'schedule') {
      await runScheduleLoop(repo, notifications, lookup);
    } else {
      await executeOnce(mode, repo, notifications, lookup);
      await pool.end();
    }
  } catch (err) {
    console.error('[MasterCron] Fatal error:', err);
    await pool.end().catch(() => {});
    process.exit(1);
  }
}

module.exports = {
  getArgValue,
  parseMode,
  createSmsSender,
  executeOnce,
  runScheduleLoop,
  main
};

if (require.main === module) {
  void main();
}
