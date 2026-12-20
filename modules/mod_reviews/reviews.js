'use strict';

/**
 * Review routes. Mounted at /api/mod_reviews and aliased at /api/reviews.
 * Paths keep the pasted reviews.js contract.
 */

const express = require('express');
const { asyncRoute } = require('../../module-error-boundary');
const { requireAuth } = require('../../routes/auth');
const { pool } = require('../../db/pool');
const {
  canAutoRunReview,
  buildAnnualAuditPayload,
  toPrivacyPayload,
  normalizeReviewUser,
} = require('./reviewEngine');

const router = express.Router();

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const isLocalhostRequest = (req) =>
  LOCAL_HOSTS.has(String(req.headers.host || '').split(':')[0].toLowerCase()) &&
  process.env.NODE_ENV !== 'production';

const freeTierGate = () => ({
  locked: true,
  tier: 'free',
  automaticRunsEnabled: false,
  coachMessage:
    'Your Free tier keeps core baseline features active. Paid tiers and eligible active cohorts unlock automated Monthly Pulses on the 7th, Quarterly Calibration Briefs, and the Year-End Architecture Audit.',
});

async function loadReviewUser(req) {
  const userId = req.userId;
  if (!userId) return null;
  const result = await pool.query(
    `SELECT id, email, pricing_tier, business_path_type, cohort, is_beta_tester, subscription_waived
       FROM users WHERE id = $1`,
    [userId]
  );
  if (!result.rows[0]) return null;
  return normalizeReviewUser(result.rows[0]);
}

router.get('/health', asyncRoute(async (req, res) => {
  let tablesReady = false;
  try {
    const r = await pool.query(
      `SELECT to_regclass('public.user_reviews') AS reviews,
              to_regclass('public.user_annual_calibrations') AS calibrations`
    );
    tablesReady = Boolean(r.rows[0] && r.rows[0].reviews && r.rows[0].calibrations);
  } catch (_) { /* ignore */ }
  res.json({
    status: tablesReady ? 'ok' : 'degraded',
    module: 'mod_reviews',
    tables_ready: tablesReady,
  });
}));

router.get('/latest', requireAuth, asyncRoute(async (req, res) => {
  const user = await loadReviewUser(req);
  if (!canAutoRunReview(user)) return res.status(200).json(freeTierGate());
  const privacy = String(req.query.privacy || 'false') === 'true';
  const rows = await pool.query(
    `SELECT DISTINCT ON (cadence) id, cadence, period_key, status, payload_json, privacy_payload_json, generated_at
     FROM user_reviews WHERE user_id = $1 AND status = 'generated' ORDER BY cadence, generated_at DESC`,
    [user.id]
  );
  const calRes = await pool.query(
    `SELECT target_year, confirmed_nec_baseline, applied_res_pct, applied_vel_pct
     FROM user_annual_calibrations WHERE user_id = $1 ORDER BY target_year DESC LIMIT 1`,
    [user.id]
  );
  const reviews = {};
  for (const row of rows.rows) {
    reviews[row.cadence] = {
      id: row.id,
      periodKey: row.period_key,
      generatedAt: row.generated_at,
      data: privacy ? row.privacy_payload_json : row.payload_json,
    };
  }
  const savedCalibration = calRes.rows[0]
    ? {
        targetYear: calRes.rows[0].target_year,
        confirmedNecBaseline: Number(calRes.rows[0].confirmed_nec_baseline),
        appliedResPct: Number(calRes.rows[0].applied_res_pct),
        appliedVelPct: Number(calRes.rows[0].applied_vel_pct),
      }
    : null;
  return res.json({ locked: false, privacy, reviews, savedCalibration });
}));

router.post('/annual/:year/calibrate', requireAuth, asyncRoute(async (req, res) => {
  const user = await loadReviewUser(req);
  if (!canAutoRunReview(user)) return res.status(403).json(freeTierGate());
  const targetYear = Number(req.params.year);
  const { confirmedNecBaseline, appliedResPct, appliedVelPct } = req.body || {};
  if (!Number.isInteger(targetYear) || targetYear < 2000) {
    return res.status(400).json({ error: 'A valid target year is required' });
  }
  if (![confirmedNecBaseline, appliedResPct, appliedVelPct].every((n) => Number.isFinite(Number(n)))) {
    return res.status(400).json({ error: 'confirmedNecBaseline, appliedResPct, and appliedVelPct are required' });
  }
  await pool.query(
    `INSERT INTO user_annual_calibrations (user_id, target_year, confirmed_nec_baseline, applied_res_pct, applied_vel_pct, confirmed_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (user_id, target_year) DO UPDATE SET
       confirmed_nec_baseline = EXCLUDED.confirmed_nec_baseline,
       applied_res_pct = EXCLUDED.applied_res_pct,
       applied_vel_pct = EXCLUDED.applied_vel_pct,
       confirmed_at = NOW()`,
    [user.id, targetYear, confirmedNecBaseline, appliedResPct, appliedVelPct]
  );
  return res.json({
    ok: true,
    targetYear,
    savedCalibration: {
      targetYear,
      confirmedNecBaseline: Number(confirmedNecBaseline),
      appliedResPct: Number(appliedResPct),
      appliedVelPct: Number(appliedVelPct),
    },
    message: `Continuous progression confirmed for ${targetYear} by the FACTS Allocation Coach.`,
  });
}));

router.post('/dev/preview', asyncRoute(async (req, res) => {
  if (!isLocalhostRequest(req)) return res.status(403).json({ error: 'Localhost only' });
  const body = req.body || {};
  const payload = buildAnnualAuditPayload({
    user: {
      id: 'local-test-user',
      email: body.email || 'member@example.com',
      account_type: body.account_type || 'personal',
      tier: 'pro',
      real_rate_of_pay: body.real_rate_of_pay || 35,
    },
    year: 2026,
    totalCapitalRouted: 78000,
    bucketBreakdown: { NEC: 50, VEL: 12, RES: 8, GRO: 10, LIF: 10, LEG: 10 },
    precisionScore: 94,
    perfectMonthsCount: 9,
    runwayJan1: 2.0,
    runwayDec31: 6.4,
    debtExtinguished: 9400,
    interestSaved: 2150,
    monthsShaved: 14,
    leaksPluggedDollars: 1850,
    streakMonths: 11,
  });
  return res.json({ full: payload, privacy: toPrivacyPayload(payload) });
}));

router.get('/:cadence/:periodKey', requireAuth, asyncRoute(async (req, res) => {
  const user = await loadReviewUser(req);
  if (!canAutoRunReview(user)) return res.status(200).json(freeTierGate());
  const privacy = String(req.query.privacy || 'false') === 'true';
  const result = await pool.query(
    `SELECT id, cadence, period_key, payload_json, privacy_payload_json, generated_at
     FROM user_reviews WHERE user_id = $1 AND cadence = $2 AND period_key = $3`,
    [user.id, req.params.cadence, req.params.periodKey]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'Review not found' });
  const row = result.rows[0];
  return res.json({
    id: row.id,
    cadence: row.cadence,
    periodKey: row.period_key,
    privacy,
    data: privacy ? row.privacy_payload_json : row.payload_json,
  });
}));

module.exports = router;
