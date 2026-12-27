'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const testUrl = process.env.PHASE3_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/facts_phase3') {
    throw new Error('PHASE3_TEST_DATABASE_URL must point to the local facts_phase3 test database.');
  }
  process.env.DATABASE_URL = testUrl;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';

describe('workspace preset persistence on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, provisioner, server, base, owner, other;
  let business, personal;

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

  async function snapshot() {
    const ws = await pool.query(
      'SELECT id, industry_preset_code, preset_config FROM workspaces WHERE owner_user_id = $1 ORDER BY kind',
      [owner]
    );
    const buckets = await pool.query(
      `SELECT c.* FROM workspace_bucket_configs c JOIN workspaces w ON w.id = c.workspace_id
       WHERE w.owner_user_id = $1 ORDER BY c.workspace_id`,
      [owner]
    );
    return { workspaces: ws.rows, buckets: buckets.rows };
  }

  before(async () => {
    ({ pool } = require('../db/pool'));
    provisioner = require('../lib/workspaceProvisioner');
    await pool.query('CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, email TEXT)');
    owner = (await pool.query("INSERT INTO users(email) VALUES ('owner@example.test') RETURNING id")).rows[0].id;
    other = (await pool.query("INSERT INTO users(email) VALUES ('other@example.test') RETURNING id")).rows[0].id;
    const created = await provisioner.provisionBusinessWithLinkedIndividual(owner, 'Test Business', null, pool);
    business = created.businessWorkspace;
    personal = created.personalWorkspace;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/mod_workspaces', require('../modules/mod_workspaces').routes);
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  it('saves dynamic franchise components with an audit record', async () => {
    const res = await request('PATCH', `/api/mod_workspaces/${business.id}/industry-preset`, {
      industry_preset_code: 'franchisor',
      preset_config: { royalty_pct: 6, marketing_pct: 1, innovation_pct: 1 }
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.workspace.presetConfig.total_franchise_fee_pct, 8);
    const audit = await pool.query(
      "SELECT * FROM workspace_access_audit_logs WHERE attempted_workspace_id = $1 ORDER BY created_at DESC",
      [business.id]
    );
    assert.equal(audit.rows[0].action, 'WORKSPACE_PRESET_SAVED');
    assert.equal(audit.rows[0].metadata.previous.industry_preset_code, 'standard_business');
    assert.equal(audit.rows[0].metadata.calculation.components.royalty_pct, 6);
    assert.equal(audit.rows[0].metadata.calculation.rounding.adjustment_bucket, 'NEC');
  });

  it('saves the 7% default and preserves previously saved franchise allocations', async () => {
    const previous = await snapshot();
    const preview = await request('POST', '/api/mod_workspaces/industry-preset/preview', {
      industry_preset_code: 'franchisor', grossCents: 10000000
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.preview.depositCents, 700000);
    assert.deepEqual(preview.data.preview.allocations, { NEC: 300000, VEL: 225000, RES: 75000, GRO: 50000, LIF: 50000, LEG: 0 });
    await provisioner.provisionBusinessWithLinkedIndividual(owner, null, null, pool);
    assert.deepEqual(await snapshot(), previous);

    const res = await request('PATCH', `/api/mod_workspaces/${business.id}/industry-preset`, {
      industry_preset_code: 'franchisor',
      preset_config: { royalty_pct: 6, marketing_innovation_pct: 1 }
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data.workspace.presetConfig, {
      royalty_pct: 6, marketing_pct: 0.5, innovation_pct: 0.5, total_franchise_fee_pct: 7
    });
    const audit = await pool.query(
      "SELECT * FROM workspace_access_audit_logs WHERE attempted_workspace_id = $1 ORDER BY created_at DESC",
      [business.id]
    );
    assert.equal(audit.rows[0].metadata.previous.preset_config.total_franchise_fee_pct, 8);
    assert.equal(audit.rows[0].metadata.calculation.marketing_innovation_pct, 1);
  });

  it('preserves Business and Personal allocations during reprovisioning', async () => {
    await pool.query(
      `UPDATE workspace_bucket_configs SET nec_pct=45, vel_pct=15, res_pct=10, gro_pct=10, lif_pct=10, leg_pct=10
       WHERE workspace_id=$1`, [personal.id]
    );
    const beforeState = await snapshot();
    await provisioner.provisionBusinessWithLinkedIndividual(owner, null, 'sub_test', pool);
    assert.deepEqual(await snapshot(), beforeState);

    const { syncWorkspacesForPricingTier } = require('../lib/syncWorkspacesForPricingTier');
    await syncWorkspacesForPricingTier(owner, 'business_bundle', pool);
    assert.deepEqual(await snapshot(), beforeState);
  });

  it('saves custom allocations and preserves them during reprovisioning', async () => {
    const res = await request('PATCH', `/api/mod_workspaces/${business.id}/allocations`, {
      allocations: { NEC: 35.5, VEL: 30, RES: 10, GRO: 14.5, LIF: 10 }
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.workspace.presetConfig.custom_allocation, true);
    const beforeState = await snapshot();
    await provisioner.provisionBusinessWithLinkedIndividual(owner, null, null, pool);
    assert.deepEqual(await snapshot(), beforeState);
  });

  it('preserves legacy franchise data until the owner explicitly saves', async () => {
    const legacy = { franchise_fee_pct: 4, gross_marketing_pct: 1, gross_innovation_pct: 0 };
    await pool.query('UPDATE workspaces SET preset_config=$2::jsonb WHERE id=$1', [business.id, JSON.stringify(legacy)]);
    const beforeState = await snapshot();
    await provisioner.provisionBusinessWithLinkedIndividual(owner, null, null, pool);
    const preview = await request('POST', '/api/mod_workspaces/industry-preset/preview', {
      industry_preset_code: 'franchisor', preset_config: legacy, depositCents: 100000
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.preview.config.royalty_pct, 3);
    assert.deepEqual(await snapshot(), beforeState);
  });

  it('rejects unauthorized, Personal, invalid, and inactive changes', async () => {
    const beforeState = await snapshot();
    const body = { industry_preset_code: 'standard_business', preset_config: {} };
    assert.equal((await request('PATCH', `/api/mod_workspaces/${business.id}/industry-preset`, body, other)).status, 404);
    assert.equal((await request('PATCH', `/api/mod_workspaces/${personal.id}/industry-preset`, body)).status, 403);
    assert.equal((await request('PATCH', `/api/mod_workspaces/${business.id}/industry-preset`, {
      industry_preset_code: 'franchisor',
      preset_config: { royalty_pct: 6, marketing_pct: 'bad', innovation_pct: 1 }
    })).status, 400);
    assert.equal((await request('PATCH', `/api/mod_workspaces/${business.id}/allocations`, {
      allocations: { NEC: 10, VEL: 10, RES: 10, GRO: 10, LIF: 10 }
    })).status, 400);
    await pool.query("UPDATE workspaces SET status='DOWNGRADED_FREE' WHERE id=$1", [business.id]);
    assert.equal((await request('PATCH', `/api/mod_workspaces/${business.id}/industry-preset`, body)).status, 409);
    await pool.query("UPDATE workspaces SET status='ACTIVE' WHERE id=$1", [business.id]);
    assert.deepEqual(await snapshot(), beforeState);
  });

  it('rolls back a preset change if its audit record cannot be written', async () => {
    const beforeState = await snapshot();
    await pool.query(`
      CREATE OR REPLACE FUNCTION phase3_fail_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit failure'; END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER phase3_fail_audit BEFORE INSERT ON workspace_access_audit_logs
      FOR EACH ROW EXECUTE FUNCTION phase3_fail_audit();
    `);
    try {
      const res = await request('PATCH', `/api/mod_workspaces/${business.id}/industry-preset`, {
        industry_preset_code: 'telecom', preset_config: {}
      });
      assert.equal(res.status, 500);
      assert.deepEqual(await snapshot(), beforeState);
    } finally {
      await pool.query('DROP TRIGGER phase3_fail_audit ON workspace_access_audit_logs; DROP FUNCTION phase3_fail_audit();');
    }
  });

  it('recreates a missing allocation row from the saved preset', async () => {
    await pool.query('DELETE FROM workspace_bucket_configs WHERE workspace_id=$1', [business.id]);
    await provisioner.provisionBusinessWithLinkedIndividual(owner, null, null, pool);
    const row = (await pool.query('SELECT * FROM workspace_bucket_configs WHERE workspace_id=$1', [business.id])).rows[0];
    assert.equal(Number(row.gro_pct), 25);
  });
});
