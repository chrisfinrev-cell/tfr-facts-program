'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const testUrl = process.env.PHASE4_TRANSFER_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/facts_phase3_pr4') {
    throw new Error('PHASE4_TRANSFER_TEST_DATABASE_URL must point to local database facts_phase3_pr4.');
  }
  process.env.DATABASE_URL = testUrl;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';

describe('Holding rollups and intercompany transfers on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, server, base, prov, owner, other, admin, parent, personal, a, b, foreign, foreignChild;
  const key = () => crypto.randomUUID();
  const originalFlag = process.env.BUSINESS_HOLDING_ENABLED;

  async function request(method, path, body, user = owner, prefix = '/api/mod_workspaces') {
    const headers = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = `Bearer ${require('jsonwebtoken').sign({ userId: user }, process.env.JWT_SECRET)}`;
    const res = await fetch(base + prefix + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }
  const transfer = (from, to, amountCents, extra = {}, user = owner, holding = parent) =>
    request('POST', `/holdings/${holding}/transfers`, {
      fromWorkspaceId: from, toWorkspaceId: to, amountCents, idempotency_key: key(), ...extra
    }, user);
  const reverse = (id, extra = {}, user = owner) =>
    request('POST', `/holdings/${parent}/transfers/${id}/reverse`, { idempotency_key: key(), ...extra }, user);
  const rollup = async () => {
    const r = await request('GET', `/holdings/${parent}/rollup`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const bal = async (id) => (await request('GET', `/${id}/business-ledger`)).data.balances;
  const fund = async (id, allocations, user = owner) => {
    const r = await request('POST', `/${id}/opening-balance`, { allocations, idempotencyKey: key() }, user);
    assert.equal(r.status, 201, JSON.stringify(r.data));
  };
  const entries = async () => (await pool.query('SELECT count(*)::int AS n FROM ledger_transactions WHERE user_id=$1', [owner])).rows[0].n;

  before(async () => {
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    ({ pool } = require('../db/pool'));
    prov = require('../lib/workspaceProvisioner');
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
    app.use('/api/mod_ledger', require('../modules/mod_ledger').routes);
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;

    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: parent }, admin)).status, 200);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: foreign }, admin)).status, 200);
    const child = async (h, name, u = owner) => (await request('POST', `/${h}/children`, { name, idempotencyKey: key() }, u)).data.workspace.id;
    a = await child(parent, 'A');
    b = await child(parent, 'B');
    foreignChild = await child(foreign, 'F', other);
    await fund(parent, { NEC: 100000, VEL: 20000 });
    await fund(a, { NEC: 50000 });
    await fund(b, { RES: 10000 });
    await fund(foreign, { NEC: 10000 }, other);
  });

  after(async () => {
    if (originalFlag === undefined) delete process.env.BUSINESS_HOLDING_ENABLED;
    else process.env.BUSINESS_HOLDING_ENABLED = originalFlag;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  it('requires the feature flag and the migration', async () => {
    delete process.env.BUSINESS_HOLDING_ENABLED;
    assert.equal((await request('GET', `/holdings/${parent}/rollup`)).status, 404);
    assert.equal((await transfer(parent, a, 100)).status, 404);
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    const exists = (await pool.query(`SELECT to_regclass('public.intercompany_transfers') AS t`)).rows[0].t;
    if (!exists) assert.equal((await request('GET', `/holdings/${parent}/rollup`)).status, 503);
    const migration = require('../migrations/20261228050000_intercompany_transfers');
    await migration.up(pool);
    await migration.up(pool);
  });

  it('limits rollup access to the owner and administrators and writes nothing', async () => {
    assert.equal((await request('GET', `/holdings/${parent}/rollup`, undefined, null)).status, 401);
    assert.equal((await request('GET', `/holdings/${parent}/rollup`, undefined, other)).status, 404);
    assert.equal((await request('GET', `/holdings/${parent}/rollup`, undefined, admin)).status, 404);
    assert.equal((await request('GET', `/admin/holdings/${parent}/rollup`)).status, 403);
    assert.equal((await request('GET', `/holdings/${a}/rollup`)).status, 409);
    const before = await entries();
    const r = await rollup();
    assert.equal(r.consolidated.operatingTotalCents, 180000);
    assert.equal(r.entities.length, 3);
    const viewed = await request('GET', `/admin/holdings/${parent}/rollup`, undefined, admin);
    assert.equal(viewed.status, 200);
    assert.equal(viewed.data.adminView, true);
    assert.deepEqual(viewed.data.consolidated, r.consolidated);
    assert.equal((await transfer(parent, a, 100, {}, admin)).status, 404);
    assert.equal(await entries(), before);
  });

  it('records paired transfers in every allowed direction without changing the total', async () => {
    const k = key();
    const first = await transfer(parent, a, 10000, { idempotency_key: k, memo: 'Funding' });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const t = first.data.transfer;
    assert.equal(t.bucket, 'NEC');
    const retry = await transfer(parent, a, 10000, { idempotency_key: k, memo: 'Funding' });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.transfer.id, t.id);
    assert.equal((await transfer(parent, a, 10001, { idempotency_key: k, memo: 'Funding' })).status, 409);

    const pair = (await pool.query('SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[])',
      [[t.from_ledger_entry_id, t.to_ledger_entry_id]])).rows;
    assert.deepEqual(pair.map((e) => e.transaction_type).sort(), ['INTERCOMPANY_IN', 'INTERCOMPANY_OUT']);
    for (const e of pair) {
      assert.equal(e.metadata.calculation.rounding.adjustment_bucket, 'NEC');
      assert.equal(e.metadata.calculation.rounding.adjustment_cents, 0);
    }
    assert.equal((await transfer(a, parent, 2000)).status, 201);
    assert.equal((await transfer(a, b, 3000)).status, 201);
    assert.equal((await transfer(b, a, 500, { bucket: 'RES' })).status, 201);
    assert.equal((await bal(parent)).NEC, 92000);
    assert.equal((await bal(a)).NEC, 55000);
    assert.equal((await bal(b)).NEC, 3000);
    assert.equal((await bal(a)).RES, 500);

    const r = await rollup();
    assert.equal(r.consolidated.operatingTotalCents, 180000);
    assert.equal(r.intercompanyEliminated.amountCents, 15500);
    assert.equal(r.intercompanyEliminated.transferCount, 4);
    assert.equal(r.intercompanyEliminated.combinedInflowBeforeCents, 195500);
    assert.equal(r.intercompanyEliminated.combinedInflowAfterCents, 180000);
    assert.equal(r.intercompanyEliminated.combinedOutflowAfterCents, 0);

    const audit = await pool.query(`SELECT * FROM workspace_access_audit_logs WHERE action='INTERCOMPANY_TRANSFER_RECORDED' AND metadata->>'transfer_id'=$1`, [t.id]);
    assert.equal(audit.rows.length, 1);
    const ledger = (await request('GET', `/${a}/business-ledger`)).data;
    assert.equal(ledger.intercompany.length, 4);
  });

  it('rejects invalid amounts, buckets, keys, and forged ledger types', async () => {
    for (const amount of [0, -1, 1.5, '100', 1000000000000]) assert.equal((await transfer(parent, a, amount)).status, 400);
    assert.equal((await transfer(parent, a, 100, { bucket: 'LEG' })).status, 400);
    assert.equal((await transfer(parent, parent, 100)).status, 400);
    assert.equal((await request('POST', `/holdings/${parent}/transfers`, { fromWorkspaceId: parent, toWorkspaceId: a, amountCents: 100 })).status, 400);
    assert.equal((await transfer(parent, a, 100, { idempotencyKey: 'different' })).status, 400);
    assert.equal((await transfer(b, a, 1, { bucket: 'VEL' })).data.code, 'INSUFFICIENT_FUNDS');
    const forged = await request('POST', `/workspaces/${a}/transactions`, { amount: 1, allocation_bucket: 'NEC', transaction_type: 'INTERCOMPANY_IN' }, owner, '/api/mod_ledger');
    assert.equal(forged.status, 400);
  });

  it('blocks other owners, Personal workspaces, and detached subsidiaries', async () => {
    assert.equal((await transfer(parent, foreignChild, 100)).status, 404);
    assert.equal((await transfer(foreign, a, 100)).status, 404);
    assert.equal((await transfer(parent, a, 100, {}, other)).status, 404);
    assert.equal((await transfer(parent, personal, 100)).status, 403);
    assert.equal((await transfer(personal, a, 100)).status, 403);

    assert.equal((await request('POST', `/${parent}/children/${b}/detach`, {})).status, 200);
    assert.equal((await transfer(parent, b, 100)).data.code, 'NOT_IN_HOLDING_GROUP');
    assert.equal((await transfer(b, a, 100)).data.code, 'NOT_IN_HOLDING_GROUP');
    const r = await rollup();
    assert.deepEqual(r.archived.entities.map((e) => e.id), [b]);
    assert.equal(r.archived.totalCents, 12500);
    assert.equal(r.consolidated.operatingTotalCents, 167500);
    assert.equal(r.intercompanyEliminated.amountCents, 12000);
    assert.equal(r.intercompanyEliminated.netWithArchivedCents, -2500);
    const history = (await request('GET', `/holdings/${parent}/transfers?workspaceId=${b}`)).data.transfers;
    assert.equal(history.length, 2);
    assert.equal((await reverse(history[0].id)).status, 409);
    assert.equal((await request('POST', `/${parent}/children/attach`, { childWorkspaceId: b })).status, 200);
    assert.equal((await rollup()).consolidated.operatingTotalCents, 180000);
  });

  it('prevents concurrent overdrafts and duplicate submissions', async () => {
    const results = await Promise.all([transfer(b, a, 2000), transfer(b, parent, 2000)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await bal(b)).NEC, 1000);
    const k = key();
    const same = await Promise.all([1, 2, 3].map(() => transfer(parent, b, 100, { idempotency_key: k })));
    assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 201]);
    assert.equal((await bal(b)).NEC, 1100);
  });

  it('reverses a transfer in full and preserves the original entries', async () => {
    const t = (await transfer(parent, b, 5000, { bucket: 'VEL' })).data.transfer;
    const originals = (await pool.query('SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[]) ORDER BY transaction_id',
      [[t.from_ledger_entry_id, t.to_ledger_entry_id]])).rows;
    assert.equal((await reverse(t.id, { amountCents: 100 })).status, 400);
    assert.equal((await reverse(t.id, {}, other)).status, 404);

    const onward = (await transfer(b, a, 1000, { bucket: 'VEL' })).data.transfer;
    assert.equal((await reverse(t.id)).data.code, 'INSUFFICIENT_FUNDS');
    assert.equal((await reverse(onward.id)).status, 201);

    const k = key();
    const r = await reverse(t.id, { idempotency_key: k });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.fromReversal.reverses_transaction_id, t.from_ledger_entry_id);
    assert.equal(r.data.toReversal.reverses_transaction_id, t.to_ledger_entry_id);
    assert.equal((await reverse(t.id, { idempotency_key: k })).status, 200);
    assert.equal((await reverse(t.id)).data.code, 'ALREADY_REVERSED');
    assert.deepEqual((await pool.query('SELECT * FROM ledger_transactions WHERE transaction_id = ANY($1::uuid[]) ORDER BY transaction_id',
      [[t.from_ledger_entry_id, t.to_ledger_entry_id]])).rows, originals);
    assert.equal((await bal(parent)).VEL, 20000);
    assert.equal((await bal(b)).VEL, 0);
    const audit = await pool.query(`SELECT 1 FROM workspace_access_audit_logs WHERE action='INTERCOMPANY_TRANSFER_REVERSED' AND metadata->>'transfer_id'=$1`, [t.id]);
    assert.equal(audit.rows.length, 1);
    const view = await rollup();
    assert.equal(view.consolidated.operatingTotalCents, 180000);
    assert.equal(view.intercompanyEliminated.combinedInflowAfterCents, 180000);
    assert.equal(view.intercompanyEliminated.combinedOutflowAfterCents, 0);
  });

  it('rolls back both ledger entries when the audit insert fails', async () => {
    const before = await entries();
    await pool.query(`CREATE OR REPLACE FUNCTION pr4_fail() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'INTERCOMPANY_TRANSFER_RECORDED' THEN RAISE EXCEPTION 'audit failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await pool.query('CREATE TRIGGER pr4_fail BEFORE INSERT ON workspace_access_audit_logs FOR EACH ROW EXECUTE FUNCTION pr4_fail()');
    try {
      assert.equal((await transfer(parent, a, 100)).status, 500);
      assert.equal(await entries(), before);
    } finally {
      await pool.query('DROP TRIGGER pr4_fail ON workspace_access_audit_logs; DROP FUNCTION pr4_fail();');
    }
  });

  it('counts intercompany transfers in Owner\'s Draw balances and excludes manual entries', async () => {
    const manual = await request('POST', `/workspaces/${b}/transactions`, { amount: 999, allocation_bucket: 'NEC', transaction_type: 'MANUAL' }, owner, '/api/mod_ledger');
    assert.equal(manual.status, 201);
    assert.equal((await rollup()).consolidated.operatingTotalCents, 180000);
    const draw = await request('POST', '/owner-draw', {
      businessWorkspaceId: b, personalWorkspaceId: personal, amountCents: 1100, sourceBusinessBucket: 'NEC', idempotencyKey: key()
    });
    assert.equal(draw.status, 201, JSON.stringify(draw.data));
    assert.equal((await rollup()).consolidated.operatingTotalCents, 178900);
  });

  it('archives read-only subsidiaries and blocks transfers after cancellation', async () => {
    const open = (await request('GET', `/holdings/${parent}/transfers`)).data.transfers.find((t) => !t.reversed_by);
    await pool.query(`UPDATE workspaces SET status='DOWNGRADED_FREE' WHERE id=$1`, [a]);
    assert.equal((await transfer(parent, a, 100)).data.code, 'WORKSPACE_INACTIVE');
    assert.equal((await rollup()).archived.entities[0].archivedReason, 'Subsidiary inactive');
    await pool.query(`UPDATE workspaces SET status='ACTIVE' WHERE id=$1`, [a]);

    assert.equal((await request('POST', `/holdings/${parent}/cancel`, {})).status, 200);
    assert.equal((await transfer(parent, a, 100)).data.code, 'HOLDING_INACTIVE');
    assert.equal((await reverse(open.id)).data.code, 'HOLDING_INACTIVE');
    const r = await rollup();
    assert.deepEqual(r.entities.map((e) => e.id), [parent]);
    assert.equal(r.archived.entities.length, 2);
    assert.equal(r.consolidated.operatingTotalCents + r.archived.totalCents, 178900);
  });

  it('retains accounts with intercompany transfers during cleanup', async () => {
    const { savedDataRetention } = require('../lib/inactiveCleanupSavedData');
    assert.ok(await savedDataRetention(pool, { id: owner }));
  });
});
