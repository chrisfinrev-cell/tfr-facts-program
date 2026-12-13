'use strict';

/**
 * Stripe webhook router — MUST mount before express.json().
 *
 * Paths:
 *   POST /api/stripe-webhook     (canonical FACTS)
 *   POST /api/webhooks/stripe    (draft / dashboard alias)
 *
 * Applies express.raw() per-route so signature verification gets a Buffer.
 * Linked Personal Elite handlers run first; optional legacy handler continues
 * for Pro/subscription activation flows in server.js.
 */

const express = require('express');
const { processLinkedPersonalEliteWebhookEvent } = require('../lib/handleLinkedPersonalEliteWebhook');

const router = express.Router();
const rawJson = express.raw({ type: 'application/json' });

/** @type {null | ((event: object, req: object, res: object) => Promise<void>|void)} */
let legacyHandler = null;

function setLegacyStripeWebhookHandler(fn) {
  legacyHandler = typeof fn === 'function' ? fn : null;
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

  try {
    const eliteResult = await processLinkedPersonalEliteWebhookEvent(event);
    const eliteTerminal =
      eliteResult.handled &&
      (
        event.type === 'checkout.session.completed' ||
        event.type === 'invoice.paid' ||
        (event.type === 'customer.subscription.deleted' &&
          eliteResult.detail === 'elite_deleted')
      );

    if (eliteTerminal) {
      return res.json({
        received: true,
        linked_personal_elite: eliteResult.detail || true
      });
    }

    if (legacyHandler) {
      return legacyHandler(event, req, res);
    }

    return res.json({
      received: true,
      linked_personal_elite: eliteResult.handled ? eliteResult.detail : false
    });
  } catch (err) {
    console.error(
      '[Stripe Webhook] Error processing event',
      event.type,
      ':',
      err.message,
      err.stack
    );
    return res.status(500).json({ error: 'Internal webhook processing error' });
  }
}

router.post('/api/stripe-webhook', rawJson, dispatchStripeWebhook);
router.post('/api/webhooks/stripe', rawJson, dispatchStripeWebhook);

module.exports = router;
module.exports.setLegacyStripeWebhookHandler = setLegacyStripeWebhookHandler;
module.exports.dispatchStripeWebhook = dispatchStripeWebhook;
