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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await sleep(25);
  }
  throw new Error('Timed out waiting for concurrent operation.');
}

describe('Holding company concurrency on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, server, base, prov, owner, parent, child;
  const originalFlag = process.env.BUSINESS_HOLDING_ENABLED;
  const migration = require('../migrations/20261227211000_workspace_holding_hierarchy');

  before(async () => {
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    ({ pool } = require('../db/pool'));
    prov = require('../lib/workspaceProvisioner');
    await migration.up(pool);
    owner = (await pool.query('INSERT INTO users(email) VALUES ($1) RETURNING id', [`race-${crypto.randomUUID()}@example.test`])).rows[0].id;
    parent = (await prov.provisionBusinessWithLinkedIndividual(owner, 'Race Parent', null, pool)).businessWorkspace;
    await pool.query(
      `UPDATE workspaces SET holding_tier='business_holding', holding_status='ACTIVE', max_child_workspaces=10 WHERE id=$1`,
      [parent.id]
    );
    child = (await pool.query(
      `INSERT INTO workspaces(owner_user_id,name,kind,tier_code,status,parent_workspace_id,is_subsidiary)
       VALUES ($1,'Race Child','BUSINESS','BUSINESS','ACTIVE',$2,TRUE) RETURNING *`,
      [owner, parent.id]
    )).rows[0];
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

  function post(path, body) {
    const jwt = require('jsonwebtoken');
    return fetch(base + path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt.sign({ userId: owner }, process.env.JWT_SECRET)}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }).then(async (r) => ({ status: r.status, data: await r.json() }));
  }
  const manual = (memo, workspace = child.id, extra = {}) =>
    post(`/api/mod_ledger/workspaces/${workspace}/transactions`, {
      amount: 1, allocation_bucket: 'NEC', memo, ...extra
    });
  const count = async (memo) => (await pool.query(
    `SELECT count(*)::int AS n FROM ledger_transactions WHERE user_id=$1 AND metadata->>'memo'=$2`,
    [owner, memo]
  )).rows[0].n;
  const restore = () => pool.query(
    `UPDATE workspaces SET holding_status='ACTIVE' WHERE id=$1`, [parent.id]
  );
  const cancel = () => post(`/api/mod_workspaces/holdings/${parent.id}/cancel`, {});
  const waiting = async () => (await pool.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE '%pg_advisory_xact_lock(74231%'`
  )).rows[0].n > 0;

  async function withSchemaDatabase(fn) {
    const { Pool } = require('pg');
    const name = `facts_phase3_race_${crypto.randomBytes(6).toString('hex')}`;
    await pool.query(`CREATE DATABASE ${name}`);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    const db = new Pool({ connectionString: url.toString() });
    try {
      await db.query('CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT)');
      await prov.ensureWorkspaceSchema(db);
      assert.ok((await db.query(`SELECT to_regclass('public.idx_workspaces_owner_kind_unique') AS idx`)).rows[0].idx);
      await fn(db);
    } finally {
      await db.end();
      await pool.query(`DROP DATABASE ${name}`);
    }
  }

  it('does not recreate the old index when migration follows the initial schema check', async () => {
    await withSchemaDatabase(async (db) => {
      let migrated = false;
      const wrapper = {
        async query(sql, params) {
          const result = await db.query(sql, params);
          if (!migrated && String(sql).includes('holding-schema')) {
            assert.equal(result.rows[0].holding_ready, false);
            migrated = true;
            await migration.up(db);
          }
          return result;
        }
      };
      await prov.ensureWorkspaceSchema(wrapper);
      assert.equal(migrated, true);
      assert.equal(await require('../lib/holdingWorkspaces').hierarchyReady(db), true);
    });
  });

  it('makes a concurrent migration wait for an earlier runtime index creation', async () => {
    await withSchemaDatabase(async (db) => {
      const client = await db.connect();
      let pending;
      try {
        await client.query('BEGIN');
        await prov.ensureWorkspaceSchema(client);
        let finished = false;
        pending = migration.up(db).then(() => { finished = true; });
        await until(async () => (await db.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event_type='Lock'`
        )).rows[0].n > 0);
        assert.equal(finished, false);
        await client.query('COMMIT');
        await pending;
        assert.equal(await require('../lib/holdingWorkspaces').hierarchyReady(db), true);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
        if (pending) await pending.catch(() => {});
      }
    });
  });

  for (const [label, extra] of [
    ['single-bucket', {}],
    ['percentage', { allocations: { NEC: 40, VEL: 30, RES: 10, GRO: 10, LIF: 10 } }]
  ]) {
    it(`rejects a ${label} manual entry when cancellation commits first`, async () => {
      await restore();
      const memo = crypto.randomUUID();
      const client = await pool.connect();
      let pending;
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [owner]);
        pending = manual(memo, child.id, extra);
        await until(waiting);
        await client.query(`UPDATE workspaces SET holding_status='CANCELLED' WHERE id=$1`, [parent.id]);
        await client.query('COMMIT');
        const result = await pending;
        assert.equal(result.status, 409, JSON.stringify(result.data));
        assert.equal(result.data.code, 'SUBSIDIARY_READ_ONLY');
        assert.equal(await count(memo), 0);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
        if (pending) await pending.catch(() => {});
      }
    });
  }

  it('makes cancellation wait for a manual entry that started first', async () => {
    await restore();
    const memo = crypto.randomUUID();
    const inserted = deferred();
    const release = deferred();
    const originalConnect = pool.connect;
    pool.connect = function (...args) {
      if (args.length) return originalConnect.apply(this, args);
      return originalConnect.call(this).then((client) => {
      const originalQuery = client.query;
      const originalRelease = client.release;
      client.query = async function (sql, params) {
        const result = await originalQuery.apply(this, arguments);
        if (String(sql).includes('INSERT INTO ledger_transactions') && params && String(params[4]).includes(memo)) {
          inserted.resolve();
          await release.promise;
        }
        return result;
      };
      client.release = function (...releaseArgs) {
        client.query = originalQuery;
        client.release = originalRelease;
        return originalRelease.apply(this, releaseArgs);
      };
      return client;
      });
    };
    let entry, cancellation;
    try {
      entry = manual(memo);
      await Promise.race([
        inserted.promise,
        entry.then((r) => { throw new Error('Entry finished before pausing: ' + JSON.stringify(r)); })
      ]);
      let cancelled = false;
      cancellation = cancel().then((r) => { cancelled = true; return r; });
      await until(waiting);
      assert.equal(cancelled, false);
      release.resolve();
      assert.equal((await entry).status, 201);
      assert.equal((await cancellation).status, 200);
      assert.equal(await count(memo), 1);
    } finally {
      release.resolve();
      pool.connect = originalConnect;
      if (entry) await entry.catch(() => {});
      if (cancellation) await cancellation.catch(() => {});
    }
    assert.equal((await manual(crypto.randomUUID())).status, 409);
    assert.equal((await manual(crypto.randomUUID(), parent.id)).status, 201);
  });

  it('preserves validation errors and rolls back failed subsidiary entries', async () => {
    await restore();
    const invalid = await manual(crypto.randomUUID(), child.id, { allocation_bucket: 'LEG' });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.data));
    const reserved = await manual(crypto.randomUUID(), child.id, { transaction_type: 'BUSINESS_DEPOSIT' });
    assert.equal(reserved.status, 400, JSON.stringify(reserved.data));
    const percentage = await manual(crypto.randomUUID(), child.id, {
      allocations: { NEC: 40, VEL: 30, RES: 10, GRO: 10, LIF: 10 }
    });
    assert.equal(percentage.status, 201, JSON.stringify(percentage.data));

    const memo = crypto.randomUUID();
    await pool.query(`
      CREATE OR REPLACE FUNCTION public.fail_test_manual_entry() RETURNS trigger AS $$
      BEGIN
        IF NEW.metadata->>'memo' = TG_ARGV[0] THEN RAISE EXCEPTION 'test insert failure'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    try {
      await pool.query(`CREATE TRIGGER fail_test_manual_entry BEFORE INSERT ON ledger_transactions
        FOR EACH ROW EXECUTE FUNCTION public.fail_test_manual_entry('${memo}')`);
      const failed = await manual(memo);
      assert.equal(failed.status, 500);
      assert.equal(await count(memo), 0);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS fail_test_manual_entry ON ledger_transactions');
      await pool.query('DROP FUNCTION IF EXISTS public.fail_test_manual_entry()');
    }
    assert.equal((await cancel()).status, 200);
  });
});
