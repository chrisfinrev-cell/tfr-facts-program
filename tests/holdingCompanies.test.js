'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const testUrl = process.env.PHASE3_HOLDING_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/facts_phase3_pr3') {
    throw new Error('PHASE3_HOLDING_TEST_DATABASE_URL must point to local database facts_phase3_pr3.');
  }
  process.env.DATABASE_URL = testUrl;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';

describe('Holding company hierarchy on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, server, base, prov, owner, other, admin, business, personal, foreign;
  let childA, childB;
  const key = () => crypto.randomUUID();
  const originalFlag = process.env.BUSINESS_HOLDING_ENABLED;

  async function request(method, path, body, user = owner) {
    const jwt = require('jsonwebtoken');
    const headers = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET)}`;
    const res = await fetch(base + '/api/mod_workspaces' + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, data: await res.json() };
  }
  const create = (name, idempotencyKey = key()) =>
    request('POST', `/${business.id}/children`, { name, idempotencyKey });
  const deposit = (id, amountCents = 10000) =>
    request('POST', `/${id}/deposits`, { amountCents, idempotencyKey: key() });
  const draw = (id, amountCents = 1000) =>
    request('POST', '/owner-draw', {
      businessWorkspaceId: id, personalWorkspaceId: personal.id,
      amountCents, sourceBusinessBucket: 'NEC', idempotencyKey: key()
    });
  const row = async (id) => (await pool.query('SELECT * FROM workspaces WHERE id=$1', [id])).rows[0];
  const buckets = async (id) => (await pool.query('SELECT * FROM workspace_bucket_configs WHERE workspace_id=$1', [id])).rows[0];

  before(async () => {
    delete process.env.BUSINESS_HOLDING_ENABLED;
    ({ pool } = require('../db/pool'));
    prov = require('../lib/workspaceProvisioner');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_creator BOOLEAN DEFAULT FALSE');
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT');
    const suffix = key();
    const user = async (name, isAdmin = false) => (await pool.query(
      'INSERT INTO users(email,is_admin) VALUES ($1,$2) RETURNING id', [`${name}-${suffix}@example.test`, isAdmin]
    )).rows[0].id;
    owner = await user('owner');
    other = await user('other');
    admin = await user('admin', true);
    const created = await prov.provisionBusinessWithLinkedIndividual(owner, 'Parent Business', null, pool);
    business = created.businessWorkspace;
    personal = created.personalWorkspace;
    foreign = (await prov.provisionBusinessWithLinkedIndividual(other, 'Foreign Business', null, pool)).businessWorkspace;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/mod_workspaces', require('../modules/mod_workspaces').routes);
    app.use('/api/mod_ledger', require('../modules/mod_ledger').routes);
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (originalFlag === undefined) delete process.env.BUSINESS_HOLDING_ENABLED;
    else process.env.BUSINESS_HOLDING_ENABLED = originalFlag;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  it('is disabled by default and requires an explicit migration', async () => {
    assert.equal((await request('GET', '/holdings')).data.enabled, false);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: business.id }, admin)).status, 404);
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    const ready = await require('../lib/holdingWorkspaces').hierarchyReady(pool);
    if (!ready) {
      const r = await request('POST', '/admin/holdings/grant', { workspaceId: business.id }, admin);
      assert.equal(r.status, 503);
    }
    const beforeRows = (await pool.query('SELECT * FROM workspaces WHERE owner_user_id=$1 ORDER BY id', [owner])).rows;
    const migration = require('../migrations/20261227211000_workspace_holding_hierarchy');
    await migration.up(pool);
    await migration.up(pool);
    const afterRows = (await pool.query('SELECT * FROM workspaces WHERE owner_user_id=$1 ORDER BY id', [owner])).rows;
    for (let i = 0; i < beforeRows.length; i++) {
      for (const k of Object.keys(beforeRows[i])) assert.deepEqual(afterRows[i][k], beforeRows[i][k]);
    }
    await prov.ensureWorkspaceSchema(pool);
    assert.equal(await require('../lib/holdingWorkspaces').hierarchyReady(pool), true);
  });

  it('allows only administrators to grant the holding tier', async () => {
    assert.equal((await request('GET', '/holdings', undefined, null)).status, 401);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: business.id })).status, 403);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: personal.id }, admin)).status, 409);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: business.id, maxChildWorkspaces: 26 }, admin)).status, 400);
    assert.equal((await create('Before grant')).status, 409);
    const email = (await pool.query('SELECT email FROM users WHERE id=$1', [owner])).rows[0].email;
    const r = await request('POST', '/admin/holdings/grant', { ownerEmail: email, maxChildWorkspaces: 2 }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.workspace.holding_tier, 'business_holding');
    assert.equal(r.data.workspace.tier_code, 'BUSINESS');
    assert.equal(r.data.workspace.kind, 'BUSINESS');
  });

  it('creates standard subsidiaries, prevents duplicate retries, and enforces limits', async () => {
    const k = key();
    const a = await create('Subsidiary A', k);
    assert.equal(a.status, 201, JSON.stringify(a.data));
    childA = a.data.workspace;
    const retry = await create('Subsidiary A', k);
    assert.equal(retry.status, 200);
    assert.equal(retry.data.workspace.id, childA.id);
    assert.equal((await create('Different', k)).status, 409);
    assert.deepEqual(
      Object.values(await buckets(childA.id)).slice(1).map(Number),
      [40, 30, 10, 10, 10, 0]
    );

    const concurrent = await Promise.all([create('Subsidiary B'), create('Subsidiary C')]);
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [201, 409]);
    childB = concurrent.find((r) => r.status === 201).data.workspace;
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: business.id, maxChildWorkspaces: 1 }, admin)).status, 409);

    await assert.rejects(pool.query(
      `INSERT INTO workspaces(owner_user_id,name,kind) VALUES ($1,'Second personal','PERSONAL')`, [owner]
    ), /idx_workspaces_owner_personal_unique/);
    await assert.rejects(pool.query(
      `INSERT INTO workspaces(owner_user_id,name,kind) VALUES ($1,'Second primary','BUSINESS')`, [owner]
    ), /idx_workspaces_owner_primary_business_unique/);
  });

  it('keeps subsidiary allocations and ledger entries separate', async () => {
    const saved = await request('PATCH', `/${childA.id}/industry-preset`, {
      industry_preset_code: 'franchisor',
      preset_config: { royalty_pct: 6, marketing_innovation_pct: 1 }
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    const d = await request('POST', `/${childA.id}/deposits`, { grossCents: 10000000, idempotencyKey: key() });
    assert.equal(d.status, 201, JSON.stringify(d.data));
    assert.equal(Number(d.data.transaction.amount), 7000);
    assert.equal((await deposit(business.id, 1000)).status, 201);

    const childDraw = await draw(childA.id, 10000);
    assert.equal(childDraw.status, 201, JSON.stringify(childDraw.data));
    assert.equal((await draw(childB.id, 1)).status, 409);
    assert.equal((await draw(business.id, 100)).status, 201);
    assert.equal((await request('GET', `/${childA.id}/business-ledger`, undefined, other)).status, 404);
  });

  it('detaches and reattaches subsidiaries without changing saved data', async () => {
    const saved = await buckets(childA.id);
    assert.equal((await request('POST', `/${business.id}/children/${childA.id}/detach`, {}, other)).status, 404);
    const detached = await request('POST', `/${business.id}/children/${childA.id}/detach`, {});
    assert.equal(detached.status, 200, JSON.stringify(detached.data));
    assert.equal((await deposit(childA.id)).status, 409);
    assert.equal((await draw(childA.id)).status, 409);
    assert.equal((await request('PATCH', `/${childA.id}/allocations`, {
      allocations: { NEC: 40, VEL: 30, RES: 10, GRO: 10, LIF: 10 }
    })).status, 409);
    const generic = await fetch(`${base}/api/mod_ledger/workspaces/${childA.id}/transactions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${require('jsonwebtoken').sign({ userId: owner }, process.env.JWT_SECRET)}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ amount: 1, allocation_bucket: 'NEC', transaction_type: 'MANUAL' })
    });
    assert.equal(generic.status, 409);

    for (const [id, status] of [[foreign.id, 404], [personal.id, 409], [business.id, 409]]) {
      assert.equal((await request('POST', `/${business.id}/children/attach`, { childWorkspaceId: id })).status, status);
    }
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: childA.id }, admin)).status, 409);
    const attached = await request('POST', `/${business.id}/children/attach`, { childWorkspaceId: childA.id });
    assert.equal(attached.status, 200, JSON.stringify(attached.data));
    assert.deepEqual(await buckets(childA.id), saved);
  });

  it('provisions and synchronizes only the primary Business', async () => {
    const saved = await buckets(childA.id);
    const { syncWorkspacesForPricingTier } = require('../lib/syncWorkspacesForPricingTier');
    const synced = await syncWorkspacesForPricingTier(owner, 'business_bundle', pool, 'Owner');
    assert.equal(synced.workspaces.businessWorkspace.id, business.id);
    assert.equal((await row(business.id)).holding_status, 'ACTIVE');
    assert.deepEqual(await buckets(childA.id), saved);
    assert.equal((await row(personal.id)).sponsored_by_workspace_id, business.id);
    await prov.ensureWorkspaceSchema(pool);
    assert.equal(await require('../lib/holdingWorkspaces').hierarchyReady(pool), true);
  });

  it('hides the catalog entry until Official Launch and never enables checkout', async () => {
    assert.deepEqual((await request('GET', '/holdings/catalog')).data.tiers, []);
    const catalog = require('../lib/pricingTierCatalog');
    assert.equal(catalog.buildTierCatalogPayload().workspace_add_on_tiers, undefined);
    assert.equal(catalog.buildTierCatalogPayload({ includeHolding: true }).workspace_add_on_tiers[0].canonical, 'business_holding');
    assert.equal((await request('POST', '/holdings/checkout', {})).status, 409);
    assert.equal((await request('GET', `/admin/holdings/${business.id}`)).status, 403);
    assert.equal((await request('GET', `/admin/holdings/${business.id}`, undefined, admin)).status, 200);
  });

  it('retains accounts with holding data during inactive-account cleanup', async () => {
    const { savedDataRetention } = require('../lib/inactiveCleanupSavedData');
    assert.ok(await savedDataRetention(pool, { id: owner }));

    const basic = (await pool.query(
      'INSERT INTO users(email) VALUES ($1) RETURNING id', [`basic-${key()}@example.test`]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO workspaces(owner_user_id,name,kind,tier_code,status)
       VALUES ($1,'Personal Household','PERSONAL','FREE','ACTIVE')`, [basic]
    );
    assert.equal(await savedDataRetention(pool, { id: basic }), null);

    const holdingOnly = (await pool.query(
      'INSERT INTO users(email) VALUES ($1) RETURNING id', [`holding-${key()}@example.test`]
    )).rows[0].id;
    await pool.query(
      `INSERT INTO workspaces(owner_user_id,name,kind,tier_code,status,
         holding_tier,holding_status,max_child_workspaces)
       VALUES ($1,'Holding','BUSINESS','BUSINESS','ACTIVE','business_holding','CANCELLED',10)`,
      [holdingOnly]
    );
    assert.equal(await savedDataRetention(pool, { id: holdingOnly }), 'public.workspaces');
  });

  it('cancels holding access while retaining workspaces, records, and Personal Elite', async () => {
    await prov.activatePersonalEliteForUser(owner, 'sub_elite_test', pool);
    const beforePersonal = await row(personal.id);
    const count = (await pool.query('SELECT count(*)::int AS n FROM ledger_transactions WHERE user_id=$1', [owner])).rows[0].n;
    const cancelled = await request('POST', `/admin/holdings/${business.id}/cancel`, {}, admin);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
    assert.deepEqual(await row(personal.id), beforePersonal);
    assert.equal((await deposit(childA.id)).status, 409);
    assert.equal((await draw(childA.id)).status, 409);
    assert.equal((await create('After cancellation')).status, 409);
    assert.equal((await deposit(business.id, 100)).status, 201);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM ledger_transactions WHERE user_id=$1', [owner])).rows[0].n, count + 1);

    // Reprovisioning the underlying Business does not restore a cancelled holding grant.
    await prov.provisionBusinessWithLinkedIndividual(owner, null, null, pool);
    assert.equal((await row(business.id)).holding_status, 'CANCELLED');
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: business.id }, admin)).status, 200);
    assert.equal((await deposit(childA.id, 100)).status, 201);

    const { syncWorkspacesForPricingTier } = require('../lib/syncWorkspacesForPricingTier');
    await syncWorkspacesForPricingTier(owner, 'tfr_elite', pool);
    assert.equal((await row(business.id)).status, 'DOWNGRADED_FREE');
    assert.equal((await row(business.id)).holding_status, 'CANCELLED');
    assert.equal((await row(personal.id)).tier_code, 'ELITE');
    assert.equal((await row(personal.id)).status, 'ACTIVE');
    assert.equal((await row(childA.id)).parent_workspace_id, business.id);
    assert.equal((await deposit(childA.id)).status, 409);
  });

  it('blocks subsidiary writes when the feature flag is turned off', async () => {
    await prov.provisionBusinessWithLinkedIndividual(owner, null, null, pool);
    assert.equal((await request('POST', '/admin/holdings/grant', { workspaceId: business.id }, admin)).status, 200);
    delete process.env.BUSINESS_HOLDING_ENABLED;
    assert.equal((await deposit(childA.id)).status, 409);
    assert.equal((await create('Disabled')).status, 404);
    assert.equal((await deposit(business.id, 100)).status, 201);
    const list = await request('GET', '/');
    assert.equal(list.data.workspaces.length, 4);
    assert.equal((await request('POST', `/admin/holdings/${business.id}/cancel`, {}, admin)).status, 200);
  });
});
