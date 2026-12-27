'use strict';

/**
 * GET /api/workspaces — list owner workspaces with bucket configs.
 * Adapted from user draft (ESM) to FACTS Express CommonJS.
 */

const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth } = require('./auth');
const { ensureWorkspaceSchema } = require('../lib/workspaceProvisioner');

const router = express.Router();

router.get('/api/workspaces', requireAuth, async (req, res) => {
  const userId = Number(req.userId || (req.user && req.user.id));
  if (!userId) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  try {
    await ensureWorkspaceSchema(pool);

    const result = await pool.query(
      `SELECT
         w.id,
         w.name,
         w.kind,
         w.tier_code,
         w.status,
         w.sponsored_by_workspace_id,
         w.auto_mode_unlocked,
         w.plaid_unlocked,
         w.elite_unlocked,
         w.industry_preset_code,
         w.preset_config,
         to_jsonb(w) ->> 'holding_tier' AS holding_tier,
         to_jsonb(w) ->> 'holding_status' AS holding_status,
         to_jsonb(w) ->> 'parent_workspace_id' AS parent_workspace_id,
         (to_jsonb(w) ->> 'max_child_workspaces')::int AS max_child_workspaces,
         COALESCE((to_jsonb(w) ->> 'is_subsidiary')::boolean, false) AS is_subsidiary,
         w.created_at,
         w.updated_at,
         json_build_object(
           'nec_pct', COALESCE(c.nec_pct, CASE WHEN w.kind = 'BUSINESS' THEN 40.00 ELSE 50.00 END),
           'vel_pct', COALESCE(c.vel_pct, CASE WHEN w.kind = 'BUSINESS' THEN 30.00 ELSE 10.00 END),
           'res_pct', COALESCE(c.res_pct, 10.00),
           'gro_pct', COALESCE(c.gro_pct, 10.00),
           'lif_pct', COALESCE(c.lif_pct, 10.00),
           'leg_pct', COALESCE(c.leg_pct, CASE WHEN w.kind = 'BUSINESS' THEN 0.00 ELSE 10.00 END)
         ) AS buckets
       FROM workspaces w
       LEFT JOIN workspace_bucket_configs c ON c.workspace_id = w.id
       WHERE w.owner_user_id = $1
       ORDER BY
         CASE WHEN w.kind = 'BUSINESS' THEN 0 ELSE 1 END,
         CASE WHEN COALESCE((to_jsonb(w) ->> 'is_subsidiary')::boolean, false) THEN 1 ELSE 0 END,
         w.created_at ASC`,
      [userId]
    );

    const workspaces = result.rows.map((w) => ({
      ...w,
      // Vanilla switcher aliases (FACTS public/js/workspace-switcher.js)
      tierCode: w.tier_code,
      eliteUnlocked: Boolean(w.elite_unlocked),
      plaidUnlocked: Boolean(w.plaid_unlocked),
      autoModeUnlocked: Boolean(w.auto_mode_unlocked),
      sponsoredByWorkspaceId: w.sponsored_by_workspace_id || null,
      ...(w.holding_tier || w.is_subsidiary === true
        ? {
            holdingTier: w.holding_tier || null,
            holdingStatus: w.holding_status || null,
            parentWorkspaceId: w.parent_workspace_id || null,
            maxChildWorkspaces: w.max_child_workspaces == null ? null : Number(w.max_child_workspaces),
            isSubsidiary: w.is_subsidiary === true
          }
        : {}),
      industryPresetCode: w.kind === 'BUSINESS'
        ? (w.industry_preset_code || 'standard_business')
        : 'standard_business',
      presetConfig: w.kind === 'BUSINESS' ? (w.preset_config || {}) : {},
      industryPresetLocked: w.kind !== 'BUSINESS',
      bucketCount: w.kind === 'BUSINESS' ? 5 : 6,
      badge:
        w.kind === 'BUSINESS'
          ? 'Business · 5-Bucket'
          : w.elite_unlocked
            ? 'Personal · Elite'
            : w.tier_code === 'INDIVIDUAL'
              ? 'Personal · Individual · Included'
              : 'Personal · Free'
    }));

    const defaultActiveWorkspaceId =
      (workspaces.find((w) => w.kind === 'BUSINESS') || workspaces[0] || {}).id || null;

    const sessionActive =
      req.session && req.session.activeWorkspaceId
        ? req.session.activeWorkspaceId
        : null;

    return res.status(200).json({
      workspaces,
      defaultActiveWorkspaceId,
      activeWorkspaceId: sessionActive || defaultActiveWorkspaceId
    });
  } catch (err) {
    console.error('GET /api/workspaces error:', err.message);
    return res.status(500).json({
      error: 'Failed to load user workspaces.'
    });
  }
});

module.exports = router;
