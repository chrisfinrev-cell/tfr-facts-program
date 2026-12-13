'use strict';

/**
 * Stripe webhook router — MUST mount before express.json().
 *
 * Paths:
 *   POST /api/stripe-webhook     (canonical FACTS)
 *   POST /api/webhooks/stripe    (draft / dashboard alias)
 *
 * Idempotency (user draft): BEGIN +
 *   INSERT INTO processed_stripe_events ... ON CONFLICT DO NOTHING RETURNING
 *   rowCount === 0 → 200 { duplicate: true }
 * Elite handlers run on the same client; ROLLBACK on error so Stripe can retry.
 * Non-Elite events fall through to the legacy Pro handler after COMMIT.
 */

const express = require('express');
const { pool } = require('../db/pool');
const { processLinkedPersonalEliteWebhookEvent } = require('../lib/handleLinkedPersonalEliteWebhook');
const { ensureProcessedStripeEventsTable } = require('../lib/stripeWebhookIdempotency');

const router = express.Router();
const rawJson = express.raw({ type: 'application/json' });

/** @type {null | ((event: object, req: object, res: object) => Promise<void>|void)} */
let legacyHandler = null;

function setLegacyStripeWebhookHandler(fn) {
  legacyHandler = typeof fn === 'function' ? fn : null;
}

function isEliteTerminal(event, eliteResult) {
  return Boolean(
    eliteResult &&
    eliteResult.handled &&
    (
      event.type === 'checkout.session.completed' ||
      event.type === 'invoice.paid' ||
      event.type === 'invoice.payment_succeeded' ||
      (event.type === 'customer.subscription.deleted' &&
        eliteResult.detail === 'elite_deleted') ||
      (event.type === 'invoice.payment_failed' &&
        eliteResult.detail === 'elite_grace')
    )
  );
}

async function dispatchStripeWebhook(req, res) {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.warn('[Stripe Webhook] STRIPE_WEBHOOK_SECRET not set — rejecting event');
    return res.status(400).json({ error: 'Webhook not configured' });
  }

  if (!process.env.STRIPE_SECRET_KEY) {
    console.warn('[Stripe Webhook] STRIPE_SECRET_KEY not set — cannot initialize Stripe');
    return res.status(400).json({ error: 'Stripe not configured' });
  }

  let event;
  try {
    const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('[Stripe Webhook] Signature verification failed:', err.message);
    return res.status(400).json({
      error: `Webhook signature verification failed: ${err.message}`
    });
  }

  console.log('[Stripe Webhook] Received event:', event.type, event.id);
  req.stripeEvent = event;

  const client = await pool.connect();
  let committed = false;
  try {
    await ensureProcessedStripeEventsTable(pool);
    await client.query('BEGIN');

    const idempotencyRes = await client.query(
      `INSERT INTO processed_stripe_events (event_id, event_type)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [event.id, event.type]
    );

    if (idempotencyRes.rowCount === 0) {
      await client.query('COMMIT');
      committed = true;
      console.log('[Stripe Webhook] duplicate event.id — skipping:', event.id);
      return res.status(200).json({
        received: true,
        duplicate: true,
        event_id: event.id
      });
    }

    const eliteResult = await processLinkedPersonalEliteWebhookEvent(event, client);

    if (isEliteTerminal(event, eliteResult)) {
      await client.query('COMMIT');
      committed = true;
      return res.status(200).json({
        received: true,
        linked_personal_elite: eliteResult.detail || true
      });
    }

    // Claim kept; hand off to legacy Pro/subscription processor outside this txn.
    await client.query('COMMIT');
    committed = true;

    if (legacyHandler) {
      return legacyHandler(event, req, res);
    }

    return res.status(200).json({
      received: true,
      linked_personal_elite: eliteResult.handled ? eliteResult.detail : false
    });
  } catch (err) {
    if (!committed) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    } else {
      // Legacy path failed after claim — allow Stripe retry by clearing the row.
      try {
        await pool.query(
          `DELETE FROM processed_stripe_events WHERE event_id = $1`,
          [event.id]
        );
      } catch (_) { /* ignore */ }
    }
    console.error(
      `[Stripe Webhook] Error processing event ${event.id} (${event.type}):`,
      err.message,
      err.stack
    );
    return res.status(500).json({ error: 'Webhook handler failure' });
  } finally {
    client.release();
  }
}

router.post('/api/stripe-webhook', rawJson, dispatchStripeWebhook);
router.post('/api/webhooks/stripe', rawJson, dispatchStripeWebhook);

module.exports = router;
module.exports.setLegacyStripeWebhookHandler = setLegacyStripeWebhookHandler;
module.exports.dispatchStripeWebhook = dispatchStripeWebhook;
