'use strict';

const { normalizePricingTier } = require('./pricingTierCatalog');
const {
  ensureWorkspaceSchema,
  upsertBucketConfig,
  provisionBusinessWithLinkedIndividual,
  activatePersonalEliteForUser,
  handleBusinessCancellationForUser,
  PERSONAL_BUCKETS,
} = require('./workspaceProvisioner');
const { pool } = require('../db/pool');

async function upsertPersonalIndividual(client, userId, nameHint) {
  const uid = Number(userId);
  const existing = await client.query(
    `SELECT id FROM workspaces WHERE owner_user_id = $1 AND kind = 'PERSONAL' LIMIT 1`,
    [uid]
  );
  if (existing.rows[0]) {
    await client.query(
      `UPDATE workspaces
       SET tier_code = 'INDIVIDUAL',
           elite_unlocked = FALSE,
           plaid_unlocked = TRUE,
           sponsored_by_workspace_id = NULL,
           status = 'ACTIVE',
           updated_at = NOW()
       WHERE id = $1`,
      [existing.rows[0].id]
    );
    return existing.rows[0].id;
  }
  const inserted = await client.query(
    `INSERT INTO workspaces (
       owner_user_id, name, kind, tier_code,
       auto_mode_unlocked, plaid_unlocked, elite_unlocked, status
     ) VALUES ($1, $2, 'PERSONAL', 'INDIVIDUAL', FALSE, TRUE, FALSE, 'ACTIVE')
     RETURNING id`,
    [uid, nameHint || 'Personal Household']
  );
  await upsertBucketConfig(client, inserted.rows[0].id, PERSONAL_BUCKETS);
  return inserted.rows[0].id;
}

async function resetPersonalFree(db, userId) {
  await ensureWorkspaceSchema(db);
  await db.query(
    `UPDATE workspaces
     SET tier_code = 'FREE',
         elite_unlocked = FALSE,
         plaid_unlocked = FALSE,
         sponsored_by_workspace_id = NULL,
         status = 'DOWNGRADED_FREE',
         updated_at = NOW()
     WHERE owner_user_id = $1 AND kind = 'PERSONAL'`,
    [userId]
  );
}

/**
 * Align workspaces.* with an admin pricing_tier change (5-bucket business vs 6-bucket personal).
 */
async function syncWorkspacesForPricingTier(userId, pricingTier, db = pool, userName) {
  const tier = normalizePricingTier(pricingTier);
  await ensureWorkspaceSchema(db);
  const uid = Number(userId);
  if (!uid) return { synced: false, reason: 'invalid_user' };

  const result = { synced: true, tier, actions: [] };

  if (tier === 'free') {
    const cancel = await handleBusinessCancellationForUser(uid, db);
    if (cancel.cancelled) result.actions.push('business_cancelled');
    await resetPersonalFree(db, uid);
    result.actions.push('personal_free');
    return result;
  }

  if (tier === 'individual_pro' || tier === 'tfr_pro') {
    const cancel = await handleBusinessCancellationForUser(uid, db);
    if (cancel.cancelled) result.actions.push('business_cancelled');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await upsertPersonalIndividual(client, uid, userName ? `${userName} Personal` : 'Personal Household');
      await client.query('COMMIT');
      result.actions.push('personal_individual');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
    return result;
  }

  // Granting the holding add-on is handled by the dedicated administrator endpoint.
  // Syncing an existing Business tier provisions only the primary Business and
  // preserves any holding grant on that Business.
  if (tier === 'business_holding') {
    if (process.env.BUSINESS_HOLDING_ENABLED !== 'true') {
      return { synced: false, reason: 'holding_disabled', tier };
    }
    return { synced: false, reason: 'holding_requires_admin_grant', tier };
  }

  if (tier === 'business_core' || tier === 'business_bundle') {
    const prov = await provisionBusinessWithLinkedIndividual(
      uid,
      userName ? `${userName} Business` : 'Business Workspace',
      null,
      db
    );
    result.actions.push('business_provisioned');
    result.workspaces = prov;
    return result;
  }

  if (tier === 'tfr_elite') {
    await handleBusinessCancellationForUser(uid, db);
    const personal = await activatePersonalEliteForUser(uid, null, db);
    result.actions.push('personal_elite');
    result.workspaces = { personalWorkspace: personal };
    return result;
  }

  if (tier === 'sovereign_executive') {
    const prov = await provisionBusinessWithLinkedIndividual(
      uid,
      userName ? `${userName} Business` : 'Business Workspace',
      null,
      db
    );
    const personal = await activatePersonalEliteForUser(uid, null, db);
    result.actions.push('sovereign_business_and_elite');
    result.workspaces = { ...prov, personalWorkspace: personal };
    return result;
  }

  return { synced: false, reason: 'unknown_tier', tier };
}

module.exports = {
  syncWorkspacesForPricingTier,
  resetPersonalFree,
};