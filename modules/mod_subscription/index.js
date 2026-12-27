/**
 * mod_subscription — Subscription Tier Management
 *
 * Owns: tier upgrades/downgrades, admin tier overrides, tier confirmation flow,
 *       tier history events, family plan split logic.
 *
 * Does NOT own: Stripe payment link creation (that lives in legacy server.js),
 *               session management, gamification XP awards, or Plaid sync.
 *
 * Routes (auto-mounted at /api/mod_subscription):
 *   GET  /health                  — module health check
 *   GET  /current                 — current tier info for logged-in user
 *   POST /change-tier             — in-place tier upgrade/downgrade
 *   POST /admin/set-tier          — admin-only override (testing accounts only)
 *   GET  /admin/tier-catalog      — canonical tier list for admin / app switchers
 *   GET  /tier-preview            — preview what features change before confirming
 *   GET  /history                 — tier change history for user
 */

'use strict';

const express = require('express');
const { Pool } = require('pg');
const { asyncRoute } = require('../../module-error-boundary');
const { userCanOpenAdmin } = require('../../config/adminAccess');
const {
  PRICING_TIER_HIERARCHY: TIER_HIERARCHY,
  TIER_DISPLAY_NAMES,
  TIER_MONTHLY_CENTS,
  TIER_FEATURES,
  FEATURES_LOST_ON_DOWNGRADE,
  normalizePricingTier,
  getTierRank,
  isUpgrade,
  isDowngrade,
  buildTierCatalogPayload,
} = require('../../lib/pricingTierCatalog');
const { hasAdminPricingOverride } = require('../../lib/adminTierOverride');
const { syncWorkspacesForPricingTier } = require('../../lib/syncWorkspacesForPricingTier');

// ─── Stripe payment links (read from env, matching legacy) ───────────────────
function getStripeLink(tier, billing = 'monthly') {
  const links = {
    individual_pro: {
      monthly: process.env.STRIPE_INDIVIDUAL_MONTHLY_LINK,
      annual:  process.env.STRIPE_INDIVIDUAL_ANNUAL_LINK,
    },
    tfr_pro: {
      monthly: process.env.STRIPE_TFR_PRO_MONTHLY_LINK,
      annual:  process.env.STRIPE_TFR_PRO_ANNUAL_LINK,
    },
    business_core: {
      monthly: process.env.STRIPE_BUSINESS_CORE_MONTHLY_LINK,
    },
    business_bundle: {
      monthly: process.env.STRIPE_BUSINESS_BUNDLE_MONTHLY_LINK,
      annual:  process.env.STRIPE_BUSINESS_BUNDLE_ANNUAL_LINK,
    },
    tfr_elite: {
      monthly: process.env.STRIPE_TFR_ELITE_MONTHLY_LINK,
      annual:  process.env.STRIPE_TFR_ELITE_ANNUAL_LINK,
    },
    sovereign_executive: {
      one_time: process.env.STRIPE_SOVEREIGN_LINK,
    },
  };
  const tierLinks = links[tier];
  if (!tierLinks) return null;
  return tierLinks[billing] || tierLinks.monthly || tierLinks.one_time || null;
}

async function getUserStripeLink(userId, tier, billing = 'monthly') {
  const link = getStripeLink(tier, billing);
  if (!link) return link;
  const payments = require('../../lib/affiliateProductionPayments');
  const prices = payments.PLANS[tier];
  if (!prices || !(process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET || process.env.SESSION_SECRET)) {
    return link;
  }
  try {
    if (await require('../../lib/affiliateCommissionSource').tableExists(getPool(), 'subscriptions')) return link;
    let actualBilling = tier === 'sovereign_executive' ? 'one_time' : 'monthly';
    if (billing === 'annual' && prices.annual
        && link === process.env[`${prices.env}_ANNUAL_LINK`]) {
      actualBilling = 'annual';
    }
    const url = new URL(link);
    url.searchParams.set('client_reference_id', payments.encodeReference({
      userId, plan: tier, billing: actualBilling, affiliateId: null
    }));
    return url.toString();
  } catch (err) {
    console.warn('[mod_subscription] Could not attach checkout reference:', err.message);
    return link;
  }
}

