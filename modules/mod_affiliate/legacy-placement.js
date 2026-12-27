'use strict';

const { isAdminIncomeBlockedUser, INCOME_BLOCK_ERROR } = require('../../config/adminIncomePolicy');
const { userIsAdminAccount } = require('../../config/adminAccess');
const { isAffiliateEligible } = require('../../lib/relationshipTags');

function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
}

// FAMILY and CLOSE_CONTACT are disclosure tags. Personal accounts excluded by
// the owner are marked with the affiliate exclusion flags below.
function isExcludedAccount(user) {
  if (!user) return true;
  const normalized = {
    ...user,
    is_admin: truthy(user.is_admin),
    is_creator: truthy(user.is_creator),
    is_affiliate_disabled: truthy(user.is_affiliate_disabled),
    income_programs_blocked: truthy(user.income_programs_blocked)
  };
  return isAdminIncomeBlockedUser(normalized)
    || userIsAdminAccount(normalized)
    || !isAffiliateEligible(normalized);
}

// Explicit personal exclusions take precedence over admin status.
// income_programs_blocked also excludes non-admin accounts; admins are already
// blocked from income programs, so that flag alone does not change admin referrals.
function isExcludedPersonalAccount(user) {
  if (!user) return false;
  if (require('../../lib/relationshipTags').isAffiliateExcluded({
    ...user,
    is_affiliate_disabled: truthy(user.is_affiliate_disabled)
  })) return true;
  if (!truthy(user.income_programs_blocked)) return false;
  const { isFounderAdmin } = require('../../config/adminIncomePolicy');
  return !(isFounderAdmin({
    ...user,
    is_admin: truthy(user.is_admin),
    is_creator: truthy(user.is_creator)
  }) || userIsAdminAccount({ ...user, is_admin: truthy(user.is_admin) }));
}

