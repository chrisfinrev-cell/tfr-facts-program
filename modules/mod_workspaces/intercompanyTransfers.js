'use strict';

const crypto = require('crypto');
const { holdingEnabled, hierarchyReady, holdingActive } = require('../../lib/holdingWorkspaces');
const { userIsAdminAccount } = require('../../config/adminAccess');
const {
  balances, SIGNS, BUSINESS, fail, uuid, cents, memo, zero,
  entryAllocations, requireFunds, migrated, same, insertEntry
} = require('./businessLedger');

const INTERCOMPANY_TYPES = new Set([
  'INTERCOMPANY_OUT', 'INTERCOMPANY_IN', 'INTERCOMPANY_OUT_REVERSAL', 'INTERCOMPANY_IN_REVERSAL'
]);

function total(map) {
  return BUSINESS.reduce((sum, key) => sum + (map[key] || 0), 0);
}

function businessOnly(map) {
  const out = {};
  for (const key of BUSINESS) out[key] = map[key] || 0;
  return out;
}

function singleBucket(bucket, amount) {
  return { ...zero(), [bucket]: amount };
}

function calculation(bucket, amount) {
  return {
    version: 'intercompany_transfer_v1',
    basis: 'single_bucket',
    bucket,
    amount_cents: amount,
    rounding: {
      method: 'floor_remainder_to_operations',
      floored_cents: singleBucket(bucket, amount),
      adjustment_bucket: 'NEC',
      adjustment_cents: 0
    },
    allocations: singleBucket(bucket, amount)
  };
}

function transferKey(req) {
  const body = req.body || {};
  const header = req.headers && req.headers['idempotency-key'];
  const supplied = [body.idempotency_key, body.idempotencyKey, header].filter((v) => v !== undefined);
  if (supplied.some((v) => v !== supplied[0])) {
    fail(400, 'The idempotency keys in the request must match.');
  }
  const key = supplied[0];
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) {
    fail(400, 'idempotency_key is required and must contain 1 to 128 letters, numbers, or _ . : - characters.');
  }
  return key;
}

function bucketInput(value) {
  if (value === undefined || value === null) return 'NEC';
  const bucket = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!BUSINESS.includes(bucket)) fail(400, 'bucket must be a Business bucket (LEG not allowed).');
  return bucket;
}

function archiveReason(parent, child) {
  if (!child.parent_workspace_id) return 'Detached subsidiary';
  if (!holdingActive(parent)) return 'Holding company inactive';
  if (child.status !== 'ACTIVE') return 'Subsidiary inactive';
  return null;
}

