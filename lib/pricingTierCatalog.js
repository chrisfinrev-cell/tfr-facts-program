'use strict';

/**
 * Single source of truth for FACTS pricing tiers (users.pricing_tier) and admin switcher UI.
 *
 * Contract:
 * - Add a new sellable tier by appending its canonical `pricing_tier` string to PRICING_TIER_HIERARCHY
 *   and filling PRICING_TIER_META[canonical] (label, color, optional workspaceBehavior).
 * - GET /api/mod_subscription/admin/tier-catalog exposes PRICING_TIER_HIERARCHY + admin_switch_tiers.
 * - Admin UI (admin.html, app.html) loads that endpoint — no second hard-coded tier list.
 * - workspaces.tier_code remains FREE | INDIVIDUAL | ELITE | BUSINESS; admin set-tier maps via
 *   syncWorkspacesForPricingTier (see lib/syncWorkspacesForPricingTier.js).
 */

/** Canonical values stored in users.pricing_tier (ascending rank). */
const PRICING_TIER_HIERARCHY = Object.freeze([
  'free',
  'individual_pro',
  'tfr_pro',
  'business_core',
  'business_bundle',
  'tfr_elite',
  'sovereign_executive',
]);

/** @type {Record<string, { label: string, color: string, uiKey: string }>} */
const PRICING_TIER_META = Object.freeze({
  free: { label: 'Free', color: '#6b7280', uiKey: 'free' },
  individual_pro: { label: 'Individual', color: '#10b981', uiKey: 'individual' },
  tfr_pro: { label: 'Family', color: '#3b82f6', uiKey: 'family' },
  business_core: { label: 'Business Core', color: '#d97706', uiKey: 'business_core' },
  business_bundle: { label: 'Business', color: '#f59e0b', uiKey: 'business' },
  tfr_elite: { label: 'Elite', color: '#a855f7', uiKey: 'elite' },
  sovereign_executive: { label: 'Sovereign', color: '#c9a227', uiKey: 'sovereign' },
});

const TIER_DISPLAY_NAMES = Object.freeze(
  Object.fromEntries(
    PRICING_TIER_HIERARCHY.map((t) => [t, (PRICING_TIER_META[t] && PRICING_TIER_META[t].label) || t])
  )
);

const TIER_MONTHLY_CENTS = Object.freeze({
  free: 0,
  individual_pro: 1499,
  tfr_pro: 2500,
  business_core: 9700,
  business_bundle: 29700,
  tfr_elite: 19700,
  sovereign_executive: 1999700,
});

const TIER_FEATURES = Object.freeze({
  free: [
    'FACTS 6-bucket allocation tracking',
    'Basic income & spending ledger',
    'Phase Zero financial assessment',
  ],
  individual_pro: [
    'Everything in Free',
    'Allocation coach (20 messages/mo)',
    'Transaction import & categorization',
    'Financial health scorecard',
    'Document vault',
  ],
  tfr_pro: [
    'Everything in Individual',
    'Family sharing (up to 6 members)',
    'Allocation coach (50 messages/mo)',
    'Shared goals & budgets',
    'Family dashboard',
  ],
  business_core: [
    'Everything in Family',
    'Business FACTS allocations',
    'Business path onboarding',
    'Heartbeat compliance tracking',
  ],
  business_bundle: [
    'Everything in Business Core',
    'Allocation coach (100 messages/mo)',
    'Bundle engine & add-ons',
    'Priority support',
  ],
  tfr_elite: [
    'Everything in Business',
    'HELOC engine & lending desk',
    'Sovereign financial freedom planning',
    'Allocation coach (200 messages/mo)',
    'Brokerage tracker',
    'Elite analytics suite',
  ],
  sovereign_executive: [
    'Everything in Elite',
    'Unlimited allocation coach',
    'Succession planning tools',
    'Sovereign oath & legacy vault',
    'Direct advisory access',
  ],
});

