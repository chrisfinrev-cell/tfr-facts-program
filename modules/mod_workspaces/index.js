'use strict';

/**
 * mod_workspaces — Linked Business + Personal workspaces
 *
 * Routes (mounted at /api/mod_workspaces and /api/workspaces):
 *   GET  /health
 *   GET  /                 — list workspaces for session user
 *   POST /owner-draw       — Owner's Draw Bridge (business → personal)
 *   POST /activate-elite   — mark personal Elite paid (Stripe/admin helper)
 */

const express = require('express');
const { pool } = require('../../db/pool');
const { asyncRoute } = require('../../module-error-boundary');
const {
  ensureWorkspaceSchema,
  provisionBusinessWithLinkedIndividual,
  activatePersonalEliteForUser,
  handleBusinessCancellationForUser,
  listWorkspacesForUser,
  BUSINESS_BUCKETS,
  PERSONAL_BUCKETS
} = require('../../lib/workspaceProvisioner');
const { ensureLedgerSchema } = require('../mod_ledger/schema');
const { ensureAuditTable } = require('../../services/workspaceAudit');
const {
  splitPersonalBuckets,
  pctConfigFromBucketRow
} = require('../../utils/splitPersonalBuckets');
const {
  ALLOWED_PRESET_CODES,
  DEFAULT_FRANCHISOR_CONFIG,
  splitCentsByPercents,
  BUSINESS_BUCKET_LABELS,
  SAMPLE_DEPOSIT_CENTS,
  previewPresetSplit,
  validatePresetConfig,
  normalizePresetCode
} = require('../../utils/businessIndustryPresets');

const router = express.Router();

function resolveUserId(req) {
  if (req.session?.userId) return Number(req.session.userId) || null;
  if (req.userId != null) return Number(req.userId) || null;
  if (req.user?.id != null) return Number(req.user.id) || null;

  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Bearer ') || !process.env.JWT_SECRET) return null;
  try {
    const jwt = require('jsonwebtoken');
    const decoded = jwt.verify(authHeader.slice(7).trim(), process.env.JWT_SECRET);
    return Number(decoded.userId || decoded.id || decoded.sub) || null;
  } catch (_) {
    return null;
  }
}

function requireSession(req, res, next) {
  const userId = resolveUserId(req);
  if (!userId) return res.status(401).json({ error: 'Authentication required.' });
  req.userId = userId;
  return next();
}

router.get('/health', asyncRoute(async (_req, res) => {
  await ensureWorkspaceSchema(pool);
  const { rows } = await pool.query(`
    SELECT
      to_regclass('public.workspaces') AS workspaces,
      to_regclass('public.workspace_bucket_configs') AS workspace_bucket_configs,
      to_regclass('public.owner_draw_transfers') AS owner_draw_transfers
  `);
  return res.json({
    status: 'ok',
    module: 'mod_workspaces',
    tables: rows[0],
    business_buckets: BUSINESS_BUCKETS,
    personal_buckets: PERSONAL_BUCKETS
  });
}));

router.get('/', requireSession, asyncRoute(async (req, res) => {
  const workspaces = await listWorkspacesForUser(req.userId, pool);
  const activeId =
    (req.session && req.session.activeWorkspaceId) ||
    (workspaces.find((w) => w.kind === 'BUSINESS' && w.status === 'ACTIVE') ||
      workspaces.find((w) => w.kind === 'PERSONAL') ||
      {}).id ||
    null;

  return res.json({
    workspaces: workspaces.map(serializeWorkspace),
    activeWorkspaceId: activeId
  });
}));

