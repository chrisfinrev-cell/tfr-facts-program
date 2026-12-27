'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const testUrl = process.env.PHASE3_LEDGER_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/facts_phase3_pr2') {
    throw new Error('PHASE3_LEDGER_TEST_DATABASE_URL must point to local database facts_phase3_pr2.');
  }
  process.env.DATABASE_URL = testUrl;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';

describe('Business deposits and Owner\'s Draw on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, server, base, owner, other, business, personal;
  const key = () => crypto.randomUUID();

  async function request(method, path, body, user = owner) {
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ userId: user }, process.env.JWT_SECRET);
    const res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, data: await res.json() };
  }

  const path = (suffix = '') => `/api/mod_workspaces/${business.id}${suffix}`;
  const deposit = (body) => request('POST', path('/deposits'), { idempotencyKey: key(), ...body });
  const draw = (amountCents, sourceBusinessBucket = 'NEC', idempotencyKey = key()) =>
    request('POST', '/api/workspaces/owner-draw', {
      businessWorkspaceId: business.id,
      personalWorkspaceId: personal.id,
      amountCents,
      sourceBusinessBucket,
      idempotencyKey
    });
  const ledger = async (id = business.id) => {
    const r = await request('GET', `/api/mod_workspaces/${id}/business-ledger`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const savePreset = async (code, config = {}) => {
    const r = await request('PATCH', path('/industry-preset'), { industry_preset_code: code, preset_config: config });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  };
  const count = async () => Number((await pool.query(
    'SELECT count(*) FROM ledger_transactions WHERE user_id=$1', [owner]
  )).rows[0].count);

  before(async () => {
    ({ pool } = require('../db/pool'));
    owner = (await pool.query("INSERT INTO users(email) VALUES ('ledger-owner@example.test') RETURNING id")).rows[0].id;
    other = (await pool.query("INSERT INTO users(email) VALUES ('ledger-other@example.test') RETURNING id")).rows[0].id;
    const created = await require('../lib/workspaceProvisioner').provisionBusinessWithLinkedIndividual(owner, 'Ledger Business', null, pool);
    business = created.businessWorkspace;
    personal = created.personalWorkspace;
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/mod_workspaces', require('../modules/mod_workspaces').routes);
    app.use('/api/workspaces', require('../modules/mod_workspaces').routes);
    app.use('/api/mod_ledger', require('../modules/mod_ledger').routes);
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  let franchiseDeposit;

  it('records a franchise deposit from gross sales with an immutable snapshot', async () => {
    await savePreset('franchisor', { royalty_pct: 6, marketing_innovation_pct: 1 });
    const preview = await request('POST', path('/deposits/preview'), { grossCents: 10000000 });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(await count(), 0);

    const r = await deposit({ grossCents: 10000000, allocationVersion: preview.data.version, memo: 'January fees' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    franchiseDeposit = r.data.transaction;
    assert.equal(Number(franchiseDeposit.amount), 7000);
    assert.deepEqual(franchiseDeposit.metadata.allocations, {
      NEC: 300000, VEL: 225000, RES: 75000, GRO: 50000, LIF: 50000, LEG: 0
    });
    assert.equal(franchiseDeposit.metadata.calculation.components.total_franchise_fee_pct, 7);
    assert.equal(franchiseDeposit.metadata.calculation.gross_conversion.gross_cents, 10000000);

    await savePreset('standard_business');
    const stored = await pool.query('SELECT metadata FROM ledger_transactions WHERE transaction_id=$1', [franchiseDeposit.transaction_id]);
    assert.deepEqual(stored.rows[0].metadata, franchiseDeposit.metadata);

    const stale = await deposit({ amountCents: 100, allocationVersion: preview.data.version });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'ALLOCATION_CHANGED');
  });

  it('uses custom allocations and sends rounding cents to Operations', async () => {
    const custom = await request('PATCH', path('/allocations'), {
      allocations: { NEC: 10, VEL: 10, RES: 10, GRO: 60, LIF: 10 }
    });
    assert.equal(custom.status, 200);
    const r = await deposit({ amountCents: 7 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.transaction.metadata.source, 'custom_allocation');
    assert.deepEqual(r.data.transaction.metadata.allocations, { NEC: 3, VEL: 0, RES: 0, GRO: 4, LIF: 0, LEG: 0 });
    assert.equal(r.data.transaction.metadata.calculation.rounding.adjustment_cents, 3);
    const reversed = await request('POST', path(`/deposits/${r.data.transaction.transaction_id}/reverse`), { idempotencyKey: key() });
    assert.equal(reversed.status, 201, JSON.stringify(reversed.data));
    await savePreset('standard_business');
  });

  it('returns the original deposit for concurrent retries and rejects changed retries', async () => {
    const beforeCount = await count();
    const body = { amountCents: 1000, idempotencyKey: key() };
    const results = await Promise.all([deposit(body), deposit(body), deposit(body)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
    assert.equal(new Set(results.map((r) => r.data.transaction.transaction_id)).size, 1);
    assert.equal(await count(), beforeCount + 1);
    const changed = await deposit({ ...body, amountCents: 2000 });
    assert.equal(changed.status, 409);
    assert.equal(changed.data.code, 'IDEMPOTENCY_CONFLICT');
    const id = results[0].data.transaction.transaction_id;
    assert.equal((await request('POST', path(`/deposits/${id}/reverse`), { idempotencyKey: key() })).status, 201);
  });

  it('rejects invalid amounts, missing keys, and unauthorized access', async () => {
    const beforeCount = await count();
    for (const amountCents of [0, -1, 1.5, '100', 1000000000000]) {
      assert.equal((await deposit({ amountCents })).status, 400, String(amountCents));
      assert.equal((await draw(amountCents)).status, 400, String(amountCents));
    }
    assert.equal((await request('POST', path('/deposits'), { amountCents: 100 })).status, 400);
    assert.equal((await request('POST', path('/deposits'), { amountCents: 100, idempotencyKey: key() }, other)).status, 404);
    assert.equal((await request('GET', path('/business-ledger'), undefined, other)).status, 404);
    assert.equal((await request('POST', `/api/mod_workspaces/${personal.id}/deposits`, { amountCents: 100, idempotencyKey: key() })).status, 403);
    assert.equal((await deposit({ grossCents: 10000 })).status, 400);
    const forged = await request('POST', `/api/mod_ledger/workspaces/${business.id}/transactions`, {
      amount: 100, allocation_bucket: 'NEC', transaction_type: 'BUSINESS_DEPOSIT'
    });
    assert.equal(forged.status, 400);
    assert.equal(await count(), beforeCount);
  });

  let transfer;
  it('records an idempotent Owner\'s Draw and splits the Personal amount', async () => {
    const k = key();
    const results = await Promise.all([draw(25000, 'NEC', k), draw(25000, 'NEC', k)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 201], JSON.stringify(results));
    transfer = results[0].data.transfer;
    assert.equal(results[1].data.transfer.id, transfer.id);
    assert.equal((await ledger()).balances.NEC, 275000);
    assert.deepEqual((await ledger(personal.id)).balances, {
      NEC: 12500, VEL: 2500, RES: 2500, GRO: 2500, LIF: 2500, LEG: 2500
    });
    const history = await request('GET', `/api/mod_workspaces/owner-draw/history?workspaceId=${personal.id}`);
    assert.equal(history.status, 200);
    assert.equal(history.data.transfers.length, 1);
    const otherHistory = await request('GET', '/api/mod_workspaces/owner-draw/history', undefined, other);
    assert.deepEqual(otherHistory.data.transfers, []);
  });

  it('prevents concurrent overdrafts', async () => {
    const results = await Promise.all([draw(40000, 'GRO'), draw(40000, 'GRO')]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await ledger()).balances.GRO, 10000);
    assert.equal((await draw(1, 'LEG')).status, 400);
  });

  it('requires active, linked destination workspaces', async () => {
    await pool.query("UPDATE workspaces SET status='DOWNGRADED_FREE' WHERE id=$1", [personal.id]);
    assert.equal((await draw(100)).status, 409);
    await pool.query("UPDATE workspaces SET status='ACTIVE', sponsored_by_workspace_id=NULL WHERE id=$1", [personal.id]);
    assert.equal((await draw(100)).status, 409);
    await pool.query('UPDATE workspaces SET sponsored_by_workspace_id=$2 WHERE id=$1', [personal.id, business.id]);
    await pool.query("UPDATE workspaces SET status='DOWNGRADED_FREE' WHERE id=$1", [business.id]);
    assert.equal((await deposit({ amountCents: 100 })).status, 409);
    assert.equal((await draw(100)).status, 409);
    await pool.query("UPDATE workspaces SET status='ACTIVE' WHERE id=$1", [business.id]);
  });

  it('reverses transfers once and blocks reversal of spent deposits', async () => {
    const blocked = await request('POST', path(`/deposits/${franchiseDeposit.transaction_id}/reverse`), { idempotencyKey: key() });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'INSUFFICIENT_FUNDS');

    const k = key();
    const url = `/api/mod_workspaces/owner-draw/${transfer.id}/reverse`;
    const r = await request('POST', url, { idempotencyKey: k, memo: 'Correction' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await request('POST', url, { idempotencyKey: k, memo: 'Correction' })).status, 200);
    assert.equal((await request('POST', url, { idempotencyKey: key() })).status, 409);
    assert.equal((await ledger()).balances.NEC, 300000);
    assert.equal(Object.values((await ledger(personal.id)).balances).reduce((a, b) => a + b, 0), 40000);
  });

  it('records one explicit opening balance and allows a replacement after reversal', async () => {
    const r = await request('POST', path('/opening-balance'), {
      allocations: { NEC: 100, LIF: 200 }, idempotencyKey: key()
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await request('POST', path('/opening-balance'), {
      allocations: { NEC: 100 }, idempotencyKey: key()
    })).status, 409);
    assert.equal((await ledger()).balances.LIF, 50200);
    assert.equal((await request('POST', path(`/deposits/${r.data.transaction.transaction_id}/reverse`), {
      idempotencyKey: key()
    })).status, 201);
    assert.equal((await request('POST', path('/opening-balance'), {
      allocations: { NEC: 100 }, idempotencyKey: key()
    })).status, 201);
  });

  it('rolls back both ledger entries if recording the transfer fails', async () => {
    const beforeCount = await count();
    await pool.query(`
      CREATE OR REPLACE FUNCTION phase3_fail_draw() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced transfer failure'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER phase3_fail_draw BEFORE INSERT ON owner_draw_transfers
      FOR EACH ROW EXECUTE FUNCTION phase3_fail_draw();
    `);
    try {
      assert.equal((await draw(100)).status, 500);
      assert.equal(await count(), beforeCount);
    } finally {
      await pool.query('DROP TRIGGER phase3_fail_draw ON owner_draw_transfers; DROP FUNCTION phase3_fail_draw();');
    }
  });

  it('does not change saved allocations and refuses writes before migration', async () => {
    const beforeState = await pool.query('SELECT * FROM workspace_bucket_configs WHERE workspace_id=$1', [business.id]);
    await pool.query('ALTER INDEX idx_ledger_user_idempotency_key RENAME TO idx_ledger_user_idempotency_key_hidden');
    try {
      const r = await deposit({ amountCents: 100 });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'MIGRATION_REQUIRED');
    } finally {
      await pool.query('ALTER INDEX idx_ledger_user_idempotency_key_hidden RENAME TO idx_ledger_user_idempotency_key');
    }
    await require('../migrations/20261227204000_workspace_deposit_and_draw_idempotency').up(pool);
    const afterState = await pool.query('SELECT * FROM workspace_bucket_configs WHERE workspace_id=$1', [business.id]);
    assert.deepEqual(afterState.rows, beforeState.rows);
  });
});
