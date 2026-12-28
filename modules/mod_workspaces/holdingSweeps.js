'use strict';

const crypto = require('crypto');
const { holdingActive } = require('../../lib/holdingWorkspaces');
const { balances, fail, uuid, cents, memo, requireFunds } = require('./businessLedger');
const { buildRollup } = require('./intercompanyTransfers');

// Reserves stands in for the requested Profit / Reserve bucket.
const DEFAULT_BUCKET = 'RES';
const SWEEP_BUCKETS = ['RES', 'NEC'];
const MAX_CENTS = 999999999999;
const MAX_ITEMS = 25;

function sweepBucket(value) {
  if (value === undefined || value === null) return DEFAULT_BUCKET;
  const bucket = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!SWEEP_BUCKETS.includes(bucket)) fail(400, 'Sweep bucket must be Reserves (RES) or Operations (NEC).');
  return bucket;
}

function ruleFor(row) {
  return {
    enabled: row ? row.enabled === true : true,
    bucket: row ? row.bucket : DEFAULT_BUCKET,
    retainCents: row ? Number(row.retain_cents) : 0,
    saved: Boolean(row)
  };
}

function eligibleCents(rule, available) {
  if (!rule.enabled) return 0;
  return Math.min(MAX_CENTS, Math.max(0, available - rule.retainCents));
}

function sweepCalculation(rule, available, amount) {
  return {
    version: 'holding_cash_sweep_v1',
    basis: 'available_above_retained',
    bucket: rule.bucket,
    available_cents: available,
    retain_cents: rule.retainCents,
    amount_cents: amount,
    rule_source: rule.saved ? 'saved' : 'default',
    rounding: { method: 'floor_remainder_to_operations', adjustment_bucket: 'NEC', adjustment_cents: 0 }
  };
}

function rejectSchedule(body) {
  if (['schedule', 'scheduled', 'automatic', 'cron', 'frequency', 'recurring'].some((k) => body[k] !== undefined)) {
    fail(400, 'Holding company cash sweeps are manual only.');
  }
}

