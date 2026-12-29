'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const testUrl = process.env.PLAID_OAUTH_TEST_DATABASE_URL;
if (testUrl && !['localhost', '127.0.0.1'].includes(new URL(testUrl).hostname)) {
  throw new Error('Plaid OAuth removal tests must use a local database.');
}

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'plaid-oauth-removal-test-secret';

const {
  buildLinkTokenRequest,
  removePlaidItemsForAccountDeletion,
  setPlaidClientForTests,
  encryptAccessToken,
  PLAID_REMOVE_FAILED_MESSAGE,
} = require('../modules/mod_plaid');
const { deleteAccount, AccountDeletionError } = require('../lib/accountDeletion');

const ORIGINAL_WEBHOOK = process.env.PLAID_WEBHOOK_URL;
const ORIGINAL_REDIRECT = process.env.PLAID_REDIRECT_URI;
const ORIGINAL_CLIENT_ID = process.env.PLAID_CLIENT_ID;
const ORIGINAL_SECRET = process.env.PLAID_SECRET;

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('Plaid link token redirect URI', () => {
  after(() => {
    restoreEnv('PLAID_WEBHOOK_URL', ORIGINAL_WEBHOOK);
    restoreEnv('PLAID_REDIRECT_URI', ORIGINAL_REDIRECT);
  });

  it('sends redirect_uri only when PLAID_REDIRECT_URI is set', () => {
    delete process.env.PLAID_WEBHOOK_URL;
    delete process.env.PLAID_REDIRECT_URI;
    const unset = buildLinkTokenRequest(42);
    assert.equal(Object.prototype.hasOwnProperty.call(unset, 'redirect_uri'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(unset, 'webhook'), false);

    process.env.PLAID_WEBHOOK_URL = 'https://app.factsmoney.com/api/mod_plaid/webhook';
    process.env.PLAID_REDIRECT_URI = 'https://app.factsmoney.com/plaid-oauth.html';
    const set = buildLinkTokenRequest(42);
    assert.equal(set.webhook, process.env.PLAID_WEBHOOK_URL);
    assert.equal(set.redirect_uri, process.env.PLAID_REDIRECT_URI);
    assert.equal(set.user.client_user_id, '42');
  });

  it('does not send an empty redirect_uri', () => {
    process.env.PLAID_REDIRECT_URI = '';
    const request = buildLinkTokenRequest(7);
    assert.equal(Object.prototype.hasOwnProperty.call(request, 'redirect_uri'), false);
  });
});

describe('Plaid OAuth return page', () => {
  it('is served at /plaid-oauth.html and reopens Link with the received redirect URI', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'plaid-oauth.html'), 'utf8');
    assert.match(html, /receivedRedirectUri:\s*window\.location\.href/);
    assert.match(html, /plaid_link_token/);
    assert.match(html, /\/api\/mod_plaid\/exchange-token/);

    const settings = fs.readFileSync(path.join(__dirname, '..', 'public', 'settings.html'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
    assert.match(settings, /localStorage\.setItem\('plaid_link_token'/);
    assert.match(app, /localStorage\.setItem\('plaid_link_token'/);

    const accountsChunkDir = path.join(__dirname, '..', 'web', 'out', '_next', 'static', 'chunks', 'app', 'accounts');
    const accountsChunks = fs.readdirSync(accountsChunkDir).filter((name) => name.startsWith('page-') && name.endsWith('.js'));
    assert.equal(accountsChunks.length, 1);
    const exportedAccounts = fs.readFileSync(path.join(accountsChunkDir, accountsChunks[0]), 'utf8');
    assert.match(exportedAccounts, /plaid_link_token/);

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const adminSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin.js'), 'utf8');
    assert.match(serverSrc, /deleteAccount\(pool, userId\)/);
    assert.match(adminSrc, /deleteAccount\(pool, targetUserId, \{ relink: true \}\)/);

    const appServer = express();
    appServer.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
    const server = await new Promise((resolve) => {
      const listening = appServer.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const { port } = server.address();
      const body = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/plaid-oauth.html`, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
      });
      assert.equal(body.status, 200);
      assert.match(body.text, /receivedRedirectUri/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Plaid item remove during account deletion', { skip: !testUrl }, () => {
  let admin;
  let pool;
  let dbName;
  const removedTokens = [];

  before(async () => {
    const { Pool } = require('pg');
    dbName = `plaid_oauth_${process.pid}_${Date.now()}`;
    admin = new Pool({ connectionString: testUrl, ssl: false });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(testUrl);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString(), ssl: false });
    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        referred_by_user_id INTEGER
      );
      CREATE TABLE user_events (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        event_type TEXT,
        metadata JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE SCHEMA mod_plaid;
      CREATE TABLE mod_plaid.user_items (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL UNIQUE,
        access_token_encrypted TEXT NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'active',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  });

  beforeEach(() => {
    removedTokens.length = 0;
    setPlaidClientForTests({
      itemRemove: async ({ access_token }) => {
        removedTokens.push(access_token);
        return { data: { request_id: 'test' } };
      },
    });
  });

  after(async () => {
    setPlaidClientForTests(null);
    restoreEnv('PLAID_CLIENT_ID', ORIGINAL_CLIENT_ID);
    restoreEnv('PLAID_SECRET', ORIGINAL_SECRET);
    if (pool) await pool.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    }
  });

  async function insertUser(label) {
    const { rows } = await pool.query(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`${label}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.test`]
    );
    return rows[0].id;
  }

  async function insertItem(userId, itemId, token) {
    await pool.query(
      `INSERT INTO mod_plaid.user_items (user_id, item_id, access_token_encrypted, status)
       VALUES ($1, $2, $3, 'active')`,
      [userId, itemId, encryptAccessToken(token)]
    );
  }

  async function userExists(userId) {
    const { rowCount } = await pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
    return rowCount === 1;
  }

  async function itemRow(itemId) {
    const { rows } = await pool.query(
      'SELECT status, access_token_encrypted FROM mod_plaid.user_items WHERE item_id = $1',
      [itemId]
    );
    return rows[0] || null;
  }

  it('removes the Plaid item before deleting the local token', async () => {
    const userId = await insertUser('remove-ok');
    await insertItem(userId, 'item-ok', 'access-sandbox-ok');

    const result = await deleteAccount(pool, userId);
    assert.equal(result.user.id, userId);
    assert.deepEqual(removedTokens, ['access-sandbox-ok']);
    assert.equal(await userExists(userId), false);
    assert.equal(await itemRow('item-ok'), null);
  });

  it('records a failed remove and leaves the account and token in place', async () => {
    const userId = await insertUser('remove-fail');
    await insertItem(userId, 'item-fail', 'access-sandbox-fail');
    setPlaidClientForTests({
      itemRemove: async () => {
        const err = new Error('upstream unavailable');
        err.response = { data: { error_code: 'INTERNAL_SERVER_ERROR', error_message: 'unavailable' } };
        throw err;
      },
    });

    await assert.rejects(
      () => deleteAccount(pool, userId),
      (err) => err instanceof AccountDeletionError
        && err.status === 502
        && err.code === 'PLAID_ITEM_REMOVE_FAILED'
        && err.message === PLAID_REMOVE_FAILED_MESSAGE
    );
    assert.equal(await userExists(userId), true);
    const row = await itemRow('item-fail');
    assert.equal(row.status, 'active');
    assert.ok(row.access_token_encrypted);

    const events = await pool.query(
      `SELECT event_type, metadata FROM user_events WHERE user_id = $1`,
      [userId]
    );
    assert.equal(events.rows.length, 1);
    assert.equal(events.rows[0].event_type, 'plaid_item_remove_failed');
    assert.equal(events.rows[0].metadata.item_id, 'item-fail');
    assert.equal(events.rows[0].metadata.error_code, 'INTERNAL_SERVER_ERROR');
    assert.equal(JSON.stringify(events.rows[0].metadata).includes('access-sandbox-fail'), false);
  });

  it('treats ITEM_NOT_FOUND as already removed and continues deletion', async () => {
    const userId = await insertUser('already-gone');
    await insertItem(userId, 'item-gone', 'access-sandbox-gone');
    setPlaidClientForTests({
      itemRemove: async () => {
        const err = new Error('not found');
        err.response = { data: { error_code: 'ITEM_NOT_FOUND', error_message: 'item not found' } };
        throw err;
      },
    });

    await deleteAccount(pool, userId);
    assert.equal(await userExists(userId), false);
  });

  it('deletes an account with no Plaid items without calling Plaid', async () => {
    const userId = await insertUser('no-items');
    let called = false;
    setPlaidClientForTests({
      itemRemove: async () => {
        called = true;
        return { data: {} };
      },
    });
    await deleteAccount(pool, userId);
    assert.equal(called, false);
    assert.equal(await userExists(userId), false);
  });

  it('does not delete the account when Plaid is unconfigured and an item remains', async () => {
    const userId = await insertUser('unconfigured');
    await insertItem(userId, 'item-unconfigured', 'access-sandbox-unconfigured');
    setPlaidClientForTests(null);
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;

    await assert.rejects(() => deleteAccount(pool, userId), (err) => err.code === 'PLAID_ITEM_REMOVE_FAILED');
    assert.equal(await userExists(userId), true);
    assert.equal((await itemRow('item-unconfigured')).status, 'active');
    const events = await pool.query(
      `SELECT metadata FROM user_events WHERE user_id = $1 AND event_type = 'plaid_item_remove_failed'`,
      [userId]
    );
    assert.equal(events.rows[0].metadata.error_code, 'PLAID_NOT_CONFIGURED');
  });

  it('stops after a later item fails and keeps the local tokens', async () => {
    const userId = await insertUser('partial');
    await insertItem(userId, 'item-first', 'access-first');
    await insertItem(userId, 'item-second', 'access-second');
    setPlaidClientForTests({
      itemRemove: async ({ access_token }) => {
        if (access_token === 'access-second') {
          const err = new Error('second failed');
          err.response = { data: { error_code: 'INTERNAL_SERVER_ERROR', error_message: 'second failed' } };
          throw err;
        }
        removedTokens.push(access_token);
        return { data: {} };
      },
    });

    await assert.rejects(() => deleteAccount(pool, userId), (err) => err.code === 'PLAID_ITEM_REMOVE_FAILED');
    assert.equal(await userExists(userId), true);
    assert.equal((await itemRow('item-first')).status, 'revoked');
    assert.equal((await itemRow('item-second')).status, 'active');
    assert.ok((await itemRow('item-first')).access_token_encrypted);
    assert.ok((await itemRow('item-second')).access_token_encrypted);
  });

  it('exposes the same removal helper used by self-service and admin deletion', async () => {
    const userId = await insertUser('helper');
    await insertItem(userId, 'item-helper', 'access-helper');
    const result = await removePlaidItemsForAccountDeletion(pool, userId);
    assert.equal(result.removed, 1);
    assert.deepEqual(removedTokens, ['access-helper']);
    assert.equal((await itemRow('item-helper')).status, 'revoked');
    assert.equal(await userExists(userId), true);
  });
});
