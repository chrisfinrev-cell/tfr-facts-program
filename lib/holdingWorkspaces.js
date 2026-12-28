'use strict';

// Disabled unless the server environment explicitly enables holding companies.
function holdingEnabled() {
  return process.env.BUSINESS_HOLDING_ENABLED === 'true';
}

// Works both before and after the hierarchy migration.
const PRIMARY_BUSINESS_FILTER = `COALESCE((to_jsonb(workspaces) ->> 'is_subsidiary')::boolean, false) = false`;

async function hierarchyReady(db) {
  const { rows } = await db.query(
    `SELECT /* holding-schema */
       (SELECT count(*)::int FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'workspaces'
           AND column_name IN ('holding_tier', 'holding_status', 'parent_workspace_id',
                               'max_child_workspaces', 'is_subsidiary')) = 5
       AND to_regclass('public.idx_workspaces_owner_personal_unique') IS NOT NULL
       AND to_regclass('public.idx_workspaces_owner_primary_business_unique') IS NOT NULL
       AND to_regclass('public.idx_workspaces_owner_kind_unique') IS NULL AS holding_ready`
  );
  return Boolean(rows[0] && rows[0].holding_ready === true);
}

function holdingActive(parent) {
  return Boolean(
    parent &&
    parent.kind === 'BUSINESS' &&
    parent.status === 'ACTIVE' &&
    parent.holding_tier === 'business_holding' &&
    parent.holding_status === 'ACTIVE'
  );
}

// Returns a reason when a subsidiary cannot receive new deposits or transfers.
async function subsidiaryBlock(db, workspace) {
  if (!workspace || workspace.is_subsidiary !== true) return null;
  if (!holdingEnabled()) return 'Holding companies are currently disabled. This subsidiary is read-only.';
  if (!workspace.parent_workspace_id) return 'This subsidiary is detached and read-only. Attach it to the holding company to record new entries.';
  const { rows } = await db.query(
    'SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2',
    [workspace.parent_workspace_id, workspace.owner_user_id]
  );
  if (!holdingActive(rows[0])) return 'The holding company is inactive. This subsidiary is read-only.';
  return null;
}

async function userHasActiveHolding(db, userId) {
  if (!holdingEnabled()) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM workspaces
      WHERE owner_user_id = $1 AND kind = 'BUSINESS' AND status = 'ACTIVE'
        AND to_jsonb(workspaces) ->> 'holding_tier' = 'business_holding'
        AND to_jsonb(workspaces) ->> 'holding_status' = 'ACTIVE'
      LIMIT 1`,
    [userId]
  );
  return rows.length > 0;
}

module.exports = {
  userHasActiveHolding,
  holdingEnabled,
  hierarchyReady,
  holdingActive,
  subsidiaryBlock,
  PRIMARY_BUSINESS_FILTER
};
