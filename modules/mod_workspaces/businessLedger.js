'use strict';

const crypto = require('crypto');
const { ensureWorkspaceSchema, BUSINESS_BUCKETS, PERSONAL_BUCKETS } = require('../../lib/workspaceProvisioner');
const { ensureLedgerSchema } = require('../mod_ledger/schema');
const { subsidiaryBlock } = require('../../lib/holdingWorkspaces');
const { previewPresetSplit, splitCentsByPercents, ALLOWED_PRESET_CODES } = require('../../utils/businessIndustryPresets');
const { splitPersonalBuckets, pctConfigFromBucketRow } = require('../../utils/splitPersonalBuckets');

const BUSINESS = ['NEC', 'VEL', 'RES', 'GRO', 'LIF'];
const ALL = [...BUSINESS, 'LEG'];
const MAX_CENTS = 999999999999; // NUMERIC(12,2)
const SIGNS = Object.freeze({
  BUSINESS_DEPOSIT: 1,
  BUSINESS_OPENING_BALANCE: 1,
  BUSINESS_DEPOSIT_REVERSAL: -1,
  BUSINESS_OPENING_BALANCE_REVERSAL: -1,
  OWNER_DRAW_OUT: -1,
  OWNER_DRAW_OUT_REVERSAL: 1,
  OWNER_DRAW_IN: 1,
  OWNER_DRAW_IN_REVERSAL: -1,
  INTERCOMPANY_OUT: -1,
  INTERCOMPANY_OUT_REVERSAL: 1,
  INTERCOMPANY_IN: 1,
  INTERCOMPANY_IN_REVERSAL: -1
});
const RESERVED_TYPES = new Set(Object.keys(SIGNS));

function fail(status, message, extra = {}) {
  const err = new Error(message);
  err.httpStatus = status;
  err.extra = extra;
  throw err;
}

function uuid(value, name = 'workspaceId') {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) {
    fail(400, `${name} must be a valid UUID.`);
  }
  return s;
}

function cents(value, name = 'amountCents', allowZero = false) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
      value < (allowZero ? 0 : 1) || value > MAX_CENTS) {
    fail(400, `${name} must be ${allowZero ? 'a non-negative' : 'a positive'} integer number of cents no greater than ${MAX_CENTS}.`);
  }
  return value;
}

function memo(value) {
  if (value == null) return null;
  if (typeof value !== 'string') fail(400, 'memo must be text.');
  if (value.length > 500) fail(400, 'memo must be at most 500 characters.');
  return value;
}

function idempotencyKey(req) {
  const body = req.body || {};
  const header = req.headers && req.headers['idempotency-key'];
  const key = body.idempotencyKey !== undefined ? body.idempotencyKey : header;
  if (body.idempotencyKey !== undefined && header !== undefined && body.idempotencyKey !== header) {
    fail(400, 'The idempotency key in the body and header must match.');
  }
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) {
    fail(400, 'idempotencyKey is required and must contain 1 to 128 letters, numbers, or _ . : - characters.');
  }
  return key;
}

function zero() {
  return { NEC: 0, VEL: 0, RES: 0, GRO: 0, LIF: 0, LEG: 0 };
}

function entryAllocations(row) {
  const meta = row.metadata || {};
  const out = zero();
  const amount = Math.round(Number(row.amount) * 100);
  if (row.transaction_type === 'OWNER_DRAW_OUT') {
    const bucket = row.allocation_bucket;
    if (!ALL.includes(bucket)) fail(409, 'An existing Owner\'s Draw has an invalid source bucket.');
    out[bucket] = amount;
    return out;
  }
  let allocations = meta.allocations;
  if (Array.isArray(allocations)) {
    const mapped = {};
    for (const item of allocations) {
      const bucket = item && (item.bucket_code || item.bucket);
      if (bucket) mapped[String(bucket).toUpperCase()] = Number(item.amount_cents);
    }
    allocations = mapped;
  }
  if (!allocations || typeof allocations !== 'object') {
    fail(409, 'An existing ledger entry has no bucket allocation.');
  }
  let sum = 0;
  for (const key of ALL) {
    const value = Number(allocations[key] || 0);
    if (!Number.isSafeInteger(value) || value < 0) fail(409, 'An existing ledger entry has an invalid allocation.');
    out[key] = value;
    sum += value;
  }
  if (sum !== amount) fail(409, 'An existing ledger entry does not match its bucket allocations.');
  return out;
}

