'use strict';

const crypto = require('crypto');
const { normalizeInviteCodeInput, isLaunchInviteCode } = require('../../lib/inviteCodes');
const { isAdminIncomeBlockedUser } = require('../../config/adminIncomePolicy');
const { isAffiliateEligible } = require('../../lib/relationshipTags');
const { readMeta } = require('../../lib/disclosureBadges');

function separateReferral(body, inviteCode) {
  const raw = body && (body.refCode || body.ref_code);
  if (typeof raw !== 'string') return null;
  const ref = normalizeInviteCodeInput(raw);
  if (!ref || isLaunchInviteCode(ref) || ref === normalizeInviteCodeInput(inviteCode)) return null;
  return ref;
}

async function saveState(db, userId, state) {
  await db.query(
    `UPDATE users
        SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb)
          || jsonb_build_object('reactAffiliatePlacement', $2::jsonb)
      WHERE id = $1`,
    [userId, JSON.stringify(state)]
  );
}

async function getState(db, userId) {
  const result = await db.query('SELECT * FROM users WHERE id = $1', [userId]);
  const user = result.rows[0];
  if (!user) return null;
  return readMeta(user.invite_metadata).reactAffiliatePlacement || null;
}

async function addOrphan(client, userId) {
  await client.query(
    `INSERT INTO orphan_pool (user_id, status, created_at)
     VALUES ($1, 'waiting_upgrade', NOW())
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
}

async function linkReferral(db, userId) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const user = result.rows[0];
    if (!user) throw new Error('Registered user was not found.');
    const state = readMeta(user.invite_metadata).reactAffiliatePlacement;
    if (!state) throw new Error('Registration placement information was not found.');

    if (state.linked) {
      await client.query('COMMIT');
      return { user, state };
    }

    const creator = user.is_creator === true || String(user.email).toLowerCase() === String(process.env.CREATOR_EMAIL || 'owner@example.com').toLowerCase();
    const excluded = isAdminIncomeBlockedUser(user) || !isAffiliateEligible(user);
    let referrer = null;

    if (!creator && !excluded && !state.adminBetaSeat) {
      let found;
      if (user.referrer_id) {
        found = await client.query('SELECT * FROM users WHERE id = $1', [user.referrer_id]);
      } else if (state.refCode && !isLaunchInviteCode(state.refCode)) {
        found = await client.query(
          'SELECT * FROM users WHERE UPPER(referral_code) = $1 LIMIT 1',
          [state.refCode]
        );
      }
      const candidate = found && found.rows[0];
      if (candidate && candidate.id !== user.id
          && !isAdminIncomeBlockedUser(candidate) && isAffiliateEligible(candidate)) {
        referrer = candidate;
      }
    }

    let referrerAffiliate = null;
    if (referrer) {
      const aff = await client.query(
        `SELECT * FROM affiliates
          WHERE user_id = $1 AND status IS DISTINCT FROM 'revoked'
          ORDER BY id ASC LIMIT 1
          FOR UPDATE`,
        [referrer.id]
      );
      referrerAffiliate = aff.rows[0] || null;
      if (referrerAffiliate && referrerAffiliate.beta_invites_remaining != null
          && referrerAffiliate.beta_invites_remaining <= 0) {
        referrer = null;
        referrerAffiliate = null;
      }
    }

    if (referrer) {
      await client.query(
        `UPDATE users
            SET referred_by_user_id = COALESCE(referred_by_user_id, $2),
                referrer_id = COALESCE(referrer_id, $2),
                referred_by_code = COALESCE(referred_by_code, $3),
                updated_at = NOW()
          WHERE id = $1`,
        [user.id, referrer.id, referrer.referral_code || null]
      );
      if (referrerAffiliate && referrerAffiliate.beta_invites_remaining != null) {
        await client.query(
          `UPDATE affiliates
              SET beta_invites_remaining = GREATEST(0, beta_invites_remaining - 1),
                  updated_at = NOW()
            WHERE id = $1`,
          [referrerAffiliate.id]
        );
      }

      if (!referrerAffiliate) {
        await addOrphan(client, user.id);
      } else {
        const existing = await client.query('SELECT id FROM affiliates WHERE user_id = $1', [user.id]);
        if (!existing.rows.length) {
          const width = await client.query(
            `SELECT COUNT(*)::int AS count, COALESCE(MAX(leg_position), 0) + 1 AS next_position
               FROM affiliates
              WHERE parent_affiliate_id = $1 AND status IS DISTINCT FROM 'revoked'`,
            [referrerAffiliate.id]
          );
          const maxWidth = (referrerAffiliate.current_phase || 1) * 4;
          if (width.rows[0].count >= maxWidth) {
            await addOrphan(client, user.id);
          } else {
            await client.query(
              `INSERT INTO affiliates
                 (user_id, email, referral_code, status, parent_affiliate_id, affiliate_level,
                  placement_method, is_ghost_slot, leg_position, created_at)
               VALUES ($1, $2, $3, 'active', $4, $5, 'ghost', true, $6, NOW())
               ON CONFLICT DO NOTHING`,
              [
                user.id, user.email, user.referral_code || null, referrerAffiliate.id,
                (referrerAffiliate.affiliate_level || 1) + 1, width.rows[0].next_position
              ]
            );
            await client.query(
              `UPDATE affiliates
                  SET personal_recruit_count = COALESCE(personal_recruit_count, 0) + 1
                WHERE id = $1`,
              [referrerAffiliate.id]
            );
          }
        }
      }
    } else {
      if (user.referrer_id && !excluded) {
        await client.query(
          `UPDATE users SET referrer_id = NULL, referred_by_code = NULL, updated_at = NOW()
            WHERE id = $1`,
          [user.id]
        );
      }
      if (!creator) await addOrphan(client, user.id);
    }

    const next = {
      ...state,
      linked: true,
      referrerId: referrer ? referrer.id : null,
      placementRefCode: referrer && referrerAffiliate ? referrer.referral_code : null,
      placementAffiliateId: referrer && referrerAffiliate ? referrerAffiliate.id : null
    };
    await saveState(client, user.id, next);
    await client.query('COMMIT');
    return { user, state: next };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* preserve original error */ }
    throw err;
  } finally {
    client.release();
  }
}

// A row-based lease works with Neon transaction pooling and does not hold a
// database connection while the existing registration handler uses the pool.
async function acquireLease(db, userId) {
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + 10000;
  for (;;) {
    const result = await db.query(
      `UPDATE users
          SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb)
            || jsonb_build_object('reactAffiliatePlacementLock',
                 jsonb_build_object('token', $2::text, 'expires', EXTRACT(EPOCH FROM NOW()) + 120))
        WHERE id = $1
          AND (invite_metadata->'reactAffiliatePlacementLock' IS NULL
               OR COALESCE((invite_metadata->'reactAffiliatePlacementLock'->>'expires')::numeric, 0)
                    < EXTRACT(EPOCH FROM NOW()))
        RETURNING id`,
      [userId, token]
    );
    if (result.rows.length) return token;
    if (Date.now() >= deadline) throw new Error('Affiliate placement is already in progress.');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function completeReactPlacement(db, userId, handleNewRegistration) {
  let token = null;
  try {
    token = await acquireLease(db, userId);
    const { user, state } = await linkReferral(db, userId);
    const placement = await handleNewRegistration({
      newUserId: userId,
      refCode: state.placementRefCode || null,
      affiliateId: state.placementAffiliateId || undefined
    });
    if (!placement) throw new Error('Affiliate placement did not complete.');

    const current = (await db.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0] || user;
    if (!placement.skipped) {
      const affiliate = await db.query('SELECT id FROM affiliates WHERE user_id = $1', [userId]);
      if (!affiliate.rows.length) throw new Error('Affiliate record was not created.');
    }

    const categories = await db.query(
      `SELECT 1 FROM categories
        WHERE slug IN ('necessities', 'reserve', 'velocity', 'growth', 'lifestyle', 'legacy')
        LIMIT 1`
    );
    if (categories.rows.length) {
      const allocations = await db.query('SELECT 1 FROM user_allocations WHERE user_id = $1 LIMIT 1', [userId]);
      if (!allocations.rows.length) throw new Error('Default allocations were not created.');
    }

    await saveState(db, userId, { ...state, status: 'completed' });
    return {
      status: placement.skipped ? 'skipped' : 'completed',
      placement,
      referredByCode: state.referrerId ? (current.referred_by_code || null) : null
    };
  } catch (err) {
    console.error('[mod_affiliate] React registration placement failed:', err.message);
    return { status: 'failed', placement: null, referredByCode: null };
  } finally {
    if (token) {
      try {
        await db.query(
          `UPDATE users SET invite_metadata = invite_metadata - 'reactAffiliatePlacementLock'
            WHERE id = $1 AND invite_metadata->'reactAffiliatePlacementLock'->>'token' = $2`,
          [userId, token]
        );
      } catch (err) {
        console.error('[mod_affiliate] Could not release placement lock:', err.message);
      }
    }
  }
}

module.exports = { separateReferral, getState, completeReactPlacement };
