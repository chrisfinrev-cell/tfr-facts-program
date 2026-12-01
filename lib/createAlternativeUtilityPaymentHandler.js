'use strict';

/**
 * Factory for POST alternative Auto Mode utility payment handler.
 * Fee is fixed server-side at $10.00 and is never commissionable.
 */

const AUTO_MODE_UTILITY_CENTS = 1000; // $10.00 flat utility fee

/**
 * @typedef {Object} AltPaymentGateway
 * @property {(params: {
 *   userId: string,
 *   billingPeriodKey: string,
 *   amountCents: number,
 *   kind: 'auto_mode_utility',
 *   commissionable: false,
 *   successUrl: string,
 *   cancelUrl: string
 * }) => Promise<{
 *   sessionId: string,
 *   checkoutUrl?: string,
 *   paidAndCaptured?: boolean
 * }>} createUtilityPaymentSession
 */

/**
 * @typedef {Object} AltPaymentRepo
 * @property {(userId: string) => Promise<string>} getCurrentBillingPeriodKey
 * @property {(params: {
 *   userId: string,
 *   billingPeriodKey: string,
 *   sessionId: string,
 *   amountCents: number,
 *   kind: 'auto_mode_utility'
 * }) => Promise<void>} recordPendingAlternativePayment
 */

/**
 * @param {AltPaymentGateway} gateway
 * @param {AltPaymentRepo} repo
 * @param {{ successUrl: string, cancelUrl: string }} urls
 * @returns {(req: import('express').Request, res: import('express').Response) => Promise<void>}
 */
function createAlternativeUtilityPaymentHandler(gateway, repo, urls) {
  return async function postAlternativeUtilityPayment(req, res) {
    try {
      const sessionUserId = req.userId != null ? String(req.userId) : null;
      const authUserId =
        req.user && req.user.id != null ? String(req.user.id) : null;
      const bodyUserId =
        req.body && req.body.userId != null ? String(req.body.userId) : null;
      const userId = sessionUserId || authUserId || bodyUserId;

      if (!userId || typeof userId !== 'string') {
        res.status(401).json({ error: 'Authenticated user is required.' });
        return;
      }

      const billingPeriodKey = await repo.getCurrentBillingPeriodKey(userId);

      // Fixed at $10.00 (1000 cents) server-side; never trust client-supplied amounts.
      const session = await gateway.createUtilityPaymentSession({
        userId,
        billingPeriodKey,
        amountCents: AUTO_MODE_UTILITY_CENTS,
        kind: 'auto_mode_utility',
        commissionable: false,
        successUrl: urls.successUrl,
        cancelUrl: urls.cancelUrl
      });

      await repo.recordPendingAlternativePayment({
        userId,
        billingPeriodKey,
        sessionId: session.sessionId,
        amountCents: AUTO_MODE_UTILITY_CENTS,
        kind: 'auto_mode_utility'
      });

      res.status(200).json({
        checkoutUrl: session.checkoutUrl,
        paidAndCaptured: Boolean(session.paidAndCaptured),
        amountDollars: 10.0,
        billingPeriodKey
      });
    } catch (error) {
      console.error('Error initiating alternative Auto Mode payment:', error);
      res.status(500).json({
        error: 'Could not initiate the $10.00 alternative payment.'
      });
    }
  };
}

module.exports = {
  AUTO_MODE_UTILITY_CENTS,
  createAlternativeUtilityPaymentHandler
};
