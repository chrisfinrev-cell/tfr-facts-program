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
const { additionalRetention, checkRetentionSchema, lockRetentionTables } = require('./inactiveCleanupRetention');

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
  if (user.additional_cleanup_protected === true) return false;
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
  if (shouldDeleteInactiveFreeAccount(enriched, now)) {
    const full = await client.query(
      '/* retention-cleanup-user */ SELECT u.* FROM users u WHERE u.id = $1', [user.id]
    );
    const account = full.rows[0] || enriched;
    enriched.additional_cleanup_protected = !full.rows[0]
      || !isFreeAccount(Object.assign({}, account, activity), now)
      || Boolean(await additionalRetention(client, account, now));
  }
  return enriched;
}

/**
 * Log matching accounts, then delete only those that still match on re-check.
 * Does not touch production unless the caller passes a live pool.
 */
const REQUIRED_CLEANUP_SCHEMA = {
  users: [
    'id', 'email', 'plan', 'paid_until', 'subscription_status', 'pricing_tier',
    'last_login', 'created_at', 'is_admin', 'is_creator', 'role', 'relationship_tag',
    'is_affiliate_disabled', 'affiliate_tier', 'income_programs_blocked',
    'subscription_waived', 'cohort', 'cohort_authorized_tier',
    'promo_code_used', 'promo_grace_expired', 'trial_expires_at', 'invite_metadata'
  ],
  user_events: ['user_id', 'created_at'],
  transactions: ['user_id', 'created_at'],
  cohort_invites: ['id', 'invited_email', 'cohort_type', 'code', 'status', 'invited_by_user_id'],
  invite_codes: ['code', 'status', 'used_by'],
  beta_invites: ['code', 'recipient_metadata', 'claimed_by_user_id']
};
const MAX_DELETIONS_PER_RUN = 25;

async function missingCleanupSchema(db) {
  const tables = [];
  const columns = [];
  for (const [table, names] of Object.entries(REQUIRED_CLEANUP_SCHEMA)) {
    for (const name of names) {
      tables.push(table);
      columns.push(name);
    }
  }
  const result = await db.query(
    `SELECT r.table_name || '.' || r.column_name AS missing
       FROM unnest($1::text[], $2::text[]) AS r(table_name, column_name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = to_regclass(r.table_name)
           AND a.attname = r.column_name
           AND a.attnum > 0 AND NOT a.attisdropped
      )`,
    [tables, columns]
  );
  return result.rows.map((row) => row.missing);
}

function cleanupError(code, status = 503) {
  const err = new Error(code);
  err.code = code;
  err.status = status;
  return err;
}

async function strictEnrich(client, user, now) {
  const events = await client.query('SELECT MAX(created_at) AS max_at FROM user_events WHERE user_id = $1', [user.id]);
  const transactions = await client.query('SELECT MAX(created_at) AS max_at FROM transactions WHERE user_id = $1', [user.id]);
  const enriched = Object.assign({}, user, {
    last_user_event_at: events.rows[0].max_at,
    last_transaction_at: transactions.rows[0].max_at
  });
  if (shouldDeleteInactiveFreeAccount(enriched, now)) {
    enriched.invited_beta_cleanup_protected = await loadInvitedBetaProtection(client, enriched, { strict: true });
  }
  if (shouldDeleteInactiveFreeAccount(enriched, now)) {
    enriched.additional_cleanup_protected = Boolean(await additionalRetention(client, enriched, now));
  }
  return enriched;
}

function safeCode(err) {
  return err && typeof err.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(err.code)
    ? err.code : 'cleanup_error';
}

