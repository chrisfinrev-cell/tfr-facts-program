'use strict';

/**
 * Statement settlement with Auto Mode payment choice.
 *
 * Path A — system_auto: utility taken from statement line items.
 * Path B — alternative_payment: confirmed external utility capture.
 * Core subscription alone feeds the 31% waterfall; utility never enters the pool.
 */

const { processCommission } = require('./commissionWaterfall');

const AUTO_MODE_MONTHLY_FEE_CENTS = 1000; // $10.00

/**
 * @typedef {import('./commissionWaterfall').UplineNode} UplineNode
 * @typedef {import('./commissionWaterfall').PayoutAllocation} PayoutAllocation
 */

/**
 * @typedef {'system_auto'|'alternative_payment'} AutoModePaymentChoice
 */

/**
 * @typedef {Object} StatementLineItem
 * @property {string} id
 * @property {'core_subscription'|'auto_mode_utility'|'other'} kind
 * @property {number} amountCents
 * @property {boolean} capturedOnStatement
 */

/**
 * @typedef {Object} UserBillingChoiceInput
 * @property {string} statementId
 * @property {string} userId
 * @property {AutoModePaymentChoice} paymentChoice
 * @property {UplineNode[]} uplineChain
 * @property {string} companyId
 * @property {StatementLineItem[]} lineItems
 * @property {number} [alternativeUtilityPaidCents] Amount in cents paid via alternative flow
 * @property {boolean} [alternativeUtilityCaptured] Confirmed captured outside auto-statement deduction
 */

/**
 * @typedef {Object} BillingChoiceSettlementResult
 * @property {string} statementId
 * @property {AutoModePaymentChoice} paymentChoice
 * @property {number} commissionableSubscriptionDollars
 * @property {number} autoModeUtilityCapturedDollars
 * @property {boolean} autoModeEnabled
 * @property {PayoutAllocation[]} allocations
 */

/**
 * @typedef {Object} BillingChoiceDeps
 * @property {(payload: {
 *   userId: string,
 *   statementId: string,
 *   paymentChoice: AutoModePaymentChoice,
 *   autoModeEnabled: boolean,
 *   commissionableSubscriptionDollars: number,
 *   autoModeUtilityCapturedDollars: number,
 *   allocations: PayoutAllocation[]
 * }) => Promise<void>} [persistBillingChoiceSettlement]
 */

/**
 * @param {UserBillingChoiceInput} input
 * @param {BillingChoiceDeps} [deps]
 * @returns {Promise<BillingChoiceSettlementResult>}
 */
async function settleStatementWithPaymentChoice(input, deps = {}) {
  const persistBillingChoiceSettlement =
    deps.persistBillingChoiceSettlement || defaultPersistBillingChoiceSettlement;

  const capturedItems = (input.lineItems || []).filter((item) => item.capturedOnStatement);

  // Core subscription drives processCommission (31% pool)
  const coreSubscriptionCents = capturedItems
    .filter((item) => item.kind === 'core_subscription')
    .reduce((sum, item) => sum + (Number(item.amountCents) || 0), 0);

  // Path A: System takes it on the statement
  const statementUtilityCents =
    input.paymentChoice === 'system_auto'
      ? capturedItems
          .filter((item) => item.kind === 'auto_mode_utility')
          .reduce((sum, item) => sum + (Number(item.amountCents) || 0), 0)
      : 0;

  // Path B: User pays another way (confirmed captured outside standard auto-statement deduction)
  const altUtilityCents =
    input.paymentChoice === 'alternative_payment' && input.alternativeUtilityCaptured
      ? Number(input.alternativeUtilityPaidCents) || 0
      : 0;

  const totalCapturedUtilityCents = statementUtilityCents + altUtilityCents;
  const autoModeEnabled = totalCapturedUtilityCents >= AUTO_MODE_MONTHLY_FEE_CENTS;

  const commissionableSubscriptionDollars = Number((coreSubscriptionCents / 100).toFixed(2));
  const autoModeUtilityCapturedDollars = Number((totalCapturedUtilityCents / 100).toFixed(2));

  const allocations =
    commissionableSubscriptionDollars > 0
      ? processCommission(
          commissionableSubscriptionDollars,
          input.uplineChain || [],
          input.companyId
        )
      : [];

  await persistBillingChoiceSettlement({
    userId: input.userId,
    statementId: input.statementId,
    paymentChoice: input.paymentChoice,
    autoModeEnabled,
    commissionableSubscriptionDollars,
    autoModeUtilityCapturedDollars,
    allocations
  });

  return {
    statementId: input.statementId,
    paymentChoice: input.paymentChoice,
    commissionableSubscriptionDollars,
    autoModeUtilityCapturedDollars,
    autoModeEnabled,
    allocations
  };
}

async function defaultPersistBillingChoiceSettlement(_payload) {}

/**
 * @param {import('pg').Pool|import('pg').PoolClient} pool
 */
function createBillingChoiceDbHooks(pool) {
  return {
    async persistBillingChoiceSettlement(payload) {
      await pool.query(
        `UPDATE users
         SET auto_mode_active = $2,
             auto_mode_statement_id = $3,
             auto_mode_payment_choice = $4,
             auto_mode_updated_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [
          payload.userId,
          !!payload.autoModeEnabled,
          payload.statementId || null,
          payload.paymentChoice || null
        ]
      );

      await pool.query(
        `INSERT INTO statement_commission_audits
           (statement_id, user_id, commissionable_dollars, auto_mode_utility_dollars,
            payment_choice, allocations, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
         ON CONFLICT (statement_id) DO UPDATE SET
           commissionable_dollars = EXCLUDED.commissionable_dollars,
           auto_mode_utility_dollars = EXCLUDED.auto_mode_utility_dollars,
           payment_choice = EXCLUDED.payment_choice,
           allocations = EXCLUDED.allocations,
           created_at = NOW()`,
        [
          payload.statementId,
          payload.userId,
          payload.commissionableSubscriptionDollars,
          payload.autoModeUtilityCapturedDollars,
          payload.paymentChoice,
          JSON.stringify(payload.allocations || [])
        ]
      );
    }
  };
}

module.exports = {
  AUTO_MODE_MONTHLY_FEE_CENTS,
  settleStatementWithPaymentChoice,
  createBillingChoiceDbHooks
};
