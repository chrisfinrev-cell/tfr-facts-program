'use strict';

/**
 * Business ↔ linked Personal workspace provisioner.
 *
 * Rules:
 * 1. Business grant → BUSINESS workspace (5-bucket, leg=0) + sponsored PERSONAL
 *    at INDIVIDUAL ($0, plaid unlocked, elite_unlocked=false).
 * 2. Paid Elite on personal seat → elite_unlocked + tier ELITE (personal only).
 * 3. Business cancel → personal drops to FREE unless elite_unlocked (standalone Elite).
 */

const { pool } = require('../db/pool');
const { hierarchyReady, PRIMARY_BUSINESS_FILTER } = require('./holdingWorkspaces');

const BUSINESS_BUCKETS = Object.freeze({
  nec_pct: 40.0,
  vel_pct: 30.0,
  res_pct: 10.0,
  gro_pct: 10.0,
  lif_pct: 10.0,
  leg_pct: 0.0
});

const PERSONAL_BUCKETS = Object.freeze({
  nec_pct: 50.0,
  vel_pct: 10.0,
  res_pct: 10.0,
  gro_pct: 10.0,
  lif_pct: 10.0,
  leg_pct: 10.0
});

async function ensureWorkspaceSchema(db) {
  const client = db && typeof db.query === 'function' ? db : pool;
  // Lightweight idempotent ensure — full DDL lives in migrations/.
  await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`).catch(() => {});
  await client.query(`
    DO $$ BEGIN
      CREATE TYPE workspace_kind AS ENUM ('PERSONAL', 'BUSINESS');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
  await client.query(`
    DO $$ BEGIN
      CREATE TYPE workspace_status AS ENUM ('ACTIVE', 'GRACE_PERIOD', 'DOWNGRADED_FREE');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
  await client.query(`
    DO $$ BEGIN
      CREATE TYPE subscription_tier AS ENUM ('FREE', 'INDIVIDUAL', 'ELITE', 'BUSINESS');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(120) NOT NULL,
      kind workspace_kind NOT NULL,
      sponsored_by_workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
      tier_code subscription_tier NOT NULL DEFAULT 'FREE',
      stripe_subscription_id VARCHAR(128),
      auto_mode_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
      plaid_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
      elite_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
      status workspace_status NOT NULL DEFAULT 'ACTIVE',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      industry_preset_code VARCHAR(64) NOT NULL DEFAULT 'standard_business',
      preset_config JSONB NOT NULL DEFAULT '{}'::jsonb
    )
  `);
  await client.query(`
    ALTER TABLE workspaces
      ADD COLUMN IF NOT EXISTS industry_preset_code VARCHAR(64) NOT NULL DEFAULT 'standard_business'
  `).catch(() => {});
  await client.query(`
    ALTER TABLE workspaces
      ADD COLUMN IF NOT EXISTS preset_config JSONB NOT NULL DEFAULT '{}'::jsonb
  `).catch(() => {});
  await client.query(`
    CREATE TABLE IF NOT EXISTS workspace_bucket_configs (
      workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      nec_pct NUMERIC(5,2) NOT NULL DEFAULT 50.00,
      vel_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      res_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      gro_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      lif_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      leg_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
      CONSTRAINT workspace_bucket_configs_valid_sum CHECK (
        (nec_pct + vel_pct + res_pct + gro_pct + lif_pct + leg_pct) = 100.00
      )
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS owner_draw_transfers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      initiator_user_id INTEGER NOT NULL REFERENCES users(id),
      business_workspace_id UUID NOT NULL REFERENCES workspaces(id),
      personal_workspace_id UUID NOT NULL REFERENCES workspaces(id),
      amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
      source_business_bucket VARCHAR(10) NOT NULL,
      business_ledger_entry_id UUID,
      personal_ledger_entry_id UUID,
      memo TEXT,
      executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const hierarchy = await hierarchyReady(client);
  if (hierarchy) {
    // The hierarchy migration replaced the original index. Never recreate it.
    return;
  }
  // The migration locks workspaces exclusively. Recheck under a conflicting lock
  // so a migration between the first check and this statement cannot be undone.
  await client.query(`
    DO $workspace_index$
    BEGIN
      LOCK TABLE workspaces IN SHARE MODE;
      IF (
        (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'workspaces'
            AND column_name IN ('holding_tier', 'holding_status', 'parent_workspace_id',
                                'max_child_workspaces', 'is_subsidiary')) = 5
        AND to_regclass('public.idx_workspaces_owner_personal_unique') IS NOT NULL
        AND to_regclass('public.idx_workspaces_owner_primary_business_unique') IS NOT NULL
      ) THEN
        RETURN;
      END IF;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_owner_kind_unique
        ON workspaces (owner_user_id, kind);
    END
    $workspace_index$;
  `).catch(() => {});
}

async function upsertBucketConfig(client, workspaceId, buckets) {
  await client.query(
    `INSERT INTO workspace_bucket_configs (
       workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (workspace_id) DO UPDATE SET
       nec_pct = EXCLUDED.nec_pct,
       vel_pct = EXCLUDED.vel_pct,
       res_pct = EXCLUDED.res_pct,
       gro_pct = EXCLUDED.gro_pct,
       lif_pct = EXCLUDED.lif_pct,
       leg_pct = EXCLUDED.leg_pct`,
    [
      workspaceId,
      buckets.nec_pct,
      buckets.vel_pct,
      buckets.res_pct,
      buckets.gro_pct,
      buckets.lif_pct,
      buckets.leg_pct
    ]
  );
}

// Provisioning initializes missing allocations and preserves every saved row.
async function insertDefaultBucketConfig(client, workspaceId, buckets) {
  await client.query(
    `INSERT INTO workspace_bucket_configs (
       workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (workspace_id) DO NOTHING`,
    [
      workspaceId,
      buckets.nec_pct,
      buckets.vel_pct,
      buckets.res_pct,
      buckets.gro_pct,
      buckets.lif_pct,
      buckets.leg_pct
    ]
  );
}

/**
 * Provision BUSINESS + linked PERSONAL INDIVIDUAL for a user.
 * Idempotent: reuses existing kind rows for the owner.
 */
async function provisionBusinessWithLinkedIndividual(
  userId,
  businessName,
  businessStripeSubId,
  db = pool
) {
  const uid = Number(userId);
  if (!uid) throw new Error('userId is required');

  await ensureWorkspaceSchema(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (await hierarchyReady(client)) {
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [uid]);
    }

    const existingBiz = await client.query(
      `SELECT * FROM workspaces WHERE owner_user_id = $1 AND kind = 'BUSINESS'
         AND ${PRIMARY_BUSINESS_FILTER}
       ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
      [uid]
    );

    let businessWs;
    if (existingBiz.rows[0]) {
      const updated = await client.query(
        `UPDATE workspaces
         SET name = COALESCE($2, name),
             tier_code = 'BUSINESS',
             stripe_subscription_id = COALESCE($3, stripe_subscription_id),
             auto_mode_unlocked = TRUE,
             plaid_unlocked = TRUE,
             elite_unlocked = FALSE,
             status = 'ACTIVE',
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [existingBiz.rows[0].id, businessName || existingBiz.rows[0].name, businessStripeSubId || null]
      );
      businessWs = updated.rows[0];
    } else {
      const inserted = await client.query(
        `INSERT INTO workspaces (
           owner_user_id, name, kind, tier_code, stripe_subscription_id,
           auto_mode_unlocked, plaid_unlocked, elite_unlocked, status
         ) VALUES ($1, $2, 'BUSINESS', 'BUSINESS', $3, TRUE, TRUE, FALSE, 'ACTIVE')
         RETURNING *`,
        [uid, businessName || 'Business Workspace', businessStripeSubId || null]
      );
      businessWs = inserted.rows[0];
    }

    const savedBusinessBuckets = await client.query(
      'SELECT workspace_id FROM workspace_bucket_configs WHERE workspace_id = $1',
      [businessWs.id]
    );
    if (!savedBusinessBuckets.rows[0]) {
      let businessDefaults = BUSINESS_BUCKETS;
      if (businessWs.industry_preset_code && businessWs.industry_preset_code !== 'standard_business') {
        const { previewPresetSplit } = require('../utils/businessIndustryPresets');
        businessDefaults = previewPresetSplit(businessWs.industry_preset_code, businessWs.preset_config || {}).buckets;
      }
      await insertDefaultBucketConfig(client, businessWs.id, businessDefaults);
    }

    const existingPersonal = await client.query(
      `SELECT * FROM workspaces WHERE owner_user_id = $1 AND kind = 'PERSONAL' LIMIT 1`,
      [uid]
    );

    let personalWs;
    if (existingPersonal.rows[0]) {
      const current = existingPersonal.rows[0];
      const targetTier = current.elite_unlocked || current.tier_code === 'ELITE' ? 'ELITE' : 'INDIVIDUAL';
      const updateRes = await client.query(
        `UPDATE workspaces
         SET sponsored_by_workspace_id = $1,
             tier_code = $2,
             plaid_unlocked = TRUE,
             status = 'ACTIVE',
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [businessWs.id, targetTier, current.id]
      );
      personalWs = updateRes.rows[0];
      await insertDefaultBucketConfig(client, personalWs.id, PERSONAL_BUCKETS);
    } else {
      const newPersonalRes = await client.query(
        `INSERT INTO workspaces (
           owner_user_id, name, kind, sponsored_by_workspace_id,
           tier_code, auto_mode_unlocked, plaid_unlocked, elite_unlocked, status
         ) VALUES ($1, 'Personal Household', 'PERSONAL', $2, 'INDIVIDUAL', FALSE, TRUE, FALSE, 'ACTIVE')
         RETURNING *`,
        [uid, businessWs.id]
      );
      personalWs = newPersonalRes.rows[0];
      await upsertBucketConfig(client, personalWs.id, PERSONAL_BUCKETS);
    }

    await client.query('COMMIT');
    return { businessWorkspace: businessWs, personalWorkspace: personalWs };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Unlock paid Elite on a PERSONAL workspace only.
 */
async function activatePersonalEliteUpgrade(personalWorkspaceId, eliteStripeSubId, db = pool) {
  await ensureWorkspaceSchema(db);
  const res = await db.query(
    `UPDATE workspaces
     SET tier_code = 'ELITE',
         stripe_subscription_id = COALESCE($2, stripe_subscription_id),
         elite_unlocked = TRUE,
         plaid_unlocked = TRUE,
         status = 'ACTIVE',
         updated_at = NOW()
     WHERE id = $1 AND kind = 'PERSONAL'
     RETURNING *`,
    [personalWorkspaceId, eliteStripeSubId || null]
  );
  return res.rows[0] || null;
}

/**
 * Activate Elite for a user by owner id (creates personal workspace if missing).
 */
async function activatePersonalEliteForUser(userId, eliteStripeSubId, db = pool) {
  const uid = Number(userId);
  if (!uid) throw new Error('userId is required');
  await ensureWorkspaceSchema(db);

  const existing = await db.query(
    `SELECT * FROM workspaces WHERE owner_user_id = $1 AND kind = 'PERSONAL' LIMIT 1`,
    [uid]
  );
  if (existing.rows[0]) {
    return activatePersonalEliteUpgrade(existing.rows[0].id, eliteStripeSubId, db);
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO workspaces (
         owner_user_id, name, kind, tier_code, stripe_subscription_id,
         auto_mode_unlocked, plaid_unlocked, elite_unlocked, status
       ) VALUES ($1, 'Personal Household', 'PERSONAL', 'ELITE', $2, FALSE, TRUE, TRUE, 'ACTIVE')
       RETURNING *`,
      [uid, eliteStripeSubId || null]
    );
    await upsertBucketConfig(client, inserted.rows[0].id, PERSONAL_BUCKETS);
    await client.query('COMMIT');
    return inserted.rows[0];
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Business cancellation: downgrade BUSINESS + sponsored PERSONAL (unless Elite paid).
 */
async function handleBusinessTierCancellation(businessWorkspaceId, db = pool) {
  await ensureWorkspaceSchema(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    if (await hierarchyReady(client)) {
      const owner = await client.query(
        'SELECT owner_user_id FROM workspaces WHERE id = $1',
        [businessWorkspaceId]
      );
      if (owner.rows[0]) {
        const ownerId = owner.rows[0].owner_user_id;
        await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [ownerId]);
        const target = await client.query(
          'SELECT * FROM workspaces WHERE id = $1 FOR UPDATE',
          [businessWorkspaceId]
        );
        const workspace = target.rows[0];
        if (workspace && workspace.is_subsidiary === true) {
          // Cancelling one subsidiary never changes its parent or the Personal workspace.
          await client.query(
            `UPDATE workspaces
                SET tier_code = 'FREE', auto_mode_unlocked = FALSE, plaid_unlocked = FALSE,
                    status = 'DOWNGRADED_FREE', updated_at = NOW()
              WHERE id = $1`,
            [businessWorkspaceId]
          );
          await client.query('COMMIT');
          return;
        }
        if (workspace && workspace.holding_tier === 'business_holding') {
          await client.query(
            `UPDATE workspaces SET holding_status = 'CANCELLED', updated_at = NOW()
              WHERE id = $1`,
            [businessWorkspaceId]
          );
          // Wait for any in-flight subsidiary writes. Subsidiaries retain their
          // records and become read-only while the parent is cancelled.
          await client.query(
            `SELECT id FROM workspaces
              WHERE owner_user_id = $1 AND is_subsidiary = TRUE
              ORDER BY id FOR UPDATE`,
            [ownerId]
          );
        }
      }
    }

    await client.query(
      `UPDATE workspaces
       SET tier_code = 'FREE',
           auto_mode_unlocked = FALSE,
           plaid_unlocked = FALSE,
           status = 'DOWNGRADED_FREE',
           updated_at = NOW()
       WHERE id = $1`,
      [businessWorkspaceId]
    );

    await client.query(
      `UPDATE workspaces
       SET sponsored_by_workspace_id = NULL,
           tier_code = CASE
             WHEN elite_unlocked = TRUE THEN 'ELITE'::subscription_tier
             ELSE 'FREE'::subscription_tier
           END,
           plaid_unlocked = CASE WHEN elite_unlocked = TRUE THEN TRUE ELSE FALSE END,
           status = CASE
             WHEN elite_unlocked = TRUE THEN 'ACTIVE'::workspace_status
             ELSE 'DOWNGRADED_FREE'::workspace_status
           END,
           updated_at = NOW()
       WHERE sponsored_by_workspace_id = $1`,
      [businessWorkspaceId]
    );

    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cancel Business for a user by id (looks up BUSINESS workspace).
 * Returns whether personal retained Elite.
 */
async function handleBusinessCancellationForUser(userId, db = pool) {
  const uid = Number(userId);
  if (!uid) throw new Error('userId is required');
  await ensureWorkspaceSchema(db);

  const biz = await db.query(
    `SELECT id FROM workspaces WHERE owner_user_id = $1 AND kind = 'BUSINESS'
       AND ${PRIMARY_BUSINESS_FILTER}
     ORDER BY created_at, id LIMIT 1`,
    [uid]
  );
  if (!biz.rows[0]) {
    return { cancelled: false, reason: 'no_business_workspace' };
  }

  await handleBusinessTierCancellation(biz.rows[0].id, db);

  const personal = await db.query(
    `SELECT id, tier_code, elite_unlocked, status
     FROM workspaces WHERE owner_user_id = $1 AND kind = 'PERSONAL' LIMIT 1`,
    [uid]
  );

  return {
    cancelled: true,
    businessWorkspaceId: biz.rows[0].id,
    personalWorkspace: personal.rows[0] || null,
    retainedElite: Boolean(personal.rows[0] && personal.rows[0].elite_unlocked)
  };
}

async function listWorkspacesForUser(userId, db = pool) {
  const uid = Number(userId);
  await ensureWorkspaceSchema(db);
  const { rows } = await db.query(
    `SELECT w.*,
            c.nec_pct, c.vel_pct, c.res_pct, c.gro_pct, c.lif_pct, c.leg_pct
     FROM workspaces w
     LEFT JOIN workspace_bucket_configs c ON c.workspace_id = w.id
     WHERE w.owner_user_id = $1
     ORDER BY CASE w.kind WHEN 'BUSINESS' THEN 0 ELSE 1 END,
              CASE WHEN COALESCE((to_jsonb(w) ->> 'is_subsidiary')::boolean, false) THEN 1 ELSE 0 END,
              w.created_at, w.id`,
    [uid]
  );
  return rows;
}

module.exports = {
  BUSINESS_BUCKETS,
  PERSONAL_BUCKETS,
  ensureWorkspaceSchema,
  upsertBucketConfig,
  provisionBusinessWithLinkedIndividual,
  activatePersonalEliteUpgrade,
  activatePersonalEliteForUser,
  handleBusinessTierCancellation,
  handleBusinessCancellationForUser,
  listWorkspacesForUser
};