// Scheduled cleanup never uses fallback queries and deletes only inside a
// transaction that rechecks the locked account and records the deletion.
async function runSecuredCleanup(pool, options) {
  const now = options.now instanceof Date ? options.now : new Date();
  const execute = options.execute === true;
  const stats = {
    scanned: 0, candidates: 0, deleted: 0, kept: 0, errors: 0,
    remaining: 0, wouldDelete: 0
  };
  const candidates = [];

  const scan = async (client) => {
    const missing = await missingCleanupSchema(client);
    if (missing.length) {
      const err = cleanupError('cleanup_protection_schema_missing');
      err.missing = missing;
      throw err;
    }
    await checkRetentionSchema(client);
    const users = (await client.query('/* secured-cleanup-scan */ SELECT u.* FROM users u ORDER BY u.id')).rows;
    stats.scanned = users.length;
    for (const raw of users) {
      try {
        const user = await strictEnrich(client, raw, now);
        if (shouldDeleteInactiveFreeAccount(user, now)) {
          candidates.push(user.id);
        } else {
          stats.kept += 1;
        }
      } catch (err) {
        stats.errors += 1;
        stats.kept += 1;
        console.error(`[InactiveFreeCleanup] Lookup failed for user ${raw.id}: ${safeCode(err)}`);
      }
    }
  };

  if (execute) {
    if (!options.context || typeof options.beforeDelete !== 'function') {
      throw cleanupError('cleanup_safeguards_required');
    }
    await options.context.fenced(scan);
  } else {
    const client = await pool.connect();
    try {
      await scan(client);
    } finally {
      client.release();
    }
  }
  stats.candidates = candidates.length;

  const threshold = options.maxCandidates;
  const hasThreshold = Number.isSafeInteger(threshold) && threshold >= 0;
  stats.thresholdExceeded = hasThreshold && candidates.length > threshold;

  const requestedLimit = Number.isSafeInteger(options.limit) && options.limit >= 0
    ? options.limit : MAX_DELETIONS_PER_RUN;
  const limit = Math.min(MAX_DELETIONS_PER_RUN, requestedLimit);

  if (!execute) {
    stats.wouldDelete = stats.thresholdExceeded ? 0 : Math.min(candidates.length, limit);
    stats.remaining = candidates.length;
    return stats;
  }

  if (!hasThreshold) {
    stats.blocked = 'cleanup_candidate_threshold_required';
  } else if (stats.thresholdExceeded) {
    stats.blocked = 'cleanup_candidate_threshold_exceeded';
  } else if (stats.errors > 0) {
    stats.blocked = 'cleanup_lookup_failed';
  }
  if (stats.blocked) {
    stats.remaining = candidates.length;
    return stats;
  }

  const ctx = options.context;
  const period = options.period || now.toISOString().slice(0, 10);
  let stopped = false;

  for (let i = 0; i < candidates.length; i++) {
    const id = candidates[i];
    if (ctx.shouldStop()) {
      stopped = true;
      stats.remaining = candidates.length - i;
      break;
    }

    let outcome;
    try {
      outcome = await ctx.fenced(async (client) => {
        if (ctx.shouldStop()) return 'stopped';
        const previous = await client.query(
          `SELECT COUNT(*)::int AS count FROM mod_cron.items
            WHERE job = 'inactive-account-cleanup' AND period = $1 AND status = 'completed'
              AND user_id IS NOT NULL`,
          [period]
        );
        if (previous.rows[0].count >= limit) return 'limit';

        const locked = await client.query(
          '/* secured-cleanup-lock */ SELECT u.* FROM users u WHERE u.id = $1 FOR UPDATE',
          [id]
        );
        if (!locked.rows.length) return 'kept';

        // Prevent invitation or activity records from changing between the
        // final check and deletion. If another writer holds a lock, retain the account.
        await client.query(
          'LOCK TABLE user_events, transactions, cohort_invites, invite_codes, beta_invites IN SHARE MODE NOWAIT'
        );
        await lockRetentionTables(client);
        if ((await missingCleanupSchema(client)).length) {
          throw cleanupError('cleanup_protection_schema_missing');
        }
        const fresh = await strictEnrich(client, locked.rows[0], now);
        if (!shouldDeleteInactiveFreeAccount(fresh, now)) return 'kept';

        await options.beforeDelete(client);
        if (ctx.shouldStop()) return 'stopped';

        const organic = await client.query(
          `SELECT to_regclass('orphan_assignment_events') IS NOT NULL AS events,
                  to_regclass('orphan_pool') IS NOT NULL AS pool`
        );
        if (organic.rows[0].events) {
          // Deleting a user can cascade to its placement event. Keep only the
          // numeric position so the shared organic sequence never moves backward.
          const events = await client.query(
            `SELECT affiliate_id, next_index FROM orphan_assignment_events
              WHERE new_user_id = $1 AND destination IN ('company', 'orphan_pool')
                AND next_index IS NOT NULL`,
            [id]
          );
          for (const event of events.rows) {
            await client.query(
              `INSERT INTO mod_cron.items (item_key, job, period, status, run_id)
               VALUES ($1, 'inactive-account-cleanup', $2, 'completed', $3)
               ON CONFLICT (item_key) DO NOTHING`,
              [`inactive-account-cleanup:organic:${event.affiliate_id}:${event.next_index}`, period, ctx.lease.runId]
            );
          }
        }
        if (organic.rows[0].pool) {
          // The orphan pool entry belongs to this user and otherwise prevents deletion.
          await client.query('DELETE FROM orphan_pool WHERE user_id = $1', [id]);
        }

        const deleted = await client.query('DELETE FROM users WHERE id = $1', [id]);
        if (deleted.rowCount !== 1) throw cleanupError('cleanup_delete_mismatch', 409);
        await client.query(
          `INSERT INTO mod_cron.items (item_key, job, period, user_id, status, run_id)
           VALUES ($1, 'inactive-account-cleanup', $2, $3, 'completed', $4)`,
          [`inactive-account-cleanup:deleted:${ctx.lease.runId}:${id}`, period, id, ctx.lease.runId]
        );
        return 'deleted';
      });
    } catch (err) {
      const code = safeCode(err);
      if (['lease_lost', 'cleanup_protection_schema_missing', 'cleanup_backup_required'].includes(code)) {
        stats.errors += 1;
        stats.blocked = code;
        stats.remaining = candidates.length - i;
        break;
      }
      stats.errors += 1;
      stats.kept += 1;
      console.error(`[InactiveFreeCleanup] Retained user ${id}: ${code}`);
      continue;
    }

    if (outcome === 'deleted') {
      stats.deleted += 1;
      console.log(`[InactiveFreeCleanup] Deleted inactive free account id=${id}`);
    } else if (outcome === 'kept') {
      stats.kept += 1;
    } else if (outcome === 'limit' || outcome === 'stopped') {
      stopped = outcome === 'stopped';
      stats.remaining = candidates.length - i;
      break;
    }
  }
  stats.stopped = stopped;
  return stats;
}

async function runInactiveFreeAccountCleanup(pool, options = {}) {
  if (options.secured === true) return runSecuredCleanup(pool, options);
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
  runInactiveFreeAccountCleanup,
  missingCleanupSchema,
  MAX_DELETIONS_PER_RUN
};