async function loadUser(db, userId) {
  const result = await db.query('SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [userId]);
  return result.rows[0] ? result.rows[0].data : null;
}

async function accountExcluded(db, userId) {
  return isExcludedAccount(await loadUser(db, userId));
}

function error(status, message, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function assertEligible(db, userId) {
  const user = await loadUser(db, userId);
  if (!user) throw error(404, 'User not found', 'USER_NOT_FOUND');
  if (isExcludedAccount(user)) throw error(403, INCOME_BLOCK_ERROR, 'ADMIN_INCOME_BLOCKED');
  return user;
}

async function findAffiliate(db, userId) {
  const result = await db.query(
    'SELECT * FROM affiliates WHERE user_id = $1 ORDER BY id ASC LIMIT 1',
    [userId]
  );
  return result.rows[0] || null;
}

// Use the same placement and organic sequence as the main registration flow.
async function place(db, userId, options = {}) {
  const router = require('./orphan-router');
  const user = await loadUser(db, userId);
  if (!user) throw error(404, 'User not found', 'USER_NOT_FOUND');
  if (isExcludedAccount(user)) {
    return { skipped: true, reason: 'affiliate_excluded', affiliate: await findAffiliate(db, userId) };
  }

  const existing = await findAffiliate(db, userId);
  const events = await db.query("SELECT to_regclass('orphan_assignment_events') IS NOT NULL AS present");
  let prior = null;
  if (events.rows[0].present) {
    prior = (await db.query(
      `SELECT affiliate_id, assigned_to_id, destination
         FROM orphan_assignment_events WHERE new_user_id = $1 ORDER BY id ASC LIMIT 1`,
      [userId]
    )).rows[0] || null;
  }

  // Preserve an existing tree position created before assignment events existed.
  if (!prior && existing && (existing.parent_affiliate_id != null || existing.is_master_node)) {
    return { affiliate: existing, destination: null, preserved: true, created: false };
  }

  const placement = await router.routeOrphanUser(db, {
    newUserId: userId,
    refCode: options.refCode || null
  });
  if (!placement) {
    throw error(503, 'Affiliate placement is temporarily unavailable. Please try again.', 'AFFILIATE_PLACEMENT_UNAVAILABLE');
  }

  let affiliate = await findAffiliate(db, userId);
  let created = !existing && !!affiliate;
  if (!affiliate) {
    // A previous assignment may exist after its affiliate record was removed.
    const waiting = placement.destination === 'orphan_pool'
      && String(placement.assignedToId) === String(placement.affiliateId);
    const parentId = waiting ? null : placement.assignedToId;
    const parent = parentId
      ? (await db.query('SELECT * FROM affiliates WHERE id = $1', [parentId])).rows[0]
      : null;
    affiliate = await require('../../lib/affiliateWorkspace').ensureLeanAffiliate(db, {
      ...user,
      _forceEnsure: true
    });
    if (affiliate) {
      created = true;
      affiliate = (await db.query(
        `UPDATE affiliates
            SET parent_affiliate_id = $2, affiliate_level = $3, placement_method = $4, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [
          affiliate.id,
          parentId,
          parent ? (Number(parent.affiliate_level) || 0) + 1 : 1,
          placement.destination === 'affiliate' ? 'code'
            : placement.destination === 'orphan_pool' ? 'orphan' : 'orphan_split'
        ]
      )).rows[0];
    }
  }
  if (!affiliate) {
    throw error(503, 'Affiliate placement is temporarily unavailable. Please try again.', 'AFFILIATE_PLACEMENT_UNAVAILABLE');
  }

  if (created && affiliate.parent_affiliate_id != null) {
    const parent = (await db.query('SELECT * FROM affiliates WHERE id = $1', [affiliate.parent_affiliate_id])).rows[0];
    if (parent) {
      const level = (Number(parent.affiliate_level) || 0) + 1;
      const position = (await db.query(
        `SELECT COALESCE(MAX(leg_position), 0) + 1 AS next_position
           FROM affiliates WHERE parent_affiliate_id = $1 AND id <> $2`,
        [parent.id, affiliate.id]
      )).rows[0].next_position;
      affiliate = (await db.query(
        `UPDATE affiliates SET affiliate_level = $2, leg_position = COALESCE(leg_position, $3)
          WHERE id = $1 RETURNING *`,
        [affiliate.id, level, position]
      )).rows[0];
      if (placement.destination === 'affiliate') {
        await db.query(
          `UPDATE affiliates
              SET personal_recruit_count = COALESCE(personal_recruit_count, 0) + 1
            WHERE id = $1`,
          [parent.id]
        );
      }
    }
  }

  return {
    affiliate,
    destination: placement.destination,
    assignedToId: placement.assignedToId,
    created
  };
}

// Complete an explicit legacy enrollment using the shared placement.
async function enroll(db, userId, { referralCode = null, goodStanding = false } = {}) {
  await assertEligible(db, userId);
  const existing = await findAffiliate(db, userId);
  if (existing) return { affiliate: existing, alreadyExists: true };

  const placed = await place(db, userId);
  if (placed.skipped) throw error(403, INCOME_BLOCK_ERROR, 'ADMIN_INCOME_BLOCKED');

  const columns = await require('../../lib/affiliateWorkspace').getTableColumns(db, 'affiliates');
  const sets = [];
  const values = [placed.affiliate.id];
  const set = (column, value) => {
    if (!columns.has(column)) return;
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  set('status', 'active');
  set('is_ghost_slot', false);
  if (referralCode) set('referral_code', referralCode);
  if (goodStanding) set('good_standing_started_at', new Date());
  if (columns.has('updated_at')) sets.push('updated_at = NOW()');
  const updated = await db.query(
    `UPDATE affiliates SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    values
  );
  return { ...placed, affiliate: updated.rows[0], alreadyExists: false };
}

module.exports = {
  isExcludedAccount,
  isExcludedPersonalAccount,
  accountExcluded,
  assertEligible,
  place,
  enroll
};
