'use strict';

/**
 * Six-month inactive free-account cleanup.
 *
 * Free: no paid plan, no granted paid tier, not admin, not personally marked.
 * Inactive: no login and no recorded account activity for six calendar months.
 */

const { userIsAdminAccount } = require('../config/adminAccess');
const { isPersonalContactTag, isAffiliateExcluded } = require('./relationshipTags');
const { hasInvitedBetaMetadata, loadInvitedBetaProtection } = require('./invitedBetaCleanupProtection');

const INACTIVITY_MONTHS = 6;

const PAID_PRICING_TIERS = new Set([
  'pro',
  'household_pro',
  'individual_pro',
  'tfr_pro',
  'business_core',
  'business_bundle',
  'tfr_elite',
  'sovereign_executive'
]);

const GRANTED_COHORTS = new Set(['FOUNDER', 'PRIME100', 'PRIME_100']);
const GRANTED_COHORT_TIERS = new Set(['ELITE', 'BUSINESS']);

function asDate(value) {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function latestDate(values) {
  let latest = null;
  for (const value of values) {
    const date = asDate(value);
    if (!date) continue;
    if (!latest || date > latest) latest = date;
  }
  return latest;
}

function sixMonthsBefore(now) {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - INACTIVITY_MONTHS);
  return cutoff;
}

function truthyFlag(value) {
  return value === true || value === 1 || value === '1'
    || String(value).toLowerCase() === 't'
    || String(value).toLowerCase() === 'true';
}

function isProtectedAccount(user) {
  if (!user) return true;
  if (userIsAdminAccount(user)) return true;
  if (truthyFlag(user.is_creator) || truthyFlag(user.is_admin)) return true;
  if (isPersonalContactTag(user.relationship_tag)) return true;
  if (isAffiliateExcluded(user)) return true;
  if (truthyFlag(user.income_programs_blocked)) return true;
  return false;
}

function hasPaidOrGrantedTier(user, now) {
  if (!user) return true;
  const plan = String(user.plan || '').trim().toLowerCase();
  if (plan === 'paid') return true;

  const paidUntil = asDate(user.paid_until);
  if (paidUntil && paidUntil > now) return true;

  const status = String(user.subscription_status || '').trim().toLowerCase();
  if (status === 'active' || status === 'trialing') return true;

  const pricingTier = String(user.pricing_tier || '').trim().toLowerCase();
  if (pricingTier && pricingTier !== 'none' && pricingTier !== 'free'
      && PAID_PRICING_TIERS.has(pricingTier)) {
    return true;
  }

  if (truthyFlag(user.subscription_waived)) return true;

  const cohortTier = String(user.cohort_authorized_tier || 'NONE').trim().toUpperCase();
  if (GRANTED_COHORT_TIERS.has(cohortTier)) return true;

  const cohort = String(user.cohort || '').trim().toUpperCase();
  if (GRANTED_COHORTS.has(cohort)) return true;

  if (user.promo_code_used && !truthyFlag(user.promo_grace_expired)) return true;

  const trialExpires = asDate(user.trial_expires_at);
  if (trialExpires && trialExpires > now) return true;

  return false;
}

function isFreeAccount(user, now = new Date()) {
  if (!user) return false;
  if (isProtectedAccount(user)) return false;
  if (hasPaidOrGrantedTier(user, now)) return false;
  if (user.invited_beta_cleanup_protected === true || hasInvitedBetaMetadata(user.invite_metadata)) return false;
  return true;
}

/**
 * Last recorded activity. Uses the existing last_login field, plus created_at
 * when the account never logged in, plus later recorded account activity.
 */
function lastActivityAt(user) {
  if (!user) return null;
  return latestDate([
    user.last_login,
    user.last_activity_at,
    user.last_user_event_at,
    user.last_transaction_at,
    user.created_at
  ]);
}

function isInactiveForSixMonths(user, now = new Date()) {
  const last = lastActivityAt(user);
  // Fail closed: unknown activity keeps the account.
  if (!last) return false;
  return last < sixMonthsBefore(now);
}

function shouldDeleteInactiveFreeAccount(user, now = new Date()) {
  return isFreeAccount(user, now) && isInactiveForSixMonths(user, now);
}

function selectInactiveFreeAccounts(users, now = new Date()) {
  return (users || []).filter((user) => shouldDeleteInactiveFreeAccount(user, now));
}

function describeCandidate(user, now = new Date()) {
  const last = lastActivityAt(user);
  return {
    id: user && user.id,
    email: user && user.email,
    lastActivityAt: last ? last.toISOString() : null,
    cutoff: sixMonthsBefore(now).toISOString()
  };
}

async function queryOptionalMax(client, sql, params) {
  try {
    const result = await client.query(sql, params);
    return result.rows[0] && result.rows[0].max_at ? result.rows[0].max_at : null;
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return null;
    throw err;
  }
}