// ─── DB Pool (lazy-init, shared across requests) ──────────────────────────────
let _pool = null;
function getPool() {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
    });
  }
  return _pool;
}

// ─── Auth helpers ─────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (!req.session?.userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  req.userId = req.session.userId;
  next();
}

async function requireAdminTest(req, res, next) {
  if (!req.session?.userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  req.userId = req.session.userId;
  try {
    const pool = getPool();
    const allowed = await userCanOpenAdmin(pool, req.session.userId);
    if (!allowed) {
      return res.status(403).json({ error: 'Admin testing access required' });
    }
    const r = await pool.query('SELECT email FROM users WHERE id = $1', [req.session.userId]);
    req.userEmail = (r.rows[0]?.email || '').toLowerCase();
    next();
  } catch (e) {
    res.status(500).json({ error: 'Auth check failed' });
  }
}

const normalizeTier = normalizePricingTier;

// ─── Get current tier for user ────────────────────────────────────────────────
async function getUserCurrentTier(userId) {
  const pool = getPool();
  const r = await pool.query(
    `SELECT pricing_tier, plan, paid_until, email, is_creator, subscription_tier
     FROM users WHERE id = $1`,
    [userId]
  );
  if (!r.rows.length) return { tier: 'free', plan: 'free', paid_until: null };

  const u = r.rows[0];
  const overrideActive = await hasAdminPricingOverride(pool, userId);
  if (!overrideActive) {
    const ownerEmails = (process.env.OWNER_EMAILS || 'ecci2760@gmail.com,ecci2760f@gmail.com,dianes3cps@gmail.com')
      .split(',').map(e => e.trim().toLowerCase());
    if (u.is_creator || ownerEmails.includes((u.email || '').toLowerCase())) {
      return { tier: 'sovereign_executive', plan: u.plan, paid_until: u.paid_until, email: u.email };
    }
  }

  const tier = normalizeTier(u.pricing_tier || 'free');
  return { tier, plan: u.plan, paid_until: u.paid_until, email: u.email, subscription_tier: u.subscription_tier };
}

// ─── Record tier change event ─────────────────────────────────────────────────
async function recordTierChangeEvent(userId, fromTier, toTier, reason, isAdminOverride = false) {
  const pool = getPool();
  await pool.query(
    `INSERT INTO user_events (user_id, event_type, metadata, created_at)
     VALUES ($1, 'tier_change', $2, NOW())`,
    [userId, JSON.stringify({
      from_tier: fromTier,
      to_tier: toTier,
      reason,
      is_admin_override: isAdminOverride,
      direction: isUpgrade(fromTier, toTier) ? 'upgrade' : isDowngrade(fromTier, toTier) ? 'downgrade' : 'same',
    })]
  );
}

// ─── Router ───────────────────────────────────────────────────────────────────
const router = express.Router();

// GET /api/mod_subscription/health
router.get('/health', asyncRoute(async (req, res) => {
  res.json({ status: 'ok', module: 'mod_subscription', version: '1.0.0' });
}));

/**
 * GET /api/mod_subscription/admin/tier-catalog
 * Public read — same list admins use for switching (no secrets).
 */
router.get('/admin/tier-catalog', asyncRoute(async (req, res) => {
  let includeHolding = false;
  if (process.env.BUSINESS_HOLDING_ENABLED === 'true') {
    const settings = await require('../mod_official_launch/store').getSettings(getPool(), false);
    includeHolding = settings.enabled === true;
  }
  res.json({ success: true, ...buildTierCatalogPayload({ includeHolding }) });
}));

/**
 * GET /api/mod_subscription/current
 * Returns current tier info, feature list, upgrade options.
 */
router.get('/current', requireAuth, asyncRoute(async (req, res) => {
  const { tier, plan, paid_until } = await getUserCurrentTier(req.userId);

  const isActive = plan === 'paid' && paid_until && new Date(paid_until) > new Date();
  const effectiveTier = (isActive || tier === 'free' || tier === 'sovereign_executive') ? tier : 'free';

  const upgrades = await Promise.all(TIER_HIERARCHY
    .filter(t => getTierRank(t) > getTierRank(effectiveTier) && t !== effectiveTier)
    .map(async t => ({
      tier: t,
      display_name: TIER_DISPLAY_NAMES[t],
      monthly_cents: TIER_MONTHLY_CENTS[t],
      monthly_usd: (TIER_MONTHLY_CENTS[t] / 100).toFixed(2),
      features: TIER_FEATURES[t],
      stripe_link: await getUserStripeLink(req.userId, t, 'monthly'),
    })));

  res.json({
    current_tier: effectiveTier,
    display_name: TIER_DISPLAY_NAMES[effectiveTier] || effectiveTier,
    plan,
    paid_until,
    is_active: isActive || tier === 'free' || tier === 'sovereign_executive',
    features: TIER_FEATURES[effectiveTier] || [],
    upgrade_options: upgrades,
    monthly_cents: TIER_MONTHLY_CENTS[effectiveTier] || 0,
  });
}));

/**
 * GET /api/mod_subscription/tier-preview?to_tier=tfr_elite&billing=monthly
 * Returns preview of what changes when moving from current to target tier.
 * Used to populate the confirmation screen before Stripe redirect.
 */
router.get('/tier-preview', requireAuth, asyncRoute(async (req, res) => {
  const { to_tier, billing = 'monthly' } = req.query;

  if (!to_tier || !TIER_HIERARCHY.includes(to_tier)) {
    return res.status(400).json({ error: 'Valid to_tier required', valid_tiers: TIER_HIERARCHY });
  }

  const { tier: currentTier, paid_until } = await getUserCurrentTier(req.userId);

  const direction = isUpgrade(currentTier, to_tier) ? 'upgrade'
    : isDowngrade(currentTier, to_tier) ? 'downgrade' : 'same';

  const stripeLink = await getUserStripeLink(req.userId, to_tier, billing);
  const billingLabel = to_tier === 'sovereign_executive' ? 'one-time' : billing;

  res.json({
    from_tier: currentTier,
    from_display: TIER_DISPLAY_NAMES[currentTier] || currentTier,
    to_tier,
    to_display: TIER_DISPLAY_NAMES[to_tier] || to_tier,
    direction,
    billing: billingLabel,
    current_monthly_cents: TIER_MONTHLY_CENTS[currentTier] || 0,
    new_monthly_cents: TIER_MONTHLY_CENTS[to_tier] || 0,
    price_diff_cents: (TIER_MONTHLY_CENTS[to_tier] || 0) - (TIER_MONTHLY_CENTS[currentTier] || 0),
    new_features: TIER_FEATURES[to_tier] || [],
    current_paid_until: paid_until,
    stripe_link: stripeLink,
    // Downgrade-specific: what you lose
    features_lost: direction === 'downgrade' ? (TIER_FEATURES[currentTier] || []).filter(
      f => !(TIER_FEATURES[to_tier] || []).includes(f)
    ) : [],
    data_preserved: true, // We always preserve data on downgrade
    features_locked: direction === 'downgrade', // Features locked but data preserved
  });
}));

/**
 * POST /api/mod_subscription/change-tier
 * Body: { to_tier, billing, reason }
 *
 * For upgrades: returns stripe_link for redirect.
 * For downgrades: directly updates pricing_tier (data preserved, features locked).
 * Android fix: always returns stripe_link for new-payment upgrades instead of
 * redirecting to signup — client must open stripe_link in same tab.
 */
router.post('/change-tier', requireAuth, asyncRoute(async (req, res) => {
  const { to_tier, billing = 'monthly', reason = 'user_request' } = req.body;

  if (!to_tier || !TIER_HIERARCHY.includes(to_tier)) {
    return res.status(400).json({ error: 'Valid to_tier required' });
  }

  const pool = getPool();
  const { tier: currentTier, plan, paid_until, email } = await getUserCurrentTier(req.userId);

  if (currentTier === to_tier) {
    return res.status(400).json({ error: 'Already on this tier' });
  }

  const direction = isUpgrade(currentTier, to_tier) ? 'upgrade' : 'downgrade';

  if (direction === 'upgrade') {
    // For upgrades: return Stripe link (client redirects, no in-place change yet)
    const stripeLink = await getUserStripeLink(req.userId, to_tier, billing);
    if (!stripeLink) {
      return res.status(503).json({
        error: `Payment link for ${to_tier} not configured`,
        contact: 'admin@factsmoney.com',
      });
    }

    // Track the intent
    await recordTierChangeEvent(req.userId, currentTier, to_tier, `upgrade_intent:${reason}`);

    // Store upgrade intent in user_events for webhook reconciliation
    await pool.query(
      `INSERT INTO user_events (user_id, event_type, metadata, created_at)
       VALUES ($1, 'tier_upgrade_intent', $2, NOW())`,
      [req.userId, JSON.stringify({ from_tier: currentTier, to_tier, billing, email })]
    );

    return res.json({
      action: 'redirect_to_stripe',
      stripe_link: stripeLink,
      from_tier: currentTier,
      to_tier,
      billing,
      message: `Redirecting to payment for ${TIER_DISPLAY_NAMES[to_tier]} tier`,
    });
  }

  // Downgrade: update immediately, preserve all data, lock features
  await pool.query(
    `UPDATE users
     SET pricing_tier = $1,
         plan = CASE WHEN $1 = 'free' THEN 'free' ELSE plan END,
         updated_at = NOW()
     WHERE id = $2`,
    [to_tier, req.userId]
  );

  await recordTierChangeEvent(req.userId, currentTier, to_tier, reason);

  return res.json({
    action: 'downgraded',
    from_tier: currentTier,
    to_tier,
    display_name: TIER_DISPLAY_NAMES[to_tier],
    message: `Tier changed to ${TIER_DISPLAY_NAMES[to_tier]}. Your data is preserved. Some features are now locked.`,
    data_preserved: true,
    features_locked: true,
  });
}));

/**
 * POST /api/mod_subscription/admin/set-tier
 * Admin-only (allowlisted / is_admin). Sets tier for a user, bypasses payment.
 * Body: { tier, target_email? } — target_email defaults to the admin's own email.
 */
router.post('/admin/set-tier', requireAdminTest, asyncRoute(async (req, res) => {
  const site = String(req.get('sec-fetch-site') || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    return res.status(403).json({ error: 'Cross-site tier changes are not allowed.' });
  }

  const { tier } = req.body || {};
  const target_email = String(
    (req.body && req.body.target_email) || req.userEmail || ''
  ).trim();

  if (!target_email || !tier) {
    return res.status(400).json({ error: 'tier required (target_email defaults to your account)' });
  }

  const normalizedTier = normalizeTier(tier);
  if (!TIER_HIERARCHY.includes(normalizedTier)) {
    return res.status(400).json({ error: 'Invalid tier', valid: TIER_HIERARCHY });
  }

  const pool = getPool();

  // Find target user
  const userResult = await pool.query(
    'SELECT id, email, pricing_tier FROM users WHERE LOWER(email) = LOWER($1)',
    [target_email]
  );

  if (!userResult.rows.length) {
    return res.status(404).json({ error: `User ${target_email} not found` });
  }

  const targetUser = userResult.rows[0];
  const previousTier = normalizeTier(targetUser.pricing_tier || 'free');

  if (previousTier === normalizedTier) {
    return res.json({
      success: true,
      unchanged: true,
      target_email: targetUser.email,
      previous_tier: previousTier,
      new_tier: normalizedTier,
      display_name: TIER_DISPLAY_NAMES[normalizedTier],
      message: `Already on ${TIER_DISPLAY_NAMES[normalizedTier]} — no change applied.`,
    });
  }

  const paidUntil = normalizedTier === 'free' ? null : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

  await pool.query(
    `UPDATE users
     SET pricing_tier = $1,
         plan = CASE WHEN $1 = 'free' THEN 'free' ELSE 'paid' END,
         paid_until = $2,
         updated_at = NOW()
     WHERE id = $3`,
    [normalizedTier, paidUntil, targetUser.id]
  );

  let workspaceSync = null;
  try {
    const nameRow = await pool.query('SELECT name FROM users WHERE id = $1', [targetUser.id]);
    workspaceSync = await syncWorkspacesForPricingTier(
      targetUser.id,
      normalizedTier,
      pool,
      nameRow.rows[0] && nameRow.rows[0].name
    );
  } catch (wsErr) {
    console.warn('[mod_subscription] workspace sync warning:', wsErr.message);
    workspaceSync = { synced: false, error: wsErr.message };
  }

  await pool.query(
    `INSERT INTO user_events (user_id, event_type, metadata, created_at)
     VALUES ($1, 'tier_admin_override', $2, NOW())`,
    [targetUser.id, JSON.stringify({
      from_tier: previousTier,
      to_tier: normalizedTier,
      set_by: req.userEmail,
      testing: true,
      display_label: `TESTING: ${TIER_DISPLAY_NAMES[normalizedTier]}`,
      workspace_sync: workspaceSync,
    })]
  );

  res.json({
    success: true,
    unchanged: false,
    target_email: targetUser.email,
    previous_tier: previousTier,
    new_tier: normalizedTier,
    display_name: `TESTING: ${TIER_DISPLAY_NAMES[normalizedTier]}`,
    paid_until: paidUntil,
    set_by: req.userEmail,
    workspace_sync: workspaceSync,
    message: `Tier set to TESTING: ${TIER_DISPLAY_NAMES[normalizedTier]} for ${targetUser.email}`,
  });
}));

/**
 * GET /api/mod_subscription/history
 * Returns tier change history for the current user.
 */
router.get('/history', requireAuth, asyncRoute(async (req, res) => {
  const pool = getPool();
  const r = await pool.query(
    `SELECT event_type, metadata, created_at
     FROM user_events
     WHERE user_id = $1
       AND event_type IN ('tier_change', 'tier_upgrade_intent', 'tier_admin_override')
     ORDER BY created_at DESC
     LIMIT 20`,
    [req.userId]
  );

  res.json({
    history: r.rows.map(row => ({
      event: row.event_type,
      ...row.metadata,
      occurred_at: row.created_at,
    }))
  });
}));

/**
 * GET /api/mod_subscription/admin/users
 * Admin-only. Lists all users with tier info for testing dashboard.
 */
router.get('/admin/users', requireAdminTest, asyncRoute(async (req, res) => {
  const pool = getPool();
  const r = await pool.query(
    `SELECT id, email, pricing_tier, plan, paid_until, created_at
     FROM users
     ORDER BY created_at DESC
     LIMIT 100`
  );

  res.json({
    users: r.rows.map(u => ({
      id: u.id,
      email: u.email,
      tier: normalizeTier(u.pricing_tier || 'free'),
      display_name: TIER_DISPLAY_NAMES[normalizeTier(u.pricing_tier || 'free')],
      plan: u.plan,
      paid_until: u.paid_until,
      created_at: u.created_at,
    }))
  });
}));

// ─── Module export ────────────────────────────────────────────────────────────
module.exports = {
  metadata: {
    name: 'Subscription Tier Management',
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true,
  },
  routes: router,
  healthCheck: async () => ({
    module: 'mod_subscription',
    status: 'ok',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  }),
  // Expose tier utilities for use by other modules (e.g., mod_ai_coach)
  TIER_HIERARCHY,
  TIER_DISPLAY_NAMES,
  getTierRank,
};