async function balances(db, workspaceId) {
  const { rows } = await db.query(
    `SELECT transaction_id, amount, allocation_bucket, transaction_type, metadata
       FROM ledger_transactions
      WHERE workspace_id = $1 AND status = 'COMPLETED'
        AND transaction_type = ANY($2::text[])`,
    [workspaceId, Object.keys(SIGNS)]
  );
  const result = zero();
  for (const row of rows) {
    const allocations = entryAllocations(row);
    for (const key of ALL) result[key] += SIGNS[row.transaction_type] * allocations[key];
  }
  return result;
}

function requireFunds(available, allocations) {
  for (const key of ALL) {
    if ((allocations[key] || 0) > available[key]) {
      fail(409, `Insufficient balance in ${key}.`, {
        code: 'INSUFFICIENT_FUNDS',
        bucket: key,
        availableCents: available[key]
      });
    }
  }
}

async function migrated(db) {
  const { rows } = await db.query(
    `SELECT
       (SELECT count(*)::int FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'ledger_transactions'
           AND column_name IN ('idempotency_key', 'idempotency_request', 'reverses_transaction_id')) AS columns,
       to_regclass('public.idx_ledger_user_idempotency_key') IS NOT NULL AS key_index,
       to_regclass('public.idx_ledger_reverses_transaction') IS NOT NULL AS reversal_index,
       (to_regclass('workspaces') IS NOT NULL
        AND to_regclass('workspace_bucket_configs') IS NOT NULL
        AND to_regclass('owner_draw_transfers') IS NOT NULL) AS workspace_tables`
  );
  return rows[0].columns === 3 && rows[0].key_index && rows[0].reversal_index &&
    rows[0].workspace_tables !== false;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = canonical(value[key]);
      return out;
    }, {});
  }
  return value;
}

