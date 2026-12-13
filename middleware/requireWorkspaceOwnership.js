'use strict';

/**
 * Require that the authenticated user owns the requested workspace.
 * Adapted from user draft (ESM) to FACTS Express CommonJS.
 *
 * Reads workspaceId from params, query, or body.
 * Sets req.workspace and req.activeWorkspaceId on success.
 */

const { pool } = require('../db/pool');
const { ensureWorkspaceSchema } = require('../lib/workspaceProvisioner');
const { logCrossWorkspaceAccessDenial } = require('../services/workspaceAudit');

async function requireWorkspaceOwnership(req, res, next) {
  try {
    const userId = Number(
      (req.user && req.user.id) ||
      req.userId ||
      (req.session && req.session.userId)
    );
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    const rawWorkspaceId =
      (req.params && req.params.workspaceId) ||
      (req.query && req.query.workspaceId) ||
      (req.body && req.body.workspaceId) ||
      req.headers['x-workspace-id'];

    const workspaceId =
      typeof rawWorkspaceId === 'string' ? rawWorkspaceId.trim() : '';

    if (!workspaceId) {
      return res.status(400).json({ error: 'workspaceId is required.' });
    }

    await ensureWorkspaceSchema(pool);

    const result = await pool.query(
      `SELECT id, owner_user_id, name, kind, tier_code, status,
              sponsored_by_workspace_id, auto_mode_unlocked, plaid_unlocked, elite_unlocked
       FROM workspaces WHERE id = $1 LIMIT 1`,
      [workspaceId]
    );

    const workspace = result.rows[0];
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found.' });
    }

    if (Number(workspace.owner_user_id) !== userId) {
      // Await so DENIED_403 is durable before the client sees 403; swallow log errors.
      try {
        await logCrossWorkspaceAccessDenial({
          actorUserId: userId,
          attemptedWorkspaceId: workspace.id,
          workspaceOwnerUserId: workspace.owner_user_id,
          req,
          metadata: {
            workspace_kind: workspace.kind,
            workspace_name: workspace.name
          }
        });
      } catch (_) { /* never change the 403 */ }

      return res.status(403).json({
        error: 'You do not have permission to access this workspace.'
      });
    }

    req.workspace = workspace;
    req.activeWorkspaceId = workspace.id;
    return next();
  } catch (err) {
    if (err && err.code === '22P02') {
      return res.status(400).json({ error: 'Invalid workspaceId format.' });
    }
    console.error('requireWorkspaceOwnership error:', err.message);
    return res.status(500).json({
      error: 'Failed to verify workspace ownership.'
    });
  }
}

module.exports = {
  requireWorkspaceOwnership
};
