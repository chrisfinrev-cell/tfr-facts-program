'use strict';

const {
  canAutoRunReview,
  normalizeReviewUser,
  buildMonthlyPulsePayload,
  buildQuarterlyCalibrationPayload,
  buildAnnualAuditPayload,
  toPrivacyPayload,
} = require('./reviewEngine');

function isLocalhostOnlyMode() {
  return process.env.NODE_ENV !== 'production' && process.env.ENABLE_LOCALHOST_REVIEW_CRON !== 'true';
}

async function runScheduledReviewsForUser(db, user, cadence, periodKey, builderFn) {
  const normalized = normalizeReviewUser(user);
  if (!canAutoRunReview(normalized)) {
    await db.query(
      `INSERT INTO user_reviews (user_id, cadence, period_key, status, payload_json, privacy_payload_json)
       VALUES ($1, $2, $3, 'skipped_free_tier', '{}'::jsonb, '{}'::jsonb)
       ON CONFLICT (user_id, cadence, period_key) DO NOTHING`,
      [normalized.id, cadence, periodKey]
    );
    return { skipped: true, reason: 'free_tier' };
  }
  const built = await builderFn(normalized);
  await db.query(
    `INSERT INTO user_reviews (user_id, cadence, period_key, status, payload_json, privacy_payload_json, generated_at)
     VALUES ($1, $2, $3, 'generated', $4::jsonb, $5::jsonb, NOW())
     ON CONFLICT (user_id, cadence, period_key) DO UPDATE SET
       payload_json = EXCLUDED.payload_json,
       privacy_payload_json = EXCLUDED.privacy_payload_json,
       status = 'generated',
       generated_at = NOW()`,
    [normalized.id, cadence, periodKey, JSON.stringify(built.full), JSON.stringify(built.privacy)]
  );
  return { skipped: false, cadence, periodKey };
}

function defaultBuilders() {
  return {
    monthly: async (user) => {
      const full = buildMonthlyPulsePayload({
        user,
        ledger: { period_key: undefined, closed_by_7th_utc: false, streak_months: 0 },
        bucketActuals: {},
      });
      return { full, privacy: toPrivacyPayload(full) };
    },
    quarterly: async (user) => {
      const now = new Date();
      const monthUtc = now.getUTCMonth() + 1;
      const yearUtc = now.getUTCFullYear();
      const q = monthUtc === 1 ? 4 : Math.floor((monthUtc - 1) / 3) || 4;
      const qYear = monthUtc <= 3 ? yearUtc - (monthUtc === 1 ? 1 : 0) : yearUtc;
      const full = buildQuarterlyCalibrationPayload({
        user,
        quarterKey: `${qYear}-Q${q}`,
        reserveRunwayMonths: 0,
        leaks: [],
        debtCountdownMonths: 0,
      });
      return { full, privacy: toPrivacyPayload(full) };
    },
    annual: async (user) => {
      const now = new Date();
      const year = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
      const full = buildAnnualAuditPayload({ user, year });
      return { full, privacy: toPrivacyPayload(full) };
    },
  };
}

async function tickReviewScheduler(db, now = new Date(), builders = {}) {
  if (isLocalhostOnlyMode()) return { status: 'paused_localhost_mode' };
  const dayUtc = now.getUTCDate();
  const monthUtc = now.getUTCMonth() + 1;
  const yearUtc = now.getUTCFullYear();
  const usersRes = await db.query('SELECT * FROM users');
  const results = [];

  for (const user of usersRes.rows) {
    if (dayUtc === 8 && builders.monthly) {
      const prev = new Date(Date.UTC(yearUtc, monthUtc - 2, 1));
      const key = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
      results.push(await runScheduledReviewsForUser(db, user, 'monthly', key, builders.monthly));
    }
    if (dayUtc === 1 && [1, 4, 7, 10].includes(monthUtc) && builders.quarterly) {
      const q = monthUtc === 1 ? 4 : Math.floor((monthUtc - 1) / 3);
      const qYear = monthUtc === 1 ? yearUtc - 1 : yearUtc;
      results.push(await runScheduledReviewsForUser(db, user, 'quarterly', `${qYear}-Q${q}`, builders.quarterly));
    }
    if (((monthUtc === 12 && dayUtc === 26) || (monthUtc === 1 && dayUtc === 1)) && builders.annual) {
      const auditYear = monthUtc === 1 ? yearUtc - 1 : yearUtc;
      results.push(await runScheduledReviewsForUser(db, user, 'annual', String(auditYear), builders.annual));
    }
  }
  return { status: 'completed', count: results.length };
}

let cronStarted = false;

function startReviewScheduler(db) {
  if (cronStarted) return;
  if (process.env.NODE_ENV === 'test') return;
  cronStarted = true;
  const cron = require('node-cron');
  cron.schedule('15 6 * * *', async () => {
    try {
      const result = await tickReviewScheduler(db, new Date(), defaultBuilders());
      if (result.status === 'paused_localhost_mode') {
        console.log('[mod_reviews] Scheduler paused in localhost mode');
        return;
      }
      console.log(`[mod_reviews] Scheduler ${result.status} (${result.count || 0})`);
    } catch (err) {
      console.error('[mod_reviews] Scheduler tick failed:', err.message);
    }
  });
  console.log('[mod_reviews] Review scheduler registered');
}

module.exports = {
  isLocalhostOnlyMode,
  runScheduledReviewsForUser,
  tickReviewScheduler,
  defaultBuilders,
  startReviewScheduler,
};