async function loadAccountActivity(client, userId) {
  const lastUserEventAt = await queryOptionalMax(
    client,
    'SELECT MAX(created_at) AS max_at FROM user_events WHERE user_id = $1',
    [userId]
  );
  const lastTransactionAt = await queryOptionalMax(
    client,
    'SELECT MAX(created_at) AS max_at FROM transactions WHERE user_id = $1',
    [userId]
  );
  return {
    last_user_event_at: lastUserEventAt,
    last_transaction_at: lastTransactionAt
  };
}

const USER_SELECT = `
  SELECT
    id, email, name, plan, paid_until, subscription_status, pricing_tier,
    last_login, created_at, is_admin, is_creator, role, relationship_tag,
    is_affiliate_disabled, affiliate_tier, income_programs_blocked,
    subscription_waived, cohort, cohort_authorized_tier,
    promo_code_used, promo_grace_expired, trial_expires_at
  FROM users
`;

async function loadUsersForCleanup(client) {
  try {
    const result = await client.query(USER_SELECT);
    return result.rows;
  } catch (err) {
    if (!err || err.code !== '42703') throw err;
    const fallback = await client.query(`
      SELECT id, email, name, plan, paid_until, last_login, created_at,
             is_admin, is_creator, role
      FROM users
    `);
    return fallback.rows;
  }
}

async function loadUserForCleanup(client, userId) {
  try {
    const result = await client.query(`${USER_SELECT} WHERE id = $1`, [userId]);
    return result.rows[0] || null;
  } catch (err) {
    if (!err || err.code !== '42703') throw err;
    const fallback = await client.query(
      `SELECT id, email, name, plan, paid_until, last_login, created_at,
              is_admin, is_creator, role
       FROM users WHERE id = $1`,
      [userId]
    );
    return fallback.rows[0] || null;
  }
}

async function enrichUser(client, user, now) {
  const activity = await loadAccountActivity(client, user.id);
  const enriched = Object.assign({}, user, activity);
  if (shouldDeleteInactiveFreeAccount(enriched, now)) {
    enriched.invited_beta_cleanup_protected = await loadInvitedBetaProtection(client, enriched);
  }
  return enriched;
}

/**
 * Log matching accounts, then delete only those that still match on re-check.
 * Does not touch production unless the caller passes a live pool.
 */
async function runInactiveFreeAccountCleanup(pool, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const execute = options.execute !== false;
  const log = options.log || console.log;
  const stats = { scanned: 0, candidates: 0, deleted: 0, kept: 0, errors: 0, candidatesDetail: [] };

  const client = await pool.connect();
  try {
    const users = await loadUsersForCleanup(client);
    stats.scanned = users.length;

    for (const raw of users) {
      let user;
      try {
        user = await enrichUser(client, raw, now);
      } catch (err) {
        stats.errors += 1;
        console.error(`[InactiveFreeCleanup] Activity lookup failed for user ${raw.id}:`, err.message);
        continue;
      }

      if (!shouldDeleteInactiveFreeAccount(user, now)) {
        stats.kept += 1;
        continue;
      }

      const detail = describeCandidate(user, now);
      stats.candidates += 1;
      stats.candidatesDetail.push(detail);
      log(`[InactiveFreeCleanup] Would delete free account id=${detail.id} email=${detail.email} lastActivity=${detail.lastActivityAt} cutoff=${detail.cutoff}`);

      if (!execute) continue;

      try {
        const loaded = await loadUserForCleanup(client, user.id);
        const fresh = loaded ? await enrichUser(client, loaded, now) : null;
        if (!fresh || !shouldDeleteInactiveFreeAccount(fresh, now)) {
          stats.kept += 1;
          log(`[InactiveFreeCleanup] Skipped id=${user.id}: account no longer matches the six-month free inactivity rule`);
          continue;
        }

        const deleted = await client.query('DELETE FROM users WHERE id = $1', [fresh.id]);
        if (!deleted.rowCount) {
          stats.errors += 1;
          log(`[InactiveFreeCleanup] Delete matched no row for id=${fresh.id}`);
          continue;
        }
        stats.deleted += 1;
        log(`[InactiveFreeCleanup] Deleted free account id=${fresh.id} email=${fresh.email}`);
      } catch (err) {
        stats.errors += 1;
        console.error(`[InactiveFreeCleanup] Delete failed for user ${user.id}:`, err.message);
      }
    }
  } finally {
    client.release();
  }

  log(`[InactiveFreeCleanup] scanned=${stats.scanned} candidates=${stats.candidates} deleted=${stats.deleted} kept=${stats.kept} errors=${stats.errors} execute=${execute}`);
  return stats;
}

module.exports = {
  INACTIVITY_MONTHS,
  sixMonthsBefore,
  isFreeAccount,
  isProtectedAccount,
  hasPaidOrGrantedTier,
  lastActivityAt,
  isInactiveForSixMonths,
  shouldDeleteInactiveFreeAccount,
  selectInactiveFreeAccounts,
  runInactiveFreeAccountCleanup
};
