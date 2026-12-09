'use strict';

const AUTHORIZED_TIERS = Object.freeze(['NONE', 'ELITE', 'BUSINESS']);
const UPGRADE_TIERS = Object.freeze(['ELITE', 'BUSINESS']);

const PRICING_TIER_FOR_AUTHORIZED = Object.freeze({
  ELITE: 'tfr_elite',
  BUSINESS: 'business_bundle',
  NONE: 'free'
});

function normalizeAuthorizedTier(value) {
  const upper = String(value || '').trim().toUpperCase();
  if (upper === 'ELITE' || upper === 'TFR_ELITE') return 'ELITE';
  if (upper === 'BUSINESS' || upper === 'BUSINESS_BUNDLE' || upper === 'BUSINESS_CORE') {
    return 'BUSINESS';
  }
  if (upper === 'NONE' || upper === 'FREE') return 'NONE';
  return null;
}

function isUpgradeTier(value) {
  return UPGRADE_TIERS.includes(normalizeAuthorizedTier(value));
}

/**
 * Authorize a beta tester onto Elite or Business.
 * Sets cohort_authorized_tier + matching pricing_tier and approval stamps.
 */
async function upgradeBetaTesterTier(db, {
  userId,
  tier,
  approvedBy
}) {
  const authorized = normalizeAuthorizedTier(tier);
  if (!isUpgradeTier(authorized)) {
    return { ok: false, status: 400, error: 'Upgrade tier must be ELITE or BUSINESS.' };
  }

  const existing = await db.query(
    `SELECT
       id,
       email,
       name,
       COALESCE(is_beta_tester, FALSE) AS is_beta_tester,
       COALESCE(cohort, 'STANDARD') AS cohort,
       COALESCE(cohort_authorized_tier, 'NONE') AS cohort_authorized_tier,
       pricing_tier
     FROM users
     WHERE id = $1`,
    [userId]
  );

  if (!existing.rows[0]) {
    return { ok: false, status: 404, error: 'User not found.' };
  }

  const user = existing.rows[0];
  if (!user.is_beta_tester) {
    return {
      ok: false,
      status: 409,
      error: 'Only beta testers can receive Elite or Business upgrades from this path.'
    };
  }

  const pricingTier = PRICING_TIER_FOR_AUTHORIZED[authorized];
  const paidUntil = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const approver = String(approvedBy || 'admin').slice(0, 255);

  let updated;
  try {
    updated = await db.query(
      `UPDATE users
       SET
         cohort_authorized_tier = $1,
         cohort_tier_approved_by = $2,
         cohort_tier_approved_at = NOW(),
         pricing_tier = $3,
         plan = 'paid',
         paid_until = $4,
         updated_at = NOW()
       WHERE id = $5
       RETURNING
         id,
         email,
         name,
         cohort,
         cohort_authorized_tier,
         cohort_tier_approved_by,
         cohort_tier_approved_at,
         pricing_tier,
         is_beta_tester,
         subscription_waived,
         ledger_strikes,
         auto_mode_enabled,
         auto_mode_fee_cents`,
      [authorized, approver, pricingTier, paidUntil, userId]
    );
  } catch (err) {
    if (!err || !/updated_at/i.test(err.message)) throw err;
    updated = await db.query(
      `UPDATE users
       SET
         cohort_authorized_tier = $1,
         cohort_tier_approved_by = $2,
         cohort_tier_approved_at = NOW(),
         pricing_tier = $3,
         plan = 'paid',
         paid_until = $4
       WHERE id = $5
       RETURNING
         id,
         email,
         name,
         cohort,
         cohort_authorized_tier,
         cohort_tier_approved_by,
         cohort_tier_approved_at,
         pricing_tier,
         is_beta_tester,
         subscription_waived,
         ledger_strikes,
         auto_mode_enabled,
         auto_mode_fee_cents`,
      [authorized, approver, pricingTier, paidUntil, userId]
    );
  }

  try {
    await db.query(
      `INSERT INTO user_events (user_id, event_type, metadata, created_at)
       VALUES ($1, 'beta_tier_upgrade', $2, NOW())`,
      [
        userId,
        JSON.stringify({
          from_authorized_tier: user.cohort_authorized_tier,
          to_authorized_tier: authorized,
          from_pricing_tier: user.pricing_tier || null,
          to_pricing_tier: pricingTier,
          approved_by: approver
        })
      ]
    );
  } catch (_) {
    // user_events may be missing in some environments; upgrade still succeeds.
  }

  return {
    ok: true,
    status: 200,
    user: updated.rows[0],
    previous: {
      cohort_authorized_tier: user.cohort_authorized_tier,
      pricing_tier: user.pricing_tier
    }
  };
}

module.exports = {
  AUTHORIZED_TIERS,
  UPGRADE_TIERS,
  PRICING_TIER_FOR_AUTHORIZED,
  normalizeAuthorizedTier,
  isUpgradeTier,
  upgradeBetaTesterTier
};
