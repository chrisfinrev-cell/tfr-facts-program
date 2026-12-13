'use strict';

const AUTHORIZED_TIERS = Object.freeze(['NONE', 'ELITE', 'BUSINESS']);
const UPGRADE_TIERS = Object.freeze(['ELITE', 'BUSINESS']);

const PRICING_TIER_FOR_AUTHORIZED = Object.freeze({
  ELITE: 'tfr_elite',
  BUSINESS: 'business_bundle',
  NONE: 'free'
});

const {
  provisionBusinessWithLinkedIndividual,
  activatePersonalEliteForUser,
  handleBusinessCancellationForUser
} = require('./workspaceProvisioner');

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
async function ensureCohortColumns(db) {
  if (!db || typeof db.query !== 'function') return;
  const statements = [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort TEXT NOT NULL DEFAULT 'STANDARD'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort_authorized_tier TEXT NOT NULL DEFAULT 'NONE'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort_tier_approved_by TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort_tier_approved_at TIMESTAMPTZ`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_waived BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS ledger_strikes INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_mode_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_mode_fee_cents INTEGER NOT NULL DEFAULT 1000`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS pricing_tier VARCHAR(64)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_beta_tester BOOLEAN DEFAULT TRUE`
  ];
  for (const sql of statements) {
    await db.query(sql);
  }
}

async function upgradeBetaTesterTier(db, {
  userId,
  tier,
  approvedBy
}) {
  const authorized = normalizeAuthorizedTier(tier);
  if (!isUpgradeTier(authorized)) {
    return { ok: false, status: 400, error: 'Upgrade tier must be ELITE or BUSINESS.' };
  }

  // Cold-start safe: Vercel may serve traffic before boot ensureAuthSchema finishes.
  await ensureCohortColumns(db);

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

  let workspaces = null;
  try {
    if (authorized === 'BUSINESS') {
      workspaces = await provisionBusinessWithLinkedIndividual(
        userId,
        (user.name ? `${user.name} Business` : 'Business Workspace'),
        null,
        db
      );
    } else if (authorized === 'ELITE') {
      const personal = await activatePersonalEliteForUser(userId, null, db);
      workspaces = { personalWorkspace: personal };
    }
  } catch (wsErr) {
    console.warn('[cohortTierUpgrade] workspace provision warning:', wsErr.message);
  }

  return {
    ok: true,
    status: 200,
    user: updated.rows[0],
    previous: {
      cohort_authorized_tier: user.cohort_authorized_tier,
      pricing_tier: user.pricing_tier
    },
    workspaces
  };
}

/**
 * Remove a beta Elite/Business grant: cohort_authorized_tier → NONE,
 * pricing_tier → free, plan → free, clear approval stamps / paid_until.
 */
async function clearBetaTesterTier(db, { userId, approvedBy }) {
  await ensureCohortColumns(db);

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
  const pricingTier = PRICING_TIER_FOR_AUTHORIZED.NONE;
  const approver = String(approvedBy || 'admin').slice(0, 255);

  let updated;
  try {
    updated = await db.query(
      `UPDATE users
       SET
         cohort_authorized_tier = 'NONE',
         cohort_tier_approved_by = NULL,
         cohort_tier_approved_at = NULL,
         pricing_tier = $1,
         plan = 'free',
         paid_until = NULL,
         updated_at = NOW()
       WHERE id = $2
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
      [pricingTier, userId]
    );
  } catch (err) {
    if (!err || !/updated_at/i.test(err.message)) throw err;
    updated = await db.query(
      `UPDATE users
       SET
         cohort_authorized_tier = 'NONE',
         cohort_tier_approved_by = NULL,
         cohort_tier_approved_at = NULL,
         pricing_tier = $1,
         plan = 'free',
         paid_until = NULL
       WHERE id = $2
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
      [pricingTier, userId]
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
          to_authorized_tier: 'NONE',
          from_pricing_tier: user.pricing_tier || null,
          to_pricing_tier: pricingTier,
          approved_by: approver,
          cleared: true
        })
      ]
    );
  } catch (_) {
    // user_events may be missing; clear still succeeds.
  }

  let workspaceCancel = null;
  try {
    if (String(user.cohort_authorized_tier || '').toUpperCase() === 'BUSINESS' ||
        String(user.pricing_tier || '') === 'business_bundle' ||
        String(user.pricing_tier || '') === 'business_core') {
      workspaceCancel = await handleBusinessCancellationForUser(userId, db);
    }
  } catch (wsErr) {
    console.warn('[cohortTierUpgrade] business workspace cancel warning:', wsErr.message);
  }

  return {
    ok: true,
    status: 200,
    user: updated.rows[0],
    previous: {
      cohort_authorized_tier: user.cohort_authorized_tier,
      pricing_tier: user.pricing_tier
    },
    workspaceCancel
  };
}

module.exports = {
  AUTHORIZED_TIERS,
  UPGRADE_TIERS,
  PRICING_TIER_FOR_AUTHORIZED,
  normalizeAuthorizedTier,
  isUpgradeTier,
  ensureCohortColumns,
  upgradeBetaTesterTier,
  clearBetaTesterTier
};
