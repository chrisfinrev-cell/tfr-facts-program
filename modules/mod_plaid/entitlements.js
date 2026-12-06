// modules/mod_plaid/entitlements.js
const TIER_RANK = {
  FREE: 0,
  INDIVIDUAL: 1,
  FAMILY: 1,
  ELITE: 2,
  BUSINESS: 2,
  SOVEREIGN: 3,
};
const TIER_DEFAULTS = {
  FREE: { level: 0, mode: 'NONE', maxItems: 0, dailySyncLimit: 0 },
  INDIVIDUAL: { level: 1, mode: 'MANUAL', maxItems: 2, dailySyncLimit: 2 },
  FAMILY: { level: 1, mode: 'MANUAL', maxItems: 4, dailySyncLimit: 2 },
  ELITE: { level: 2, mode: 'ON_OPEN', maxItems: 5, dailySyncLimit: 4 },
  BUSINESS: { level: 2, mode: 'ON_OPEN', maxItems: 8, dailySyncLimit: 4 },
  SOVEREIGN: { level: 3, mode: 'CUSTOM', maxItems: 15, dailySyncLimit: 24 },
};
function normalizeTier(rawTier) {
  const key = String(rawTier || 'FREE').trim().toUpperCase();
  if (key === 'PRO' || key === 'PERSONAL') return 'INDIVIDUAL';
  if (key === 'ENTERPRISE') return 'BUSINESS';
  return TIER_DEFAULTS[key] ? key : 'FREE';
}
function isWindowActive(untilValue, now = new Date()) {
  if (!untilValue) return false;
  const parsed = new Date(untilValue);
  return !Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime();
}
/**
 * Resolves effective subscription tier and Plaid entitlement flags.
 * Supports 21-day trial, promo windows, family inheritance, paid_until,
 * cohort subscription waivers, and step-up Plaid add-on levels.
 */
function resolvePlaidEntitlement(userRow = {}, familySourceRow = null, now = new Date()) {
  const nowMs = now.getTime();
  const baseTier = normalizeTier(
    userRow.subscription_tier || userRow.tier || userRow.plan_code
  );
  const trialActive =
    Boolean(userRow.trial_active) ||
    (userRow.trial_started_at &&
      nowMs - new Date(userRow.trial_started_at).getTime() <= 21 * 24 * 60 * 60 * 1000 &&
      !userRow.trial_expired) ||
    isWindowActive(userRow.trial_ends_at || userRow.trial_until, now);
  const promoActive =
    isWindowActive(userRow.promo_expires_at || userRow.promo_until, now) ||
    Boolean(userRow.promo_code_active);
  const paidUntilActive = isWindowActive(
    userRow.paid_until || userRow.subscription_paid_until,
    now
  );
  const waiverActive =
    Boolean(userRow.subscription_waived) &&
    Number(userRow.ledger_strikes || 0) < 3;
  // Family tier inheritance when linked to a qualifying family account
  let effectiveTier = baseTier;
  if (familySourceRow) {
    const parentTier = normalizeTier(
      familySourceRow.subscription_tier || familySourceRow.tier
    );
    const parentActive =
      isWindowActive(familySourceRow.paid_until, now) ||
      Boolean(familySourceRow.subscription_waived);
    if (parentTier === 'FAMILY' && parentActive && TIER_RANK[parentTier] > TIER_RANK[effectiveTier]) {
      effectiveTier = 'FAMILY';
    }
  }
  // Trial or promo grants access to at least Individual tier unless user holds a higher tier
  const hasActiveAccess = paidUntilActive || trialActive || promoActive || waiverActive;
  if (hasActiveAccess && effectiveTier === 'FREE') {
    effectiveTier = normalizeTier(userRow.trial_tier || userRow.promo_tier || 'INDIVIDUAL');
  } else if (!hasActiveAccess && effectiveTier !== 'FREE') {
    // Allow graceful downgrade to FREE when subscription/trial/promo lapses and isn't waived
    effectiveTier = 'FREE';
  }
  const defaults = TIER_DEFAULTS[effectiveTier] || TIER_DEFAULTS.FREE;
  const addonLevel = userRow.plaid_addon_active
    ? Number(userRow.plaid_access_level || 1)
    : 0;
  const plaidAccessLevel = Math.max(
    hasActiveAccess ? defaults.level : 0,
    addonLevel
  );
  const plaidMaxItems = Math.max(
    hasActiveAccess ? defaults.maxItems : 0,
    Number(userRow.plaid_max_items || 0)
  );
  const plaidDailySyncLimit = Math.max(
    hasActiveAccess ? defaults.dailySyncLimit : 0,
    Number(userRow.plaid_daily_sync_limit || 0)
  );
  const plaidSyncMode =
    userRow.plaid_sync_mode && userRow.plaid_sync_mode !== 'NONE'
      ? userRow.plaid_sync_mode
      : defaults.mode;
  const isBusiness = effectiveTier === 'BUSINESS';
  const bucketCount = isBusiness ? 5 : 6;
  return {
    subscriptionTier: effectiveTier,
    plaidAccessLevel,
    plaidMaxItems,
    plaidDailySyncLimit,
    plaidSyncMode,
    plaidAddonActive: Boolean(userRow.plaid_addon_active),
    plaidAddonPriceCents: Number(userRow.plaid_addon_price_cents || 0),
    accessSource: {
      trialActive,
      promoActive,
      paidUntilActive,
      waiverActive,
      familyInherited: Boolean(familySourceRow && effectiveTier === 'FAMILY'),
    },
    bucketCount,
    excludesLegacyBucket: isBusiness,
    canConnectPlaid: plaidAccessLevel > 0 && plaidMaxItems > 0,
    upgradeUrl: '/billing/plaid-upgrades',
  };
}
module.exports = {
  TIER_RANK,
  TIER_DEFAULTS,
  normalizeTier,
  resolvePlaidEntitlement,
};
