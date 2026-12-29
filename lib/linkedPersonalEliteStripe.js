'use strict';

/**
 * Stripe Checkout + webhook helpers for Linked Personal Elite upgrades.
 *
 * Env names only (never commit sk_live / whsec / price secrets):
 *   STRIPE_SECRET_KEY
 *   STRIPE_WEBHOOK_SECRET
 *   STRIPE_ELITE_ADDON_PRICE_ID
 *   APP_BASE_URL
 *
 * Metadata contract:
 *   upgrade_type: 'LINKED_PERSONAL_ELITE'
 *   personal_workspace_id
 *   sponsor_business_workspace_id
 *   user_id
 */

const { pool } = require('../db/pool');
const {
  ensureWorkspaceSchema,
  activatePersonalEliteUpgrade,
  listWorkspacesForUser
} = require('./workspaceProvisioner');

const UPGRADE_TYPE = 'LINKED_PERSONAL_ELITE';

function getAppBaseUrl() {
  const raw = process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || 'https://app.factsmoney.com';
  return String(raw).replace(/\/$/, '');
}

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    const err = new Error('STRIPE_SECRET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
}

function getElitePriceId() {
  return process.env.STRIPE_ELITE_ADDON_PRICE_ID || null;
}

/**
 * Create a Stripe Checkout Session for upgrading a Business owner's
 * linked PERSONAL workspace from INDIVIDUAL → paid ELITE.
 */
