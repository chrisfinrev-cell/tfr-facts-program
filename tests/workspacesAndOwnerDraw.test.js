'use strict';

/**
 * GET /api/workspaces + POST /api/workspaces/owner-draw
 * Adapted from draft (ESM / neon / ledger_entries) to FACTS:
 *  - CommonJS + in-memory pool mock (no Neon required)
 *  - ledger_transactions + metadata.allocations (no bucket_allocations table)
 *  - JWT userId claim (FACTS requireAuth / mod_workspaces resolveUserId)
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';
process.env.NODE_ENV = 'test';

const store = {
  users: new Map(),
  workspaces: new Map(),
  bucketConfigs: new Map(),
  transactions: new Map(),
  transfers: [],
  nextUserId: 9001
};

function clone(row) {
  return row ? JSON.parse(JSON.stringify(row)) : null;
}

function uuid() {
  return crypto.randomUUID();
}

async function handleQuery(sql, params) {
  const q = String(sql).replace(/\s+/g, ' ').trim();
  const p = params || [];

  if (/information_schema.columns/.test(q) && /idempotency_key/.test(q)) {
    return { rows: [{ columns: 3, key_index: true, reversal_index: true }], rowCount: 1 };
  }
  if (/pg_advisory_xact_lock/.test(q)) return { rows: [], rowCount: 1 };
  if (/SELECT \* FROM workspaces WHERE id = ANY/.test(q)) {
    const rows = p[0].map((id) => store.workspaces.get(String(id)))
      .filter((ws) => ws && Number(ws.owner_user_id) === Number(p[1]));
    return { rows: rows.map(clone), rowCount: rows.length };
  }
  if (/FROM ledger_transactions WHERE workspace_id = \$1 AND status = 'COMPLETED'/.test(q)) {
    const rows = [...store.transactions.values()].filter((t) => t.workspace_id === p[0] && p[1].includes(t.transaction_type));
    return { rows: rows.map(clone), rowCount: rows.length };
  }
  if (/INSERT INTO ledger_transactions/.test(q) && /idempotency_key/.test(q)) {
    const id = uuid();
    const row = {
      transaction_id: id,
      user_id: Number(p[0]),
      amount: p[1],
      allocation_bucket: p[2],
      transaction_type: p[3],
      status: 'COMPLETED',
      metadata: JSON.parse(p[4]),
      workspace_id: p[5]
    };
    store.transactions.set(id, row);
    return { rows: [clone(row)], rowCount: 1 };
  }

  if (/^BEGIN$/i.test(q) || /^COMMIT$/i.test(q) || /^ROLLBACK$/i.test(q)) {
    return { rows: [], rowCount: 0 };
  }
  if (/CREATE TABLE|CREATE INDEX|CREATE EXTENSION|CREATE TYPE|ALTER TABLE|DO \$\$/i.test(q)) {
    return { rows: [], rowCount: 0 };
  }
  if (/to_regclass/i.test(q)) {
    return {
      rows: [{
        workspaces: 'workspaces',
        workspace_bucket_configs: 'workspace_bucket_configs',
        owner_draw_transfers: 'owner_draw_transfers',
        ledger_transactions: 'ledger_transactions',
        user_accounts: 'user_accounts'
      }],
      rowCount: 1
    };
  }
  if (/SELECT 1 FROM (workspaces|ledger_transactions|user_accounts)/i.test(q)) {
    return { rows: [{ '?column?': 1 }], rowCount: 1 };
  }

  if (/INSERT INTO users/i.test(q)) {
    const id = store.nextUserId++;
    store.users.set(id, { id, email: p[0] });
    return { rows: [{ id }], rowCount: 1 };
  }
  if (/DELETE FROM users WHERE id/i.test(q)) {
    store.users.delete(Number(p[0]));
    return { rows: [], rowCount: 1 };
  }

  if (/INSERT INTO workspaces/i.test(q) && /BUSINESS/i.test(q)) {
    const id = uuid();
    const row = {
      id,
      owner_user_id: Number(p[0]),
      name: p[1] || 'Owner Draw Biz',
      kind: 'BUSINESS',
      tier_code: 'BUSINESS',
      status: 'ACTIVE',
      sponsored_by_workspace_id: null,
      elite_unlocked: false,
      plaid_unlocked: true,
      auto_mode_unlocked: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    store.workspaces.set(id, row);
    return { rows: [{ id }], rowCount: 1 };
  }

  if (/INSERT INTO workspaces/i.test(q) && /PERSONAL/i.test(q)) {
    const id = uuid();
    const row = {
      id,
      owner_user_id: Number(p[0]),
      name: 'Owner Draw Personal',
      kind: 'PERSONAL',
      sponsored_by_workspace_id: p[1],
      tier_code: 'INDIVIDUAL',
      elite_unlocked: false,
      plaid_unlocked: true,
      auto_mode_unlocked: false,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    store.workspaces.set(id, row);
    return { rows: [{ id }], rowCount: 1 };
  }

  if (/INSERT INTO workspace_bucket_configs/i.test(q)) {
    const workspaceId = String(p[0]);
    // Support either bound pcts ($2…$7) or SQL numeric literals after $1.
    let pcts = p.slice(1, 7).map(Number);
    if (pcts.length < 6 || pcts.some((n) => !Number.isFinite(n))) {
      const lit = q.match(/VALUES\s*\(\s*\$1\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i);
      pcts = lit
        ? lit.slice(1, 7).map(Number)
        : [50, 10, 10, 10, 10, 10];
    }
    store.bucketConfigs.set(workspaceId, {
      workspace_id: workspaceId,
      nec_pct: pcts[0],
      vel_pct: pcts[1],
      res_pct: pcts[2],
      gro_pct: pcts[3],
      lif_pct: pcts[4],
      leg_pct: pcts[5]
    });
    return { rows: [], rowCount: 1 };
  }

  if (/SELECT nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct\s+FROM workspace_bucket_configs WHERE workspace_id/i.test(q)) {
    const cfg = store.bucketConfigs.get(String(p[0]));
    return { rows: cfg ? [clone(cfg)] : [], rowCount: cfg ? 1 : 0 };
  }

  // routes/workspaces.js list (json_build_object AS buckets) — check before generic JOIN
  if (/json_build_object/i.test(q) && /FROM workspaces w/i.test(q)) {
    const uid = Number(p[0]);
    const rows = [];
    for (const ws of store.workspaces.values()) {
      if (Number(ws.owner_user_id) !== uid) continue;
      const cfg = store.bucketConfigs.get(ws.id) || {};
      rows.push({
        ...clone(ws),
        buckets: {
          nec_pct: cfg.nec_pct != null ? cfg.nec_pct : 50,
          vel_pct: cfg.vel_pct != null ? cfg.vel_pct : 10,
          res_pct: cfg.res_pct != null ? cfg.res_pct : 10,
          gro_pct: cfg.gro_pct != null ? cfg.gro_pct : 10,
          lif_pct: cfg.lif_pct != null ? cfg.lif_pct : 10,
          leg_pct: cfg.leg_pct != null
            ? cfg.leg_pct
            : (ws.kind === 'BUSINESS' ? 0 : 10)
        }
      });
    }
    rows.sort((a, b) => (a.kind === 'BUSINESS' ? 0 : 1) - (b.kind === 'BUSINESS' ? 0 : 1));
    return { rows, rowCount: rows.length };
  }

  if (/FROM workspaces w\s+LEFT JOIN workspace_bucket_configs/i.test(q) ||
      /FROM workspaces w LEFT JOIN workspace_bucket_configs/i.test(q)) {
    const uid = Number(p[0]);
    const rows = [];
    for (const ws of store.workspaces.values()) {
      if (Number(ws.owner_user_id) !== uid) continue;
      const cfg = store.bucketConfigs.get(ws.id) || {};
      rows.push({
        ...clone(ws),
        nec_pct: cfg.nec_pct,
        vel_pct: cfg.vel_pct,
        res_pct: cfg.res_pct,
        gro_pct: cfg.gro_pct,
        lif_pct: cfg.lif_pct,
        leg_pct: cfg.leg_pct
      });
    }
    rows.sort((a, b) => (a.kind === 'BUSINESS' ? 0 : 1) - (b.kind === 'BUSINESS' ? 0 : 1));
    return { rows, rowCount: rows.length };
  }

  if (/SELECT \* FROM workspaces WHERE id = \$1 AND owner_user_id = \$2 AND kind = 'BUSINESS'/i.test(q)) {
    const ws = store.workspaces.get(String(p[0]));
    if (!ws || Number(ws.owner_user_id) !== Number(p[1]) || ws.kind !== 'BUSINESS' || ws.status !== 'ACTIVE') {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [clone(ws)], rowCount: 1 };
  }

  if (/SELECT \* FROM workspaces WHERE id = \$1 AND owner_user_id = \$2 AND kind = 'PERSONAL'/i.test(q)) {
    const ws = store.workspaces.get(String(p[0]));
    if (!ws || Number(ws.owner_user_id) !== Number(p[1]) || ws.kind !== 'PERSONAL') {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [clone(ws)], rowCount: 1 };
  }

  if (/INSERT INTO ledger_transactions/i.test(q)) {
    const id = uuid();
    const meta = typeof p[3] === 'string' || typeof p[2] === 'string'
      ? JSON.parse(typeof p[3] === 'string' && q.includes('OWNER_DRAW_OUT') ? p[3] : (typeof p[2] === 'string' ? p[2] : p[3]))
      : {};
    // OUT: ($1 user, $2 amount, $3 bucket, $4 meta, $5 workspace)
    // IN:  ($1 user, $2 amount, $3 meta, $4 workspace) with bucket literal LIF
    const isOut = /OWNER_DRAW_OUT/i.test(q);
    const row = {
      transaction_id: id,
      user_id: Number(p[0]),
      amount: p[1],
      allocation_bucket: isOut ? p[2] : 'LIF',
      transaction_type: isOut ? 'OWNER_DRAW_OUT' : 'OWNER_DRAW_IN',
      status: 'COMPLETED',
      metadata: isOut
        ? (typeof p[3] === 'string' ? JSON.parse(p[3]) : p[3])
        : (typeof p[2] === 'string' ? JSON.parse(p[2]) : p[2]),
      workspace_id: isOut ? p[4] : p[3]
    };
    store.transactions.set(id, row);
    return { rows: [{ transaction_id: id }], rowCount: 1 };
  }

  if (/SELECT .+ FROM ledger_transactions WHERE transaction_id/i.test(q) ||
      /FROM ledger_transactions WHERE transaction_id/i.test(q)) {
    const row = store.transactions.get(String(p[0]));
    return { rows: row ? [clone(row)] : [], rowCount: row ? 1 : 0 };
  }

  if (/INSERT INTO owner_draw_transfers/i.test(q)) {
    const row = {
      id: uuid(),
      initiator_user_id: Number(p[0]),
      business_workspace_id: p[1],
      personal_workspace_id: p[2],
      amount_cents: Number(p[3]),
      source_business_bucket: p[4],
      business_ledger_entry_id: p[5],
      personal_ledger_entry_id: p[6],
      memo: p[7],
      executed_at: new Date().toISOString()
    };
    store.transfers.push(row);
    return { rows: [clone(row)], rowCount: 1 };
  }

  if (/DELETE FROM owner_draw_transfers/i.test(q)) {
    store.transfers = store.transfers.filter(
      (t) => t.business_workspace_id !== p[0] && t.personal_workspace_id !== p[1]
    );
    return { rows: [], rowCount: 1 };
  }
  if (/DELETE FROM ledger_transactions WHERE workspace_id/i.test(q)) {
    for (const [id, txn] of store.transactions) {
      if (txn.workspace_id === p[0] || txn.workspace_id === p[1]) {
        store.transactions.delete(id);
      }
    }
    return { rows: [], rowCount: 1 };
  }
  if (/DELETE FROM workspace_bucket_configs/i.test(q)) {
    store.bucketConfigs.delete(String(p[0]));
    if (p[1]) store.bucketConfigs.delete(String(p[1]));
    return { rows: [], rowCount: 1 };
  }
  if (/DELETE FROM workspaces WHERE owner_user_id/i.test(q)) {
    for (const [id, ws] of store.workspaces) {
      if (Number(ws.owner_user_id) === Number(p[0])) store.workspaces.delete(id);
    }
    return { rows: [], rowCount: 1 };
  }

  return { rows: [], rowCount: 0 };
}

const mockClient = {
  query: (sql, params) => handleQuery(sql, params),
  release() {}
};
const mockPool = {
  query: (sql, params) => handleQuery(sql, params),
  connect: async () => mockClient
};

const poolPath = require.resolve('../db/pool');
require.cache[poolPath] = {
  id: poolPath,
  filename: poolPath,
  loaded: true,
  exports: { pool: mockPool }
};

const workspacesListRouter = require('../routes/workspaces');
const modWorkspaces = require('../modules/mod_workspaces');

const JWT_SECRET = process.env.JWT_SECRET;

let server;
let baseUrl;
let testUserId;
let bizWorkspaceId;
let personalWorkspaceId;

function makeAuthToken(userId) {
  return jwt.sign({ sub: userId, userId }, JWT_SECRET, { expiresIn: '1h' });
}

describe('GET /api/workspaces & POST /api/workspaces/owner-draw', () => {
  before(async () => {
    const app = express();
    app.use(express.json());
    // Mirror server: dedicated list router + mod alias for owner-draw
    app.use(workspacesListRouter);
    app.use('/api/workspaces', modWorkspaces.routes);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const userRes = await mockPool.query(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`owner-draw-test-${Date.now()}@example.com`]
    );
    testUserId = userRes.rows[0].id;

    const bizRes = await mockPool.query(
      `INSERT INTO workspaces (owner_user_id, name, kind, tier_code, status)
       VALUES ($1, 'Owner Draw Biz', 'BUSINESS', 'BUSINESS', 'ACTIVE') RETURNING id`,
      [testUserId]
    );
    bizWorkspaceId = bizRes.rows[0].id;

    await mockPool.query(
      `INSERT INTO workspace_bucket_configs (
         workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
       ) VALUES ($1, 40.00, 30.00, 10.00, 10.00, 10.00, 0.00)`,
      [bizWorkspaceId]
    );

    const persRes = await mockPool.query(
      `INSERT INTO workspaces (
         owner_user_id, name, kind, sponsored_by_workspace_id,
         tier_code, elite_unlocked, status
       ) VALUES ($1, 'Owner Draw Personal', 'PERSONAL', $2, 'INDIVIDUAL', FALSE, 'ACTIVE')
       RETURNING id`,
      [testUserId, bizWorkspaceId]
    );
    personalWorkspaceId = persRes.rows[0].id;

    await mockPool.query(
      `INSERT INTO workspace_bucket_configs (
         workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
       ) VALUES ($1, 50.00, 10.00, 10.00, 10.00, 10.00, 10.00)`,
      [personalWorkspaceId]
    );
  });

  after(async () => {
    await mockPool.query(
      `DELETE FROM owner_draw_transfers
       WHERE business_workspace_id = $1 OR personal_workspace_id = $2`,
      [bizWorkspaceId, personalWorkspaceId]
    );
    await mockPool.query(
      `DELETE FROM ledger_transactions
       WHERE workspace_id IN ($1, $2)`,
      [bizWorkspaceId, personalWorkspaceId]
    );
    await mockPool.query(
      `DELETE FROM workspace_bucket_configs WHERE workspace_id IN ($1, $2)`,
      [bizWorkspaceId, personalWorkspaceId]
    );
    await mockPool.query(
      `DELETE FROM workspaces WHERE owner_user_id = $1`,
      [testUserId]
    );
    await mockPool.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
    await new Promise((resolve) => server.close(resolve));
  });

  it('lists Business (5-bucket) and Personal (6-bucket) workspaces via GET /api/workspaces', async () => {
    const token = makeAuthToken(testUserId);
    const res = await fetch(`${baseUrl}/api/workspaces`, {
      headers: { Authorization: `Bearer ${token}` }
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.workspaces.length, 2);

    const biz = data.workspaces.find((w) => w.id === bizWorkspaceId);
    const pers = data.workspaces.find((w) => w.id === personalWorkspaceId);

    assert.ok(biz, 'business workspace present');
    assert.ok(pers, 'personal workspace present');
    assert.equal(biz.kind, 'BUSINESS');
    assert.equal(Number(biz.buckets.leg_pct), 0);

    assert.equal(pers.kind, 'PERSONAL');
    assert.equal(pers.tier_code, 'INDIVIDUAL');
    assert.equal(Boolean(pers.elite_unlocked), false);
    assert.equal(Number(pers.buckets.leg_pct), 10);
  });

  it('executes an Owner Draw debit on Business and 6-bucket split on Personal', async () => {
    const token = makeAuthToken(testUserId);
    const drawCents = 25000; // $250.00 → NEC 12500, VEL/RES/GRO/LIF/LEG 2500 each
    const openingId = uuid();
    store.transactions.set(openingId, {
      transaction_id: openingId,
      user_id: testUserId,
      amount: '250.00',
      allocation_bucket: 'NEC',
      transaction_type: 'BUSINESS_OPENING_BALANCE',
      status: 'COMPLETED',
      metadata: { allocations: { NEC: 0, VEL: 0, RES: 0, GRO: 0, LIF: 25000, LEG: 0 } },
      workspace_id: bizWorkspaceId
    });

    const res = await fetch(`${baseUrl}/api/workspaces/owner-draw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        businessWorkspaceId: bizWorkspaceId,
        personalWorkspaceId,
        amountCents: drawCents,
        sourceBusinessBucket: 'LIF',
        memo: 'Monthly Owner Draw',
        idempotencyKey: 'mock-owner-draw-1'
      })
    });

    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(Number(body.transfer.amount_cents), drawCents);

    // 1. Business outflow (FACTS: ledger_transactions, not ledger_entries)
    const bizEntries = await mockPool.query(
      `SELECT transaction_type, allocation_bucket, amount, metadata
       FROM ledger_transactions WHERE transaction_id = $1`,
      [body.transfer.business_ledger_entry_id]
    );
    assert.equal(bizEntries.rows.length, 1);
    assert.equal(bizEntries.rows[0].transaction_type, 'OWNER_DRAW_OUT');
    assert.equal(bizEntries.rows[0].allocation_bucket, 'LIF');
    assert.equal(Number(bizEntries.rows[0].amount), 250);
    assert.equal(Number(bizEntries.rows[0].metadata.amount_cents), drawCents);

    // 2. Personal inflow
    const persEntries = await mockPool.query(
      `SELECT transaction_type, amount, metadata
       FROM ledger_transactions WHERE transaction_id = $1`,
      [body.transfer.personal_ledger_entry_id]
    );
    assert.equal(persEntries.rows.length, 1);
    assert.equal(persEntries.rows[0].transaction_type, 'OWNER_DRAW_IN');
    assert.equal(Number(persEntries.rows[0].amount), 250);
    assert.equal(persEntries.rows[0].metadata.entry_type, 'INCOME_INFLOW');

    // 3. Zero-drift object map {NEC:n,…} sums to drawCents
    const allocs = persEntries.rows[0].metadata.allocations || {};
    assert.equal(typeof allocs, 'object');
    assert.ok(!Array.isArray(allocs), 'allocations should be object map, not array');
    const keys = Object.keys(allocs);
    assert.equal(keys.length, 6);
    const totalAllocated = Object.values(allocs).reduce(
      (sum, cents) => sum + Number(cents),
      0
    );
    assert.equal(totalAllocated, drawCents);
    assert.equal(Number(allocs.NEC), 12500);
  });
});