async function buildRollup(db, parentId, ownerId) {
  const { rows: workspaces } = await db.query(
    `SELECT id, owner_user_id, name, kind, status, holding_tier, holding_status,
            parent_workspace_id, is_subsidiary, created_at
       FROM workspaces
      WHERE owner_user_id = $1 AND kind = 'BUSINESS'
      ORDER BY CASE WHEN is_subsidiary IS TRUE THEN 1 ELSE 0 END, created_at, id`,
    [ownerId]
  );
  const parent = workspaces.find((w) => w.id === parentId);
  if (!parent || parent.holding_tier !== 'business_holding' || parent.is_subsidiary === true) {
    fail(409, 'This workspace is not a holding company.', { code: 'NOT_HOLDING_COMPANY' });
  }
  const subsidiaries = workspaces.filter((w) =>
    w.is_subsidiary === true && (w.parent_workspace_id === parent.id || !w.parent_workspace_id));
  const group = [parent, ...subsidiaries];
  const ids = group.map((w) => w.id);

  const { rows: entries } = await db.query(
    `SELECT transaction_id, workspace_id, amount, allocation_bucket, transaction_type,
            metadata, reverses_transaction_id
       FROM ledger_transactions
      WHERE workspace_id = ANY($1::uuid[]) AND user_id = $2 AND status = 'COMPLETED'
        AND transaction_type = ANY($3::text[])`,
    [ids, ownerId, Object.keys(SIGNS)]
  );

  const byWorkspace = new Map(ids.map((id) => [id, { balances: zero(), inflow: 0, outflow: 0, intercompanyNet: 0 }]));
  for (const entry of entries) {
    const target = byWorkspace.get(entry.workspace_id);
    const allocations = entryAllocations(entry);
    const sign = SIGNS[entry.transaction_type];
    const amount = total(allocations);
    for (const key of BUSINESS) target.balances[key] += sign * allocations[key];
    if (sign > 0) target.inflow += amount;
    else target.outflow += amount;
    if (INTERCOMPANY_TYPES.has(entry.transaction_type)) target.intercompanyNet += sign * amount;
  }

  const describe = (w, reason) => {
    const data = byWorkspace.get(w.id);
    return {
      id: w.id,
      name: w.name,
      role: w.id === parent.id ? 'parent' : 'subsidiary',
      status: w.status,
      balances: businessOnly(data.balances),
      totalCents: total(data.balances),
      intercompanyNetCents: data.intercompanyNet,
      ...(reason ? { archivedReason: reason } : {})
    };
  };

  const entities = [describe(parent)];
  const archived = [];
  for (const child of subsidiaries) {
    const reason = archiveReason(parent, child);
    if (reason) archived.push(describe(child, reason));
    else entities.push(describe(child));
  }

  const included = new Set(entities.map((e) => e.id));
  const consolidated = zero();
  let inflow = 0;
  let outflow = 0;
  for (const entity of entities) {
    const data = byWorkspace.get(entity.id);
    for (const key of BUSINESS) consolidated[key] += data.balances[key];
    inflow += data.inflow;
    outflow += data.outflow;
  }

  // Pair internal entries from ledger metadata. Only pairs with both sides in the
  // consolidated group are eliminated.
  const reversed = new Set(entries.filter((e) => e.reverses_transaction_id).map((e) => e.reverses_transaction_id));
  const pairs = new Map();
  for (const entry of entries) {
    if (entry.transaction_type !== 'INTERCOMPANY_OUT' && entry.transaction_type !== 'INTERCOMPANY_IN') continue;
    const transferId = entry.metadata && entry.metadata.transfer_id;
    if (!transferId) fail(409, 'An existing intercompany entry has no transfer reference.');
    const pair = pairs.get(transferId) || {};
    pair[entry.transaction_type] = entry;
    pairs.set(transferId, pair);
  }
  let eliminated = 0;
  let eliminatedCount = 0;
  let archivedNet = 0;
  const sweepRuns = new Set();
  const sweeps = {
    sweepCount: 0, transferCount: 0, sweptCents: 0, reversedCents: 0, netCents: 0,
    byBucket: { RES: 0, NEC: 0 }, subsidiaries: []
  };
  const sweptBy = new Map();
  for (const pair of pairs.values()) {
    const out = pair.INTERCOMPANY_OUT;
    const incoming = pair.INTERCOMPANY_IN;
    if (!out || !incoming) fail(409, 'An existing intercompany transfer is incomplete.');
    const amount = total(entryAllocations(out));
    if (amount !== total(entryAllocations(incoming))) fail(409, 'An existing intercompany transfer does not balance.');
    const outReversed = reversed.has(out.transaction_id);
    if (outReversed !== reversed.has(incoming.transaction_id)) {
      fail(409, 'An existing intercompany reversal is incomplete.');
    }
    const sweepId = out.metadata && out.metadata.sweep_id;
    if (sweepId) {
      sweepRuns.add(sweepId);
      sweeps.transferCount += 1;
      sweeps.sweptCents += amount;
      const sub = sweptBy.get(out.workspace_id) || {
        id: out.workspace_id,
        name: (group.find((w) => w.id === out.workspace_id) || {}).name || '',
        archived: !included.has(out.workspace_id),
        sweptCents: 0, reversedCents: 0, netCents: 0
      };
      sub.sweptCents += amount;
      if (outReversed) {
        sweeps.reversedCents += amount;
        sub.reversedCents += amount;
      } else {
        sweeps.netCents += amount;
        sub.netCents += amount;
        const bucket = out.allocation_bucket;
        sweeps.byBucket[bucket] = (sweeps.byBucket[bucket] || 0) + amount;
      }
      sweptBy.set(out.workspace_id, sub);
    }
    if (outReversed) continue;
    const fromIn = included.has(out.workspace_id);
    const toIn = included.has(incoming.workspace_id);
    if (fromIn && toIn) {
      eliminated += amount;
      eliminatedCount += 1;
    } else if (fromIn) {
      archivedNet -= amount;
    } else if (toIn) {
      archivedNet += amount;
    }
  }

  // Remove both sides of every internal pair, including reversed pairs, from the
  // combined activity totals.
  let internalActivity = 0;
  for (const pair of pairs.values()) {
    const out = pair.INTERCOMPANY_OUT;
    const incoming = pair.INTERCOMPANY_IN;
    if (included.has(out.workspace_id) && included.has(incoming.workspace_id)) {
      internalActivity += total(entryAllocations(out)) * (reversed.has(out.transaction_id) ? 2 : 1);
    }
  }

  sweeps.sweepCount = sweepRuns.size;
  sweeps.subsidiaries = group.filter((w) => sweptBy.has(w.id)).map((w) => sweptBy.get(w.id));

  const archivedBalances = zero();
  for (const entity of archived) {
    for (const key of BUSINESS) archivedBalances[key] += entity.balances[key];
  }

  return {
    holding: {
      id: parent.id,
      name: parent.name,
      ownerUserId: Number(parent.owner_user_id),
      status: parent.status,
      holdingStatus: parent.holding_status,
      active: holdingActive(parent)
    },
    entities,
    consolidated: {
      balances: businessOnly(consolidated),
      operatingTotalCents: total(consolidated),
      operationsBucketCents: consolidated.NEC
    },
    intercompanyEliminated: {
      amountCents: eliminated,
      transferCount: eliminatedCount,
      combinedInflowBeforeCents: inflow,
      combinedOutflowBeforeCents: outflow,
      combinedInflowAfterCents: inflow - internalActivity,
      combinedOutflowAfterCents: outflow - internalActivity,
      netWithArchivedCents: archivedNet
    },
    sweepSummary: sweeps,
    archived: {
      entities: archived,
      balances: businessOnly(archivedBalances),
      totalCents: total(archivedBalances)
    }
  };
}

