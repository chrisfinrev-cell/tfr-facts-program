'use strict';

/**
 * Workspace ownership + BUSINESS/PERSONAL bucket rules + DENIED_403 audit.
 * Adapted for FACTS: JWT Bearer auth (JWT_SECRET) + in-memory pool mock
 * (no Neon required in agent CI).
 *
 * Cases:
 *  - User B GET+POST against User A biz workspace → 403 ×2 + 2 DENIED_403 audit rows
 *  - BUSINESS + LEG → 400
 *  - PERSONAL + LEG → 201
 * Cleanup: delete audit rows for test actors in after().
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';
process.env.NODE_ENV = 'test';

const store = {
  workspaces: new Map(),
  transactions: [],
  auditLogs: [],
  nextTxn: 1
};

function clone(row) {
  return row ? JSON.parse(JSON.stringify(row)) : null;
}

async function handleQuery(sql, params) {
  const q = String(sql).replace(/\s+/g, ' ').trim();
  const p = params || [];

  if (/CREATE TABLE|CREATE INDEX|CREATE EXTENSION|ALTER TABLE|DO \$\$/i.test(q)) {
    return { rows: [], rowCount: 0 };
  }
  if (/to_regclass/i.test(q)) {
    return {
      rows: [{ user_accounts: 'user_accounts', ledger_transactions: 'ledger_transactions' }],
      rowCount: 1
    };
  }
  if (/SELECT 1 FROM user_accounts LIMIT 1/i.test(q)) {
    return { rows: [{ '?column?': 1 }], rowCount: 1 };
  }

  if (/SELECT id, owner_user_id, name, kind/i.test(q) && /FROM workspaces WHERE id/i.test(q)) {
    const ws = store.workspaces.get(String(p[0]));
    return { rows: ws ? [clone(ws)] : [], rowCount: ws ? 1 : 0 };
  }

  if (/INSERT INTO workspace_access_audit_logs/i.test(q)) {
    const row = {
      id: crypto.randomUUID(),
      actor_user_id: Number(p[0]),
      attempted_workspace_id: p[1],
      workspace_owner_user_id: p[2] != null ? Number(p[2]) : null,
      action: String(p[3]),
      request_path: p[4],
      ip_address: p[5],
      user_agent: p[6],
      metadata: typeof p[7] === 'string' ? JSON.parse(p[7]) : p[7] || {},
      created_at: new Date().toISOString()
    };
    store.auditLogs.push(row);
    return { rows: [clone(row)], rowCount: 1 };
  }

  if (/SELECT .+ FROM workspace_access_audit_logs/i.test(q)) {
    let rows = store.auditLogs.slice();
    if (/actor_user_id = \$1/i.test(q) && p[0] != null) {
      rows = rows.filter((r) => Number(r.actor_user_id) === Number(p[0]));
    }
    if (/attempted_workspace_id = \$/i.test(q)) {
      const wid = p.length >= 2 ? String(p[1]) : String(p[0]);
      rows = rows.filter((r) => String(r.attempted_workspace_id) === wid);
    }
    if (/action = \$/i.test(q)) {
      const actionParam = p.find((x) => x === 'DENIED_403') || 'DENIED_403';
      rows = rows.filter((r) => r.action === actionParam);
    }
    return { rows: rows.map(clone), rowCount: rows.length };
  }

  if (/DELETE FROM workspace_access_audit_logs/i.test(q)) {
    const before = store.auditLogs.length;
    if (/actor_user_id = ANY/i.test(q) || /actor_user_id IN/i.test(q)) {
      const ids = Array.isArray(p[0]) ? p[0].map(Number) : p.map(Number);
      store.auditLogs = store.auditLogs.filter(
        (r) => !ids.includes(Number(r.actor_user_id))
      );
    } else if (/actor_user_id = \$1/i.test(q)) {
      store.auditLogs = store.auditLogs.filter(
        (r) => Number(r.actor_user_id) !== Number(p[0])
      );
    } else {
      store.auditLogs = [];
    }
    return { rows: [], rowCount: before - store.auditLogs.length };
  }

  if (/INSERT INTO ledger_transactions/i.test(q)) {
    const row = {
      transaction_id: `txn_${store.nextTxn++}`,
      user_id: Number(p[0]),
      amount: p[1],
      allocation_bucket: p[2],
      transaction_type: p[3],
      status: 'COMPLETED',
      metadata: typeof p[4] === 'string' ? JSON.parse(p[4]) : p[4],
      workspace_id: p[5],
      transaction_timestamp: new Date().toISOString()
    };
    store.transactions.push(row);
    return { rows: [clone(row)], rowCount: 1 };
  }

  if (/SELECT transaction_id/i.test(q) && /FROM ledger_transactions/i.test(q)) {
    const uid = Number(p[0]);
    const wid = String(p[1]);
    const rows = store.transactions.filter(
      (t) => t.user_id === uid && t.workspace_id === wid
    );
    return { rows: rows.map(clone), rowCount: rows.length };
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

const {
  validateAllocationBucket,
  validateAllocationPercents
} = require('../validators/ledgerBucketValidator');
const ledgerModule = require('../modules/mod_ledger');

let server;
let baseUrl;
const ownerId = 101; // User A
const otherId = 202; // User B
const bizWsId = '11111111-1111-1111-1111-111111111101';
const personalWsId = '22222222-2222-2222-2222-222222222201';

function tokenFor(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function postTxn(workspaceId, body, userId) {
  const res = await fetch(
    `${baseUrl}/api/mod_ledger/workspaces/${encodeURIComponent(workspaceId)}/transactions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenFor(userId)}`
      },
      body: JSON.stringify(body)
    }
  );
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

async function getTxn(workspaceId, userId) {
  const res = await fetch(
    `${baseUrl}/api/mod_ledger/workspaces/${encodeURIComponent(workspaceId)}/transactions`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tokenFor(userId)}`
      }
    }
  );
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

describe('validators/ledgerBucketValidator', () => {
  it('rejects LEG on BUSINESS and allows on PERSONAL', () => {
    const biz = validateAllocationBucket('BUSINESS', 'LEG');
    assert.equal(biz.ok, false);
    assert.equal(biz.status, 400);
    assert.equal(biz.code, 'BUSINESS_LEG_FORBIDDEN');

    const personal = validateAllocationBucket('PERSONAL', 'LEG');
    assert.equal(personal.ok, true);
    assert.equal(personal.bucket, 'LEG');
  });

  it('requires allocation percents to sum to 100', () => {
    const bad = validateAllocationPercents('PERSONAL', { NEC: 50, VEL: 10 });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'ALLOCATION_SUM');

    const good = validateAllocationPercents('BUSINESS', {
      NEC: 50,
      VEL: 10,
      RES: 15,
      GRO: 15,
      LIF: 10
    });
    assert.equal(good.ok, true);
  });
});

describe('workspace access control + ledger POST', () => {
  before(async () => {
    store.workspaces.set(bizWsId, {
      id: bizWsId,
      owner_user_id: ownerId,
      name: 'Biz',
      kind: 'BUSINESS',
      tier_code: 'BUSINESS',
      status: 'ACTIVE',
      sponsored_by_workspace_id: null,
      auto_mode_unlocked: true,
      plaid_unlocked: true,
      elite_unlocked: false
    });
    store.workspaces.set(personalWsId, {
      id: personalWsId,
      owner_user_id: ownerId,
      name: 'Personal',
      kind: 'PERSONAL',
      tier_code: 'INDIVIDUAL',
      status: 'ACTIVE',
      sponsored_by_workspace_id: bizWsId,
      auto_mode_unlocked: false,
      plaid_unlocked: true,
      elite_unlocked: false
    });

    const app = express();
    app.use(express.json());
    app.use('/api/mod_ledger', ledgerModule.routes);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    // Cleanup audit rows for test actors (User A + User B).
    await mockPool.query(
      `DELETE FROM workspace_access_audit_logs WHERE actor_user_id = ANY($1::int[])`,
      [[ownerId, otherId]]
    );
    store.auditLogs = store.auditLogs.filter(
      (r) => ![ownerId, otherId].includes(Number(r.actor_user_id))
    );
    await new Promise((resolve) => server.close(resolve));
  });

  it('User B GET+POST on User A biz → 403×2 and 2 DENIED_403 audit rows', async () => {
    store.auditLogs = store.auditLogs.filter(
      (r) => Number(r.actor_user_id) !== otherId
    );

    const getDenied = await getTxn(bizWsId, otherId);
    assert.equal(getDenied.res.status, 403);
    assert.match(String(getDenied.data.error || ''), /permission|access/i);

    const postDenied = await postTxn(
      bizWsId,
      { amount: 25, allocation_bucket: 'LIF' },
      otherId
    );
    assert.equal(postDenied.res.status, 403);
    assert.match(String(postDenied.data.error || ''), /permission|access/i);

    const audit = await mockPool.query(
      `SELECT id, actor_user_id, attempted_workspace_id, action
       FROM workspace_access_audit_logs
       WHERE actor_user_id = $1
         AND attempted_workspace_id = $2
         AND action = $3`,
      [otherId, bizWsId, 'DENIED_403']
    );
    assert.equal(audit.rowCount, 2);
    assert.equal(audit.rows.length, 2);
    for (const row of audit.rows) {
      assert.equal(row.action, 'DENIED_403');
      assert.equal(Number(row.actor_user_id), otherId);
      assert.equal(String(row.attempted_workspace_id), bizWsId);
    }
  });

  it('returns 400 when BUSINESS workspace receives LEG allocation', async () => {
    const { res, data } = await postTxn(
      bizWsId,
      { amount: 40, allocation_bucket: 'LEG' },
      ownerId
    );
    assert.equal(res.status, 400);
    assert.equal(data.code, 'BUSINESS_LEG_FORBIDDEN');
  });

  it('returns 201 when PERSONAL workspace receives LEG allocation', async () => {
    const { res, data } = await postTxn(
      personalWsId,
      { amount: 40, allocation_bucket: 'LEG', memo: 'legacy seed' },
      ownerId
    );
    assert.equal(res.status, 201);
    assert.equal(data.transaction.allocation_bucket, 'LEG');
    assert.equal(data.workspaceId, personalWsId);
  });
});
