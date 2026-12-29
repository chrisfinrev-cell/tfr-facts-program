'use strict';

/**
 * Admin cohort moves and post-launch 3-strike cohort removal.
 * Audit rows go to cohort_admin_events. Official Launch gating stays
 * with the strike recorder; this module does not start strikes.
 */

const { SEAT_LIMIT } = require('../modules/mod_cohort_invites/packets');
const { isAffiliateExcluded } = require('./relationshipTags');

const COHORTS = Object.freeze(['FOUNDER', 'PRIME100', 'STANDARD']);

function normalizeTargetCohort(value) {
  const key = String(value || '').trim().toUpperCase();
  if (key === 'PRIME_100' || key === 'HUNDRED' || key === '100') return 'PRIME100';
  if (key === 'FOUNDERS' || key === 'FORGER' || key === 'FORGERS') return 'FOUNDER';
  return COHORTS.includes(key) ? key : null;
}

function currentUserCohort(user) {
  const key = String((user && user.cohort) || 'STANDARD').trim().toUpperCase();
  if (key === 'PRIME_100') return 'PRIME100';
  if (key === 'FOUNDER' || key === 'PRIME100') return key;
  return 'STANDARD';
}

function metadataForCohort(cohort) {
  if (cohort === 'FOUNDER') {
    return { pool: 'founder', letter: 'founder', role: 'founder', cohort: 'FOUNDER' };
  }
  if (cohort === 'PRIME100') {
    return { pool: 'admin', letter: 'hundred', role: 'prime_100', cohort: 'PRIME100' };
  }
  return { cohort: 'STANDARD' };
}

function governanceForCohort(cohort) {
  if (cohort === 'FOUNDER') return { cohort: 'forger', code: 'FORGERS' };
  if (cohort === 'PRIME100') return { cohort: 'prime_100', code: 'PRIME_100' };
  return { cohort: 'standard', code: 'STANDARD' };
}