router.post('/switch', requireSession, asyncRoute(async (req, res) => {
  const workspaceId = String((req.body && req.body.workspaceId) || '').trim();
  if (!workspaceId) return res.status(400).json({ error: 'workspaceId is required.' });

  await ensureWorkspaceSchema(pool);
  const { rows } = await pool.query(
    `SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2`,
    [workspaceId, req.userId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Workspace not found.' });

  if (req.session) req.session.activeWorkspaceId = rows[0].id;
  return res.json({ success: true, workspace: serializeWorkspace(rows[0]) });
}));

/**
 * Owner's Draw Bridge — educational ledger transfer Business → Personal.
 * Body: { businessWorkspaceId, personalWorkspaceId, amountCents, sourceBusinessBucket?, memo? }
 */
router.post('/owner-draw', requireSession, asyncRoute(async (req, res) => {
  const body = req.body || {};
  const businessWorkspaceId = String(body.businessWorkspaceId || '').trim();
  const personalWorkspaceId = String(body.personalWorkspaceId || '').trim();
  const amountCents = Math.round(Number(body.amountCents));
  const sourceBusinessBucket = String(body.sourceBusinessBucket || 'LIF').trim().toUpperCase();
  const memo = body.memo != null ? String(body.memo).slice(0, 500) : null;

  if (!businessWorkspaceId || !personalWorkspaceId) {
    return res.status(400).json({ error: 'businessWorkspaceId and personalWorkspaceId are required.' });
  }
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return res.status(400).json({ error: 'amountCents must be a positive integer.' });
  }
  if (!['NEC', 'VEL', 'RES', 'GRO', 'LIF'].includes(sourceBusinessBucket)) {
    return res.status(400).json({
      error: 'sourceBusinessBucket must be a Business bucket (LEG not allowed).'
    });
  }

  await ensureWorkspaceSchema(pool);
  await ensureLedgerSchema(pool);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const biz = await client.query(
      `SELECT * FROM workspaces
       WHERE id = $1 AND owner_user_id = $2 AND kind = 'BUSINESS' AND status = 'ACTIVE'`,
      [businessWorkspaceId, req.userId]
    );
    const personal = await client.query(
      `SELECT * FROM workspaces
       WHERE id = $1 AND owner_user_id = $2 AND kind = 'PERSONAL'`,
      [personalWorkspaceId, req.userId]
    );

    if (!biz.rows[0] || !personal.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Business or Personal workspace not found for this user.' });
    }
    if (
      personal.rows[0].sponsored_by_workspace_id &&
      personal.rows[0].sponsored_by_workspace_id !== biz.rows[0].id
    ) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Personal workspace is not linked to this Business workspace.' });
    }

    const amountDollars = (amountCents / 100).toFixed(2);

    // Zero-drift 6-bucket split (largest-remainder) → object map {NEC:n,…}.
    const cfgRes = await client.query(
      `SELECT nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
       FROM workspace_bucket_configs WHERE workspace_id = $1`,
      [personalWorkspaceId]
    );
    const cfg = cfgRes.rows[0] || {
      nec_pct: 50, vel_pct: 10, res_pct: 10, gro_pct: 10, lif_pct: 10, leg_pct: 10
    };
    const personalAllocations = splitPersonalBuckets(
      amountCents,
      pctConfigFromBucketRow(cfg)
    );

    const bizTxn = await client.query(
      `INSERT INTO ledger_transactions (
         user_id, amount, allocation_bucket, transaction_type, status, metadata, workspace_id
       ) VALUES ($1, $2, $3, 'OWNER_DRAW_OUT', 'COMPLETED', $4::jsonb, $5)
       RETURNING transaction_id`,
      [
        req.userId,
        amountDollars,
        sourceBusinessBucket,
        JSON.stringify({
          bridge: 'owner_draw',
          direction: 'out',
          counterpart_workspace_id: personalWorkspaceId,
          amount_cents: amountCents,
          memo
        }),
        businessWorkspaceId
      ]
    );

    const personalTxn = await client.query(
      `INSERT INTO ledger_transactions (
         user_id, amount, allocation_bucket, transaction_type, status, metadata, workspace_id
       ) VALUES ($1, $2, 'LIF', 'OWNER_DRAW_IN', 'COMPLETED', $3::jsonb, $4)
       RETURNING transaction_id`,
      [
        req.userId,
        amountDollars,
        JSON.stringify({
          bridge: 'owner_draw',
          direction: 'in',
          counterpart_workspace_id: businessWorkspaceId,
          amount_cents: amountCents,
          entry_type: 'INCOME_INFLOW',
          allocations: personalAllocations,
          memo
        }),
        personalWorkspaceId
      ]
    );

    const transfer = await client.query(
      `INSERT INTO owner_draw_transfers (
         initiator_user_id, business_workspace_id, personal_workspace_id,
         amount_cents, source_business_bucket,
         business_ledger_entry_id, personal_ledger_entry_id, memo
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        req.userId,
        businessWorkspaceId,
        personalWorkspaceId,
        amountCents,
        sourceBusinessBucket,
        bizTxn.rows[0].transaction_id,
        personalTxn.rows[0].transaction_id,
        memo
      ]
    );

    await client.query('COMMIT');

    if (req.session) req.session.activeWorkspaceId = personalWorkspaceId;

    return res.status(201).json({
      success: true,
      transfer: transfer.rows[0],
      switchedTo: personalWorkspaceId,
      message: 'Owner\'s Draw recorded. Viewing Personal workspace.'
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}));

router.get('/industry-presets', requireSession, asyncRoute(async (_req, res) => {
  return res.json({
    codes: ALLOWED_PRESET_CODES,
    franchisor: {
      configurable: true,
      components: ['royalty_pct', 'marketing_pct', 'innovation_pct'],
      combinedComponent: 'marketing_innovation_pct',
      defaults: {
        ...DEFAULT_FRANCHISOR_CONFIG,
        marketing_innovation_pct: DEFAULT_FRANCHISOR_CONFIG.marketing_pct + DEFAULT_FRANCHISOR_CONFIG.innovation_pct,
        total_franchise_fee_pct: DEFAULT_FRANCHISOR_CONFIG.royalty_pct + DEFAULT_FRANCHISOR_CONFIG.marketing_pct + DEFAULT_FRANCHISOR_CONFIG.innovation_pct
      },
      rounding: 'floor_remainder_to_operations'
    },
    labels: BUSINESS_BUCKET_LABELS,
    sampleDepositCents: SAMPLE_DEPOSIT_CENTS,
    mapping: {
      NEC: 'Operations',
      VEL: 'Taxes',
      RES: 'Reserves',
      GRO: 'Marketing',
      LIF: 'Innovation',
      LEG: 'Legacy (locked at 0 on Business)'
    }
  });
}));

router.post('/industry-preset/preview', requireSession, asyncRoute(async (req, res) => {
  const body = req.body || {};
  const depositCents = body.depositCents != null ? body.depositCents : SAMPLE_DEPOSIT_CENTS;
  try {
    if (body.grossCents != null && body.depositCents != null) {
      throw new Error('Provide either grossCents or depositCents, not both.');
    }
    const preview = previewPresetSplit(
      body.industry_preset_code || body.industryPresetCode || 'standard_business',
      body.preset_config || body.presetConfig || {},
      depositCents,
      body.grossCents != null ? { grossCents: body.grossCents } : {}
    );
    return res.json({ success: true, preview });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
}));

async function writeAllocationAudit(client, req, workspaceId, action, metadata) {
  await client.query(
    `INSERT INTO workspace_access_audit_logs (
       actor_user_id, attempted_workspace_id, workspace_owner_user_id,
       action, request_path, metadata
     ) VALUES ($1, $2, $1, $3, $4, $5::jsonb)`,
    [req.userId, workspaceId, action, String(req.originalUrl || '').slice(0, 2000), JSON.stringify(metadata)]
  );
}

async function lockBusinessWorkspace(client, workspaceId, userId) {
  const found = await client.query(
    'SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2 FOR UPDATE',
    [workspaceId, userId]
  );
  const workspace = found.rows[0];
  if (!workspace) {
    const err = new Error('Workspace not found.');
    err.httpStatus = 404;
    throw err;
  }
  if (workspace.kind !== 'BUSINESS') {
    const err = new Error('Industry presets apply to Business workspaces only. Personal workspaces stay on the personal standard.');
    err.httpStatus = 403;
    throw err;
  }
  return workspace;
}

async function readBucketConfig(client, workspaceId) {
  const cfg = await client.query(
    `SELECT nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
       FROM workspace_bucket_configs WHERE workspace_id = $1`,
    [workspaceId]
  );
  return cfg.rows[0] || null;
}

async function saveAllocationChange(req, res, change) {
  const workspaceId = String(req.params.workspaceId || '').trim();
  if (!workspaceId) return res.status(400).json({ error: 'workspaceId is required.' });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)) {
    return res.status(400).json({ error: 'Invalid workspaceId format.' });
  }

  await ensureWorkspaceSchema(pool);
  await ensureAuditTable(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const previous = await lockBusinessWorkspace(client, workspaceId, req.userId);
    if (previous.status !== 'ACTIVE') {
      const err = new Error('Allocations can only be changed on an active Business workspace.');
      err.httpStatus = 409;
      throw err;
    }
    const previousBuckets = await readBucketConfig(client, workspaceId);
    const next = change(previous);
    const updated = await client.query(
      `UPDATE workspaces
          SET industry_preset_code = $2,
              preset_config = $3::jsonb,
              updated_at = NOW()
        WHERE id = $1 AND owner_user_id = $4 AND kind = 'BUSINESS'
        RETURNING *`,
      [workspaceId, next.preset, JSON.stringify(next.config), req.userId]
    );
    const b = next.buckets;
    await client.query(
      `INSERT INTO workspace_bucket_configs (
         workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
       ) VALUES ($1, $2, $3, $4, $5, $6, 0)
       ON CONFLICT (workspace_id) DO UPDATE SET
         nec_pct = EXCLUDED.nec_pct,
         vel_pct = EXCLUDED.vel_pct,
         res_pct = EXCLUDED.res_pct,
         gro_pct = EXCLUDED.gro_pct,
         lif_pct = EXCLUDED.lif_pct,
         leg_pct = 0`,
      [workspaceId, b.nec_pct, b.vel_pct, b.res_pct, b.gro_pct, b.lif_pct]
    );
    await writeAllocationAudit(client, req, workspaceId, next.action, {
      previous: {
        industry_preset_code: previous.industry_preset_code,
        preset_config: previous.preset_config,
        buckets: previousBuckets
      },
      current: {
        industry_preset_code: next.preset,
        preset_config: next.config,
        buckets: b
      },
      sample_deposit_cents: next.preview ? next.preview.depositCents : null,
      calculation: next.preview ? next.preview.audit : null
    });
    const cfg = await readBucketConfig(client, workspaceId);
    await client.query('COMMIT');
    return res.json({
      success: true,
      workspace: serializeWorkspace({ ...updated.rows[0], ...(cfg || {}) }),
      ...(next.preview ? { preview: next.preview } : {})
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    throw err;
  } finally {
    client.release();
  }
}

function badRequest(message) {
  const err = new Error(message);
  err.httpStatus = 400;
  return err;
}

router.patch('/:workspaceId/industry-preset', requireSession, asyncRoute(async (req, res) => {
  const body = req.body || {};
  let preset;
  let config;
  let preview;
  let validationError = null;
  try {
    preset = normalizePresetCode(body.industry_preset_code || body.industryPresetCode);
    if (!ALLOWED_PRESET_CODES.includes(preset)) {
      throw new Error(`Unknown industry_preset_code "${preset}".`);
    }
    config = validatePresetConfig(preset, body.preset_config || body.presetConfig || {});
    preview = previewPresetSplit(preset, config, SAMPLE_DEPOSIT_CENTS);
  } catch (err) {
    validationError = badRequest(err.message);
  }
  return saveAllocationChange(req, res, () => {
    if (validationError) throw validationError;
    return {
      preset,
      config,
      buckets: preview.buckets,
      preview,
      action: 'WORKSPACE_PRESET_SAVED'
    };
  });
}));

// Save an explicit custom allocation for one Business workspace.
router.patch('/:workspaceId/allocations', requireSession, asyncRoute(async (req, res) => {
  const input = req.body && req.body.allocations;
  return saveAllocationChange(req, res, (workspace) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw badRequest('allocations must contain NEC, VEL, RES, GRO, and LIF percentages.');
    }
    const keys = ['NEC', 'VEL', 'RES', 'GRO', 'LIF'];
    for (const key of Object.keys(input)) {
      if (!keys.includes(key)) throw badRequest(`Unsupported Business bucket "${key}".`);
    }
    const buckets = { leg_pct: 0 };
    let total = 0;
    for (const key of keys) {
      const value = input[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100 ||
          Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) {
        throw badRequest(`${key} must be a percentage from 0 to 100 with at most two decimal places.`);
      }
      const hundredths = Math.round(value * 100);
      total += hundredths;
      buckets[`${key.toLowerCase()}_pct`] = hundredths / 100;
    }
    if (total !== 10000) throw badRequest('Allocation must total 100%.');
    return {
      preset: workspace.industry_preset_code || 'standard_business',
      config: { ...(workspace.preset_config || {}), custom_allocation: true },
      buckets,
      action: 'WORKSPACE_CUSTOM_ALLOCATION_SAVED'
    };
  });
}));

router.post('/activate-elite', requireSession, asyncRoute(async (req, res) => {
  const stripeSubId = (req.body && req.body.stripeSubscriptionId) || null;
  const ws = await activatePersonalEliteForUser(req.userId, stripeSubId, pool);
  return res.json({ success: true, workspace: serializeWorkspace(ws) });
}));

router.post('/provision-business', requireSession, asyncRoute(async (req, res) => {
  // Admin / internal testing helper — production path is admin upgrade + Stripe.
  const isAdmin = Boolean(req.session && (req.session.isAdmin || req.session.is_admin));
  if (!isAdmin && !req.headers['x-internal']) {
    return res.status(403).json({ error: 'Admin or internal caller required.' });
  }
  const name = (req.body && req.body.businessName) || 'Business Workspace';
  const stripeSubId = (req.body && req.body.stripeSubscriptionId) || null;
  const result = await provisionBusinessWithLinkedIndividual(req.userId, name, stripeSubId, pool);
  return res.json({
    success: true,
    businessWorkspace: serializeWorkspace(result.businessWorkspace),
    personalWorkspace: serializeWorkspace(result.personalWorkspace)
  });
}));

function serializeWorkspace(row) {
  if (!row) return null;
  const bucketCount = row.kind === 'BUSINESS' ? 5 : 6;
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    name: row.name,
    kind: row.kind,
    tierCode: row.tier_code,
    status: row.status,
    sponsoredByWorkspaceId: row.sponsored_by_workspace_id || null,
    stripeSubscriptionId: row.stripe_subscription_id || null,
    autoModeUnlocked: Boolean(row.auto_mode_unlocked),
    plaidUnlocked: Boolean(row.plaid_unlocked),
    eliteUnlocked: Boolean(row.elite_unlocked),
    bucketCount,
    excludesLegacyBucket: row.kind === 'BUSINESS',
    industryPresetCode: row.kind === 'BUSINESS'
      ? (row.industry_preset_code || 'standard_business')
      : 'standard_business',
    presetConfig: row.kind === 'BUSINESS' ? (row.preset_config || {}) : {},
    industryPresetLocked: row.kind !== 'BUSINESS',
    buckets: row.nec_pct != null
      ? {
        nec: Number(row.nec_pct),
        vel: Number(row.vel_pct),
        res: Number(row.res_pct),
        gro: Number(row.gro_pct),
        lif: Number(row.lif_pct),
        leg: Number(row.leg_pct)
      }
      : null,
    badge:
      row.kind === 'BUSINESS'
        ? 'Business · 5-Bucket'
        : row.elite_unlocked
          ? 'Personal · Elite'
          : row.tier_code === 'INDIVIDUAL'
            ? 'Personal · Individual · Included'
            : 'Personal · Free',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function healthCheck() {
  try {
    await ensureWorkspaceSchema(pool);
    await pool.query('SELECT 1 FROM workspaces LIMIT 1');
    return { status: 'healthy' };
  } catch (err) {
    return { status: 'unhealthy', error: err.message };
  }
}

module.exports = {
  metadata: {
    name: 'Linked Workspaces',
    version: '1.0.0',
    defaultEnabled: true
  },
  routes: router,
  aliasPath: '/api/workspaces',
  aliasRouter: router,
  healthCheck,
  // Re-exports for webhook / admin wiring
  provisionBusinessWithLinkedIndividual,
  activatePersonalEliteForUser,
  handleBusinessCancellationForUser,
  listWorkspacesForUser,
  ensureWorkspaceSchema,
  serializeWorkspace
};