async function createLinkedPersonalEliteCheckoutSession({
  userId,
  personalWorkspaceId,
  customerEmail,
  successPath = '/dashboard?elite=activated',
  cancelPath = '/dashboard?elite=cancelled'
}) {
  const uid = Number(userId);
  if (!uid) {
    const err = new Error('userId is required');
    err.status = 400;
    throw err;
  }

  const priceId = getElitePriceId();
  if (!priceId) {
    const err = new Error('STRIPE_ELITE_ADDON_PRICE_ID is not configured');
    err.status = 503;
    throw err;
  }

  await ensureWorkspaceSchema(pool);

  const { rows } = await pool.query(
    `SELECT * FROM workspaces WHERE id = $1 AND owner_user_id = $2`,
    [personalWorkspaceId, uid]
  );
  const personal = rows[0];
  if (!personal || personal.kind !== 'PERSONAL') {
    const err = new Error('Personal workspace not found for this user.');
    err.status = 404;
    throw err;
  }
  if (personal.elite_unlocked && personal.tier_code === 'ELITE' && personal.status === 'ACTIVE') {
    const err = new Error('Personal workspace already has Elite unlocked.');
    err.status = 409;
    throw err;
  }

  let sponsorId = personal.sponsored_by_workspace_id || null;
  if (!sponsorId) {
    const biz = await pool.query(
      `SELECT id FROM workspaces
       WHERE owner_user_id = $1 AND kind = 'BUSINESS' AND status = 'ACTIVE'
         AND ${require('./holdingWorkspaces').PRIMARY_BUSINESS_FILTER}
       ORDER BY created_at, id
       LIMIT 1`,
      [uid]
    );
    sponsorId = biz.rows[0] ? biz.rows[0].id : null;
  }

  const stripe = getStripe();
  const base = getAppBaseUrl();
  const metadata = {
    upgrade_type: UPGRADE_TYPE,
    personal_workspace_id: String(personal.id),
    sponsor_business_workspace_id: sponsorId ? String(sponsorId) : '',
    user_id: String(uid)
  };

  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer_email: customerEmail || undefined,
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${base}${successPath.startsWith('/') ? successPath : `/${successPath}`}`,
    cancel_url: `${base}${cancelPath.startsWith('/') ? cancelPath : `/${cancelPath}`}`,
    client_reference_id: `linked_elite_${uid}`,
    metadata,
    subscription_data: { metadata }
  });

  return {
    sessionId: session.id,
    url: session.url,
    personalWorkspaceId: personal.id,
    sponsorBusinessWorkspaceId: sponsorId
  };
}

function extractLinkedEliteMeta(obj) {
  const meta = (obj && obj.metadata) || {};
  if (meta.upgrade_type !== UPGRADE_TYPE) return null;
  return {
    upgradeType: meta.upgrade_type,
    personalWorkspaceId: meta.personal_workspace_id || null,
    sponsorBusinessWorkspaceId: meta.sponsor_business_workspace_id || null,
    userId: meta.user_id ? Number(meta.user_id) : null
  };
}

/**
 * Activate Elite after successful checkout / invoice for LINKED_PERSONAL_ELITE.
 */
async function activateFromStripeObject(obj, stripeSubscriptionId) {
  const meta = extractLinkedEliteMeta(obj);
  if (!meta) return { handled: false };

  await ensureWorkspaceSchema(pool);

  let personalId = meta.personalWorkspaceId;
  if (!personalId && meta.userId) {
    const list = await listWorkspacesForUser(meta.userId, pool);
    const personal = list.find((w) => w.kind === 'PERSONAL');
    personalId = personal ? personal.id : null;
  }
  if (!personalId) {
    return { handled: true, ok: false, reason: 'missing_personal_workspace_id' };
  }

  const ws = await activatePersonalEliteUpgrade(
    personalId,
    stripeSubscriptionId || null,
    pool
  );

  try {
    await pool.query(
      `INSERT INTO user_events (user_id, event_type, metadata, created_at)
       VALUES ($1, 'linked_personal_elite_activated', $2, NOW())`,
      [
        meta.userId || (ws && ws.owner_user_id) || null,
        JSON.stringify({
          personal_workspace_id: personalId,
          sponsor_business_workspace_id: meta.sponsorBusinessWorkspaceId,
          stripe_subscription_id: stripeSubscriptionId || null
        })
      ]
    );
  } catch (_) {
    // user_events optional
  }

  return { handled: true, ok: Boolean(ws), workspace: ws };
}

/**
 * Payment failure → GRACE_PERIOD on personal Elite seat (Business untouched).
 */
async function markLinkedEliteGracePeriod(obj) {
  const meta = extractLinkedEliteMeta(obj);
  const subId = obj && (obj.id || obj.subscription);
  await ensureWorkspaceSchema(pool);

  if (meta && meta.personalWorkspaceId) {
    await pool.query(
      `UPDATE workspaces
       SET status = 'GRACE_PERIOD', updated_at = NOW()
       WHERE id = $1 AND kind = 'PERSONAL'`,
      [meta.personalWorkspaceId]
    );
    return { handled: true, personalWorkspaceId: meta.personalWorkspaceId };
  }

  if (subId) {
    const { rows } = await pool.query(
      `UPDATE workspaces
       SET status = 'GRACE_PERIOD', updated_at = NOW()
       WHERE stripe_subscription_id = $1 AND kind = 'PERSONAL'
       RETURNING id`,
      [String(subId)]
    );
    if (rows[0]) return { handled: true, personalWorkspaceId: rows[0].id };
  }

  return { handled: false };
}

/**
 * Standalone Elite cancel — clear elite on personal only; keep Business intact.
 * If still sponsored by Business → INDIVIDUAL + plaid; else FREE.
 */
async function handleLinkedEliteSubscriptionDeleted(stripeSubscriptionId, obj) {
  await ensureWorkspaceSchema(pool);
  const meta = extractLinkedEliteMeta(obj || {});

  let personalId = meta && meta.personalWorkspaceId;
  if (!personalId && stripeSubscriptionId) {
    const found = await pool.query(
      `SELECT id FROM workspaces
       WHERE stripe_subscription_id = $1 AND kind = 'PERSONAL'
       LIMIT 1`,
      [String(stripeSubscriptionId)]
    );
    personalId = found.rows[0] ? found.rows[0].id : null;
  }
  if (!personalId) return { handled: false };

  const { rows } = await pool.query(
    `UPDATE workspaces
     SET elite_unlocked = FALSE,
         stripe_subscription_id = CASE
           WHEN stripe_subscription_id = $2 THEN NULL
           ELSE stripe_subscription_id
         END,
         tier_code = CASE
           WHEN sponsored_by_workspace_id IS NOT NULL THEN 'INDIVIDUAL'::subscription_tier
           ELSE 'FREE'::subscription_tier
         END,
         plaid_unlocked = CASE
           WHEN sponsored_by_workspace_id IS NOT NULL THEN TRUE
           ELSE FALSE
         END,
         status = CASE
           WHEN sponsored_by_workspace_id IS NOT NULL THEN 'ACTIVE'::workspace_status
           ELSE 'DOWNGRADED_FREE'::workspace_status
         END,
         updated_at = NOW()
     WHERE id = $1 AND kind = 'PERSONAL'
     RETURNING *`,
    [personalId, stripeSubscriptionId ? String(stripeSubscriptionId) : '']
  );

  return { handled: true, workspace: rows[0] || null };
}

/**
 * Dispatch helper for the existing /api/stripe-webhook switch.
 * Returns { handled: true } when the event was a linked-elite concern.
 */
async function handleLinkedPersonalEliteStripeEvent(event) {
  if (!event || !event.type) return { handled: false };
  const obj = event.data && event.data.object;

  switch (event.type) {
    case 'checkout.session.completed': {
      if (!obj || !extractLinkedEliteMeta(obj)) return { handled: false };
      const result = await activateFromStripeObject(obj, obj.subscription || null);
      return { handled: true, result };
    }
    case 'customer.subscription.updated': {
      if (!obj || !extractLinkedEliteMeta(obj)) return { handled: false };
      if (obj.status === 'active' || obj.status === 'trialing') {
        const result = await activateFromStripeObject(obj, obj.id);
        return { handled: true, result };
      }
      if (obj.status === 'past_due' || obj.status === 'unpaid') {
        const result = await markLinkedEliteGracePeriod(obj);
        return { handled: true, result };
      }
      return { handled: true, result: { ignored_status: obj.status } };
    }
    case 'invoice.payment_failed': {
      // Prefer subscription metadata when present; else match by stripe sub id on workspace.
      let subMeta = null;
      if (obj && obj.subscription && process.env.STRIPE_SECRET_KEY) {
        try {
          const stripe = getStripe();
          const sub = await stripe.subscriptions.retrieve(obj.subscription);
          subMeta = extractLinkedEliteMeta(sub);
          if (subMeta) {
            const result = await markLinkedEliteGracePeriod(sub);
            return { handled: true, result };
          }
        } catch (err) {
          console.warn('[linkedPersonalEliteStripe] invoice.payment_failed retrieve failed:', err.message);
        }
      }
      const byId = await markLinkedEliteGracePeriod({
        id: obj && obj.subscription,
        metadata: (obj && obj.metadata) || {}
      });
      return byId.handled ? { handled: true, result: byId } : { handled: false };
    }
    case 'customer.subscription.deleted': {
      if (!obj) return { handled: false };
      const meta = extractLinkedEliteMeta(obj);
      if (!meta) {
        // Still try by stripe_subscription_id on personal workspace
        const byId = await handleLinkedEliteSubscriptionDeleted(obj.id, obj);
        return byId.handled ? { handled: true, result: byId } : { handled: false };
      }
      const result = await handleLinkedEliteSubscriptionDeleted(obj.id, obj);
      return { handled: true, result };
    }
    default:
      return { handled: false };
  }
}

module.exports = {
  UPGRADE_TYPE,
  getAppBaseUrl,
  getElitePriceId,
  createLinkedPersonalEliteCheckoutSession,
  extractLinkedEliteMeta,
  activateFromStripeObject,
  markLinkedEliteGracePeriod,
  handleLinkedEliteSubscriptionDeleted,
  handleLinkedPersonalEliteStripeEvent
};
