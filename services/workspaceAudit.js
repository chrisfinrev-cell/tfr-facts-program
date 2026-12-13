'use strict';

/**
 * Workspace access audit helpers.
 * Logs cross-workspace denial events for security review.
 */

const { pool } = require('../db/pool');

async function ensureAuditTable(db = pool) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS workspace_access_audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      attempted_workspace_id UUID,
      workspace_owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action VARCHAR(64) NOT NULL,
      request_path TEXT,
      ip_address VARCHAR(64),
      user_agent TEXT,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `).catch(() => {});
}

function clientIp(req) {
  if (!req) return null;
  const xf = req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (xf) return String(xf).split(',')[0].trim().slice(0, 64);
  return (req.ip || (req.connection && req.connection.remoteAddress) || null);
}

/**
 * Record a 403 cross-workspace access attempt.
 */
async function logCrossWorkspaceAccessDenial({
  actorUserId,
  attemptedWorkspaceId = null,
  workspaceOwnerUserId = null,
  req = null,
  metadata = {}
} = {}) {
  const actor = Number(actorUserId);
  if (!actor) return { ok: false, reason: 'missing_actor' };

  try {
    await ensureAuditTable(pool);
    await pool.query(
      `INSERT INTO workspace_access_audit_logs (
         actor_user_id, attempted_workspace_id, workspace_owner_user_id,
         action, request_path, ip_address, user_agent, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        actor,
        attemptedWorkspaceId || null,
        workspaceOwnerUserId != null ? Number(workspaceOwnerUserId) : null,
        'DENIED_403',
        req && req.originalUrl ? String(req.originalUrl).slice(0, 2000) : null,
        clientIp(req),
        req && req.headers && req.headers['user-agent']
          ? String(req.headers['user-agent']).slice(0, 500)
          : null,
        JSON.stringify({
          ...(metadata || {}),
          http_method: req && req.method ? String(req.method) : null
        })
      ]
    );
    return { ok: true };
  } catch (err) {
    console.warn('[workspaceAudit] logCrossWorkspaceAccessDenial failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

module.exports = {
  ensureAuditTable,
  logCrossWorkspaceAccessDenial
};
