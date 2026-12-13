'use strict';

/**
 * Stripe Elite webhook — upgrade once, duplicate ignored, cancel → INDIVIDUAL.
 * Adapted from user draft (ESM/Neon) to FACTS CommonJS.
 *
 * Uses an in-memory pool mock so the suite runs without Neon in CI/agents.
 * Run: STRIPE_WEBHOOK_SECRET=whsec_test_secret node --test tests/stripeEliteWebhook.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');
const Stripe = require('stripe');

process.env.STRIPE_WEBHOOK_SECRET =
  process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_secret';
process.env.STRIPE_SECRET_KEY =
  process.env.STRIPE_SECRET_KEY || 'sk_test_123';

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

// ── In-memory store / mock pool (installed before webhook modules load) ──────
const store = {
  users: new Map(),
  workspaces: new Map(),
  processedEvents: new Map(),
  nextUserId: 1
};

function clone(row) {
  return row ? { ...row } : null;
}

function parseParams(sql, params) {
  return params || [];
}

async function handleQuery(sql, params) {
  const q = String(sql).replace(/\s+/g, ' ').trim();
  const p = parseParams(sql, params);

  if (/^BEGIN$/i.test(q) || /^COMMIT$/i.test(q) || /^ROLLBACK$/i.test(q)) {
    return { rows: [], rowCount: 0 };
  }

  if (/CREATE TABLE IF NOT EXISTS processed_stripe_events/i.test(q) ||
      /CREATE INDEX IF NOT EXISTS idx_processed_stripe_events/i.test(q) ||
      /CREATE EXTENSION/i.test(q) ||
      /CREATE TYPE/i.test(q) ||
      /CREATE TABLE IF NOT EXISTS workspaces/i.test(q) ||
      /CREATE TABLE IF NOT EXISTS workspace_bucket/i.test(q) ||
      /CREATE TABLE IF NOT EXISTS owner_draw/i.test(q) ||
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces/i.test(q) ||
      /DO \$\$/i.test(q)) {
    return { rows: [], rowCount: 0 };
  }

  if (/INSERT INTO processed_stripe_events/i.test(q) && /ON CONFLICT/i.test(q)) {
    const eventId = String(p[0]);
    const eventType = String(p[1] || 'unknown');
    if (store.processedEvents.has(eventId)) {
      return { rows: [], rowCount: 0 };
    }
    store.processedEvents.set(eventId, {
      event_id: eventId,
      event_type: eventType,
      status: 'PROCESSED'
    });
    return { rows: [{ event_id: eventId }], rowCount: 1 };
  }

  if (/DELETE FROM processed_stripe_events WHERE event_id/i.test(q)) {
    const existed = store.processedEvents.delete(String(p[0]));
    return { rows: [], rowCount: existed ? 1 : 0 };
  }

  if (/INSERT INTO users/i.test(q)) {
    const id = store.nextUserId++;
    const email = p[0];
    store.users.set(id, { id, email });
    return { rows: [{ id }], rowCount: 1 };
  }

  if (/DELETE FROM users WHERE id/i.test(q)) {
    store.users.delete(Number(p[0]));
    return { rows: [], rowCount: 1 };
  }

  if (/INSERT INTO workspaces/i.test(q) && /BUSINESS/i.test(q)) {
    const id = `ws_biz_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    const row = {
      id,
      owner_user_id: Number(p[0]),
      name: p[1] || 'Test Biz',
      kind: 'BUSINESS',
      tier_code: 'BUSINESS',
      status: 'ACTIVE',
      sponsored_by_workspace_id: null,
      elite_unlocked: false,
      plaid_unlocked: true,
      stripe_subscription_id: null
    };
    store.workspaces.set(id, row);
    return { rows: [{ id }], rowCount: 1 };
  }

  if (/INSERT INTO workspaces/i.test(q) && /PERSONAL/i.test(q)) {
    const id = `ws_per_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    // Draft uses ($1, name, kind, $2 sponsor…) or ($1, $2 name, $3 sponsor…)
    const sponsorId = p.length >= 3 ? p[2] : p[1];
    const row = {
      id,
      owner_user_id: Number(p[0]),
      name: typeof p[1] === 'string' && !String(p[1]).startsWith('ws_')
        ? p[1]
        : 'Test Personal',
      kind: 'PERSONAL',
      sponsored_by_workspace_id: sponsorId,
      tier_code: 'INDIVIDUAL',
      plaid_unlocked: true,
      elite_unlocked: false,
      status: 'ACTIVE',
      stripe_subscription_id: null
    };
    store.workspaces.set(id, row);
    return { rows: [{ id }], rowCount: 1 };
  }

  if (/DELETE FROM workspaces WHERE owner_user_id/i.test(q)) {
    const uid = Number(p[0]);
    for (const [id, ws] of store.workspaces) {
      if (ws.owner_user_id === uid) store.workspaces.delete(id);
    }
    return { rows: [], rowCount: 1 };
  }

  if (/UPDATE workspaces[\s\S]*SET tier_code = 'ELITE'/i.test(q) &&
      /WHERE id = \$1 AND kind = 'PERSONAL'/i.test(q)) {
    const ws = store.workspaces.get(p[0]);
    if (!ws || ws.kind !== 'PERSONAL') return { rows: [], rowCount: 0 };
    ws.tier_code = 'ELITE';
    ws.stripe_subscription_id = p[1];
    ws.elite_unlocked = true;
    ws.plaid_unlocked = true;
    ws.status = 'ACTIVE';
    return { rows: [clone(ws)], rowCount: 1 };
  }

  if (/UPDATE workspaces[\s\S]*SET status = 'GRACE_PERIOD'/i.test(q)) {
    let n = 0;
    for (const ws of store.workspaces.values()) {
      if (ws.stripe_subscription_id === p[0] && ws.kind === 'PERSONAL') {
        ws.status = 'GRACE_PERIOD';
        n += 1;
      }
    }
    return { rows: [], rowCount: n };
  }

  if (/UPDATE workspaces[\s\S]*elite_unlocked = TRUE[\s\S]*tier_code = 'ELITE'/i.test(q) &&
      /stripe_subscription_id = \$1/i.test(q)) {
    let n = 0;
    for (const ws of store.workspaces.values()) {
      if (ws.stripe_subscription_id === p[0] && ws.kind === 'PERSONAL') {
        ws.status = 'ACTIVE';
        ws.elite_unlocked = true;
        ws.tier_code = 'ELITE';
        n += 1;
      }
    }
    return { rows: [], rowCount: n };
  }

  if (/UPDATE workspaces p[\s\S]*elite_unlocked = FALSE/i.test(q)) {
    let n = 0;
    for (const ws of store.workspaces.values()) {
      if (ws.stripe_subscription_id === p[0] && ws.kind === 'PERSONAL') {
        const sponsor = ws.sponsored_by_workspace_id
          ? store.workspaces.get(ws.sponsored_by_workspace_id)
          : null;
        const sponsorActive = Boolean(sponsor && sponsor.status === 'ACTIVE');
        ws.elite_unlocked = false;
        ws.stripe_subscription_id = null;
        ws.tier_code = sponsorActive ? 'INDIVIDUAL' : 'FREE';
        ws.plaid_unlocked = sponsorActive;
        ws.status = sponsorActive ? 'ACTIVE' : 'DOWNGRADED_FREE';
        n += 1;
      }
    }
    return { rows: [], rowCount: n };
  }

  if (/SELECT tier_code, elite_unlocked, stripe_subscription_id\s+FROM workspaces WHERE id/i.test(q)) {
    const ws = store.workspaces.get(p[0]);
    return { rows: ws ? [clone(ws)] : [], rowCount: ws ? 1 : 0 };
  }

  // Default no-op for unexpected DDL/selects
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

// Install mock before webhook modules resolve db/pool
const poolModulePath = require.resolve('../db/pool');
require.cache[poolModulePath] = {
  id: poolModulePath,
  filename: poolModulePath,
  loaded: true,
  exports: { pool: mockPool }
};

const stripeWebhookRouter = require('../routes/stripeWebhook');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2024-06-20'
});

let server;
let baseUrl;
let testUserId;
let bizWorkspaceId;
let personalWorkspaceId;

function signPayload(payloadObj, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(payloadObj);
  const header = stripe.webhooks.generateTestHeaderString({
    payload,
    secret
  });
  return { payload, header };
}

describe('Stripe Elite Webhook Idempotency & Workspace State', () => {
  before(async () => {
    const app = express();
    // Router applies express.raw() itself; do not parse JSON before it.
    app.use(stripeWebhookRouter);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;

    const userRes = await mockPool.query(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`elite-test-${Date.now()}@example.com`]
    );
    testUserId = userRes.rows[0].id;

    const bizRes = await mockPool.query(
      `INSERT INTO workspaces (owner_user_id, name, kind, tier_code, status)
       VALUES ($1, 'Test Biz', 'BUSINESS', 'BUSINESS', 'ACTIVE') RETURNING id`,
      [testUserId]
    );
    bizWorkspaceId = bizRes.rows[0].id;

    const persRes = await mockPool.query(
      `INSERT INTO workspaces (
         owner_user_id, name, kind, sponsored_by_workspace_id,
         tier_code, plaid_unlocked, elite_unlocked, status
       ) VALUES ($1, 'Test Personal', 'PERSONAL', $2, 'INDIVIDUAL', TRUE, FALSE, 'ACTIVE')
       RETURNING id`,
      [testUserId, bizWorkspaceId]
    );
    personalWorkspaceId = persRes.rows[0].id;
  });

  after(async () => {
    await mockPool.query(`DELETE FROM workspaces WHERE owner_user_id = $1`, [testUserId]);
    await mockPool.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
    await new Promise((resolve) => server.close(resolve));
  });

  it('upgrades linked personal workspace to ELITE once and ignores duplicate event replays', async () => {
    const eventId = `evt_test_elite_${Date.now()}`;
    const subId = `sub_test_elite_${Date.now()}`;

    const eventPayload = {
      id: eventId,
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_test_${Date.now()}`,
          object: 'checkout.session',
          subscription: subId,
          client_reference_id: personalWorkspaceId,
          metadata: {
            upgrade_type: 'LINKED_PERSONAL_ELITE',
            user_id: String(testUserId),
            personal_workspace_id: personalWorkspaceId,
            sponsor_business_workspace_id: bizWorkspaceId
          }
        }
      }
    };

    const { payload, header } = signPayload(eventPayload);

    const res1 = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': header
      },
      body: payload
    });
    const body1 = await res1.json();
    assert.equal(res1.status, 200);
    assert.equal(body1.received, true);
    assert.notEqual(body1.duplicate, true);

    const wsAfterFirst = await mockPool.query(
      `SELECT tier_code, elite_unlocked, stripe_subscription_id
       FROM workspaces WHERE id = $1`,
      [personalWorkspaceId]
    );
    assert.equal(wsAfterFirst.rows[0].tier_code, 'ELITE');
    assert.equal(wsAfterFirst.rows[0].elite_unlocked, true);
    assert.equal(wsAfterFirst.rows[0].stripe_subscription_id, subId);

    const res2 = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': header
      },
      body: payload
    });
    const body2 = await res2.json();
    assert.equal(res2.status, 200);
    assert.equal(body2.duplicate, true);

    // Duplicate must not mutate again (still same sub id / elite flags)
    const wsAfterDup = await mockPool.query(
      `SELECT tier_code, elite_unlocked, stripe_subscription_id
       FROM workspaces WHERE id = $1`,
      [personalWorkspaceId]
    );
    assert.equal(wsAfterDup.rows[0].tier_code, 'ELITE');
    assert.equal(wsAfterDup.rows[0].elite_unlocked, true);
    assert.equal(wsAfterDup.rows[0].stripe_subscription_id, subId);

    const cancelEvent = {
      id: `evt_test_cancel_${Date.now()}`,
      object: 'event',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: subId,
          object: 'subscription',
          status: 'canceled'
        }
      }
    };
    const signedCancel = signPayload(cancelEvent);

    const resCancel = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': signedCancel.header
      },
      body: signedCancel.payload
    });
    assert.equal(resCancel.status, 200);

    const wsAfterCancel = await mockPool.query(
      `SELECT tier_code, elite_unlocked, stripe_subscription_id
       FROM workspaces WHERE id = $1`,
      [personalWorkspaceId]
    );
    assert.equal(wsAfterCancel.rows[0].tier_code, 'INDIVIDUAL');
    assert.equal(wsAfterCancel.rows[0].elite_unlocked, false);
    assert.equal(wsAfterCancel.rows[0].stripe_subscription_id, null);
  });
});
