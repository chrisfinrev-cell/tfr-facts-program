'use strict';

/**
 * mod_ledger — Master user accounts + allocation transaction ledger
 *
 * Educational / bookkeeping layer for FACTS hub→spoke allocation tracking.
 * Does not move bank funds.
 *
 * Routes (mounted at /api/mod_ledger when enabled):
 *   GET  /health
 *   GET  /accounts — list active ledger accounts for session user
 *   GET  /workspaces/:workspaceId/transactions — workspace-scoped ledger (ownership gated)
 *   POST /workspaces/:workspaceId/transactions — create entry (5 vs 6 bucket rules)
 */

const express = require('express');
const { pool } = require('../../db/pool');
const { asyncRoute } = require('../../module-error-boundary');
const { ensureLedgerSchema, BUCKETS, ACCOUNT_BUCKETS } = require('./schema');
const { requireWorkspaceOwnership } = require('../../middleware/requireWorkspaceOwnership');
const {
  validateLedgerEntryPayload
} = require('../../validators/ledgerBucketValidator');

const router = express.Router();

function resolveUserId(req) {
  if (req.session?.userId) return Number(req.session.userId) || null;
  if (req.userId) return Number(req.userId) || null;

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

function attachUserId(req, res, next) {
  const userId = resolveUserId(req);
  if (!userId) return res.status(401).json({ error: 'Authentication required.' });
  req.userId = userId;
  return next();
}

router.get('/health', asyncRoute(async (_req, res) => {
  await ensureLedgerSchema(pool);
  const { rows } = await pool.query(
    `SELECT
       to_regclass('public.user_accounts') AS user_accounts,
       to_regclass('public.ledger_transactions') AS ledger_transactions`
  );
  return res.json({
    status: 'ok',
    module: 'mod_ledger',
    tables: rows[0],
    buckets: BUCKETS,
    account_buckets: ACCOUNT_BUCKETS
  });
}));

router.get('/accounts', asyncRoute(async (req, res) => {
  const userId = resolveUserId(req);
  if (!userId) return res.status(401).json({ error: 'Authentication required.' });
  await ensureLedgerSchema(pool);
  const { rows } = await pool.query(
    `SELECT account_id, account_name, account_type, bucket_category,
            current_balance, is_active, created_timestamp, workspace_id
     FROM user_accounts
     WHERE user_id = $1 AND is_active = TRUE
     ORDER BY
       CASE bucket_category
         WHEN 'HUB' THEN 0
         WHEN 'NEC' THEN 1
         WHEN 'VEL' THEN 2
         WHEN 'RES' THEN 3
         WHEN 'LIF' THEN 4
         WHEN 'GRO' THEN 5
         WHEN 'LEG' THEN 6
         ELSE 7
       END,
       account_name`,
    [userId]
  );
  return res.json({ accounts: rows });
}));

/**
 * Example ownership-gated ledger list.
 * GET /api/mod_ledger/workspaces/:workspaceId/transactions
 */
router.get(
  '/workspaces/:workspaceId/transactions',
  attachUserId,
  requireWorkspaceOwnership,
  asyncRoute(async (req, res) => {
    await ensureLedgerSchema(pool);
    const { rows } = await pool.query(
      `SELECT transaction_id, user_id, amount, allocation_bucket, transaction_type,
              status, metadata, workspace_id, transaction_timestamp
       FROM ledger_transactions
       WHERE user_id = $1 AND workspace_id = $2
       ORDER BY transaction_timestamp DESC
       LIMIT 100`,
      [req.userId, req.activeWorkspaceId]
    );
    return res.json({
      workspace: {
        id: req.workspace.id,
        kind: req.workspace.kind,
        tier_code: req.workspace.tier_code
      },
      transactions: rows
    });
  })
);

/**
 * Create a workspace-scoped ledger entry.
 * BUSINESS rejects LEG; PERSONAL allows 6 buckets. Amount required for single-bucket posts.
 * POST /api/mod_ledger/workspaces/:workspaceId/transactions
 */
async function writeManualEntry(req, res, db) {
    const validated = validateLedgerEntryPayload(req.workspace, req.body);
    if (!validated.ok) {
      return res.status(validated.status || 400).json({
        error: validated.error,
        code: validated.code || undefined
      });
    }

    const transactionType = String(
      (req.body && (req.body.transaction_type || req.body.transactionType)) || 'MANUAL'
    ).slice(0, 50);

    if (require('../mod_workspaces/businessLedger').RESERVED_TYPES.has(transactionType.trim().toUpperCase())) {
      return res.status(400).json({
        error: 'Use the Business deposit, Owner\'s Draw, intercompany transfer, cash sweep, or reversal action to record this entry.'
      });
    }

    if (validated.normalized) {
      // Percent map → one educational meta row (no fund movement)
      const { rows } = await db.query(
        `INSERT INTO ledger_transactions (
           user_id, amount, allocation_bucket, transaction_type, status, metadata, workspace_id
         ) VALUES ($1, $2, $3, $4, 'COMPLETED', $5::jsonb, $6)
         RETURNING transaction_id, user_id, amount, allocation_bucket, transaction_type,
                   status, metadata, workspace_id, transaction_timestamp`,
        [
          req.userId,
          0,
          req.workspace.kind === 'BUSINESS' ? 'NEC' : 'NEC',
          transactionType,
          JSON.stringify({
            allocations: validated.normalized,
            memo: req.body && req.body.memo ? String(req.body.memo).slice(0, 500) : null
          }),
          req.activeWorkspaceId
        ]
      );
      return res.status(201).json({ transaction: rows[0], workspaceId: req.activeWorkspaceId });
    }

    const { rows } = await db.query(
      `INSERT INTO ledger_transactions (
         user_id, amount, allocation_bucket, transaction_type, status, metadata, workspace_id
       ) VALUES ($1, $2, $3, $4, 'COMPLETED', $5::jsonb, $6)
       RETURNING transaction_id, user_id, amount, allocation_bucket, transaction_type,
                 status, metadata, workspace_id, transaction_timestamp`,
      [
        req.userId,
        Number(validated.amount).toFixed(2),
        validated.bucket,
        transactionType,
        JSON.stringify({
          memo: req.body && req.body.memo ? String(req.body.memo).slice(0, 500) : null
        }),
        req.activeWorkspaceId
      ]
    );

    return res.status(201).json({
      transaction: rows[0],
      workspaceId: req.activeWorkspaceId
    });
}

router.post(
  '/workspaces/:workspaceId/transactions',
  attachUserId,
  requireWorkspaceOwnership,
  asyncRoute(async (req, res) => {
    await ensureLedgerSchema(pool);

    const { subsidiaryBlock } = require('../../lib/holdingWorkspaces');
    const fullWorkspace = await pool.query(
      'SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2',
      [req.workspace.id, req.userId]
    );
    const workspace = fullWorkspace.rows[0];

    if (!workspace || workspace.is_subsidiary !== true) {
      return writeManualEntry(req, res, pool);
    }

    // Serialize subsidiary entries with cancellation, detachment, and other hierarchy changes.
    const client = await pool.connect();
    let result;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [req.userId]);
      const locked = await client.query(
        'SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2 FOR UPDATE',
        [req.workspace.id, req.userId]
      );
      if (!locked.rows[0]) {
        result = { status: 404, body: { error: 'Workspace not found.' } };
      } else {
        const blocked = await subsidiaryBlock(client, locked.rows[0]);
        if (blocked) {
          result = { status: 409, body: { error: blocked, code: 'SUBSIDIARY_READ_ONLY' } };
        } else {
          const captured = {
            status(code) { this.code = code; return this; },
            json(body) { result = { status: this.code, body }; return this; }
          };
          await writeManualEntry(req, captured, client);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
    return res.status(result.status).json(result.body);
  })
);

async function healthCheck() {
  try {
    await ensureLedgerSchema(pool);
    await pool.query('SELECT 1 FROM user_accounts LIMIT 1');
    return { status: 'healthy' };
  } catch (err) {
    return { status: 'unhealthy', error: err.message };
  }
}

module.exports = {
  metadata: {
    name: 'FACTS Ledger',
    version: '1.0.0',
    defaultEnabled: true
  },
  routes: router,
  healthCheck,
  ensureLedgerSchema,
  BUCKETS,
  ACCOUNT_BUCKETS
};
