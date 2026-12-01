'use strict';

/**
 * Statement settlement → commission payouts.
 *
 * Core subscription line items enter the 31% waterfall.
 * Auto Mode utility fees ($10/mo) are tracked separately and NEVER enter the pool.
 */

const { processCommission } = require('./commissionWaterfall');

const AUTO_MODE_MONTHLY_FEE_CENTS = 1000; // $10.00

/**
 * @typedef {import('./commissionWaterfall').UplineNode} UplineNode
 * @typedef {import('./commissionWaterfall').PayoutAllocation} PayoutAllocation
 */

/**
 * @typedef {Object} StatementLineItem
 * @property {string} id
 * @property {'core_subscription'|'auto_mode_utility'|'other'} kind
 * @property {number} amountCents
 * @property {boolean} capturedOnStatement
 */

/**
 * @typedef {Object} StatementSettlementInput
 * @property {string} statementId
 * @property {string} userId
 * @property {UplineNode[]} uplineChain
 * @property {string} companyId
 * @property {StatementLineItem[]} lineItems
 */

/**
 * @typedef {Object} SettlementPayoutSummary
 * @property {string} statementId
 * @property {number} commissionableSubscriptionDollars
 * @property {number} autoModeUtilityCapturedDollars
 * @property {boolean} autoModeEnabled
 * @property {PayoutAllocation[]} allocations
 */

/**
 * @typedef {Object} StatementPayoutDeps
 * @property {(userId: string, enabled: boolean, statementId: string) => Promise<void>} [updateUserAutoModeFlag]
 * @property {(record: {
 *   statementId: string,
 *   userId: string,
 *   commissionableSubscriptionDollars: number,
 *   autoModeUtilityCapturedDollars: number,
 *   allocations: PayoutAllocation[]
 * }) => Promise<void>} [saveCommissionAndUtilityLedger]
 */

/**
 * @param {StatementSettlementInput} input
 * @param {StatementPayoutDeps} [deps]
 * @returns {Promise<SettlementPayoutSummary>}
 */
async function processStatementPayouts(input, deps = {}) {
  const updateUserAutoModeFlag = deps.updateUserAutoModeFlag || defaultUpdateUserAutoModeFlag;
  const saveCommissionAndUtilityLedger =
    deps.saveCommissionAndUtilityLedger || defaultSaveCommissionAndUtilityLedger;

  // 1. Keep only line items captured on the statement
  const capturedItems = (input.lineItems || []).filter((item) => item.capturedOnStatement);

  // 2. Sum core commissionable subscription items (excludes Auto Mode utility fee)
  const coreSubscriptionCents = capturedItems
    .filter((item) => item.kind === 'core_subscription')
    .reduce((sum, item) => sum + (Number(item.amountCents) || 0), 0);

  // 3. Sum captured Auto Mode utility items (never enters the 31% commission pool)
  const autoModeUtilityCents = capturedItems
    .filter((item) => item.kind === 'auto_mode_utility')
    .reduce((sum, item) => sum + (Number(item.amountCents) || 0), 0);

  const autoModeEnabled = autoModeUtilityCents >= AUTO_MODE_MONTHLY_FEE_CENTS;
  const commissionableSubscriptionDollars = Number((coreSubscriptionCents / 100).toFixed(2));
  const autoModeUtilityCapturedDollars = Number((autoModeUtilityCents / 100).toFixed(2));

  // 4. Run processCommission strictly on the captured core subscription amount
  const allocations =
    commissionableSubscriptionDollars > 0
      ? processCommission(
          commissionableSubscriptionDollars,
          input.uplineChain || [],
          input.companyId
        )
      : [];

  // 5. Persist Auto Mode state and separate ledger entries
  await updateUserAutoModeFlag(input.userId, autoModeEnabled, input.statementId);
  await saveCommissionAndUtilityLedger({
    statementId: input.statementId,
    userId: input.userId,
    commissionableSubscriptionDollars,
    autoModeUtilityCapturedDollars,
    allocations
  });

  return {
    statementId: input.statementId,
    commissionableSubscriptionDollars,
    autoModeUtilityCapturedDollars,
    autoModeEnabled,
    allocations
  };
}

async function defaultUpdateUserAutoModeFlag(_userId, _enabled, _statementId) {}

async function defaultSaveCommissionAndUtilityLedger(_record) {}

/**
 * Build persistence hooks against a pg pool.
 * @param {import('pg').Pool|import('pg').PoolClient} pool
 */
function createStatementPayoutDbHooks(pool) {
  return {
    async updateUserAutoModeFlag(userId, enabled, statementId) {
      await pool.query(
        `UPDATE users
         SET auto_mode_active = $2,
             auto_mode_statement_id = $3,
             auto_mode_updated_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [userId, !!enabled, statementId || null]
      );
    },

    async saveCommissionAndUtilityLedger(record) {
      await pool.query(
        `INSERT INTO statement_commission_audits
           (statement_id, user_id, commissionable_dollars, auto_mode_utility_dollars, allocations, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (statement_id) DO UPDATE SET
           commissionable_dollars = EXCLUDED.commissionable_dollars,
           auto_mode_utility_dollars = EXCLUDED.auto_mode_utility_dollars,
           allocations = EXCLUDED.allocations,
           created_at = NOW()`,
        [
          record.statementId,
          record.userId,
          record.commissionableSubscriptionDollars,
          record.autoModeUtilityCapturedDollars,
          JSON.stringify(record.allocations || [])
        ]
      );
    }
  };
}

module.exports = {
  AUTO_MODE_MONTHLY_FEE_CENTS,
  processStatementPayouts,
  createStatementPayoutDbHooks
};
