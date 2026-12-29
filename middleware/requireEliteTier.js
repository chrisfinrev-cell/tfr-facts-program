'use strict';

/**
 * Elite feature gate — personal workspace only.
 *
 * Turbo Mode / Sovereign Lending Desk require:
 *   1. Active PERSONAL workspace with elite_unlocked + tier_code ELITE
 *   2. Behavioral Level 7+ (mod_gamification.user_xp.current_level)
 *
 * Business tier alone never unlocks these personal Elite features.
 */

const { pool } = require('../db/pool');
const { ensureWorkspaceSchema } = require('../lib/workspaceProvisioner');

const MIN_ELITE_LEVEL = 7;

function resolveUserId(req) {
  if (req.user && req.user.id != null) return Number(req.user.id) || null;
  if (req.userId != null) return Number(req.userId) || null;
  if (req.session && req.session.userId != null) return Number(req.session.userId) || null;
  return null;
}

function resolveWorkspaceId(req) {
  return (
    req.activeWorkspaceId ||
    req.headers['x-workspace-id'] ||
    (req.body && (req.body.personalWorkspaceId || req.body.workspaceId)) ||
    (req.query && (req.query.personalWorkspaceId || req.query.workspaceId)) ||
    null
  );
}

async function loadPersonalWorkspace(db, userId, workspaceId) {
  if (workspaceId) {
    const { rows } = await db.query(
      `SELECT id, owner_user_id, kind, tier_code, elite_unlocked, status
       FROM workspaces
       WHERE id = $1 AND owner_user_id = $2`,
      [workspaceId, userId]
    );
    return rows[0] || null;
  }

  const { rows } = await db.query(
    `SELECT id, owner_user_id, kind, tier_code, elite_unlocked, status
     FROM workspaces
     WHERE owner_user_id = $1 AND kind = 'PERSONAL'
     ORDER BY created_at ASC
     LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

async function loadProgressionLevel(db, userId) {
  try {
    const { rows } = await db.query(
      `SELECT current_level
       FROM mod_gamification.user_xp
       WHERE user_id = $1
       LIMIT 1`,
      [userId]
    );
    if (rows[0]) return Number(rows[0].current_level) || 0;
  } catch (_) {
    // Schema may be absent in some environments.
  }
  return 0;
}

/**
 * Express middleware.
 */
async function requirePersonalEliteAccess(req, res, next) {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    await ensureWorkspaceSchema(pool);
    const workspaceId = resolveWorkspaceId(req);
    const ws = await loadPersonalWorkspace(pool, userId, workspaceId);

    if (!ws || ws.kind !== 'PERSONAL') {
      return res.status(403).json({
        error: 'Elite features apply only to a Personal workspace.',
        code: 'PERSONAL_WORKSPACE_REQUIRED'
      });
    }

    if (!ws.elite_unlocked || ws.tier_code !== 'ELITE' || ws.status !== 'ACTIVE') {
      return res.status(402).json({
        code: 'ELITE_UPGRADE_REQUIRED',
        message:
          'Your Individual Personal Workspace is included with your Business account. Upgrade to the Elite Tier to unlock Turbo Mode and advanced personal financial freedom tools.'
      });
    }

    const currentLevel = await loadProgressionLevel(pool, userId);
    if (currentLevel < MIN_ELITE_LEVEL) {
      return res.status(403).json({
        code: 'LEVEL_GATE_LOCKED',
        message:
          'Reach Level 7 and maintain your Friday Sweep discipline to activate Elite Turbo Mode.',
        current_level: currentLevel,
        required_level: MIN_ELITE_LEVEL
      });
    }

    req.personalWorkspace = ws;
    req.activeWorkspaceId = ws.id;
    return next();
  } catch (err) {
    console.error('[requireEliteTier]', err.message);
    return res.status(500).json({ error: 'Failed to verify Elite tier entitlement.' });
  }
}

/**
 * Non-middleware helper for module handlers that already have a user row.
 */
async function assertPersonalEliteAccess(userId, workspaceId = null) {
  await ensureWorkspaceSchema(pool);
  const ws = await loadPersonalWorkspace(pool, Number(userId), workspaceId);
  if (!ws || ws.kind !== 'PERSONAL') {
    return { allowed: false, status: 403, code: 'PERSONAL_WORKSPACE_REQUIRED' };
  }
  if (!ws.elite_unlocked || ws.tier_code !== 'ELITE' || ws.status !== 'ACTIVE') {
    return { allowed: false, status: 402, code: 'ELITE_UPGRADE_REQUIRED', workspace: ws };
  }
  const currentLevel = await loadProgressionLevel(pool, Number(userId));
  if (currentLevel < MIN_ELITE_LEVEL) {
    return {
      allowed: false,
      status: 403,
      code: 'LEVEL_GATE_LOCKED',
      current_level: currentLevel,
      workspace: ws
    };
  }
  return { allowed: true, workspace: ws, current_level: currentLevel };
}

module.exports = {
  MIN_ELITE_LEVEL,
  requirePersonalEliteAccess,
  assertPersonalEliteAccess,
  loadPersonalWorkspace,
  loadProgressionLevel
};
