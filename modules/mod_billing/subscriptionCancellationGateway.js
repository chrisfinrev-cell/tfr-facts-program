'use strict';

/**
 * Stripe gateway: cancel_at_period_end + remove Auto Mode utility subscription item.
 */

function createStripeSubscriptionCancellationGateway(options = {}) {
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
    async cancelProviderSubscriptionAtPeriodEnd({
      providerSubscriptionId,
      accessExpiresAtUtc,
      disableAutoModeUtilityItem
    }) {
      const stripe = getStripe();
      if (!stripe) {
        console.warn(
          '[SubscriptionCancellationGateway] Stripe not configured — local cancel only'
        );
        return;
      }

      // Keep current period active; block next renewal
      await stripe.subscriptions.update(providerSubscriptionId, {
        cancel_at_period_end: true,
        metadata: {
          cancel_at_month_end: 'true',
          access_expires_at_utc: accessExpiresAtUtc,
          refund_issued: 'false'
        }
      });

      if (!disableAutoModeUtilityItem || !utilityPriceId) return;

      try {
        const subscription = await stripe.subscriptions.retrieve(
          providerSubscriptionId,
          { expand: ['items.data.price'] }
        );
        const items = (subscription.items && subscription.items.data) || [];
        const utilityItem = items.find(
          (item) =>
            item.price &&
            (item.price.id === utilityPriceId || item.price === utilityPriceId)
        );
        if (utilityItem) {
          await stripe.subscriptionItems.del(utilityItem.id, {
            proration_behavior: 'none'
          });
        }
      } catch (err) {
        console.warn(
          '[SubscriptionCancellationGateway] utility item remove skipped:',
          err.message
        );
      }
    }
  };
}

module.exports = {
  createStripeSubscriptionCancellationGateway
};
