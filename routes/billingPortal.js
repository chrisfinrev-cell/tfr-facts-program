'use strict';

/**
 * Stripe Customer Portal — manage/cancel Personal Elite.
 * POST /api/billing/portal-session
 *
 * Adapted from user draft (ESM) to FACTS Express:
 *   - CommonJS, db/pool, routes/auth requireAuth (req.userId)
 *   - Return URLs use Next /dashboard and keep workspace/portal query params
 *
 * Env (names only): STRIPE_SECRET_KEY, APP_BASE_URL
 */

const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth } = require('./auth');
const { getAppBaseUrl } = require('../lib/linkedPersonalEliteStripe');

const router = express.Router();

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    const err = new Error('STRIPE_SECRET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
}

async function ensureStripeCustomerColumn(db) {
  await db.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(128)`
  ).catch(() => {});
}

/**
 * POST /portal-session
 * Body: { returnWorkspaceId? }
 * Returns: { portalUrl }
 */
router.post('/portal-session', requireAuth, async (req, res) => {
  const userId = Number(req.userId || (req.user && req.user.id));
  const returnWorkspaceId =
    req.body && req.body.returnWorkspaceId
      ? String(req.body.returnWorkspaceId).trim()
      : '';

  if (!userId) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  try {
    await ensureStripeCustomerColumn(pool);

    const userRes = await pool.query(
      `SELECT stripe_customer_id, email FROM users WHERE id = $1`,
      [userId]
    );
    let stripeCustomerId = userRes.rows[0] && userRes.rows[0].stripe_customer_id;

    // Fallback: subscriptions table (legacy FACTS billing)
    if (!stripeCustomerId) {
      try {
        const subRes = await pool.query(
          `SELECT stripe_customer_id FROM subscriptions
           WHERE user_id = $1 AND stripe_customer_id IS NOT NULL
           ORDER BY created_at DESC NULLS LAST
           LIMIT 1`,
          [userId]
        );
        stripeCustomerId = subRes.rows[0] && subRes.rows[0].stripe_customer_id;
        if (stripeCustomerId) {
          await pool.query(
            `UPDATE users SET stripe_customer_id = $1 WHERE id = $2`,
            [stripeCustomerId, userId]
          ).catch(() => {});
        }
      } catch (_) {
        // subscriptions schema may vary
      }
    }

    if (!stripeCustomerId) {
      return res.status(404).json({
        error: 'No Stripe billing profile found for this account.'
      });
    }

    const base = getAppBaseUrl();
    const returnUrl = returnWorkspaceId
      ? `${base}/dashboard?workspace=${encodeURIComponent(returnWorkspaceId)}&portal_return=1`
      : `${base}/dashboard?portal_return=1`;

    const stripe = getStripe();
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: returnUrl
    });

    return res.status(200).json({
      portalUrl: portalSession.url
    });
  } catch (err) {
    console.error('[billingPortal] Stripe Billing Portal Error:', err.message);
    const status = err.status || 500;
    return res.status(status).json({
      error: status === 503
        ? err.message
        : 'Unable to open Stripe billing portal.'
    });
  }
});

module.exports = router;
