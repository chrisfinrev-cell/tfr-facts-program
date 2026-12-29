'use strict';

/**
 * Linked Personal Elite Checkout
 * POST /api/billing/workspaces/:personalWorkspaceId/elite-checkout
 *
 * Adapted from user draft (ESM/Next-style) to FACTS Express:
 *   - CommonJS
 *   - db/pool
 *   - routes/auth requireAuth (sets req.userId)
 *
 * Env (names only — never commit secrets):
 *   STRIPE_SECRET_KEY, STRIPE_ELITE_ADDON_PRICE_ID, APP_BASE_URL
 */

const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth } = require('./auth');
const { ensureWorkspaceSchema } = require('../lib/workspaceProvisioner');
const { getAppBaseUrl } = require('../lib/linkedPersonalEliteStripe');

const router = express.Router();

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    const err = new Error('STRIPE_SECRET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  // Match existing FACTS Stripe usage (no pinned apiVersion required).
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
}

async function ensureStripeCustomerColumn(db) {
  await db.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(128)`
  ).catch(() => {});
}

async function resolveStripeCustomerId(db, userId, userEmail) {
  await ensureStripeCustomerColumn(db);

  const userRes = await db.query(
    `SELECT stripe_customer_id FROM users WHERE id = $1`,
    [userId]
  );
  if (userRes.rows[0] && userRes.rows[0].stripe_customer_id) {
    return userRes.rows[0].stripe_customer_id;
  }

  try {
    const subRes = await db.query(
      `SELECT stripe_customer_id FROM subscriptions
       WHERE user_id = $1 AND stripe_customer_id IS NOT NULL
       ORDER BY created_at DESC NULLS LAST
       LIMIT 1`,
      [userId]
    );
    if (subRes.rows[0] && subRes.rows[0].stripe_customer_id) {
      const cid = subRes.rows[0].stripe_customer_id;
      await db.query(
        `UPDATE users SET stripe_customer_id = $1 WHERE id = $2`,
        [cid, userId]
      ).catch(() => {});
      return cid;
    }
  } catch (_) {
    // subscriptions table / column may vary
  }

  const stripe = getStripe();
  const customer = await stripe.customers.create({
    email: userEmail || undefined,
    metadata: { user_id: String(userId) }
  });
  await db.query(
    `UPDATE users SET stripe_customer_id = $1 WHERE id = $2`,
    [customer.id, userId]
  ).catch(() => {});
  return customer.id;
}

/**
 * POST /workspaces/:personalWorkspaceId/elite-checkout
 * (mounted under /api/billing)
 */
router.post(
  '/workspaces/:personalWorkspaceId/elite-checkout',
  requireAuth,
  async (req, res) => {
    const personalWorkspaceId = String(req.params.personalWorkspaceId || '').trim();
    const userId = Number(req.userId || (req.user && req.user.id));

    if (!userId) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (!personalWorkspaceId) {
      return res.status(400).json({ error: 'personalWorkspaceId is required.' });
    }
    if (!process.env.STRIPE_ELITE_ADDON_PRICE_ID) {
      return res.status(503).json({
        error: 'STRIPE_ELITE_ADDON_PRICE_ID is not configured.'
      });
    }

    try {
      await ensureWorkspaceSchema(pool);
      await ensureStripeCustomerColumn(pool);

      const wsRes = await pool.query(
        `SELECT w.id,
                w.name,
                w.kind,
                w.tier_code,
                w.elite_unlocked,
                w.sponsored_by_workspace_id,
                w.status,
                u.email AS user_email,
                u.stripe_customer_id
         FROM workspaces w
         JOIN users u ON u.id = w.owner_user_id
         WHERE w.id = $1 AND w.owner_user_id = $2`,
        [personalWorkspaceId, userId]
      );

      const personalWs = wsRes.rows[0];
      if (!personalWs || personalWs.kind !== 'PERSONAL') {
        return res.status(404).json({
          error: 'Linked personal workspace not found.'
        });
      }

      if (personalWs.elite_unlocked && personalWs.tier_code === 'ELITE') {
        return res.status(409).json({
          error: 'This personal workspace is already upgraded to the Elite Tier.'
        });
      }

      if (personalWs.sponsored_by_workspace_id) {
        const bizRes = await pool.query(
          `SELECT id, status FROM workspaces WHERE id = $1 AND kind = 'BUSINESS'`,
          [personalWs.sponsored_by_workspace_id]
        );
        const bizWs = bizRes.rows[0];
        if (!bizWs || bizWs.status !== 'ACTIVE') {
          return res.status(403).json({
            error: 'Parent Business Tier subscription must be active before adding linked Elite.'
          });
        }
      }

      const stripeCustomerId = await resolveStripeCustomerId(
        pool,
        userId,
        personalWs.user_email
      );

      const stripe = getStripe();
      const base = getAppBaseUrl();
      const metadata = {
        upgrade_type: 'LINKED_PERSONAL_ELITE',
        user_id: String(userId),
        personal_workspace_id: String(personalWorkspaceId),
        sponsor_business_workspace_id: personalWs.sponsored_by_workspace_id
          ? String(personalWs.sponsored_by_workspace_id)
          : ''
      };

      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: stripeCustomerId,
        client_reference_id: String(personalWorkspaceId),
        line_items: [
          {
            price: process.env.STRIPE_ELITE_ADDON_PRICE_ID,
            quantity: 1
          }
        ],
        subscription_data: { metadata },
        metadata,
        success_url:
          `${base}/dashboard?workspace=${encodeURIComponent(personalWorkspaceId)}` +
          `&elite_upgraded=1&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url:
          `${base}/dashboard?workspace=${encodeURIComponent(personalWorkspaceId)}` +
          `&elite_canceled=1`
      });

      return res.status(200).json({
        checkoutUrl: session.url,
        sessionId: session.id
      });
    } catch (err) {
      console.error('[billingEliteUpgrade] Elite Checkout Session Error:', err.message);
      const status = err.status || 500;
      return res.status(status).json({
        error: status === 503
          ? err.message
          : 'Unable to initialize Elite Tier checkout session.'
      });
    }
  }
);

module.exports = router;
