'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const bcrypt = require('bcrypt');

const testUrl = process.env.DELETION_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/facts_deletion') {
    throw new Error('DELETION_TEST_DATABASE_URL must point to local database facts_deletion.');
  }
  process.env.DATABASE_URL = testUrl;
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'facts_test_jwt_secret';

const MESSAGE = 'Use the Business deposit, Owner\'s Draw, intercompany transfer, cash sweep, or reversal action to record this entry.';

describe('Account deletion with workspace financial records on local PostgreSQL', { skip: !testUrl }, () => {
  let pool, server, base, prov, deletion, admin, parentUser;
  const key = () => crypto.randomUUID();
  const password = 'delete-me-password';
  const originalFlag = process.env.BUSINESS_HOLDING_ENABLED;
  const emails = [];
  const sessions = [];

  async function request(method, path, body, user) {
    const headers = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = `Bearer ${require('jsonwebtoken').sign({ userId: user }, process.env.JWT_SECRET)}`;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }
  const ws = (method, path, body, user) => request(method, '/api/mod_workspaces' + path, body, user);
  const ok = async (p) => { const r = await p; assert.ok(r.status < 300, JSON.stringify(r.data)); return r.data; };

  async function newUser(label, referredBy = null) {
    const { rows } = await pool.query(
      `INSERT INTO users(email, password_hash, referred_by_user_id) VALUES ($1, $2, $3) RETURNING id`,
      [`${label}-${key()}@example.test`, await bcrypt.hash(password, 4), referredBy]
    );
    return rows[0].id;
  }

  async function ownerWith(records) {
    const id = await newUser('owner');
    const w = await prov.provisionBusinessWithLinkedIndividual(id, 'Parent', null, pool);
    const parent = w.businessWorkspace.id;
    await ok(ws('POST', '/admin/holdings/grant', { workspaceId: parent }, admin));
    const child = (await ok(ws('POST', `/${parent}/children`, { name: 'Child', idempotencyKey: key() }, id))).workspace.id;
    await ok(ws('POST', `/${parent}/opening-balance`, { allocations: { NEC: 50000, RES: 5000 }, idempotencyKey: key() }, id));
    await ok(ws('POST', `/${child}/opening-balance`, { allocations: { NEC: 20000, RES: 10000 }, idempotencyKey: key() }, id));
    if (records.includes('draw')) {
      await ok(ws('POST', '/owner-draw', {
        businessWorkspaceId: parent, personalWorkspaceId: w.personalWorkspace.id, amountCents: 1000, idempotencyKey: key()
      }, id));
    }
    if (records.includes('transfer')) {
      await ok(ws('POST', `/holdings/${parent}/transfers`, {
        fromWorkspaceId: parent, toWorkspaceId: child, amountCents: 2000, idempotency_key: key()
      }, id));
    }
    if (records.includes('rule')) await ok(ws('POST', `/holdings/${parent}/sweeps/rules/${child}`, { retainCents: 1000 }, id));
    if (records.includes('sweep')) {
      const preview = await ok(ws('GET', `/holdings/${parent}/sweeps/preview`, undefined, id));
      const items = preview.subsidiaries.filter((s) => s.eligibleCents > 0)
        .map((s) => ({ subsidiaryId: s.subsidiaryId, amountCents: s.eligibleCents, bucket: s.bucket }));
      await ok(ws('POST', `/holdings/${parent}/sweeps`, { items, idempotency_key: key() }, id));
    }
    return { id, parent, child, personal: w.personalWorkspace.id };
  }

  const exists = async (id) => (await pool.query('SELECT 1 FROM users WHERE id = $1', [id])).rowCount === 1;
  const owned = async (id) => {
    const out = {};
    for (const [table, col] of [
      ['owner_draw_transfers', 'initiator_user_id'], ['intercompany_transfers', 'owner_user_id'],
      ['holding_sweep_rules', 'owner_user_id'], ['holding_sweep_runs', 'owner_user_id'],
      ['holding_sweep_items', 'owner_user_id'], ['workspaces', 'owner_user_id'],
      ['ledger_transactions', 'user_id'], ['user_accounts', 'user_id'],
      ['workspace_access_audit_logs', 'actor_user_id']
    ]) {
      out[table] = (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`, [id])).rows[0].n;
    }
    return out;
  };
  const remove = (user, pw = password, confirmation = 'DELETE') =>
    request('POST', '/api/settings/delete-account', { password: pw, confirmation }, user);

  async function blocked(userId, setup, cleanup) {
    const owner = typeof userId === 'object' ? userId : { id: userId };
    await setup(owner);
    const before = await owned(owner.id);
    const sent = emails.length;
    const ended = sessions.length;
    const r = await remove(owner.id);
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.error, deletion.BLOCKED_MESSAGE);
    assert.equal(emails.length, sent);
    assert.equal(sessions.length, ended);
    assert.equal(await exists(owner.id), true);
    assert.deepEqual(await owned(owner.id), before);
    if (cleanup) await cleanup(owner);
    return owner;
  }

  before(async () => {
    process.env.BUSINESS_HOLDING_ENABLED = 'true';
    ({ pool } = require('../db/pool'));
    prov = require('../lib/workspaceProvisioner');
    deletion = require('../lib/accountDeletion');
    await pool.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_creator BOOLEAN DEFAULT FALSE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS referrer_id INTEGER REFERENCES users(id);
      CREATE TABLE IF NOT EXISTS transactions (id SERIAL PRIMARY KEY, user_id INTEGER);
      CREATE TABLE IF NOT EXISTS affiliates (
        id SERIAL PRIMARY KEY,
        user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL,
        parent_affiliate_id INTEGER
      );
      CREATE TABLE IF NOT EXISTS orphan_pool (id SERIAL PRIMARY KEY, user_id INTEGER UNIQUE REFERENCES users(id));
      CREATE TABLE IF NOT EXISTS cohort_invites (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(64) NOT NULL UNIQUE,
        cohort_type VARCHAR(16) NOT NULL,
        invited_email VARCHAR(255) NOT NULL,
        invited_by_user_id BIGINT REFERENCES users(id)
      );
      CREATE TABLE IF NOT EXISTS cohort_agreements_signed (
        id BIGSERIAL PRIMARY KEY,
        invite_id BIGINT NOT NULL REFERENCES cohort_invites(id),
        user_id BIGINT REFERENCES users(id),
        cohort_type VARCHAR(16) NOT NULL,
        full_legal_name VARCHAR(255) NOT NULL,
        signer_email VARCHAR(255) NOT NULL,
        agreement_version VARCHAR(32) NOT NULL,
        agreement_text TEXT NOT NULL,
        signature_text VARCHAR(255) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_governance_profiles (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS billing_statements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES user_governance_profiles(user_id) ON DELETE RESTRICT,
        external_statement_id TEXT UNIQUE NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commission_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source_statement_id UUID NOT NULL REFERENCES billing_statements(id) ON DELETE RESTRICT,
        payer_user_id INTEGER NOT NULL REFERENCES user_governance_profiles(user_id) ON DELETE RESTRICT,
        recipient_user_id INTEGER NOT NULL REFERENCES user_governance_profiles(user_id) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS admin_deletion_log (
        id SERIAL PRIMARY KEY, deleted_user_id INTEGER, deleted_email TEXT, deleted_name TEXT,
        admin_id INTEGER, admin_email TEXT, user_created_at TIMESTAMPTZ, transaction_count INTEGER,
        subscription_status TEXT, affiliate_tree_relinked BOOLEAN, children_relinked_count INTEGER, notes TEXT
      );
    `);
    await require('../services/workspaceAudit').ensureAuditTable(pool);

    admin = (await pool.query(
      'INSERT INTO users(email,is_admin,is_creator) VALUES ($1,TRUE,TRUE) RETURNING id',
      [`admin-${key()}@example.test`]
    )).rows[0].id;
    parentUser = await newUser('referrer');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = {
        destroy(cb) { sessions.push(Date.now()); cb(); }
      };
      next();
    });
    const { deleteAccount, AccountDeletionError } = deletion;
    // Same order as server.js: delete first, then end the session and record the email.
    app.post('/api/settings/delete-account', async (req, res) => {
      const auth = String(req.headers.authorization || '');
      const userId = require('jsonwebtoken').verify(auth.slice(7), process.env.JWT_SECRET).userId;
      const { password: pw, confirmation } = req.body || {};
      if (!pw || confirmation !== 'DELETE') return res.status(400).json({ error: 'invalid' });
      const user = (await pool.query('SELECT email, password_hash FROM users WHERE id = $1', [userId])).rows[0];
      if (!user || !(await bcrypt.compare(pw, user.password_hash))) return res.status(400).json({ error: 'Incorrect password' });
      try {
        await deleteAccount(pool, userId);
        await new Promise((resolve) => req.session.destroy(() => resolve()));
        emails.push(user.email);
        return res.json({ success: true });
      } catch (err) {
        if (err instanceof AccountDeletionError) return res.status(err.status).json({ error: err.message });
        throw err;
      }
    });
    app.use('/api/mod_workspaces', require('../modules/mod_workspaces').routes);
    app.use('/api/mod_ledger', require('../modules/mod_ledger').routes);
    const adminModule = require('../routes/admin');
    adminModule.bindAdminRuntime({ isCreator: async (id) => id === admin });
    app.use((req, res, next) => {
      const auth = String(req.headers.authorization || '');
      if (auth.startsWith('Bearer ')) req.userId = require('jsonwebtoken').verify(auth.slice(7), process.env.JWT_SECRET).userId;
      next();
    });
    app.use('/api/admin', adminModule.router);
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

  it('keeps the self-service handler order and the exact ledger message in the source', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const start = source.indexOf("app.post('/api/settings/delete-account'");
    const handler = source.slice(start, source.indexOf('\n});', start));
    const order = ['deleteAccount(pool, userId)', 'req.session.destroy', 'await sendEmail(', 'res.json({ success: true'];
    const positions = order.map((s) => handler.indexOf(s));
    assert.ok(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1])), JSON.stringify(positions));
    const ledger = fs.readFileSync(path.join(__dirname, '..', 'modules', 'mod_ledger', 'index.js'), 'utf8');
    assert.ok(ledger.includes(`error: '${MESSAGE.replace(/'/g, "\\'")}'`));
  });

  it('rejects reserved ledger types with the exact message', async () => {
    const owner = await ownerWith([]);
    const r = await request('POST', `/api/mod_ledger/workspaces/${owner.parent}/transactions`,
      { amount: 1, allocation_bucket: 'NEC', transaction_type: 'INTERCOMPANY_IN' }, owner.id);
    assert.equal(r.status, 400);
    assert.equal(r.data.error, MESSAGE);
  });

  it('deletes each kind of workspace financial record with the account', async () => {
    for (const records of [['draw'], ['transfer'], ['rule'], ['sweep'], ['draw', 'transfer', 'rule', 'sweep']]) {
      const owner = await ownerWith(records);
      const before = emails.length;
      const r = await remove(owner.id);
      assert.equal(r.status, 200, JSON.stringify({ records, data: r.data }));
      assert.equal(emails.length, before + 1);
      assert.equal(await exists(owner.id), false);
      assert.deepEqual(Object.values(await owned(owner.id)), [0, 0, 0, 0, 0, 0, 0, 0, 0]);
    }
  });

  it('deletes a user who owns a holding company and its subsidiaries', async () => {
    const owner = await ownerWith(['rule']);
    assert.equal((await remove(owner.id)).status, 200);
    assert.equal(await exists(owner.id), false);
    assert.equal((await pool.query('SELECT 1 FROM workspaces WHERE id = ANY($1::uuid[])', [[owner.parent, owner.child]])).rowCount, 0);
  });

  it('deletes a user with ledger entries that reference user accounts', async () => {
    const owner = await ownerWith([]);
    const account = (await pool.query(
      `INSERT INTO user_accounts (user_id, account_name, account_type, workspace_id)
       VALUES ($1, 'Operations', 'checking', $2) RETURNING account_id`,
      [owner.id, owner.parent]
    )).rows[0].account_id;
    await pool.query(
      `INSERT INTO ledger_transactions (user_id, amount, allocation_bucket, transaction_type, workspace_id, source_account_id, destination_account_id)
       VALUES ($1, 1, 'NEC', 'MANUAL', $2, $3, $3)`,
      [owner.id, owner.parent, account]
    );
    const r = await remove(owner.id);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(await exists(owner.id), false);
    assert.equal((await pool.query('SELECT 1 FROM user_accounts WHERE user_id = $1', [owner.id])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM ledger_transactions WHERE user_id = $1', [owner.id])).rowCount, 0);
  });

  it('keeps the account, session, and records when the password is wrong', async () => {
    const owner = await ownerWith(['sweep']);
    const before = await owned(owner.id);
    const sent = emails.length;
    const ended = sessions.length;
    assert.equal((await remove(owner.id, 'wrong-password')).status, 400);
    assert.equal(emails.length, sent);
    assert.equal(sessions.length, ended);
    assert.equal(await exists(owner.id), true);
    assert.deepEqual(await owned(owner.id), before);
  });

  it('returns a clear error and leaves remaining blockers unchanged', async () => {
    await blocked(await ownerWith(['draw', 'sweep']), async (owner) => {
      await pool.query('INSERT INTO orphan_pool (user_id) VALUES ($1)', [owner.id]);
    }, async (owner) => {
      assert.equal((await pool.query('SELECT 1 FROM orphan_pool WHERE user_id = $1', [owner.id])).rowCount, 1);
      await pool.query('DELETE FROM orphan_pool WHERE user_id = $1', [owner.id]);
    });

    await blocked(await ownerWith(['draw']), async (owner) => {
      const invite = (await pool.query(
        `INSERT INTO cohort_invites (code, cohort_type, invited_email, invited_by_user_id)
         VALUES ($1, 'FOUNDER', $2, $3) RETURNING id`,
        [`code-${key()}`, `invite-${key()}@example.test`, parentUser]
      )).rows[0].id;
      await pool.query(
        `INSERT INTO cohort_agreements_signed
           (invite_id, user_id, cohort_type, full_legal_name, signer_email, agreement_version, agreement_text, signature_text)
         VALUES ($1, $2, 'FOUNDER', 'Owner', 'owner@example.test', 'v1', 'text', 'Owner')`,
        [invite, owner.id]
      );
    }, async (owner) => {
      assert.equal((await pool.query('SELECT 1 FROM cohort_agreements_signed WHERE user_id = $1', [owner.id])).rowCount, 1);
      await pool.query('DELETE FROM cohort_agreements_signed WHERE user_id = $1', [owner.id]);
    });

    await blocked(await ownerWith(['rule']), async (owner) => {
      await pool.query(
        `INSERT INTO cohort_invites (code, cohort_type, invited_email, invited_by_user_id)
         VALUES ($1, 'PRIME100', $2, $3)`,
        [`code-${key()}`, `invite-${key()}@example.test`, owner.id]
      );
    }, async (owner) => {
      assert.equal((await pool.query('SELECT 1 FROM cohort_invites WHERE invited_by_user_id = $1', [owner.id])).rowCount, 1);
      await pool.query('DELETE FROM cohort_invites WHERE invited_by_user_id = $1', [owner.id]);
    });

    const referrer = await ownerWith([]);
    const referred = await newUser('referred');
    await blocked(referrer, async () => {
      await pool.query('UPDATE users SET referrer_id = $2 WHERE id = $1', [referred, referrer.id]);
    }, async () => {
      assert.equal((await pool.query('SELECT referrer_id FROM users WHERE id = $1', [referred])).rows[0].referrer_id, referrer.id);
      await pool.query('UPDATE users SET referrer_id = NULL WHERE id = $1', [referred]);
      await pool.query('DELETE FROM users WHERE id = $1', [referred]);
    });

    await blocked(await ownerWith(['draw']), async (owner) => {
      await pool.query('INSERT INTO user_governance_profiles (user_id) VALUES ($1)', [owner.id]);
      await pool.query(
        `INSERT INTO billing_statements (user_id, external_statement_id) VALUES ($1, $2)`,
        [owner.id, `stmt-${key()}`]
      );
    }, async (owner) => {
      assert.equal((await pool.query('SELECT 1 FROM billing_statements WHERE user_id = $1', [owner.id])).rowCount, 1);
      await pool.query('DELETE FROM billing_statements WHERE user_id = $1', [owner.id]);
      await pool.query('DELETE FROM user_governance_profiles WHERE user_id = $1', [owner.id]);
    });

    const payer = await ownerWith([]);
    const recipient = await newUser('recipient');
    await blocked(payer, async () => {
      await pool.query('INSERT INTO user_governance_profiles (user_id) VALUES ($1), ($2)', [payer.id, recipient]);
      const statement = (await pool.query(
        `INSERT INTO billing_statements (user_id, external_statement_id) VALUES ($1, $2) RETURNING id`,
        [recipient, `stmt-${key()}`]
      )).rows[0].id;
      await pool.query(
        `INSERT INTO commission_allocations (source_statement_id, payer_user_id, recipient_user_id) VALUES ($1, $2, $3)`,
        [statement, payer.id, recipient]
      );
    }, async () => {
      assert.equal((await pool.query('SELECT 1 FROM commission_allocations WHERE payer_user_id = $1', [payer.id])).rowCount, 1);
      await pool.query('DELETE FROM commission_allocations WHERE payer_user_id = $1', [payer.id]);
      await pool.query('DELETE FROM billing_statements WHERE user_id = $1', [recipient]);
      await pool.query('DELETE FROM user_governance_profiles WHERE user_id = ANY($1::int[])', [[payer.id, recipient]]);
      await pool.query('DELETE FROM users WHERE id = $1', [recipient]);
    });

    const holding = await ownerWith(['transfer']);
    const other = await newUser('other-owner');
    let foreignChild;
    await blocked(holding, async () => {
      foreignChild = (await pool.query(
        `INSERT INTO workspaces (owner_user_id, name, kind, tier_code, status, parent_workspace_id, is_subsidiary)
         VALUES ($1, 'Foreign child', 'BUSINESS', 'BUSINESS', 'ACTIVE', $2, TRUE) RETURNING id`,
        [other, holding.parent]
      )).rows[0].id;
    }, async () => {
      assert.equal((await pool.query('SELECT owner_user_id, parent_workspace_id FROM workspaces WHERE id = $1', [foreignChild])).rows[0].owner_user_id, other);
      await pool.query('DELETE FROM workspaces WHERE id = $1', [foreignChild]);
      await pool.query('DELETE FROM users WHERE id = $1', [other]);
    });
  });

  it('waits for an in-progress ledger write and asks for a retry when the lock is busy', async () => {
    const owner = await ownerWith(['draw']);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [owner.id]);
      const r = await remove(owner.id);
      assert.equal(r.status, 409, JSON.stringify(r.data));
      assert.equal(r.data.error, deletion.RETRY_MESSAGE);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    assert.equal(await exists(owner.id), true);
    assert.equal((await remove(owner.id)).status, 200);
  });

  it('lets an administrator delete an account with financial records and relinks its children', async () => {
    const target = await ownerWith(['draw', 'transfer', 'rule', 'sweep']);
    await pool.query('UPDATE users SET referred_by_user_id = $2 WHERE id = $1', [target.id, parentUser]);
    const child = await newUser('child', target.id);
    const parentAff = (await pool.query('INSERT INTO affiliates(user_id) VALUES ($1) RETURNING id', [parentUser])).rows[0].id;
    const targetAff = (await pool.query(
      'INSERT INTO affiliates(user_id, parent_affiliate_id) VALUES ($1, $2) RETURNING id', [target.id, parentAff]
    )).rows[0].id;
    const childAff = (await pool.query(
      'INSERT INTO affiliates(user_id, parent_affiliate_id) VALUES ($1, $2) RETURNING id', [child, targetAff]
    )).rows[0].id;

    assert.equal((await request('DELETE', `/api/admin/users/${target.id}`, { notes: 'test' }, target.id)).status, 403);
    const r = await request('DELETE', `/api/admin/users/${target.id}`, { notes: 'test' }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.relinked_children, 2);
    assert.equal(await exists(target.id), false);
    assert.equal((await pool.query('SELECT referred_by_user_id FROM users WHERE id = $1', [child])).rows[0].referred_by_user_id, parentUser);
    assert.equal((await pool.query('SELECT parent_affiliate_id FROM affiliates WHERE id = $1', [childAff])).rows[0].parent_affiliate_id, parentAff);
    assert.equal((await pool.query('SELECT user_id FROM affiliates WHERE id = $1', [targetAff])).rows[0].user_id, null);
    assert.equal((await pool.query('SELECT 1 FROM admin_deletion_log WHERE deleted_user_id = $1', [target.id])).rowCount, 1);
    await pool.query('DELETE FROM users WHERE id = $1', [child]);
  });

  it('lets an administrator delete a referrer named only through referrer_id', async () => {
    const target = await ownerWith(['draw']);
    await pool.query('UPDATE users SET referred_by_user_id = $2 WHERE id = $1', [target.id, parentUser]);
    const referred = await newUser('referrer-id-only');
    await pool.query('UPDATE users SET referrer_id = $2, referred_by_user_id = NULL WHERE id = $1', [referred, target.id]);

    const r = await request('DELETE', `/api/admin/users/${target.id}`, { notes: 'referrer_id only' }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.relinked_children, 1);
    assert.equal(await exists(target.id), false);
    const leftover = await pool.query(
      'SELECT COUNT(*)::int AS n FROM users WHERE referrer_id = $1 OR referred_by_user_id = $1',
      [target.id]
    );
    assert.equal(leftover.rows[0].n, 0);
    const moved = (await pool.query(
      'SELECT referrer_id, referred_by_user_id FROM users WHERE id = $1',
      [referred]
    )).rows[0];
    assert.equal(moved.referrer_id, parentUser);
    assert.equal(moved.referred_by_user_id, null);
    assert.equal((await pool.query('SELECT 1 FROM admin_deletion_log WHERE deleted_user_id = $1', [target.id])).rowCount, 1);
    await pool.query('UPDATE users SET referrer_id = NULL WHERE id = $1', [referred]);
    await pool.query('DELETE FROM users WHERE id = $1', [referred]);
  });

  it('rolls back administrator relinking when another record blocks deletion', async () => {
    const target = await ownerWith(['sweep']);
    await pool.query('UPDATE users SET referred_by_user_id = $2 WHERE id = $1', [target.id, parentUser]);
    const child = await newUser('child', target.id);
    await pool.query('UPDATE users SET referrer_id = $2 WHERE id = $1', [child, target.id]);
    await pool.query('INSERT INTO orphan_pool (user_id) VALUES ($1)', [target.id]);
    const r = await request('DELETE', `/api/admin/users/${target.id}`, {}, admin);
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.error, deletion.BLOCKED_MESSAGE);
    assert.equal(await exists(target.id), true);
    assert.equal((await pool.query('SELECT referred_by_user_id FROM users WHERE id = $1', [child])).rows[0].referred_by_user_id, target.id);
    assert.equal((await pool.query('SELECT referrer_id FROM users WHERE id = $1', [child])).rows[0].referrer_id, target.id);
    assert.equal((await pool.query('SELECT 1 FROM orphan_pool WHERE user_id = $1', [target.id])).rowCount, 1);
    assert.equal((await pool.query('SELECT 1 FROM admin_deletion_log WHERE deleted_user_id = $1', [target.id])).rowCount, 0);
    await pool.query('DELETE FROM orphan_pool WHERE user_id = $1', [target.id]);
    await pool.query('UPDATE users SET referred_by_user_id = NULL, referrer_id = NULL WHERE id = $1', [child]);
    await pool.query('DELETE FROM users WHERE id = $1', [child]);
    assert.equal((await request('DELETE', `/api/admin/users/${target.id}`, {}, admin)).status, 200);
  });
});
