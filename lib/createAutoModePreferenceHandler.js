'use strict';

/**
 * Factory for POST Auto Mode billing preference handler.
 *
 * Switching to alternative_payment disables the recurring statement utility
 * item without touching core subscription commissions.
 */

/**
 * @typedef {'system_auto'|'alternative_payment'} AutoModeBillingMethod
 */

/**
 * @typedef {Object} BillingPreferenceRepo
 * @property {(userId: string) => Promise<{
 *   userId: string,
 *   providerSubscriptionId: string|null,
 *   autoModeUtilityPriceId: string,
 *   isAutoModeActive: boolean
 * }>} getUserBillingState
 * @property {(params: {
 *   userId: string,
 *   method: AutoModeBillingMethod,
 *   includeUtilityOnStatement: boolean
 * }) => Promise<void>} saveBillingPreference
 * @property {(params: {
 *   providerSubscriptionId: string,
 *   utilityPriceId: string,
 *   enabled: boolean
 * }) => Promise<void>} setStatementUtilityItem
 */

/**
 * @param {BillingPreferenceRepo} repo
 * @returns {(req: import('express').Request, res: import('express').Response) => Promise<void>}
 */
function createAutoModePreferenceHandler(repo) {
  return async function postAutoModePreference(req, res) {
    try {
      const sessionUserId = req.userId != null ? String(req.userId) : null;
      const authUserId =
        req.user && req.user.id != null ? String(req.user.id) : null;
      const bodyUserId =
        req.body && req.body.userId != null ? String(req.body.userId) : null;
      const userId = sessionUserId || authUserId || bodyUserId;

      const method = req.body && req.body.method;

      if (!userId || typeof userId !== 'string') {
        res.status(401).json({ error: 'Authenticated user is required.' });
        return;
      }

      if (method !== 'system_auto' && method !== 'alternative_payment') {
        res.status(400).json({
          error: "Invalid method. Expected 'system_auto' or 'alternative_payment'."
        });
        return;
      }

      const state = await repo.getUserBillingState(userId);
      const includeUtilityOnStatement = method === 'system_auto';

      // Sync recurring statement item so switching to 'alternative_payment' stops automatic
      // statement inclusion on future cycles without touching core subscription commissions.
      if (state.providerSubscriptionId) {
        await repo.setStatementUtilityItem({
          providerSubscriptionId: state.providerSubscriptionId,
          utilityPriceId: state.autoModeUtilityPriceId,
          enabled: includeUtilityOnStatement
        });
      }

      await repo.saveBillingPreference({
        userId,
        method,
        includeUtilityOnStatement
      });

      res.status(200).json({
        ok: true,
        method,
        includeUtilityOnStatement,
        isAutoModeActive: state.isAutoModeActive
      });
    } catch (error) {
      console.error('Error saving Auto Mode billing preference:', error);
      res.status(500).json({ error: 'Failed to save Auto Mode billing preference.' });
    }
  };
}

module.exports = {
  createAutoModePreferenceHandler
};