function registerHoldingSweeps(router, { pool, requireSession, transfers }) {
  const { requireAdmin, readOnly, ownedHolding, ensureAudit, audit, write, requireGroup, recordTransfer, reverseTransfer } = transfers;

  const route = (fn) => transfers.route(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT to_regclass('public.holding_sweep_rules') IS NOT NULL
          AND to_regclass('public.holding_sweep_runs') IS NOT NULL
          AND to_regclass('public.holding_sweep_items') IS NOT NULL AS ready`
    );
    if (!rows[0].ready) {
      fail(503, 'Holding company cash sweeps are unavailable until the required database update is applied.', {
        code: 'MIGRATION_REQUIRED'
      });
    }
    return fn(req, res);
  });

  function requireActive(parent) {
    if (!holdingActive(parent)) fail(409, 'An active holding company is required.', { code: 'HOLDING_INACTIVE' });
  }

  function requireSubsidiary(workspaces, holdingId, subsidiaryId) {
    const parent = requireGroup(workspaces, holdingId, subsidiaryId, holdingId);
    if (subsidiaryId === parent.id) {
      fail(400, 'Cash sweeps move funds from an attached subsidiary into the holding company.', { code: 'SWEEP_SOURCE_INVALID' });
    }
    return parent;
  }

  async function attached(db, ownerId, holdingId) {
    const { rows } = await db.query(
      `SELECT id, name FROM workspaces
        WHERE owner_user_id = $1 AND kind = 'BUSINESS' AND is_subsidiary IS TRUE
          AND parent_workspace_id = $2 AND status = 'ACTIVE'
        ORDER BY created_at, id`,
      [ownerId, holdingId]
    );
    return rows;
  }

  async function rules(db, ownerId, holdingId, lock = false) {
    const { rows } = await db.query(
      `SELECT * FROM holding_sweep_rules WHERE owner_user_id = $1 AND holding_workspace_id = $2
        ORDER BY subsidiary_workspace_id ${lock ? 'FOR UPDATE' : ''}`,
      [ownerId, holdingId]
    );
    return new Map(rows.map((r) => [r.subsidiary_workspace_id, r]));
  }

  async function loadSweeps(db, ownerId, holdingId, sweepId) {
    const params = [ownerId, holdingId];
    if (sweepId) params.push(sweepId);
    const { rows: runs } = await db.query(
      `SELECT id, holding_workspace_id, total_cents, item_count, memo, created_at
         FROM holding_sweep_runs
        WHERE owner_user_id = $1 AND holding_workspace_id = $2 ${sweepId ? 'AND id = $3' : ''}
        ORDER BY created_at DESC, id
        LIMIT 100`,
      params
    );
    if (!runs.length) return [];
    const { rows: items } = await db.query(
      `SELECT i.id, i.sweep_id, i.subsidiary_workspace_id, w.name AS subsidiary_name, i.transfer_id,
              i.bucket, i.available_cents, i.retain_cents, i.amount_cents,
              t.from_ledger_entry_id, t.to_ledger_entry_id,
              r.transaction_id AS reversed_by, r.transaction_timestamp AS reversed_at
         FROM holding_sweep_items i
         JOIN intercompany_transfers t ON t.id = i.transfer_id AND t.owner_user_id = i.owner_user_id
         JOIN workspaces w ON w.id = i.subsidiary_workspace_id AND w.owner_user_id = i.owner_user_id
         LEFT JOIN ledger_transactions r ON r.reverses_transaction_id = t.from_ledger_entry_id
        WHERE i.owner_user_id = $1 AND i.sweep_id = ANY($2::uuid[])
        ORDER BY w.created_at, w.id`,
      [ownerId, runs.map((r) => r.id)]
    );
    return runs.map((run) => {
      const own = items.filter((i) => i.sweep_id === run.id).map((i) => ({
        ...i,
        available_cents: Number(i.available_cents),
        retain_cents: Number(i.retain_cents),
        amount_cents: Number(i.amount_cents)
      }));
      const reversed = own.filter((i) => i.reversed_by).length;
      return {
        ...run,
        total_cents: Number(run.total_cents),
        status: reversed === 0 ? 'RECORDED' : reversed === own.length ? 'REVERSED' : 'PARTIALLY_REVERSED',
        items: own
      };
    });
  }

  router.get('/holdings/:workspaceId/sweeps', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const result = await readOnly(async (db) => {
      const parent = await ownedHolding(db, req.userId, id);
      const active = holdingActive(parent);
      let configured = [];
      if (active) {
        const saved = await rules(db, req.userId, id);
        configured = (await attached(db, req.userId, id)).map((w) => ({
          subsidiaryId: w.id, name: w.name, ...ruleFor(saved.get(w.id))
        }));
      }
      return { active, rules: configured, sweeps: await loadSweeps(db, req.userId, id) };
    });
    return res.json({ success: true, defaultBucket: DEFAULT_BUCKET, buckets: SWEEP_BUCKETS, ...result });
  }));

  router.get('/holdings/:workspaceId/sweeps/preview', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const result = await readOnly(async (db) => {
      const parent = await ownedHolding(db, req.userId, id);
      requireActive(parent);
      const saved = await rules(db, req.userId, id);
      const subsidiaries = [];
      for (const w of await attached(db, req.userId, id)) {
        const rule = ruleFor(saved.get(w.id));
        const available = (await balances(db, w.id))[rule.bucket];
        subsidiaries.push({
          subsidiaryId: w.id, name: w.name, ...rule,
          availableCents: available, eligibleCents: eligibleCents(rule, available)
        });
      }
      return {
        holding: { id: parent.id, name: parent.name },
        subsidiaries,
        totalEligibleCents: subsidiaries.reduce((sum, s) => sum + s.eligibleCents, 0)
      };
    });
    return res.json({ success: true, readOnly: true, ...result });
  }));

  router.get('/holdings/:workspaceId/sweeps/summary', requireSession, route(async (req, res) => {
    const id = uuid(req.params.workspaceId);
    const rollup = await readOnly(async (db) => {
      await ownedHolding(db, req.userId, id);
      return buildRollup(db, id, req.userId);
    });
    return res.json({ success: true, readOnly: true, holding: rollup.holding, summary: rollup.sweepSummary });
  }));

  router.get('/admin/holdings/:workspaceId/sweeps/summary', requireSession, route(async (req, res) => {
    await requireAdmin(req.userId);
    const id = uuid(req.params.workspaceId);
    const rollup = await readOnly(async (db) => {
      const { rows } = await db.query('SELECT owner_user_id FROM workspaces WHERE id = $1', [id]);
      if (!rows[0]) fail(404, 'Workspace not found.');
      return buildRollup(db, id, rows[0].owner_user_id);
    });
    return res.json({ success: true, readOnly: true, adminView: true, holding: rollup.holding, summary: rollup.sweepSummary });
  }));

  router.post('/holdings/:workspaceId/sweeps/rules/:subsidiaryId', requireSession, route(async (req, res) => {
    const holdingId = uuid(req.params.workspaceId);
    const subsidiaryId = uuid(req.params.subsidiaryId, 'subsidiaryId');
    const body = req.body || {};
    rejectSchedule(body);
    const bucket = sweepBucket(body.bucket);
    const retain = body.retainCents === undefined || body.retainCents === null ? 0 : cents(body.retainCents, 'retainCents', true);
    const enabled = body.enabled === undefined ? true : body.enabled;
    if (typeof enabled !== 'boolean') fail(400, 'enabled must be true or false.');

    await ensureAudit();
    const client = await pool.connect();
    let saved;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [req.userId]);
      const locked = await client.query(
        `SELECT * FROM workspaces WHERE owner_user_id = $1
          ORDER BY CASE kind WHEN 'BUSINESS' THEN 0 ELSE 1 END, id
          FOR UPDATE`,
        [req.userId]
      );
      requireSubsidiary(new Map(locked.rows.map((w) => [w.id, w])), holdingId, subsidiaryId);
      const previous = ruleFor((await rules(client, req.userId, holdingId, true)).get(subsidiaryId));
      const { rows } = await client.query(
        `INSERT INTO holding_sweep_rules (owner_user_id, holding_workspace_id, subsidiary_workspace_id, enabled, bucket, retain_cents)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (holding_workspace_id, subsidiary_workspace_id)
         DO UPDATE SET enabled = EXCLUDED.enabled, bucket = EXCLUDED.bucket,
                       retain_cents = EXCLUDED.retain_cents, updated_at = NOW()
         RETURNING *`,
        [req.userId, holdingId, subsidiaryId, enabled, bucket, retain]
      );
      saved = ruleFor(rows[0]);
      await audit(client, req, subsidiaryId, 'HOLDING_SWEEP_RULE_SAVED', {
        holding_workspace_id: holdingId, subsidiary_workspace_id: subsidiaryId, previous, rule: saved
      });
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
    return res.json({ success: true, rule: { subsidiaryId, ...saved } });
  }));

  router.post('/holdings/:workspaceId/sweeps', requireSession, route(async (req, res) => {
    const holdingId = uuid(req.params.workspaceId);
    const body = req.body || {};
    rejectSchedule(body);
    if (['toWorkspaceId', 'to_workspace_id', 'destinationWorkspaceId'].some((k) => body[k] !== undefined)) {
      fail(400, 'Cash sweeps always go to the holding company.');
    }
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_ITEMS) {
      fail(400, `items must list 1 to ${MAX_ITEMS} subsidiaries from the sweep preview.`);
    }
    const items = body.items.map((item) => {
      if (!item || typeof item !== 'object') fail(400, 'Each sweep item must be an object.');
      return {
        subsidiaryId: uuid(item.subsidiaryId, 'subsidiaryId'),
        amountCents: cents(item.amountCents),
        bucket: sweepBucket(item.bucket)
      };
    }).sort((x, y) => (x.subsidiaryId < y.subsidiaryId ? -1 : 1));
    if (new Set(items.map((i) => i.subsidiaryId)).size !== items.length) {
      fail(400, 'Each subsidiary can appear only once in a cash sweep.');
    }
    const note = memo(body.memo);

    return write(req, res, 'holding_cash_sweep', { holdingWorkspaceId: holdingId, items, memo: note },
      async (client, workspaces, idem) => {
        for (const item of items) requireSubsidiary(workspaces, holdingId, item.subsidiaryId);
        const saved = await rules(client, req.userId, holdingId, true);
        const planned = [];
        for (const item of items) {
          const available = await balances(client, item.subsidiaryId);
          requireFunds(available, { [item.bucket]: item.amountCents });
          const rule = ruleFor(saved.get(item.subsidiaryId));
          const eligible = eligibleCents(rule, available[rule.bucket]);
          if (rule.bucket !== item.bucket || eligible !== item.amountCents) {
            fail(409, 'The sweep preview is out of date. Preview the sweep again before recording it.', {
              code: 'SWEEP_PREVIEW_STALE', subsidiaryId: item.subsidiaryId, bucket: rule.bucket, eligibleCents: eligible
            });
          }
          planned.push({ ...item, rule, available: available[rule.bucket] });
        }

        const sweepId = crypto.randomUUID();
        const totalCents = planned.reduce((sum, p) => sum + p.amountCents, 0);
        await client.query(
          `INSERT INTO holding_sweep_runs (id, owner_user_id, holding_workspace_id, total_cents, item_count, idempotency_key, memo)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [sweepId, req.userId, holdingId, totalCents, planned.length, idem.key, note]
        );
        const recorded = [];
        for (const [index, p] of planned.entries()) {
          const calc = sweepCalculation(p.rule, p.available, p.amountCents);
          const transfer = await recordTransfer(client, req, {
            holdingId, fromId: p.subsidiaryId, toId: holdingId, amount: p.amountCents, bucket: p.bucket, note,
            idem: index === 0 ? idem : {},
            // The slash keeps these internal keys apart from keys users can submit.
            transferKeyValue: `holding-sweep/${sweepId}/${index}`,
            sweep: { sweep_id: sweepId, sweep_calculation: calc }
          });
          await client.query(
            `INSERT INTO holding_sweep_items (
               sweep_id, owner_user_id, subsidiary_workspace_id, transfer_id, bucket,
               available_cents, retain_cents, amount_cents
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [sweepId, req.userId, p.subsidiaryId, transfer.id, p.bucket, p.available, p.rule.retainCents, p.amountCents]
          );
          recorded.push({ subsidiary_workspace_id: p.subsidiaryId, transfer_id: transfer.id, calculation: calc });
        }
        await audit(client, req, holdingId, 'HOLDING_SWEEP_RECORDED', {
          sweep_id: sweepId, holding_workspace_id: holdingId, total_cents: totalCents, items: recorded
        });
        const [sweep] = await loadSweeps(client, req.userId, holdingId, sweepId);
        return { success: true, sweep };
      },
      async (client, entry) => {
        const [sweep] = await loadSweeps(client, req.userId, holdingId, entry.metadata && entry.metadata.sweep_id);
        if (!sweep) fail(409, 'The original cash sweep is missing.');
        return { success: true, sweep };
      });
  }));

  router.post('/holdings/:workspaceId/sweeps/:sweepId/reverse', requireSession, route(async (req, res) => {
    const holdingId = uuid(req.params.workspaceId);
    const sweepId = uuid(req.params.sweepId, 'sweepId');
    const body = req.body || {};
    if (['amountCents', 'amount_cents', 'amount', 'items', 'subsidiaryId', 'transferId'].some((k) => body[k] !== undefined)) {
      fail(400, 'Cash sweeps can only be reversed in full.');
    }
    const reason = memo(body.memo);

    async function findSweep(client) {
      const [sweep] = await loadSweeps(client, req.userId, holdingId, sweepId);
      if (!sweep) fail(404, 'Cash sweep not found.');
      return sweep;
    }

    return write(req, res, 'reverse_holding_cash_sweep', { holdingWorkspaceId: holdingId, sweepId, memo: reason },
      async (client, workspaces, idem) => {
        const sweep = await findSweep(client);
        const { rows: linked } = await client.query(
          `SELECT * FROM intercompany_transfers
            WHERE id = ANY($1::uuid[]) AND owner_user_id = $2 AND holding_workspace_id = $3
            ORDER BY from_workspace_id FOR UPDATE`,
          [sweep.items.map((i) => i.transfer_id), req.userId, holdingId]
        );
        if (linked.length !== sweep.item_count || linked.some((t) => t.to_workspace_id !== holdingId)) {
          fail(409, 'The original cash sweep transfers are incomplete.');
        }
        for (const t of linked) requireSubsidiary(workspaces, holdingId, t.from_workspace_id);
        if (sweep.status !== 'RECORDED') {
          fail(409, sweep.status === 'REVERSED'
            ? 'This cash sweep has already been reversed.'
            : 'Part of this cash sweep was already reversed. Reverse the remaining transfers individually.',
          { code: 'ALREADY_REVERSED' });
        }
        const reversals = [];
        for (const [index, t] of linked.entries()) {
          const r = await reverseTransfer(client, req, workspaces, holdingId, t, reason, index === 0 ? idem : {});
          reversals.push({
            transfer_id: t.id,
            from_reversal_entry_id: r.fromReversal.transaction_id,
            to_reversal_entry_id: r.toReversal.transaction_id
          });
        }
        await audit(client, req, holdingId, 'HOLDING_SWEEP_REVERSED', {
          sweep_id: sweepId, holding_workspace_id: holdingId, total_cents: sweep.total_cents, reversals
        });
        return { success: true, sweep: await findSweep(client) };
      },
      async (client) => ({ success: true, sweep: await findSweep(client) }));
  }));
}

module.exports = { registerHoldingSweeps, DEFAULT_BUCKET, SWEEP_BUCKETS };