function registerIntercompanyTransfers(router, { pool, requireSession, asyncRoute }) {
  const route = (fn) => asyncRoute(async (req, res) => {
    try {
      if (!holdingEnabled()) fail(404, 'Holding companies are not enabled.', { code: 'HOLDING_DISABLED' });
      const ready = (await hierarchyReady(pool)) && (await migrated(pool)) &&
        (await pool.query(`SELECT to_regclass('public.intercompany_transfers') IS NOT NULL AS ready`)).rows[0].ready;
      if (!ready) {
        fail(503, 'Holding rollups and intercompany transfers are unavailable until the required database update is applied.', {
          code: 'MIGRATION_REQUIRED'
        });
      }
      await fn(req, res);
    } catch (err) {
      if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message, ...err.extra });
      throw err;
    }
  });

  async function requireAdmin(userId) {
    const { rows } = await pool.query('SELECT to_jsonb(u) AS data FROM users u WHERE id = $1', [userId]);
    if (!rows[0] || !userIsAdminAccount(rows[0].data)) fail(403, 'Administrator access is required.');
  }

  async function readOnly(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async function ownedHolding(db, userId, id) {
    const { rows } = await db.query('SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2', [id, userId]);
    if (!rows[0]) fail(404, 'Workspace not found.');
    if (rows[0].kind !== 'BUSINESS' || rows[0].holding_tier !== 'business_holding' || rows[0].is_subsidiary === true) {
      fail(409, 'This workspace is not a holding company.', { code: 'NOT_HOLDING_COMPANY' });
    }
    return rows[0];
  }

  router.get('/holdings/:workspaceId/rollup', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const rollup = await readOnly(async (db) => {
      await ownedHolding(db, req.userId, id);
      return buildRollup(db, id, req.userId);
    });
    return res.json({ success: true, readOnly: true, ...rollup });
  }));

  router.get('/admin/holdings/:workspaceId/rollup', requireSession, route(async (req, res) => {
    await requireAdmin(req.userId);
    const id = uuid(req.params.workspaceId);
    const rollup = await readOnly(async (db) => {
      const { rows } = await db.query('SELECT owner_user_id FROM workspaces WHERE id = $1', [id]);
      if (!rows[0]) fail(404, 'Workspace not found.');
      return buildRollup(db, id, rows[0].owner_user_id);
    });
    return res.json({ success: true, readOnly: true, adminView: true, ...rollup });
  }));

  async function history(db, ownerId, holdingId, workspaceId) {
    const params = [ownerId, holdingId];
    let filter = '';
    if (workspaceId) {
      params.push(workspaceId);
      filter = 'AND (t.from_workspace_id = $3 OR t.to_workspace_id = $3)';
    }
    const { rows } = await db.query(
      `SELECT t.id, t.holding_workspace_id, t.from_workspace_id, t.to_workspace_id,
              t.amount_cents, t.bucket, t.from_ledger_entry_id, t.to_ledger_entry_id,
              t.memo, t.created_at, f.name AS from_name, d.name AS to_name,
              o.metadata ->> 'sweep_id' AS sweep_id,
              r.transaction_id AS reversed_by, r.transaction_timestamp AS reversed_at
         FROM intercompany_transfers t
         JOIN workspaces f ON f.id = t.from_workspace_id AND f.owner_user_id = t.owner_user_id
         JOIN workspaces d ON d.id = t.to_workspace_id AND d.owner_user_id = t.owner_user_id
         LEFT JOIN ledger_transactions o ON o.transaction_id = t.from_ledger_entry_id AND o.user_id = t.owner_user_id
         LEFT JOIN ledger_transactions r ON r.reverses_transaction_id = t.from_ledger_entry_id
        WHERE t.owner_user_id = $1 AND t.holding_workspace_id = $2 ${filter}
        ORDER BY t.created_at DESC, t.id
        LIMIT 100`,
      params
    );
    return rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
  }

  router.get('/holdings/:workspaceId/transfers', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const workspaceId = req.query.workspaceId ? uuid(req.query.workspaceId) : null;
    const transfers = await readOnly(async (db) => {
      await ownedHolding(db, req.userId, id);
      if (workspaceId) {
        const found = await db.query('SELECT 1 FROM workspaces WHERE id = $1 AND owner_user_id = $2', [workspaceId, req.userId]);
        if (!found.rows[0]) fail(404, 'Workspace not found.');
      }
      return history(db, req.userId, id, workspaceId);
    });
    return res.json({ success: true, transfers });
  }));

  async function ensureAudit() {
    const { rows } = await pool.query(`SELECT to_regclass('workspace_access_audit_logs') IS NOT NULL AS exists`);
    if (!rows[0].exists) await require('../../services/workspaceAudit').ensureAuditTable(pool);
  }

  async function audit(client, req, workspaceId, action, metadata) {
    await client.query(
      `INSERT INTO workspace_access_audit_logs (
         actor_user_id, attempted_workspace_id, workspace_owner_user_id,
         action, request_path, metadata
       ) VALUES ($1, $2, $1, $3, $4, $5::jsonb)`,
      [req.userId, workspaceId, action, String(req.originalUrl || '').slice(0, 2000), JSON.stringify(metadata)]
    );
  }

  // Shares the owner lock used by deposits, draws, and hierarchy changes.
  async function write(req, res, operation, request, execute, replay) {
    const key = transferKey(req);
    await ensureAudit();
    const client = await pool.connect();
    let result;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [req.userId]);
      const stored = { operation, ...request };
      const previous = await client.query(
        'SELECT * FROM ledger_transactions WHERE user_id = $1 AND idempotency_key = $2',
        [req.userId, key]
      );
      if (previous.rows[0]) {
        if (!same(previous.rows[0].idempotency_request, stored)) {
          fail(409, 'This idempotency key was already used for a different request.', { code: 'IDEMPOTENCY_CONFLICT' });
        }
        result = { status: 200, body: { ...(await replay(client, previous.rows[0])), replayed: true } };
      } else {
        const locked = await client.query(
          `SELECT * FROM workspaces WHERE owner_user_id = $1
            ORDER BY CASE kind WHEN 'BUSINESS' THEN 0 ELSE 1 END, id
            FOR UPDATE`,
          [req.userId]
        );
        const workspaces = new Map(locked.rows.map((w) => [w.id, w]));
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
    return res.status(result.status).json(result.body);
  }

  function requireGroup(workspaces, holdingId, fromId, toId) {
    const parent = workspaces.get(holdingId);
    if (!parent) fail(404, 'Workspace not found.');
    if (parent.kind !== 'BUSINESS' || parent.holding_tier !== 'business_holding' || parent.is_subsidiary === true) {
      fail(409, 'This workspace is not a holding company.', { code: 'NOT_HOLDING_COMPANY' });
    }
    if (!holdingActive(parent)) fail(409, 'An active holding company is required.', { code: 'HOLDING_INACTIVE' });
    for (const id of [fromId, toId]) {
      const w = workspaces.get(id);
      if (!w) fail(404, 'Workspace not found.');
      if (w.kind !== 'BUSINESS') {
        fail(403, 'Intercompany transfers are between Business workspaces. Use Owner\'s Draw for a Personal workspace.', {
          code: 'PERSONAL_NOT_ALLOWED'
        });
      }
      if (w.id !== parent.id && (w.is_subsidiary !== true || w.parent_workspace_id !== parent.id)) {
        fail(409, 'Both workspaces must be attached to this holding company.', { code: 'NOT_IN_HOLDING_GROUP' });
      }
      if (w.status !== 'ACTIVE') fail(409, 'Both Business workspaces must be active.', { code: 'WORKSPACE_INACTIVE' });
    }
    return parent;
  }

  function publicTransfer(row) {
    return { ...row, amount_cents: Number(row.amount_cents) };
  }

  // Writes one paired intercompany transfer. Callers hold the owner lock and
  // have already checked the holding group and the source balance.
  async function recordTransfer(client, req, { holdingId, fromId, toId, amount, bucket, note, idem = {}, transferKeyValue, sweep }) {
    const transferId = crypto.randomUUID();
    const calc = calculation(bucket, amount);
    const base = {
      bridge: 'intercompany',
      transfer_id: transferId,
      holding_workspace_id: holdingId,
      amount_cents: amount,
      bucket,
      allocations: calc.allocations,
      calculation: calc,
      memo: note,
      ...(sweep || {})
    };
    const out = await insertEntry(client, {
      userId: req.userId, amountCents: amount, bucket, type: 'INTERCOMPANY_OUT', workspaceId: fromId,
      metadata: { ...base, direction: 'out', counterpart_workspace_id: toId },
      ...idem
    });
    const incoming = await insertEntry(client, {
      userId: req.userId, amountCents: amount, bucket, type: 'INTERCOMPANY_IN', workspaceId: toId,
      metadata: { ...base, direction: 'in', counterpart_workspace_id: fromId }
    });
    const { rows } = await client.query(
      `INSERT INTO intercompany_transfers (
         id, owner_user_id, holding_workspace_id, from_workspace_id, to_workspace_id,
         amount_cents, bucket, from_ledger_entry_id, to_ledger_entry_id, idempotency_key, memo
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [transferId, req.userId, holdingId, fromId, toId, amount, bucket, out.transaction_id, incoming.transaction_id,
        transferKeyValue || idem.key, note]
    );
    await audit(client, req, fromId, 'INTERCOMPANY_TRANSFER_RECORDED', {
      transfer_id: transferId, holding_workspace_id: holdingId,
      from_workspace_id: fromId, to_workspace_id: toId,
      amount_cents: amount, bucket,
      from_ledger_entry_id: out.transaction_id, to_ledger_entry_id: incoming.transaction_id,
      calculation: calc,
      ...(sweep ? { sweep_id: sweep.sweep_id } : {})
    });
    return rows[0];
  }

  router.post('/holdings/:workspaceId/transfers', requireSession, route(async (req, res) => {
    const holdingId = uuid(req.params.workspaceId);
    const body = req.body || {};
    const fromId = uuid(body.fromWorkspaceId, 'fromWorkspaceId');
    const toId = uuid(body.toWorkspaceId, 'toWorkspaceId');
    if (fromId === toId) fail(400, 'Choose two different Business workspaces.');
    const amount = cents(body.amountCents);
    const bucket = bucketInput(body.bucket);
    const note = memo(body.memo);
    const request = { holdingWorkspaceId: holdingId, fromWorkspaceId: fromId, toWorkspaceId: toId, amountCents: amount, bucket, memo: note };

    return write(req, res, 'intercompany_transfer', request, async (client, workspaces, idem) => {
      requireGroup(workspaces, holdingId, fromId, toId);
      requireFunds(await balances(client, fromId), { [bucket]: amount });
      const transfer = await recordTransfer(client, req, { holdingId, fromId, toId, amount, bucket, note, idem });
      return { success: true, transfer: publicTransfer(transfer) };
    }, async (client, entry) => {
      const { rows } = await client.query(
        'SELECT * FROM intercompany_transfers WHERE from_ledger_entry_id = $1 AND owner_user_id = $2',
        [entry.transaction_id, req.userId]
      );
      if (!rows[0]) fail(409, 'The original intercompany transfer is missing.');
      return { success: true, transfer: publicTransfer(rows[0]) };
    });
  }));

  async function reverseTransfer(client, req, workspaces, holdingId, transfer, reason, idem = {}) {
    requireGroup(workspaces, holdingId, transfer.from_workspace_id, transfer.to_workspace_id);
    const amount = Number(transfer.amount_cents);
    const { rows } = await client.query(
      'SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[]) AND user_id = $2 FOR UPDATE',
      [[transfer.from_ledger_entry_id, transfer.to_ledger_entry_id], req.userId]
    );
    const out = rows.find((r) => r.transaction_id === transfer.from_ledger_entry_id);
    const incoming = rows.find((r) => r.transaction_id === transfer.to_ledger_entry_id);
    const valid = (entry, type, workspaceId) => entry && entry.transaction_type === type &&
      entry.workspace_id === workspaceId && entry.status === 'COMPLETED' &&
      entryAllocations(entry)[transfer.bucket] === amount && total(entryAllocations(entry)) === amount;
    if (!valid(out, 'INTERCOMPANY_OUT', transfer.from_workspace_id) ||
        !valid(incoming, 'INTERCOMPANY_IN', transfer.to_workspace_id)) {
      fail(409, 'The original intercompany ledger entries are incomplete.');
    }
    const already = await client.query(
      'SELECT 1 FROM ledger_transactions WHERE reverses_transaction_id = ANY($1::uuid[])',
      [[out.transaction_id, incoming.transaction_id]]
    );
    if (already.rows[0]) fail(409, 'This intercompany transfer has already been reversed.', { code: 'ALREADY_REVERSED' });

    // The original destination returns the funds.
    requireFunds(await balances(client, transfer.to_workspace_id), { [transfer.bucket]: amount });
    const calc = calculation(transfer.bucket, amount);
    const sweep = out.metadata && out.metadata.sweep_id ? { sweep_id: out.metadata.sweep_id } : {};
    const reverse = (entry, direction, counterpart, extra = {}) => insertEntry(client, {
      userId: req.userId,
      amountCents: amount,
      bucket: transfer.bucket,
      type: `${entry.transaction_type}_REVERSAL`,
      workspaceId: entry.workspace_id,
      reverses: entry.transaction_id,
      metadata: {
        bridge: 'intercompany',
        transfer_id: transfer.id,
        holding_workspace_id: holdingId,
        direction,
        counterpart_workspace_id: counterpart,
        reverses_transaction_id: entry.transaction_id,
        original_transaction_type: entry.transaction_type,
        amount_cents: amount,
        bucket: transfer.bucket,
        allocations: calc.allocations,
        calculation: calc,
        memo: reason,
        ...sweep
      },
      ...extra
    });
    const fromReversal = await reverse(out, 'in', transfer.to_workspace_id, idem);
    const toReversal = await reverse(incoming, 'out', transfer.from_workspace_id);
    await audit(client, req, transfer.to_workspace_id, 'INTERCOMPANY_TRANSFER_REVERSED', {
      transfer_id: transfer.id, holding_workspace_id: holdingId,
      from_workspace_id: transfer.from_workspace_id, to_workspace_id: transfer.to_workspace_id,
      amount_cents: amount, bucket: transfer.bucket,
      from_reversal_entry_id: fromReversal.transaction_id, to_reversal_entry_id: toReversal.transaction_id,
      calculation: calc,
      ...sweep
    });
    return { fromReversal, toReversal };
  }

  router.post('/holdings/:workspaceId/transfers/:transferId/reverse', requireSession, route(async (req, res) => {
    const holdingId = uuid(req.params.workspaceId);
    const transferId = uuid(req.params.transferId, 'transferId');
    const body = req.body || {};
    if (['amountCents', 'amount_cents', 'amount'].some((k) => body[k] !== undefined)) {
      fail(400, 'Intercompany transfers can only be reversed in full.');
    }
    const reason = memo(body.memo);

    async function findTransfer(client) {
      const { rows } = await client.query(
        'SELECT * FROM intercompany_transfers WHERE id = $1 AND owner_user_id = $2 AND holding_workspace_id = $3',
        [transferId, req.userId, holdingId]
      );
      if (!rows[0]) fail(404, 'Intercompany transfer not found.');
      return rows[0];
    }

    return write(req, res, 'reverse_intercompany_transfer', { holdingWorkspaceId: holdingId, transferId, memo: reason },
      async (client, workspaces, idem) => {
        const transfer = await findTransfer(client);
        const { fromReversal, toReversal } = await reverseTransfer(client, req, workspaces, holdingId, transfer, reason, idem);
        return { success: true, transferId, fromReversal, toReversal };
      },
      async (client, entry) => {
        const transfer = await findTransfer(client);
        const { rows } = await client.query(
          'SELECT * FROM ledger_transactions WHERE reverses_transaction_id = $1 AND user_id = $2',
          [transfer.to_ledger_entry_id, req.userId]
        );
        const { idempotency_key: _k, idempotency_request: _r, ...fromReversal } = entry;
        return { success: true, transferId, fromReversal, toReversal: rows[0] || null };
      });
  }));

  return { route, requireAdmin, readOnly, ownedHolding, ensureAudit, audit, write, requireGroup, recordTransfer, reverseTransfer };
}

module.exports = { registerIntercompanyTransfers, buildRollup };
