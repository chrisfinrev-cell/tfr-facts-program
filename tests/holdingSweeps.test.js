'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const testUrl = process.env.PHASE5_SWEEP_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/facts_phase3_pr5') {
    throw new Error('PHASE5_SWEEP_TEST_DATABASE_URL must point to local database facts_phase3_pr5.');
  }
  process.env.DATABASE_URL = testUrl;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';

describe('Manual holding company cash sweeps on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, server, base, owner, other, admin, parent, personal, a, b, foreign, foreignChild;
  const key = () => crypto.randomUUID();
  const originalFlag = process.env.BUSINESS_HOLDING_ENABLED;

  async function request(method, path, body, user = owner) {
    const headers = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = `Bearer ${require('jsonwebtoken').sign({ userId: user }, process.env.JWT_SECRET)}`;
    const res = await fetch(base + '/api/mod_workspaces' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }
  const sweeps = (suffix = '') => `/holdings/${parent}/sweeps${suffix}`;
  const preview = async () => {
    const r = await request('GET', sweeps('/preview'));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const items = async () => (await preview()).subsidiaries.filter((s) => s.eligibleCents > 0)
    .map((s) => ({ subsidiaryId: s.subsidiaryId, amountCents: s.eligibleCents, bucket: s.bucket }));
  const sweep = (list, extra = {}, user = owner) => request('POST', sweeps(), { items: list, idempotency_key: key(), ...extra }, user);
  const rule = (id, body, user = owner) => request('POST', sweeps(`/rules/${id}`), body, user);
  const reverse = (id, extra = {}, user = owner) => request('POST', sweeps(`/${id}/reverse`), { idempotency_key: key(), ...extra }, user);
  const rollup = async () => (await request('GET', `/holdings/${parent}/rollup`)).data;
  const bal = async (id) => (await request('GET', `/${id}/business-ledger`)).data.balances;
  const fund = async (id, allocations, user = owner) => {
    const r = await request('POST', `/${id}/opening-balance`, { allocations, idempotencyKey: key() }, user);
    assert.equal(r.status, 201, JSON.stringify(r.data));
  };
  const deposit = async (id, amountCents) => {
    const r = await request('POST', `/${id}/deposits`, { amountCents, idempotencyKey: key() });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  };
  const count = async (table, col = 'owner_user_id') =>
    (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${col}=$1`, [owner])).rows[0].n;
  const entries = () => count('ledger_transactions', 'user_id');
  const transfer = (from, to, amountCents, bucket = 'RES') => request('POST', `/holdings/${parent}/transfers`, {
    fromWorkspaceId: from, toWorkspaceId: to, amountCents, bucket, idempotency_key: key()
  });

  before(async () => {
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    ({ pool } = require('../db/pool'));
    const prov = require('../lib/workspaceProvisioner');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE');
    const suffix = key();
    const user = async (n, isAdmin = false) => (await pool.query(
      'INSERT INTO users(email,is_admin) VALUES ($1,$2) RETURNING id', [`${n}-${suffix}@example.test`, isAdmin])).rows[0].id;
    owner = await user('owner');
    other = await user('other');
    admin = await user('admin', true);
    const w = await prov.provisionBusinessWithLinkedIndividual(owner, 'Parent', null, pool);
    parent = w.businessWorkspace.id;
    personal = w.personalWorkspace.id;
    foreign = (await prov.provisionBusinessWithLinkedIndividual(other, 'Foreign', null, pool)).businessWorkspace.id;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/mod_workspaces', require('../modules/mod_workspaces').routes);
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;

    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: parent }, admin)).status, 200);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: foreign }, admin)).status, 200);
    const child = async (h, name, u = owner) => (await request('POST', `/${h}/children`, { name, idempotencyKey: key() }, u)).data.workspace.id;
    a = await child(parent, 'A');
    b = await child(parent, 'B');
    foreignChild = await child(foreign, 'F', other);
    await fund(parent, { NEC: 100000 });
    await fund(a, { RES: 30000, NEC: 20000, VEL: 5000 });
    await fund(b, { RES: 10000, NEC: 8000 });
    await fund(foreignChild, { RES: 10000 }, other);
  });

  after(async () => {
    if (originalFlag === undefined) delete process.env.BUSINESS_HOLDING_ENABLED;
    else process.env.BUSINESS_HOLDING_ENABLED = originalFlag;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  it('requires the feature flag and the migration', async () => {
    delete process.env.BUSINESS_HOLDING_ENABLED;
    assert.equal((await request('GET', sweeps('/preview'))).data.code, 'HOLDING_DISABLED');
    assert.equal((await sweep([{ subsidiaryId: a, amountCents: 1 }])).status, 404);
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    const exists = (await pool.query(`SELECT to_regclass('public.holding_sweep_runs') AS t`)).rows[0].t;
    if (!exists) {
      assert.equal((await request('GET', sweeps('/preview'))).status, 503);
      assert.equal((await request('GET', `/holdings/${parent}/rollup`)).status, 200);
    }
    const migration = require('../migrations/20261228060000_holding_cash_sweeps');
    await migration.up(pool);
    await migration.up(pool);
  });

  it('keeps previews, rules, and actions owner-only', async () => {
    assert.equal((await request('GET', sweeps('/preview'), undefined, null)).status, 401);
    for (const user of [other, admin]) {
      assert.equal((await request('GET', sweeps('/preview'), undefined, user)).status, 404);
      assert.equal((await request('GET', sweeps(), undefined, user)).status, 404);
      assert.equal((await rule(a, {}, user)).status, 404);
      assert.equal((await sweep([{ subsidiaryId: a, amountCents: 30000 }], {}, user)).status, 404);
    }
    assert.equal((await request('GET', `/admin/holdings/${parent}/sweeps/summary`)).status, 403);
    assert.equal((await request('GET', `/holdings/${a}/sweeps/preview`)).status, 409);
  });

  it('previews Reserves by default without writing anything', async () => {
    const before = await entries();
    const p = await preview();
    assert.equal(p.readOnly, true);
    assert.deepEqual(p.subsidiaries.map((s) => [s.subsidiaryId, s.bucket, s.eligibleCents]), [[a, 'RES', 30000], [b, 'RES', 10000]]);
    assert.equal(p.totalEligibleCents, 40000);
    assert.equal(await entries(), before);
    assert.equal(await count('holding_sweep_rules'), 0);
  });

  it('saves configurable rules and rejects other buckets and schedules', async () => {
    assert.equal((await rule(a, { bucket: 'VEL' })).status, 400);
    assert.equal((await rule(a, { retainCents: -1 })).status, 400);
    assert.equal((await rule(a, { retainCents: 1.5 })).status, 400);
    assert.equal((await rule(a, { enabled: 'yes' })).status, 400);
    assert.equal((await rule(a, { schedule: 'daily' })).status, 400);
    assert.equal((await rule(parent, {})).data.code, 'SWEEP_SOURCE_INVALID');
    assert.equal((await rule(personal, {})).status, 403);
    assert.equal((await rule(foreignChild, {})).status, 404);

    assert.equal((await rule(a, { retainCents: 5000 })).status, 200);
    assert.equal((await rule(b, { bucket: 'NEC', retainCents: 3000 })).status, 200);
    const p = await preview();
    assert.deepEqual(p.subsidiaries.map((s) => [s.bucket, s.eligibleCents]), [['RES', 25000], ['NEC', 5000]]);
    assert.equal((await pool.query(`SELECT 1 FROM workspace_access_audit_logs WHERE actor_user_id=$1 AND action='HOLDING_SWEEP_RULE_SAVED'`, [owner])).rows.length, 2);

    assert.equal((await rule(b, { bucket: 'NEC', retainCents: 3000, enabled: false })).status, 200);
    assert.equal((await preview()).subsidiaries[1].eligibleCents, 0);
    assert.equal((await sweep([{ subsidiaryId: b, amountCents: 5000, bucket: 'NEC' }])).data.code, 'SWEEP_PREVIEW_STALE');
    assert.equal((await rule(b, { bucket: 'NEC', retainCents: 3000 })).status, 200);
  });

  it('rejects invalid sweep requests', async () => {
    const one = (extra) => [{ subsidiaryId: a, amountCents: 25000, ...extra }];
    for (const amountCents of [0, -1, 1.5, '100', 1000000000000]) assert.equal((await sweep(one({ amountCents }))).status, 400);
    assert.equal((await sweep(one({ bucket: 'VEL' }))).status, 400);
    assert.equal((await sweep([])).status, 400);
    assert.equal((await sweep([...one(), ...one()])).status, 400);
    assert.equal((await request('POST', sweeps(), { items: one() })).status, 400);
    assert.equal((await sweep(one(), { toWorkspaceId: b })).status, 400);
    assert.equal((await sweep(one(), { automatic: true })).status, 400);
    assert.equal((await sweep(one({ subsidiaryId: parent }))).data.code, 'SWEEP_SOURCE_INVALID');
    assert.equal((await sweep(one({ subsidiaryId: personal }))).status, 403);
    assert.equal((await sweep(one({ subsidiaryId: foreignChild }))).status, 404);
    assert.equal((await sweep(one({ amountCents: 30001 }))).data.code, 'INSUFFICIENT_FUNDS');
    assert.equal((await sweep(one({ amountCents: 26000 }))).data.code, 'SWEEP_PREVIEW_STALE');
    assert.equal((await sweep(one({ bucket: 'NEC', amountCents: 100 }))).data.code, 'SWEEP_PREVIEW_STALE');
    assert.equal(await count('holding_sweep_runs'), 0);
  });

  it('records a linked, idempotent sweep without double counting', async () => {
    const list = await items();
    const k = key();
    const r = await sweep(list, { idempotency_key: k, memo: 'Monthly' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const s = r.data.sweep;
    assert.equal(s.total_cents, 30000);
    assert.equal(s.items.length, 2);
    const retry = await sweep([...list].reverse(), { idempotency_key: k, memo: 'Monthly' });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.sweep.id, s.id);
    assert.equal((await sweep(list, { idempotency_key: k })).data.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await request('POST', `/holdings/${parent}/transfers`, {
      fromWorkspaceId: parent, toWorkspaceId: a, amountCents: 1, idempotency_key: k
    })).data.code, 'IDEMPOTENCY_CONFLICT');

    assert.equal((await bal(a)).RES, 5000);
    assert.equal((await bal(b)).NEC, 3000);
    assert.equal((await bal(parent)).RES, 25000);
    assert.equal((await bal(parent)).NEC, 105000);
    for (const i of s.items) {
      const t = (await pool.query('SELECT * FROM intercompany_transfers WHERE id=$1', [i.transfer_id])).rows[0];
      assert.equal(t.from_workspace_id, i.subsidiary_workspace_id);
      assert.equal(t.to_workspace_id, parent);
      assert.equal(t.bucket, i.bucket);
      const pair = (await pool.query('SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[])',
        [[i.from_ledger_entry_id, i.to_ledger_entry_id]])).rows;
      assert.equal(pair.length, 2);
      for (const e of pair) {
        assert.equal(e.allocation_bucket, i.bucket);
        assert.equal(e.metadata.sweep_id, s.id);
        assert.equal(e.metadata.sweep_calculation.rounding.adjustment_bucket, 'NEC');
        assert.equal(e.metadata.sweep_calculation.rounding.adjustment_cents, 0);
      }
    }
    const view = await rollup();
    assert.equal(view.consolidated.operatingTotalCents, 173000);
    assert.equal(view.intercompanyEliminated.amountCents, 30000);
    assert.equal(view.intercompanyEliminated.transferCount, 2);
    assert.equal(view.intercompanyEliminated.combinedInflowAfterCents, 173000);
    assert.equal(view.intercompanyEliminated.combinedOutflowAfterCents, 0);
    assert.equal(view.sweepSummary.netCents, 30000);
    assert.deepEqual(view.sweepSummary.byBucket, { RES: 25000, NEC: 5000 });

    const adminView = await request('GET', `/admin/holdings/${parent}/sweeps/summary`, undefined, admin);
    assert.equal(adminView.status, 200);
    assert.equal(adminView.data.adminView, true);
    assert.deepEqual(adminView.data.summary, view.sweepSummary);
    assert.equal((await reverse(s.id, {}, admin)).status, 404);
    assert.equal((await pool.query(`SELECT 1 FROM workspace_access_audit_logs WHERE action='HOLDING_SWEEP_RECORDED' AND metadata->>'sweep_id'=$1`, [s.id])).rows.length, 1);
    assert.equal((await request('GET', `/holdings/${parent}/transfers`)).data.transfers.every((t) => t.sweep_id === s.id), true);
    assert.equal((await request('GET', `/${a}/business-ledger`)).data.intercompany[0].sweep_id, s.id);
  });

  it('reverses a sweep in full under the active-group rules', async () => {
    const s = (await request('GET', sweeps())).data.sweeps[0];
    const ids = s.items.flatMap((i) => [i.from_ledger_entry_id, i.to_ledger_entry_id]);
    const originals = (await pool.query('SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[]) ORDER BY transaction_id', [ids])).rows;
    assert.equal((await reverse(s.id, { amountCents: 1 })).status, 400);

    const onward = (await transfer(parent, b, 1000)).data.transfer;
    const before = await entries();
    assert.equal((await reverse(s.id)).data.code, 'INSUFFICIENT_FUNDS');
    assert.equal(await entries(), before);
    assert.equal((await request('POST', `/holdings/${parent}/transfers/${onward.id}/reverse`, { idempotency_key: key() })).status, 201);

    assert.equal((await request('POST', `/${parent}/children/${b}/detach`, {})).status, 200);
    assert.equal((await reverse(s.id)).data.code, 'NOT_IN_HOLDING_GROUP');
    assert.deepEqual((await preview()).subsidiaries.map((x) => x.subsidiaryId), [a]);
    assert.equal((await sweep([{ subsidiaryId: b, amountCents: 1, bucket: 'NEC' }])).data.code, 'NOT_IN_HOLDING_GROUP');
    assert.equal((await rule(b, {})).data.code, 'NOT_IN_HOLDING_GROUP');
    assert.equal((await rollup()).sweepSummary.subsidiaries.find((x) => x.id === b).archived, true);
    assert.equal((await request('POST', `/${parent}/children/attach`, { childWorkspaceId: b })).status, 200);

    const k = key();
    const r = await reverse(s.id, { idempotency_key: k });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.sweep.status, 'REVERSED');
    assert.equal((await reverse(s.id, { idempotency_key: k })).status, 200);
    assert.equal((await reverse(s.id)).data.code, 'ALREADY_REVERSED');
    assert.deepEqual((await pool.query('SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[]) ORDER BY transaction_id', [ids])).rows, originals);
    assert.equal((await bal(a)).RES, 30000);
    assert.equal((await bal(b)).NEC, 8000);
    const view = await rollup();
    assert.equal(view.consolidated.operatingTotalCents, 173000);
    assert.equal(view.intercompanyEliminated.amountCents, 0);
    assert.equal(view.sweepSummary.reversedCents, 30000);
    assert.equal(view.sweepSummary.netCents, 0);
    assert.equal((await pool.query(`SELECT 1 FROM workspace_access_audit_logs WHERE action='HOLDING_SWEEP_REVERSED' AND metadata->>'sweep_id'=$1`, [s.id])).rows.length, 1);
  });

  it('serializes concurrent sweeps and rolls back on failure', async () => {
    const list = await items();
    const results = await Promise.all([sweep(list), sweep(list)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const done = results.find((r) => r.status === 201).data.sweep;
    assert.equal((await request('POST', `/holdings/${parent}/transfers/${done.items[0].transfer_id}/reverse`, { idempotency_key: key() })).status, 201);
    assert.equal((await request('GET', sweeps())).data.sweeps[0].status, 'PARTIALLY_REVERSED');
    assert.equal((await reverse(done.id)).data.code, 'ALREADY_REVERSED');
    assert.equal((await request('POST', `/holdings/${parent}/transfers/${done.items[1].transfer_id}/reverse`, { idempotency_key: key() })).status, 201);

    const before = await entries();
    const runs = await count('holding_sweep_runs');
    await pool.query(`CREATE OR REPLACE FUNCTION pr5_fail() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'HOLDING_SWEEP_RECORDED' THEN RAISE EXCEPTION 'audit failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await pool.query('CREATE TRIGGER pr5_fail BEFORE INSERT ON workspace_access_audit_logs FOR EACH ROW EXECUTE FUNCTION pr5_fail()');
    try {
      assert.equal((await sweep(await items())).status, 500);
      assert.equal(await entries(), before);
      assert.equal(await count('holding_sweep_runs'), runs);
    } finally {
      await pool.query('DROP TRIGGER pr5_fail ON workspace_access_audit_logs; DROP FUNCTION pr5_fail();');
    }

    const k = key();
    const same = await Promise.all([1, 2, 3].map(() => sweep(list, { idempotency_key: k })));
    assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 201]);
    assert.equal((await bal(a)).RES, 5000);
  });

  it('excludes inactive subsidiaries and cancelled holding groups', async () => {
    await deposit(a, 10000);
    const list = await items();
    await pool.query(`UPDATE workspaces SET status='DOWNGRADED_FREE' WHERE id=$1`, [a]);
    assert.deepEqual((await preview()).subsidiaries.map((x) => x.subsidiaryId), [b]);
    assert.equal((await sweep(list)).data.code, 'WORKSPACE_INACTIVE');
    await pool.query(`UPDATE workspaces SET status='ACTIVE' WHERE id=$1`, [a]);

    const open = (await request('GET', sweeps())).data.sweeps[0];
    assert.equal((await request('POST', `/holdings/${parent}/cancel`, {})).status, 200);
    assert.equal((await request('GET', sweeps('/preview'))).data.code, 'HOLDING_INACTIVE');
    assert.equal((await sweep(list)).data.code, 'HOLDING_INACTIVE');
    assert.equal((await rule(a, {})).data.code, 'HOLDING_INACTIVE');
    assert.equal((await reverse(open.id)).data.code, 'HOLDING_INACTIVE');
    const history = (await request('GET', sweeps())).data;
    assert.equal(history.active, false);
    assert.deepEqual(history.rules, []);
    assert.equal(history.sweeps.length, 3);
    assert.equal((await request('GET', `/admin/holdings/${parent}/sweeps/summary`, undefined, admin)).status, 200);
  });

  it('retains accounts with sweep records during cleanup', async () => {
    const { savedDataRetention } = require('../lib/inactiveCleanupSavedData');
    assert.ok(await savedDataRetention(pool, { id: owner }));
  });
});
