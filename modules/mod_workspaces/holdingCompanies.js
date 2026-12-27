'use strict';

const {
  holdingEnabled, hierarchyReady, holdingActive, PRIMARY_BUSINESS_FILTER
} = require('../../lib/holdingWorkspaces');
const { BUSINESS_BUCKETS } = require('../../lib/workspaceProvisioner');
const { userIsAdminAccount } = require('../../config/adminAccess');
const { HOLDING_TIER } = require('../../lib/pricingTierCatalog');

function fail(status, message, code) {
  const err = new Error(message);
  err.httpStatus = status;
  err.code = code;
  throw err;
}

function uuid(value, name = 'workspaceId') {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) {
    fail(400, `${name} must be a valid UUID.`);
  }
  return s;
}

function registerHoldingCompanies(router, { pool, requireSession, asyncRoute }) {
  const route = (fn) => asyncRoute(async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err.httpStatus) {
        return res.status(err.httpStatus).json({ error: err.message, code: err.code });
      }
      throw err;
    }
  });

  async function isAdmin(userId) {
    const { rows } = await pool.query('SELECT to_jsonb(u) AS data FROM users u WHERE id = $1', [userId]);
    const data = rows[0] && rows[0].data;
    return Boolean(data && userIsAdminAccount(data));
  }

  async function requireAdmin(req) {
    if (!(await isAdmin(req.userId))) fail(403, 'Administrator access is required.');
    const site = String(req.get('sec-fetch-site') || '').toLowerCase();
    if (req.method !== 'GET' && site && site !== 'same-origin' && site !== 'none') {
      fail(403, 'Cross-site holding company changes are not allowed.');
    }
  }

  async function requireReady(allowDisabled = false) {
    if (!allowDisabled && !holdingEnabled()) {
      fail(404, 'Holding companies are not enabled.', 'HOLDING_DISABLED');
    }
    if (!(await hierarchyReady(pool))) {
      fail(503, 'Holding companies are unavailable until the required database update is applied.', 'MIGRATION_REQUIRED');
    }
  }

  async function ensureAudit() {
    const { rows } = await pool.query(
      `SELECT to_regclass('workspace_access_audit_logs') IS NOT NULL AS exists`
    );
    if (!rows[0].exists) await require('../../services/workspaceAudit').ensureAuditTable(pool);
  }

  async function audit(client, req, workspace, action, metadata = {}) {
    await client.query(
      `INSERT INTO workspace_access_audit_logs (
         actor_user_id, attempted_workspace_id, workspace_owner_user_id,
         action, request_path, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        req.userId,
        workspace.id,
        workspace.owner_user_id,
        action,
        String(req.originalUrl || '').slice(0, 2000),
        JSON.stringify(metadata)
      ]
    );
  }

  // Serialize hierarchy changes with deposits, draws, provisioning, and cancellation.
  async function transaction(workspaceId, ownerId, fn) {
    const found = await pool.query('SELECT owner_user_id FROM workspaces WHERE id = $1', [workspaceId]);
    if (!found.rows[0]) fail(404, 'Workspace not found.');
    const owner = Number(found.rows[0].owner_user_id);
    if (ownerId != null && owner !== Number(ownerId)) fail(404, 'Workspace not found.');
    await ensureAudit();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [owner]);
      const locked = await client.query(
        `SELECT * FROM workspaces WHERE owner_user_id = $1
          ORDER BY CASE kind WHEN 'BUSINESS' THEN 0 ELSE 1 END, id
          FOR UPDATE`,
        [owner]
      );
      const workspaces = new Map(locked.rows.map((w) => [w.id, w]));
      const target = workspaces.get(workspaceId);
      if (!target) fail(404, 'Workspace not found.');
      const result = await fn(client, target, workspaces, owner);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  function requireHolding(parent) {
    if (!holdingActive(parent)) {
      fail(409, 'An active holding company is required.', 'HOLDING_INACTIVE');
    }
  }

  function checkCapacity(parent, workspaces) {
    const count = [...workspaces.values()].filter((w) => w.parent_workspace_id === parent.id).length;
    if (count >= Number(parent.max_child_workspaces)) {
      fail(409, `This holding company allows up to ${parent.max_child_workspaces} subsidiary workspaces.`, 'CHILD_LIMIT_REACHED');
    }
  }

  async function hierarchy(owner) {
    const { rows } = await pool.query(
      `SELECT id, owner_user_id, name, kind, status, tier_code, holding_tier,
              holding_status, parent_workspace_id, max_child_workspaces,
              is_subsidiary, sponsored_by_workspace_id, industry_preset_code
         FROM workspaces
        WHERE owner_user_id = $1
        ORDER BY CASE kind WHEN 'BUSINESS' THEN 0 ELSE 1 END,
                 CASE WHEN is_subsidiary IS TRUE THEN 1 ELSE 0 END,
                 created_at, id`,
      [owner]
    );
    return rows;
  }

  async function catalogEntry() {
    if (!holdingEnabled()) return null;
    const settings = await require('../mod_official_launch/store').getSettings(pool, false);
    return settings.enabled ? { ...HOLDING_TIER } : null;
  }

  router.get('/holdings', requireSession, route(async (req, res) => {
    if (!holdingEnabled()) return res.json({ enabled: false, ready: false, isAdmin: false, workspaces: [] });
    const ready = await hierarchyReady(pool);
    const admin = await isAdmin(req.userId);
    return res.json({
      enabled: true,
      ready,
      isAdmin: admin,
      workspaces: ready ? await hierarchy(req.userId) : [],
      catalog: await catalogEntry(),
      adminCatalog: admin ? { ...HOLDING_TIER } : null
    });
  }));

  router.get('/holdings/catalog', requireSession, route(async (_req, res) => {
    const entry = await catalogEntry();
    return res.json({ tiers: entry ? [entry] : [] });
  }));

  router.post('/holdings/checkout', requireSession, route(async (_req, _res) => {
    if (!holdingEnabled()) fail(404, 'Holding companies are not enabled.', 'HOLDING_DISABLED');
    fail(409, 'Holding companies are available only through an administrator grant.', 'CHECKOUT_UNAVAILABLE');
  }));

  router.get('/admin/holdings/:workspaceId', requireSession, route(async (req, res) => {
    await requireAdmin(req);
    await requireReady();
    const id = uuid(req.params.workspaceId);
    const { rows } = await pool.query('SELECT owner_user_id FROM workspaces WHERE id = $1', [id]);
    if (!rows[0]) fail(404, 'Workspace not found.');
    return res.json({ workspaces: await hierarchy(rows[0].owner_user_id) });
  }));

  router.post('/admin/holdings/grant', requireSession, route(async (req, res) => {
    await requireAdmin(req);
    await requireReady();
    const body = req.body || {};
    let id;
    if (body.workspaceId !== undefined) {
      id = uuid(body.workspaceId);
    } else if (typeof body.ownerEmail === 'string' && body.ownerEmail.trim()) {
      const { rows } = await pool.query(
        `SELECT id FROM workspaces
          WHERE owner_user_id IN (SELECT id FROM users WHERE LOWER(email) = LOWER($1))
            AND kind = 'BUSINESS' AND ${PRIMARY_BUSINESS_FILTER}
          ORDER BY created_at, id`,
        [body.ownerEmail.trim()]
      );
      if (rows.length !== 1) fail(404, 'The owner must have one primary Business workspace.');
      id = rows[0].id;
    } else {
      fail(400, 'Provide workspaceId or ownerEmail.');
    }

    const limitInput = body.maxChildWorkspaces;
    if (limitInput !== undefined &&
        (!Number.isInteger(limitInput) || limitInput < 0 || limitInput > 25)) {
      fail(400, 'maxChildWorkspaces must be an integer from 0 to 25.');
    }

    const result = await transaction(id, null, async (client, parent, workspaces) => {
      if (parent.kind !== 'BUSINESS' || parent.is_subsidiary === true || parent.parent_workspace_id) {
        fail(409, 'Only the owner\'s primary Business workspace can be a holding company.');
      }
      if (parent.status !== 'ACTIVE') fail(409, 'The Business workspace must be active.');
      const limit = limitInput !== undefined
        ? limitInput
        : (parent.max_child_workspaces != null ? parent.max_child_workspaces : 10);
      const count = [...workspaces.values()].filter((w) => w.parent_workspace_id === parent.id).length;
      if (limit < count) {
        fail(409, `This holding company already has ${count} attached subsidiaries. Detach subsidiaries before lowering the limit.`);
      }
      const updated = await client.query(
        `UPDATE workspaces
            SET holding_tier = 'business_holding', holding_status = 'ACTIVE',
                max_child_workspaces = $2, updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
        [parent.id, limit]
      );
      await audit(client, req, parent, 'WORKSPACE_HOLDING_GRANTED', {
        holding_tier: 'business_holding',
        max_child_workspaces: limit,
        previous_status: parent.holding_status || null,
        previous_limit: parent.max_child_workspaces == null ? null : parent.max_child_workspaces
      });
      return updated.rows[0];
    });
    return res.json({ success: true, workspace: result });
  }));

  async function cancel(req, res, admin) {
    if (admin) await requireAdmin(req);
    // Cancellation remains available when the feature is disabled so access can be revoked.
    await requireReady(true);
    const id = uuid(req.params.workspaceId);
    const result = await transaction(id, admin ? null : req.userId, async (client, parent) => {
      if (parent.holding_tier !== 'business_holding') fail(409, 'This workspace is not a holding company.');
      if (parent.holding_status === 'CANCELLED') return parent;
      const updated = await client.query(
        `UPDATE workspaces SET holding_status = 'CANCELLED', updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [parent.id]
      );
      await audit(client, req, parent, 'WORKSPACE_HOLDING_CANCELLED', {
        previous_status: parent.holding_status
      });
      return updated.rows[0];
    });
    return res.json({ success: true, workspace: result });
  }

  router.post('/admin/holdings/:workspaceId/cancel', requireSession, route((req, res) => cancel(req, res, true)));
  router.post('/holdings/:workspaceId/cancel', requireSession, route((req, res) => cancel(req, res, false)));

  router.post('/:workspaceId/children', requireSession, route(async (req, res) => {
    await requireReady();
    const id = uuid(req.params.workspaceId);
    const body = req.body || {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) fail(400, 'Enter a subsidiary name with 1 to 120 characters.');
    const key = body.idempotencyKey;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) {
      fail(400, 'idempotencyKey is required and must contain 1 to 128 letters, numbers, or _ . : - characters.');
    }

    const result = await transaction(id, req.userId, async (client, parent, workspaces, owner) => {
      const previous = await client.query(
        `SELECT attempted_workspace_id, metadata FROM workspace_access_audit_logs
          WHERE workspace_owner_user_id = $1 AND action = 'WORKSPACE_CHILD_CREATED'
            AND metadata ->> 'idempotency_key' = $2
          LIMIT 1`,
        [owner, key]
      );
      if (previous.rows[0]) {
        const meta = previous.rows[0].metadata;
        if (meta.parent_workspace_id !== id || meta.name !== name) {
          fail(409, 'This idempotency key was already used for a different request.', 'IDEMPOTENCY_CONFLICT');
        }
        return { status: 200, workspace: workspaces.get(previous.rows[0].attempted_workspace_id), replayed: true };
      }
      requireHolding(parent);
      checkCapacity(parent, workspaces);
      const created = await client.query(
        `INSERT INTO workspaces (
           owner_user_id, name, kind, tier_code, status,
           industry_preset_code, preset_config, parent_workspace_id, is_subsidiary
         ) VALUES ($1, $2, 'BUSINESS', 'BUSINESS', 'ACTIVE', 'standard_business', '{}'::jsonb, $3, TRUE)
         RETURNING *`,
        [owner, name, parent.id]
      );
      const child = created.rows[0];
      await client.query(
        `INSERT INTO workspace_bucket_configs (
           workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          child.id, BUSINESS_BUCKETS.nec_pct, BUSINESS_BUCKETS.vel_pct,
          BUSINESS_BUCKETS.res_pct, BUSINESS_BUCKETS.gro_pct,
          BUSINESS_BUCKETS.lif_pct, BUSINESS_BUCKETS.leg_pct
        ]
      );
      await audit(client, req, child, 'WORKSPACE_CHILD_CREATED', {
        parent_workspace_id: parent.id, name, idempotency_key: key
      });
      return { status: 201, workspace: child };
    });
    return res.status(result.status).json({ success: true, workspace: result.workspace, replayed: Boolean(result.replayed) });
  }));

  router.post('/:workspaceId/children/attach', requireSession, route(async (req, res) => {
    await requireReady();
    const id = uuid(req.params.workspaceId);
    const childId = uuid((req.body || {}).childWorkspaceId, 'childWorkspaceId');
    const result = await transaction(id, req.userId, async (client, parent, workspaces) => {
      requireHolding(parent);
      const child = workspaces.get(childId);
      if (!child) fail(404, 'Workspace not found.');
      if (child.id === parent.id) fail(409, 'A workspace cannot be its own parent.');
      if (child.kind !== 'BUSINESS') fail(409, 'Only Business workspaces can be subsidiaries.');
      const hasChildren = [...workspaces.values()].some((w) => w.parent_workspace_id === child.id);
      if (child.holding_tier || hasChildren) fail(409, 'Holding companies support only one level of subsidiaries.');
      if (parent.parent_workspace_id || parent.is_subsidiary === true) {
        fail(409, 'Holding companies support only one level of subsidiaries.');
      }
      if (child.parent_workspace_id === parent.id) return child;
      if (child.parent_workspace_id) fail(409, 'Detach this subsidiary from its current parent first.');
      if (child.is_subsidiary !== true) fail(409, 'The primary Business workspace cannot become a subsidiary.');
      checkCapacity(parent, workspaces);
      const updated = await client.query(
        `UPDATE workspaces SET parent_workspace_id = $2, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [child.id, parent.id]
      );
      await audit(client, req, child, 'WORKSPACE_CHILD_ATTACHED', { parent_workspace_id: parent.id });
      return updated.rows[0];
    });
    return res.json({ success: true, workspace: result });
  }));

  router.post('/:workspaceId/children/:childId/detach', requireSession, route(async (req, res) => {
    await requireReady();
    const id = uuid(req.params.workspaceId);
    const childId = uuid(req.params.childId, 'childId');
    const result = await transaction(id, req.userId, async (client, parent, workspaces) => {
      const child = workspaces.get(childId);
      if (!child) fail(404, 'Workspace not found.');
      if (child.parent_workspace_id !== parent.id) {
        fail(409, 'This workspace is not attached to the specified holding company.');
      }
      const updated = await client.query(
        `UPDATE workspaces SET parent_workspace_id = NULL, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [child.id]
      );
      await audit(client, req, child, 'WORKSPACE_CHILD_DETACHED', { previous_parent_workspace_id: parent.id });
      return updated.rows[0];
    });
    return res.json({ success: true, workspace: result });
  }));
}

module.exports = { registerHoldingCompanies };
