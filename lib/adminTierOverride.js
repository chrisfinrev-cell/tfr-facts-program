'use strict';

/**
 * When an admin uses POST /api/mod_subscription/admin/set-tier, feature gates must honor
 * users.pricing_tier instead of owner/creator/sovereign shortcuts (testing override).
 */

const ADMIN_OVERRIDE_LOOKBACK_DAYS = 400;

async function fetchLatestAdminTierOverride(db, userId) {
  if (!db || !userId) return null;
  try {
    const r = await db.query(
      `SELECT metadata, created_at
       FROM user_events
       WHERE user_id = $1
         AND event_type = 'tier_admin_override'
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId]
    );
    return r.rows[0] || null;
  } catch (err) {
    if (err && err.code === '42P01') return null;
    throw err;
  }
}

async function hasAdminPricingOverride(db, userId) {
  const row = await fetchLatestAdminTierOverride(db, userId);
  if (!row) return false;
  const created = new Date(row.created_at);
  if (Number.isNaN(created.getTime())) return true;
  const ageMs = Date.now() - created.getTime();
  return ageMs < ADMIN_OVERRIDE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Effective canonical pricing_tier for gating (skips owner/creator shortcuts when override active).
 */
async function getEffectivePricingTier(db, userRow) {
  if (!userRow) return 'free';
  const uid = userRow.id;
  const stored = String(userRow.pricing_tier || 'free').trim().toLowerCase();
  const { normalizePricingTier } = require('./pricingTierCatalog');
  const canonicalStored = normalizePricingTier(stored === 'none' ? 'free' : stored);

  if (uid && (await hasAdminPricingOverride(db, uid))) {
    return canonicalStored;
  }
  return canonicalStored;
}

async function isTestingOverrideActive(db, userId) {
  return hasAdminPricingOverride(db, userId);
}

module.exports = {
  ADMIN_OVERRIDE_LOOKBACK_DAYS,
  fetchLatestAdminTierOverride,
  hasAdminPricingOverride,
  getEffectivePricingTier,
  isTestingOverrideActive,
};