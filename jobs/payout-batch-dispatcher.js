'use strict';

/**
 * Payout / billing / Auto Mode transfer dispatcher interface.
 * Swap createNoopPayoutBatchDispatcher for Dwolla/Stripe implementations in production.
 */

/**
 * @typedef {Object} PayoutBatchDispatcher
 * @property {(params: {
 *   recipientUserId: string,
 *   isCompanyRecipient: boolean,
 *   payoutDeliveryUtc: string,
 *   totalAmountCents: number,
 *   allocationIds: string[]
 * }) => Promise<{ payoutReferenceId: string }>} sendBatchPayout
 * @property {(params: { userId: string, runDateUtc: string }) => Promise<void>} dispatchTransferInstruction
 * @property {(params: { billingMonth: string }) => Promise<{ billedCount: number }>} billMonthlyCycle
 */

/**
 * @returns {PayoutBatchDispatcher}
 */
function createNoopPayoutBatchDispatcher() {
  return {
    async sendBatchPayout(params) {
      console.log(
        `[PayoutDispatcher:noop] sendBatchPayout recipient=${params.recipientUserId} ` +
          `cents=${params.totalAmountCents} allocations=${params.allocationIds.length}`
      );
      return {
        payoutReferenceId: `noop_${params.recipientUserId}_${Date.now()}`
      };
    },

    async dispatchTransferInstruction(params) {
      console.log(
        `[PayoutDispatcher:noop] transferInstruction user=${params.userId} date=${params.runDateUtc}`
      );
    },

    async billMonthlyCycle(params) {
      console.log(`[PayoutDispatcher:noop] billMonthlyCycle month=${params.billingMonth}`);
      return { billedCount: 0 };
    }
  };
}

module.exports = {
  createNoopPayoutBatchDispatcher
};
