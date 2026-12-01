'use strict';

const { AUTO_MODE_UTILITY_CENTS } = require('../../lib/createAlternativeUtilityPaymentHandler');

/**
 * Stripe Checkout session for one-off Auto Mode utility ($10, non-commissionable).
 * Falls back to payment-link env when Checkout Session creation is unavailable.
 */
function createStripeAltPaymentGateway(options = {}) {
  const getStripe =
    options.getStripe ||
    function defaultGetStripe() {
      if (!process.env.STRIPE_SECRET_KEY) return null;
      return require('stripe')(process.env.STRIPE_SECRET_KEY);
    };

  return {
    async createUtilityPaymentSession({
      userId,
      billingPeriodKey,
      amountCents,
      kind,
      commissionable,
      successUrl,
      cancelUrl
    }) {
      const cents = amountCents || AUTO_MODE_UTILITY_CENTS;
      if (cents !== AUTO_MODE_UTILITY_CENTS) {
        throw new Error('Auto Mode utility amount must be exactly 1000 cents');
      }
      if (kind !== 'auto_mode_utility' || commissionable !== false) {
        throw new Error('Utility session must be non-commissionable auto_mode_utility');
      }

      const stripe = getStripe();
      const priceId = process.env.STRIPE_AUTO_MODE_UTILITY_PRICE_ID || null;
      const paymentLink = process.env.STRIPE_AUTO_MODE_UTILITY_LINK || null;

      if (stripe && priceId) {
        const session = await stripe.checkout.sessions.create({
          mode: 'payment',
          success_url: successUrl,
          cancel_url: cancelUrl,
          line_items: [{ price: priceId, quantity: 1 }],
          client_reference_id: String(userId),
          metadata: {
            userId: String(userId),
            billingPeriodKey: String(billingPeriodKey),
            kind: 'auto_mode_utility',
            commissionable: 'false',
            amountCents: String(AUTO_MODE_UTILITY_CENTS)
          },
          payment_intent_data: {
            metadata: {
              userId: String(userId),
              billingPeriodKey: String(billingPeriodKey),
              kind: 'auto_mode_utility',
              commissionable: 'false'
            }
          }
        });

        return {
          sessionId: session.id,
          checkoutUrl: session.url || undefined,
          paidAndCaptured: session.payment_status === 'paid'
        };
      }

      // Payment-link fallback (no dynamic session id from Stripe Checkout)
      if (paymentLink) {
        const sessionId = `plink_${userId}_${billingPeriodKey}_${Date.now()}`;
        return {
          sessionId,
          checkoutUrl: paymentLink,
          paidAndCaptured: false
        };
      }

      // Dev/local: pending record only — UI shows "initiated" state
      const sessionId = `pending_${userId}_${billingPeriodKey}_${Date.now()}`;
      return {
        sessionId,
        checkoutUrl: undefined,
        paidAndCaptured: false
      };
    }
  };
}

module.exports = {
  createStripeAltPaymentGateway
};
