'use strict';

/**
 * Linked Personal Elite Stripe webhook handlers.
 * Prefer passing a pg client so work runs inside the idempotency transaction.
 * Does NOT touch Business workspaces on personal Elite cancel/fail.
 */

const { pool } = require('../db/pool');
const { ensureWorkspaceSchema } = require('./workspaceProvisioner');

function subIdFrom(obj) {
  if (!obj) return null;
  if (typeof obj === 'string') return obj;
  if (typeof obj.subscription === 'string') return obj.subscription;
  if (obj.subscription && obj.subscription.id) return obj.subscription.id;
  if (obj.id && String(obj.object || '') === 'subscription') return obj.id;
  return null;
}

/**
 * @param {object} event Stripe event
 * @param {object} [db] pg Pool or Client (defaults to pool)
 * @returns {Promise<{ handled: boolean, detail?: string }>}
 */
async function processLinkedPersonalEliteWebhookEvent(event, db = pool) {
  if (!event || !event.type) return { handled: false };

  const obj = event.data && event.data.object;
  if (!obj) return { handled: false };

  // Schema ensure uses pool (DDL); event writes use db/client.
  await ensureWorkspaceSchema(pool);

  switch (event.type) {
    case 'checkout.session.completed': {
      const meta = obj.metadata || {};
      if (meta.upgrade_type !== 'LINKED_PERSONAL_ELITE') {
        return { handled: false };
      }

      const personalWorkspaceId =
        meta.personal_workspace_id || obj.client_reference_id;
      const eliteSubscriptionId = subIdFrom(obj);

      if (personalWorkspaceId && eliteSubscriptionId) {
        await db.query(
          `UPDATE workspaces
           SET tier_code = 'ELITE',
               stripe_subscription_id = $2,
               elite_unlocked = TRUE,
               plaid_unlocked = TRUE,
               status = 'ACTIVE',
               updated_at = NOW()
           WHERE id = $1 AND kind = 'PERSONAL'`,
          [personalWorkspaceId, eliteSubscriptionId]
        );
        console.log(
          '[Stripe Webhook] LINKED_PERSONAL_ELITE activated for workspace',
          personalWorkspaceId
        );
        return { handled: true, detail: 'elite_activated' };
      }

      console.warn(
        '[Stripe Webhook] LINKED_PERSONAL_ELITE missing workspace or subscription id'
      );
      return { handled: true, detail: 'elite_incomplete_meta' };
    }

    case 'invoice.payment_failed': {
      const subId = subIdFrom(obj);
      if (!subId) return { handled: false };

      const { rowCount } = await db.query(
        `UPDATE workspaces
         SET status = 'GRACE_PERIOD',
             updated_at = NOW()
         WHERE stripe_subscription_id = $1 AND kind = 'PERSONAL'`,
        [subId]
      );
      if (rowCount > 0) {
        console.log('[Stripe Webhook] personal Elite GRACE_PERIOD for sub', subId);
        return { handled: true, detail: 'elite_grace' };
      }
      return { handled: false };
    }

    case 'invoice.paid':
    case 'invoice.payment_succeeded': {
      const subId = subIdFrom(obj);
      if (!subId) return { handled: false };

      const { rowCount } = await db.query(
        `UPDATE workspaces
         SET status = 'ACTIVE',
             elite_unlocked = TRUE,
             tier_code = 'ELITE',
             updated_at = NOW()
         WHERE stripe_subscription_id = $1 AND kind = 'PERSONAL'`,
        [subId]
      );
      if (rowCount > 0) {
        console.log('[Stripe Webhook] personal Elite ACTIVE for sub', subId);
        return { handled: true, detail: 'elite_paid_active' };
      }
      return { handled: false };
    }

    case 'customer.subscription.deleted': {
      const subId = obj.id;
      if (!subId) return { handled: false };

      const { rowCount } = await db.query(
        `UPDATE workspaces p
         SET elite_unlocked = FALSE,
             stripe_subscription_id = NULL,
             tier_code = CASE
               WHEN EXISTS (
                 SELECT 1 FROM workspaces b
                 WHERE b.id = p.sponsored_by_workspace_id
                   AND b.status = 'ACTIVE'
               ) THEN 'INDIVIDUAL'::subscription_tier
               ELSE 'FREE'::subscription_tier
             END,
             plaid_unlocked = CASE
               WHEN EXISTS (
                 SELECT 1 FROM workspaces b
                 WHERE b.id = p.sponsored_by_workspace_id
                   AND b.status = 'ACTIVE'
               ) THEN TRUE
               ELSE FALSE
             END,
             status = CASE
               WHEN EXISTS (
                 SELECT 1 FROM workspaces b
                 WHERE b.id = p.sponsored_by_workspace_id
                   AND b.status = 'ACTIVE'
               ) THEN 'ACTIVE'::workspace_status
               ELSE 'DOWNGRADED_FREE'::workspace_status
             END,
             updated_at = NOW()
         WHERE p.stripe_subscription_id = $1 AND p.kind = 'PERSONAL'`,
        [subId]
      );

      if (rowCount > 0) {
        console.log(
          '[Stripe Webhook] personal Elite subscription deleted; Business untouched. sub=',
          subId
        );
        return { handled: true, detail: 'elite_deleted' };
      }
      return { handled: false };
    }

    default:
      return { handled: false };
  }
}

module.exports = {
  processLinkedPersonalEliteWebhookEvent,
  subIdFrom
};