const FEATURES_LOST_ON_DOWNGRADE = Object.freeze({
  from_family_to_individual: [
    'Family member access',
    'Shared goals & budgets',
    'Family dashboard',
  ],
  from_business_to_family: [
    'Business FACTS allocations',
    'Heartbeat compliance',
    'Business path',
  ],
  from_elite_to_business: [
    'HELOC engine',
    'Lending desk access',
    'Sovereignty scoring tools',
  ],
});

/** Legacy / UI aliases → canonical pricing_tier */
const LEGACY_TIER_ALIASES = Object.freeze({
  pro: 'individual_pro',
  individual: 'individual_pro',
  household_pro: 'tfr_pro',
  household: 'tfr_pro',
  family: 'tfr_pro',
  elite: 'tfr_elite',
  business: 'business_bundle',
  sovereign: 'sovereign_executive',
  none: 'free',
  tfr_business: 'business_bundle',
  family_pro: 'tfr_pro',
  grandfathered_pro: 'individual_pro',
  elite_plan: 'tfr_elite',
  business_core: 'business_core',
});

function normalizePricingTier(tier) {
  const raw = String(tier || '').trim().toLowerCase();
  if (!raw || raw === 'none') return 'free';
  return LEGACY_TIER_ALIASES[raw] || raw;
}

function getTierRank(tier) {
  const canonical = normalizePricingTier(tier);
  const idx = PRICING_TIER_HIERARCHY.indexOf(canonical);
  return idx >= 0 ? idx : -1;
}

function isUpgrade(fromTier, toTier) {
  return getTierRank(toTier) > getTierRank(fromTier);
}

function isDowngrade(fromTier, toTier) {
  return getTierRank(toTier) < getTierRank(fromTier);
}

function pricingTierFromUiKey(uiKey) {
  const key = String(uiKey || '').trim().toLowerCase();
  for (const canonical of PRICING_TIER_HIERARCHY) {
    const meta = PRICING_TIER_META[canonical];
    if (meta && meta.uiKey === key) return canonical;
  }
  return normalizePricingTier(key);
}

function uiKeyFromPricingTier(tier) {
  const canonical = normalizePricingTier(tier);
  const meta = PRICING_TIER_META[canonical];
  return (meta && meta.uiKey) || canonical;
}

/** Rows for admin tier switcher dropdowns (every hierarchy tier, ordered). */
function getAdminSwitchTiers() {
  return PRICING_TIER_HIERARCHY.map((canonical) => {
    const meta = PRICING_TIER_META[canonical] || { label: canonical, color: '#6b7280', uiKey: canonical };
    return {
      canonical,
      uiKey: meta.uiKey,
      label: meta.label,
      color: meta.color,
    };
  });
}

// Workspace-level add-on. It is granted by an administrator and has no checkout.
const HOLDING_TIER = Object.freeze({
  canonical: 'business_holding',
  uiKey: 'business_holding',
  label: 'Business Holding Company',
  color: '#d4af37',
  monthlyCents: null,
  checkoutEnabled: false,
  adminGrantOnly: true,
  defaultMaxChildWorkspaces: 10,
  maxChildWorkspaces: 25,
});

function buildTierCatalogPayload(options = {}) {
  const payload = {
    pricing_tier_hierarchy: [...PRICING_TIER_HIERARCHY],
    admin_switch_tiers: getAdminSwitchTiers(),
    display_names: { ...TIER_DISPLAY_NAMES },
  };
  if (options.includeHolding === true && process.env.BUSINESS_HOLDING_ENABLED === 'true') {
    payload.workspace_add_on_tiers = [{ ...HOLDING_TIER }];
  }
  return payload;
}

module.exports = {
  PRICING_TIER_HIERARCHY,
  PRICING_TIER_META,
  TIER_DISPLAY_NAMES,
  TIER_MONTHLY_CENTS,
  TIER_FEATURES,
  FEATURES_LOST_ON_DOWNGRADE,
  normalizePricingTier,
  getTierRank,
  isUpgrade,
  isDowngrade,
  pricingTierFromUiKey,
  uiKeyFromPricingTier,
  getAdminSwitchTiers,
  buildTierCatalogPayload,
  HOLDING_TIER,
};