async function ensureCohortAdminSchema(db) {
  if (!db || typeof db.query !== 'function') return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS cohort_admin_events (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      actor_user_id INTEGER,
      actor_kind VARCHAR(32) NOT NULL DEFAULT 'admin',
      action VARCHAR(64) NOT NULL,
      from_cohort VARCHAR(16),
      to_cohort VARCHAR(16),
      reason TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS cohort_admin_events_user_idx
      ON cohort_admin_events (user_id, created_at DESC)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS cohort_admin_events_created_idx
      ON cohort_admin_events (created_at DESC)
  `);
}

async function writeAudit(db, event) {
  await ensureCohortAdminSchema(db);
  const result = await db.query(
    `INSERT INTO cohort_admin_events (
       user_id, actor_user_id, actor_kind, action, from_cohort, to_cohort, reason, details
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING id, user_id, actor_user_id, actor_kind, action, from_cohort, to_cohort, reason, details, created_at`,
    [
      event.userId,
      event.actorUserId || null,
      event.actorKind || 'admin',
      event.action,
      event.fromCohort || null,
      event.toCohort || null,
      event.reason || null,
      JSON.stringify(event.details || {})
    ]
  );
  return result.rows[0];
}

async function countCohortSeats(db, cohort) {
  const result = await db.query(
    `SELECT COUNT(*)::int AS n FROM users WHERE UPPER(COALESCE(cohort, 'STANDARD')) = $1`,
    [cohort]
  );
  return result.rows[0] ? result.rows[0].n : 0;
}

async function loadUser(db, userId) {
  const result = await db.query(
    'SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1',
    [userId]
  );
  return result.rows[0] ? result.rows[0].data : null;
}

async function listCohortMembers(db) {
  const users = await db.query(
    `SELECT to_jsonb(u) AS data
       FROM users u
      WHERE COALESCE((to_jsonb(u)->>'is_creator')::boolean, FALSE) = FALSE
      ORDER BY
        CASE UPPER(COALESCE(to_jsonb(u)->>'cohort', 'STANDARD'))
          WHEN 'FOUNDER' THEN 0
          WHEN 'PRIME100' THEN 1
          ELSE 2
        END,
        u.created_at DESC
      LIMIT 300`
  );
  let events = { rows: [] };
  try {
    events = await db.query(
      `SELECT e.id, e.user_id, e.actor_user_id, e.actor_kind, e.action,
              e.from_cohort, e.to_cohort, e.reason, e.details, e.created_at,
              u.email AS user_email, a.email AS actor_email
         FROM cohort_admin_events e
         LEFT JOIN users u ON u.id = e.user_id
         LEFT JOIN users a ON a.id = e.actor_user_id
        ORDER BY e.created_at DESC
        LIMIT 50`
    );
  } catch (err) {
    if (!err || err.code !== '42P01') throw err;
  }
  return {
    users: users.rows.map((entry) => {
      const row = entry.data || {};
      return {
        id: row.id,
        email: row.email,
        name: row.name,
        cohort: currentUserCohort(row),
        invite_metadata: row.invite_metadata || {},
        is_admin: row.is_admin === true,
        is_creator: row.is_creator === true,
        is_beta_tester: row.is_beta_tester === true,
        relationship_tag: row.relationship_tag || null,
        subscription_waived: row.subscription_waived === true,
        created_at: row.created_at,
        affiliateExcluded: isAffiliateExcluded(row) || row.is_admin === true
      };
    }),
    events: events.rows,
    seats: {
      founder: await countCohortSeats(db, 'FOUNDER'),
      prime100: await countCohortSeats(db, 'PRIME100'),
      founderLimit: SEAT_LIMIT.FOUNDER,
      prime100Limit: SEAT_LIMIT.PRIME100
    }
  };
}

async function applyGovernanceCohort(db, userId, cohort, { revokeWaiver = false } = {}) {
  const mapped = governanceForCohort(cohort);
  try {
    if (revokeWaiver) {
      await db.query(
        `UPDATE user_governance_profiles
            SET cohort = $2::cohort_tier,
                cohort_code = $3,
                has_subscription_waiver = FALSE,
                waiver_is_lifetime = FALSE,
                updated_at_utc = NOW()
          WHERE user_id = $1`,
        [userId, mapped.cohort, mapped.code]
      );
    } else {
      await db.query(
        `UPDATE user_governance_profiles
            SET cohort = $2::cohort_tier,
                cohort_code = $3,
                updated_at_utc = NOW()
          WHERE user_id = $1`,
        [userId, mapped.cohort, mapped.code]
      );
    }
  } catch (err) {
    if (!err || (err.code !== '42P01' && err.code !== '42703' && err.code !== '42704')) throw err;
  }
}

/**
 * Move a signed-up user between STANDARD, FOUNDER, and PRIME100.
 * Does not create an affiliate profile. Admin and personal accounts stay
 * excluded from affiliate payouts.
 */
async function changeUserCohort(db, options = {}) {
  const userId = parseInt(options.userId, 10);
  const target = normalizeTargetCohort(options.cohort);
  if (!userId) {
    return { ok: false, status: 400, error: 'User id is required.' };
  }
  if (!target) {
    return { ok: false, status: 400, error: 'Choose Founders, Prime 100, or standard user.' };
  }
  if (options.requireConfirm !== false && options.confirm !== true) {
    return { ok: false, status: 400, error: 'Confirm the cohort change before saving.' };
  }

  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const shouldRelease = client !== db;
  try {
    await client.query('BEGIN');
    await ensureCohortAdminSchema(client);
    const user = await loadUser(client, userId);
    if (!user) {
      await client.query('ROLLBACK');
      return { ok: false, status: 404, error: 'User not found.' };
    }
    if (user.is_creator === true) {
      await client.query('ROLLBACK');
      return { ok: false, status: 409, error: 'The creator account cannot be moved with this control.' };
    }
    const fromCohort = currentUserCohort(user);
    if (fromCohort === target) {
      await client.query('ROLLBACK');
      return { ok: false, status: 409, error: `That account is already ${target}.` };
    }
    if (target === 'FOUNDER' || target === 'PRIME100') {
      const used = await countCohortSeats(client, target);
      const limit = target === 'FOUNDER' ? SEAT_LIMIT.FOUNDER : SEAT_LIMIT.PRIME100;
      if (used >= limit) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 409,
          error: `${target === 'FOUNDER' ? 'Founders' : 'Prime 100'} already has ${used} of ${limit} seats.`
        };
      }
    }

    const meta = metadataForCohort(target);
    const movingOut = target === 'STANDARD';
    await client.query(
      `UPDATE users
          SET cohort = $2,
              invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $3::jsonb,
              is_beta_tester = CASE WHEN $2 = 'STANDARD' THEN is_beta_tester ELSE TRUE END,
              subscription_waived = CASE WHEN $4 THEN FALSE ELSE subscription_waived END,
              updated_at = NOW()
        WHERE id = $1`,
      [userId, target, JSON.stringify(meta), movingOut]
    );
    await applyGovernanceCohort(client, userId, target, { revokeWaiver: movingOut });

    const audit = await writeAudit(client, {
      userId,
      actorUserId: options.actorUserId || null,
      actorKind: options.actorKind || 'admin',
      action: options.action || 'admin_cohort_change',
      fromCohort,
      toCohort: target,
      reason: options.reason || options.note || null,
      details: {
        email: user.email,
        affiliateProfileCreated: false,
        affiliateExcluded: isAffiliateExcluded(user) || user.is_admin === true,
        waiverGranted: false,
        waiverRevoked: movingOut
      }
    });
    await client.query('COMMIT');
    const updated = await loadUser(db, userId);
    return {
      ok: true,
      user: updated,
      fromCohort,
      toCohort: target,
      audit
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    if (shouldRelease) client.release();
  }
}

/**
 * After Official Launch, the strike recorder calls this at 3 lifetime strikes.
 * Removes Founder or Prime 100 cohort status and returns the account to STANDARD.
 * The referral team is left in place. This function does not start strikes.
 */
async function stripCohortAfterThirdStrike(db, userId, details = {}) {
  if (!db || !userId) return { stripped: false };
  const user = await loadUser(db, userId);
  if (!user) return { stripped: false };
  const fromCohort = currentUserCohort(user);
  if (fromCohort !== 'FOUNDER' && fromCohort !== 'PRIME100') {
    return { stripped: false, fromCohort };
  }

  await db.query(
    `UPDATE users
        SET cohort = 'STANDARD',
            invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
            subscription_waived = FALSE,
            updated_at = NOW()
      WHERE id = $1`,
    [userId, JSON.stringify({
      cohort: 'STANDARD',
      strikeRemovedCohort: fromCohort,
      strikeRemovedAt: new Date().toISOString()
    })]
  );
  await applyGovernanceCohort(db, userId, 'STANDARD', { revokeWaiver: true });
  const audit = await writeAudit(db, {
    userId,
    actorUserId: null,
    actorKind: 'system',
    action: 'strike3_cohort_removal',
    fromCohort,
    toCohort: 'STANDARD',
    reason: details.reason || 'THIRD_RECONCILIATION_STRIKE',
    details: {
      collectionMonth: details.collectionMonth || null,
      strikeCount: details.strikeCount || 3,
      referralTeamKept: true
    }
  });
  return { stripped: true, fromCohort, toCohort: 'STANDARD', audit };
}

module.exports = {
  COHORTS,
  normalizeTargetCohort,
  currentUserCohort,
  ensureCohortAdminSchema,
  listCohortMembers,
  changeUserCohort,
  stripCohortAfterThirdStrike
};