function same(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

async function insertEntry(client, e) {
  const { rows } = await client.query(
    `INSERT INTO ledger_transactions (
       user_id, amount, allocation_bucket, transaction_type, status, metadata,
       workspace_id, idempotency_key, idempotency_request, reverses_transaction_id
     ) VALUES ($1, $2, $3, $4, 'COMPLETED', $5::jsonb, $6, $7, $8::jsonb, $9)
     RETURNING transaction_id, user_id, amount, allocation_bucket, transaction_type,
               status, metadata, workspace_id, transaction_timestamp, reverses_transaction_id`,
    [
      e.userId,
      (e.amountCents / 100).toFixed(2),
      e.bucket || 'NEC',
      e.type,
      JSON.stringify(e.metadata),
      e.workspaceId,
      e.key || null,
      e.key ? JSON.stringify(e.request) : null,
      e.reverses || null
    ]
  );
  return rows[0];
}

async function readConfig(db, workspaceId) {
  const { rows } = await db.query(
    `SELECT nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
       FROM workspace_bucket_configs WHERE workspace_id = $1`,
    [workspaceId]
  );
  return rows[0] || null;
}

function allocationVersion(workspace, cfg) {
  const data = {
    preset: workspace.industry_preset_code || 'standard_business',
    config: workspace.preset_config || {},
    buckets: cfg ? pctConfigFromBucketRow(cfg) : null
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
}

function depositInput(body) {
  const hasAmount = body.amountCents !== undefined && body.amountCents !== null;
  const hasGross = body.grossCents !== undefined && body.grossCents !== null;
  if (hasAmount === hasGross) fail(400, 'Provide either amountCents or grossCents.');
  return hasGross
    ? { grossCents: cents(body.grossCents, 'grossCents') }
    : { amountCents: cents(body.amountCents) };
}

async function calculateDeposit(db, workspace, input) {
  const cfg = await readConfig(db, workspace.id);
  const preset = workspace.industry_preset_code || 'standard_business';
  const config = workspace.preset_config || {};
  const version = allocationVersion(workspace, cfg);

  try {
    if (config.custom_allocation === true) {
      if (input.grossCents !== undefined) {
        fail(400, 'Gross sales input requires a saved Franchisor preset without a custom allocation.');
      }
      if (!cfg) fail(409, 'The saved custom allocation is missing.');
      return calculateSaved(cfg, input, version, preset, config, 'custom_allocation');
    }

    if (!ALLOWED_PRESET_CODES.includes(preset)) fail(409, 'The saved industry preset is unknown.');

    // A workspace that was never assigned a preset uses its saved bucket row.
    // This preserves any saved allocation that differs from the standard preset.
    if (preset === 'standard_business' && cfg) {
      const pct = pctConfigFromBucketRow(cfg);
      const standard = pctConfigFromBucketRow(BUSINESS_BUCKETS);
      if (!same(pct, standard)) {
        if (input.grossCents !== undefined) fail(400, 'grossCents is supported only for the Franchisor preset.');
        return calculateSaved(cfg, input, version, preset, config, 'saved_allocation');
      }
    }

    const preview = input.grossCents !== undefined
      ? previewPresetSplit(preset, config, undefined, { grossCents: input.grossCents })
      : previewPresetSplit(preset, config, input.amountCents);
    return {
      amountCents: cents(preview.depositCents, 'depositCents'),
      version,
      allocations: preview.allocations,
      snapshot: {
        industry_preset_code: preset,
        preset_config: config,
        source: 'preset',
        bucket_percentages: pctConfigFromBucketRow(preview.buckets),
        calculation: preview.audit
      }
    };
  } catch (err) {
    if (err.httpStatus) throw err;
    fail(400, err.message);
  }
}

function calculateSaved(cfg, input, version, preset, config, source) {
  const pct = pctConfigFromBucketRow(cfg);
  if (pct.LEG !== 0) fail(409, 'Business allocations must keep Legacy at zero.');
  const allocations = {
    ...splitCentsByPercents(input.amountCents, ALL.map((key) => ({ key, pct: pct[key] }))),
    LEG: 0
  };
  const floored = zero();
  for (const key of ALL) {
    floored[key] = Number(BigInt(input.amountCents) * BigInt(Math.round(pct[key] * 100)) / 10000n);
  }
  return {
    amountCents: input.amountCents,
    version,
    allocations,
    snapshot: {
      industry_preset_code: preset,
      preset_config: config,
      source,
      bucket_percentages: pct,
      calculation: {
        version: 'business_custom_v1',
        basis: 'deposit',
        components: { ...config },
        rounding: {
          method: 'floor_remainder_to_operations',
          floored_cents: floored,
          adjustment_bucket: 'NEC',
          adjustment_cents: input.amountCents - ALL.reduce((s, k) => s + floored[k], 0)
        },
        allocations
      }
    }
  };
}

function registerBusinessLedger(router, { pool, requireSession, asyncRoute }) {
  const route = (fn) => asyncRoute(async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message, ...err.extra });
      throw err;
    }
  });

  let initializing = null;

  async function prepare(write) {
    // Existing migrated databases need no DDL. Repeated concurrent DDL can fail
    // when several dashboard requests initialize the same indexes.
    let ready = await migrated(pool);
    if (!ready) {
      if (!initializing) {
        initializing = (async () => {
          await ensureWorkspaceSchema(pool);
          await ensureLedgerSchema(pool);
        })().finally(() => { initializing = null; });
      }
      await initializing;
      ready = await migrated(pool);
    }
    if (write && !ready) {
      fail(503, 'Business deposits and Owner\'s Draw are unavailable until the required database update is applied.', {
        code: 'MIGRATION_REQUIRED'
      });
    }
    return ready;
  }

  async function lockWorkspaces(client, userId, ids) {
    const { rows } = await client.query(
      `SELECT * FROM workspaces
        WHERE id = ANY($1::uuid[]) AND owner_user_id = $2
        ORDER BY CASE kind WHEN 'BUSINESS' THEN 0 ELSE 1 END, id
        FOR UPDATE`,
      [ids, userId]
    );
    const map = new Map(rows.map((w) => [w.id, w]));
    for (const id of ids) {
      if (!map.has(id)) fail(404, 'Workspace not found.');
    }
    return map;
  }

  function active(workspace, kind) {
    if (kind && workspace.kind !== kind) {
      fail(403, kind === 'BUSINESS'
        ? 'This action requires a Business workspace.'
        : 'The destination must be a Personal workspace.');
    }
    if (workspace.status !== 'ACTIVE') {
      fail(409, `${workspace.kind === 'BUSINESS' ? 'Business' : 'Personal'} workspace must be active.`);
    }
  }

  async function owned(db, userId, id) {
    const { rows } = await db.query(
      'SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2',
      [id, userId]
    );
    if (!rows[0]) fail(404, 'Workspace not found.');
    return rows[0];
  }

  // Serialize all ledger operations for one owner, including retries that reuse a key.
  async function write(req, res, operation, request, workspaceIds, execute, replay) {
    const key = idempotencyKey(req);
    await prepare(true);
    const client = await pool.connect();
    let result;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [req.userId]);
      const previous = await client.query(
        `SELECT * FROM ledger_transactions
          WHERE user_id = $1 AND idempotency_key = $2`,
        [req.userId, key]
      );
      const stored = { operation, ...request };
      if (previous.rows[0]) {
        if (!same(previous.rows[0].idempotency_request, stored)) {
          fail(409, 'This idempotency key was already used for a different request.', {
            code: 'IDEMPOTENCY_CONFLICT'
          });
        }
        result = { status: 200, body: { ...(await replay(client, previous.rows[0])), replayed: true } };
      } else {
        const workspaces = await lockWorkspaces(client, req.userId, workspaceIds);
        for (const workspace of workspaces.values()) {
          const blocked = await subsidiaryBlock(client, workspace);
          if (blocked) fail(409, blocked, { code: 'SUBSIDIARY_READ_ONLY' });
        }
        const body = await execute(client, workspaces, { key, request: stored });
        result = { status: 201, body };
      }
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
    if (result.status === 201 && result.body.switchedTo && req.session) {
      req.session.activeWorkspaceId = result.body.switchedTo;
    }
    return res.status(result.status).json(result.body);
  }

  async function depositHistory(db, workspaceId, ready) {
    if (!ready) return [];
    const { rows } = await db.query(
      `SELECT t.transaction_id, t.amount, t.transaction_type, t.metadata,
              t.workspace_id, t.transaction_timestamp, t.reverses_transaction_id,
              r.transaction_id AS reversed_by
         FROM ledger_transactions t
         LEFT JOIN ledger_transactions r ON r.reverses_transaction_id = t.transaction_id
        WHERE t.workspace_id = $1
          AND t.transaction_type IN (
            'BUSINESS_DEPOSIT', 'BUSINESS_OPENING_BALANCE',
            'BUSINESS_DEPOSIT_REVERSAL', 'BUSINESS_OPENING_BALANCE_REVERSAL'
          )
        ORDER BY t.transaction_timestamp DESC, t.transaction_id
        LIMIT 100`,
      [workspaceId]
    );
    return rows;
  }

  async function drawHistory(db, userId, workspaceId, ready) {
    const params = [userId];
    let filter = '';
    if (workspaceId) {
      params.push(workspaceId);
      filter = 'AND (d.business_workspace_id = $2 OR d.personal_workspace_id = $2)';
    }
    const reverseSelect = ready
      ? `(SELECT r.transaction_id FROM ledger_transactions r
           WHERE r.reverses_transaction_id = d.business_ledger_entry_id) AS reversed_by`
      : 'NULL::uuid AS reversed_by';
    const { rows } = await db.query(
      `SELECT d.*, b.name AS business_name, p.name AS personal_name,
              pi.metadata -> 'allocations' AS personal_allocations,
              ${reverseSelect}
         FROM owner_draw_transfers d
         JOIN workspaces b ON b.id = d.business_workspace_id
         JOIN workspaces p ON p.id = d.personal_workspace_id
         LEFT JOIN ledger_transactions pi ON pi.transaction_id = d.personal_ledger_entry_id
        WHERE d.initiator_user_id = $1
          AND b.owner_user_id = $1 AND p.owner_user_id = $1
          ${filter}
        ORDER BY d.executed_at DESC, d.id
        LIMIT 100`,
      params
    );
    return rows;
  }

  router.get('/owner-draw/history', requireSession, route(async (req, res) => {
    const ready = await prepare(false);
    const workspaceId = req.query.workspaceId ? uuid(req.query.workspaceId) : null;
    if (workspaceId) await owned(pool, req.userId, workspaceId);
    return res.json({ transfers: await drawHistory(pool, req.userId, workspaceId, ready) });
  }));

  router.get('/:workspaceId/business-ledger', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const ready = await prepare(false);
    const workspace = await owned(pool, req.userId, id);
    const blocked = await subsidiaryBlock(pool, workspace);
    let intercompany;
    if (workspace.holding_tier || workspace.is_subsidiary === true) {
      intercompany = (await pool.query(
        `SELECT t.transaction_id, t.amount, t.allocation_bucket, t.transaction_type,
                t.transaction_timestamp, t.metadata ->> 'memo' AS memo,
                t.metadata ->> 'sweep_id' AS sweep_id,
                c.name AS counterpart_name
           FROM ledger_transactions t
           LEFT JOIN workspaces c
             ON c.id::text = t.metadata ->> 'counterpart_workspace_id' AND c.owner_user_id = $2
          WHERE t.workspace_id = $1 AND t.user_id = $2 AND t.status = 'COMPLETED'
            AND t.transaction_type IN ('INTERCOMPANY_OUT', 'INTERCOMPANY_IN',
                                       'INTERCOMPANY_OUT_REVERSAL', 'INTERCOMPANY_IN_REVERSAL')
          ORDER BY t.transaction_timestamp DESC, t.transaction_id
          LIMIT 100`,
        [id, req.userId]
      )).rows;
    }
    return res.json({
      ...(intercompany ? { intercompany } : {}),
      workspace: {
        id: workspace.id, name: workspace.name, kind: workspace.kind, status: workspace.status,
        ...(blocked ? { readOnlyReason: blocked } : {})
      },
      ready,
      balances: await balances(pool, id),
      deposits: workspace.kind === 'BUSINESS' ? await depositHistory(pool, id, ready) : [],
      transfers: await drawHistory(pool, req.userId, id, ready)
    });
  }));

  router.post('/:workspaceId/deposits/preview', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const input = depositInput(req.body || {});
    await prepare(false);
    const workspace = await owned(pool, req.userId, id);
    active(workspace, 'BUSINESS');
    const blocked = await subsidiaryBlock(pool, workspace);
    if (blocked) fail(409, blocked, { code: 'SUBSIDIARY_READ_ONLY' });
    const result = await calculateDeposit(pool, workspace, input);
    return res.json({ success: true, ...result });
  }));

  const replayEntry = async (_client, entry) => ({
    success: true,
    transaction: {
      transaction_id: entry.transaction_id,
      user_id: entry.user_id,
      amount: entry.amount,
      allocation_bucket: entry.allocation_bucket,
      transaction_type: entry.transaction_type,
      status: entry.status,
      metadata: entry.metadata,
      workspace_id: entry.workspace_id,
      transaction_timestamp: entry.transaction_timestamp,
      reverses_transaction_id: entry.reverses_transaction_id
    }
  });

  router.post('/:workspaceId/deposits', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const body = req.body || {};
    const input = depositInput(body);
    const note = memo(body.memo);
    const expected = body.allocationVersion == null ? null : body.allocationVersion;
    if (expected !== null && typeof expected !== 'string') fail(400, 'allocationVersion must be text.');
    const request = { workspaceId: id, ...input, memo: note, allocationVersion: expected };
    return write(req, res, 'deposit', request, [id], async (client, map, idem) => {
      const workspace = map.get(id);
      active(workspace, 'BUSINESS');
      const result = await calculateDeposit(client, workspace, input);
      if (expected !== null && expected !== result.version) {
        fail(409, 'The saved allocation changed. Preview the deposit again before recording it.', {
          code: 'ALLOCATION_CHANGED'
        });
      }
      const transaction = await insertEntry(client, {
        userId: req.userId,
        amountCents: result.amountCents,
        type: 'BUSINESS_DEPOSIT',
        workspaceId: id,
        metadata: { ...result.snapshot, amount_cents: result.amountCents, allocations: result.allocations, memo: note },
        ...idem
      });
      return { success: true, transaction };
    }, replayEntry);
  }));

  router.post('/:workspaceId/opening-balance', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const body = req.body || {};
    const input = body.allocations;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail(400, 'allocations must contain opening balances in cents for Business buckets.');
    }
    for (const key of Object.keys(input)) {
      if (!BUSINESS.includes(key)) fail(400, `Unsupported Business bucket "${key}".`);
    }
    const allocations = zero();
    for (const key of BUSINESS) {
      allocations[key] = input[key] === undefined ? 0 : cents(input[key], key, true);
    }
    const total = cents(ALL.reduce((s, k) => s + allocations[k], 0), 'total');
    const note = memo(body.memo);
    return write(req, res, 'opening_balance', { workspaceId: id, allocations, memo: note }, [id],
      async (client, map, idem) => {
        const workspace = map.get(id);
        active(workspace, 'BUSINESS');
        const existing = await client.query(
          `SELECT t.transaction_id FROM ledger_transactions t
            WHERE t.workspace_id = $1 AND t.transaction_type = 'BUSINESS_OPENING_BALANCE'
              AND NOT EXISTS (
                SELECT 1 FROM ledger_transactions r
                 WHERE r.reverses_transaction_id = t.transaction_id
              )`,
          [id]
        );
        if (existing.rows[0]) fail(409, 'This Business workspace already has an opening balance.');
        const transaction = await insertEntry(client, {
          userId: req.userId,
          amountCents: total,
          type: 'BUSINESS_OPENING_BALANCE',
          workspaceId: id,
          metadata: {
            source: 'owner_entered_opening_balance',
            amount_cents: total,
            allocations,
            rounding: { method: 'none', adjustment_bucket: 'NEC', adjustment_cents: 0 },
            memo: note
          },
          ...idem
        });
        return { success: true, transaction };
      }, replayEntry);
  }));

  router.post('/owner-draw', requireSession, route(async (req, res) => {
    const body = req.body || {};
    if (!body.businessWorkspaceId || !body.personalWorkspaceId) {
      fail(400, 'businessWorkspaceId and personalWorkspaceId are required.');
    }
    const businessId = uuid(body.businessWorkspaceId, 'businessWorkspaceId');
    const personalId = uuid(body.personalWorkspaceId, 'personalWorkspaceId');
    const amount = cents(body.amountCents);
    const source = body.sourceBusinessBucket == null
      ? 'NEC'
      : String(body.sourceBusinessBucket).trim().toUpperCase();
    if (!BUSINESS.includes(source)) {
      fail(400, 'sourceBusinessBucket must be a Business bucket (LEG not allowed).');
    }
    const note = memo(body.memo);
    const request = { businessWorkspaceId: businessId, personalWorkspaceId: personalId, amountCents: amount, sourceBusinessBucket: source, memo: note };

    return write(req, res, 'owner_draw', request, [businessId, personalId], async (client, map, idem) => {
      const business = map.get(businessId);
      const personal = map.get(personalId);
      active(business, 'BUSINESS');
      active(personal, 'PERSONAL');
      const linkedBusinessId = business.is_subsidiary === true
        ? business.parent_workspace_id
        : business.id;
      if (!linkedBusinessId || personal.sponsored_by_workspace_id !== linkedBusinessId) {
        fail(409, 'Personal workspace is not linked to this Business workspace.');
      }
      const available = await balances(client, businessId);
      requireFunds(available, { [source]: amount });

      const cfg = (await readConfig(client, personalId)) || PERSONAL_BUCKETS;
      const personalAllocations = splitPersonalBuckets(amount, pctConfigFromBucketRow(cfg));
      const out = await insertEntry(client, {
        userId: req.userId,
        amountCents: amount,
        bucket: source,
        type: 'OWNER_DRAW_OUT',
        workspaceId: businessId,
        metadata: {
          bridge: 'owner_draw',
          direction: 'out',
          counterpart_workspace_id: personalId,
          amount_cents: amount,
          memo: note
        },
        ...idem
      });
      const incoming = await insertEntry(client, {
        userId: req.userId,
        amountCents: amount,
        bucket: 'LIF',
        type: 'OWNER_DRAW_IN',
        workspaceId: personalId,
        metadata: {
          bridge: 'owner_draw',
          direction: 'in',
          counterpart_workspace_id: businessId,
          amount_cents: amount,
          entry_type: 'INCOME_INFLOW',
          allocations: personalAllocations,
          personal_bucket_percentages: pctConfigFromBucketRow(cfg),
          memo: note
        }
      });
      const transfer = await client.query(
        `INSERT INTO owner_draw_transfers (
           initiator_user_id, business_workspace_id, personal_workspace_id,
           amount_cents, source_business_bucket,
           business_ledger_entry_id, personal_ledger_entry_id, memo
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [req.userId, businessId, personalId, amount, source, out.transaction_id, incoming.transaction_id, note]
      );
      return {
        success: true,
        transfer: transfer.rows[0],
        switchedTo: personalId,
        message: 'Owner\'s Draw recorded. Viewing Personal workspace.'
      };
    }, async (client, entry) => {
      const { rows } = await client.query(
        'SELECT * FROM owner_draw_transfers WHERE business_ledger_entry_id = $1 AND initiator_user_id = $2',
        [entry.transaction_id, req.userId]
      );
      return {
        success: true,
        transfer: rows[0],
        switchedTo: personalId,
        message: 'Owner\'s Draw was already recorded.'
      };
    });
  }));

  async function reverseEntry(client, original, userId, reason, idem = {}) {
    const existing = await client.query(
      'SELECT transaction_id FROM ledger_transactions WHERE reverses_transaction_id = $1',
      [original.transaction_id]
    );
    if (existing.rows[0]) fail(409, 'This entry has already been reversed.');
    const allocations = entryAllocations(original);
    const amount = Math.round(Number(original.amount) * 100);
    return insertEntry(client, {
      userId,
      amountCents: amount,
      bucket: original.allocation_bucket,
      type: `${original.transaction_type}_REVERSAL`,
      workspaceId: original.workspace_id,
      reverses: original.transaction_id,
      metadata: {
        reverses_transaction_id: original.transaction_id,
        original_transaction_type: original.transaction_type,
        amount_cents: amount,
        allocations,
        memo: reason
      },
      ...idem
    });
  }

  router.post('/:workspaceId/deposits/:transactionId/reverse', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const transactionId = uuid(req.params.transactionId, 'transactionId');
    const reason = memo((req.body || {}).memo);
    return write(req, res, 'reverse_deposit', { workspaceId: id, transactionId, memo: reason }, [id],
      async (client, map, idem) => {
        active(map.get(id), 'BUSINESS');
        const { rows } = await client.query(
          `SELECT * FROM ledger_transactions
            WHERE transaction_id = $1 AND workspace_id = $2 AND user_id = $3
              AND transaction_type IN ('BUSINESS_DEPOSIT', 'BUSINESS_OPENING_BALANCE')
              AND status = 'COMPLETED'`,
          [transactionId, id, req.userId]
        );
        if (!rows[0]) fail(404, 'Deposit not found.');
        const original = rows[0];
        const already = await client.query(
          'SELECT 1 FROM ledger_transactions WHERE reverses_transaction_id = $1', [transactionId]
        );
        if (already.rows[0]) fail(409, 'This entry has already been reversed.');
        requireFunds(await balances(client, id), entryAllocations(original));
        const transaction = await reverseEntry(client, original, req.userId, reason, idem);
        return { success: true, transaction };
      }, replayEntry);
  }));

  router.post('/owner-draw/:transferId/reverse', requireSession, route(async (req, res) => {
    const transferId = uuid(req.params.transferId, 'transferId');
    const reason = memo((req.body || {}).memo);
    await prepare(true);
    const found = await pool.query(
      'SELECT * FROM owner_draw_transfers WHERE id = $1 AND initiator_user_id = $2',
      [transferId, req.userId]
    );
    if (!found.rows[0]) fail(404, 'Owner\'s Draw not found.');
    const initial = found.rows[0];
    const ids = [initial.business_workspace_id, initial.personal_workspace_id];

    return write(req, res, 'reverse_owner_draw', { transferId, memo: reason }, ids,
      async (client, map, idem) => {
        active(map.get(ids[0]), 'BUSINESS');
        active(map.get(ids[1]), 'PERSONAL');
        const { rows } = await client.query(
          `SELECT * FROM ledger_transactions
            WHERE transaction_id = ANY($1::uuid[]) AND user_id = $2`,
          [[initial.business_ledger_entry_id, initial.personal_ledger_entry_id].filter(Boolean), req.userId]
        );
        const out = rows.find((r) => r.transaction_id === initial.business_ledger_entry_id);
        const incoming = rows.find((r) => r.transaction_id === initial.personal_ledger_entry_id);
        if (!out || !incoming ||
            out.transaction_type !== 'OWNER_DRAW_OUT' || incoming.transaction_type !== 'OWNER_DRAW_IN' ||
            out.workspace_id !== ids[0] || incoming.workspace_id !== ids[1] ||
            out.status !== 'COMPLETED' || incoming.status !== 'COMPLETED') {
          fail(409, 'The original Owner\'s Draw ledger entries are incomplete.');
        }
        const already = await client.query(
          'SELECT 1 FROM ledger_transactions WHERE reverses_transaction_id = ANY($1::uuid[])',
          [[out.transaction_id, incoming.transaction_id]]
        );
        if (already.rows[0]) fail(409, 'This Owner\'s Draw has already been reversed.');
        requireFunds(await balances(client, ids[1]), entryAllocations(incoming));
        const businessReversal = await reverseEntry(client, out, req.userId, reason, idem);
        const personalReversal = await reverseEntry(client, incoming, req.userId, reason);
        return { success: true, transferId, businessReversal, personalReversal };
      },
      async (client, entry) => {
        const { rows } = await client.query(
          'SELECT * FROM ledger_transactions WHERE reverses_transaction_id = $1',
          [initial.personal_ledger_entry_id]
        );
        return {
          success: true,
          transferId,
          businessReversal: (await replayEntry(client, entry)).transaction,
          personalReversal: rows[0] || null
        };
      });
  }));
}

module.exports = {
  registerBusinessLedger, RESERVED_TYPES, balances, SIGNS, BUSINESS,
  fail, uuid, cents, memo, zero, entryAllocations, requireFunds, migrated, same, insertEntry
};
