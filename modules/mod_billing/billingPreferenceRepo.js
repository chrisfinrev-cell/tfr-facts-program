'use strict';

/**
 * BillingPreferenceRepo — Postgres + optional Stripe subscription item sync.
 * Auto Mode utility price is excluded from the 31% affiliate commission pool.
 */

function createBillingPreferenceRepo(pool, options = {}) {
  const getStripe =
    options.getStripe ||
    function defaultGetStripe() {
      if (!process.env.STRIPE_SECRET_KEY) return null;
      return require('stripe')(process.env.STRIPE_SECRET_KEY);
    };

  const utilityPriceId =
    options.autoModeUtilityPriceId ||
    process.env.STRIPE_AUTO_MODE_UTILITY_PRICE_ID ||
    '';

  return {
    async getUserBillingState(userId) {
      const result = await pool.query(
        `SELECT id, stripe_subscription_id, auto_mode_active
         FROM users WHERE id = $1`,
        [userId]
      );
      if (!result.rows[0]) {
        const err = new Error('User not found');
        err.statusCode = 404;
        throw err;
      }
      const row = result.rows[0];
      return {
        userId: String(row.id),
        providerSubscriptionId: row.stripe_subscription_id || null,
        autoModeUtilityPriceId: utilityPriceId,
        isAutoModeActive: !!row.auto_mode_active
      };
    },

    async saveBillingPreference({ userId, method, includeUtilityOnStatement }) {
      await pool.query(
        `UPDATE users
         SET auto_mode_payment_choice = $2,
             auto_mode_include_on_statement = $3,
             auto_mode_updated_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [userId, method, !!includeUtilityOnStatement]
      );
    },

    async setStatementUtilityItem({
      providerSubscriptionId,
      utilityPriceId: priceId,
      enabled
    }) {
      if (!providerSubscriptionId || !priceId) {
        console.warn(
          '[BillingPreferenceRepo] Skipping statement utility sync — missing subscription or price id'
        );
        return;
      }

      const stripe = getStripe();
      if (!stripe) {
        console.warn(
          '[BillingPreferenceRepo] Stripe not configured — preference saved locally only'
        );
        return;
      }

      const subscription = await stripe.subscriptions.retrieve(providerSubscriptionId, {
        expand: ['items.data.price']
      });

      const items = (subscription.items && subscription.items.data) || [];
      const existing = items.find(
        (item) =>
          item.price &&
          (item.price.id === priceId || item.price === priceId)
      );

      if (enabled) {
        if (existing) return;
        await stripe.subscriptionItems.create({
          subscription: providerSubscriptionId,
          price: priceId,
          quantity: 1,
          proration_behavior: 'none',
          metadata: {
            kind: 'auto_mode_utility',
            commissionable: 'false'
          }
        });
        return;
      }

      // Disable: remove utility item if present
      if (existing) {
        await stripe.subscriptionItems.del(existing.id, {
          proration_behavior: 'none'
        });
      }
    }
  };
}

module.exports = {
  createBillingPreferenceRepo
};
