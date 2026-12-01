'use strict';

/**
 * Cancel subscription at month-end (no refunds). Access remains through EOM UTC.
 */

/**
 * @typedef {Object} CancelSubscriptionResult
 * @property {string} userId
 * @property {boolean} subscriptionActive
 * @property {boolean} cancelAtMonthEnd
 * @property {boolean} nextRenewalBlocked
 * @property {string} accessExpiresAtUtc
 * @property {false} refundIssued
 */

/**
 * @typedef {Object} SubscriptionCancellationGateway
 * @property {(params: {
 *   providerSubscriptionId: string,
 *   accessExpiresAtUtc: string,
 *   disableAutoModeUtilityItem: boolean
 * }) => Promise<void>} cancelProviderSubscriptionAtPeriodEnd
 */

/**
 * @typedef {Object} SubscriptionCancellationRepo
 * @property {(userId: string) => Promise<{
 *   userId: string,
 *   providerSubscriptionId: string|null,
 *   subscriptionActive: boolean,
 *   cancelAtMonthEnd: boolean,
 *   accessExpiresAtUtc: string|null
 * }|null>} getUserSubscriptionState
 * @property {(params: {
 *   userId: string,
 *   accessExpiresAtUtc: string,
 *   canceledAtUtc: string
 * }) => Promise<void>} markSubscriptionCancelAtMonthEnd
 */

/**
 * Computes 23:59:59.999 UTC on the last calendar day of the current UTC month.
 * Example: In November 2026 → "2026-11-30T23:59:59.999Z"
 * @param {Date} [nowUtc]
 * @returns {string}
 */
function getEndOfCurrentMonthUtc(nowUtc = new Date()) {
  const year = nowUtc.getUTCFullYear();
  const month = nowUtc.getUTCMonth();
  // Day 0 of (month + 1) resolves to the last calendar day of `month`
  const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
  return lastDayOfMonth.toISOString();
}

/**
 * @param {SubscriptionCancellationGateway} gateway
 * @param {SubscriptionCancellationRepo} repo
 */
function createCancelSubscriptionHandler(gateway, repo) {
  return async function postCancelSubscription(req, res) {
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

      const current = await repo.getUserSubscriptionState(userId);
      if (!current) {
        res.status(404).json({ error: 'Subscription record not found.' });
        return;
      }

      const nowUtc = new Date();
      const accessExpiresAtUtc =
        current.accessExpiresAtUtc || getEndOfCurrentMonthUtc(nowUtc);

      // Idempotent if already set to cancel at month-end
      if (current.cancelAtMonthEnd) {
        /** @type {CancelSubscriptionResult} */
        const payload = {
          userId,
          subscriptionActive: false,
          cancelAtMonthEnd: true,
          nextRenewalBlocked: true,
          accessExpiresAtUtc,
          refundIssued: false
        };
        res.status(200).json(payload);
        return;
      }

      if (current.providerSubscriptionId) {
        await gateway.cancelProviderSubscriptionAtPeriodEnd({
          providerSubscriptionId: current.providerSubscriptionId,
          accessExpiresAtUtc,
          disableAutoModeUtilityItem: true
        });
      }

      await repo.markSubscriptionCancelAtMonthEnd({
        userId,
        accessExpiresAtUtc,
        canceledAtUtc: nowUtc.toISOString()
      });

      /** @type {CancelSubscriptionResult} */
      const payload = {
        userId,
        subscriptionActive: false,
        cancelAtMonthEnd: true,
        nextRenewalBlocked: true,
        accessExpiresAtUtc,
        refundIssued: false
      };
      res.status(200).json(payload);
    } catch (error) {
      console.error('Error canceling subscription:', error);
      res.status(500).json({
        error: 'Failed to cancel subscription for end of month.'
      });
    }
  };
}

module.exports = {
  getEndOfCurrentMonthUtc,
  createCancelSubscriptionHandler
};
