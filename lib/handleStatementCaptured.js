'use strict';

/**
 * Compatibility shim — prefer lib/processStatementPayouts.js.
 * Maps the older statementCaptured / result field names onto processStatementPayouts.
 */

const {
  processStatementPayouts,
  createStatementPayoutDbHooks,
  AUTO_MODE_MONTHLY_FEE_CENTS
} = require('./processStatementPayouts');

const AUTO_MODE_UTILITY_CENTS = AUTO_MODE_MONTHLY_FEE_CENTS;

/**
 * @deprecated Use processStatementPayouts with capturedOnStatement
 */
async function handleStatementCaptured(event, deps = {}) {
  const lineItems = (event.lineItems || []).map((item) => ({
    id: item.id,
    kind: item.kind,
    amountCents: item.amountCents,
    capturedOnStatement:
      item.capturedOnStatement != null ? item.capturedOnStatement : !!item.statementCaptured
  }));

  const summary = await processStatementPayouts(
    {
      statementId: event.statementId,
      userId: event.userId,
      uplineChain: event.uplineChain || [],
      companyId: event.companyId,
      lineItems
    },
    {
      updateUserAutoModeFlag:
        deps.updateUserAutoModeFlag ||
        deps.setUserAutoModeStatus ||
        undefined,
      saveCommissionAndUtilityLedger:
        deps.saveCommissionAndUtilityLedger ||
        (deps.recordStatementAudit
          ? async (record) =>
              deps.recordStatementAudit({
                statementId: record.statementId,
                userId: record.userId,
                commissionableDollars: record.commissionableSubscriptionDollars,
                autoModeUtilityDollars: record.autoModeUtilityCapturedDollars,
                allocations: record.allocations
              })
          : undefined)
    }
  );

  return {
    statementId: summary.statementId,
    commissionableAmountDollars: summary.commissionableSubscriptionDollars,
    autoModeUtilityCollectedDollars: summary.autoModeUtilityCapturedDollars,
    autoModeActivated: summary.autoModeEnabled,
    allocations: summary.allocations
  };
}

function createStatementCapturedDbHooks(pool) {
  const hooks = createStatementPayoutDbHooks(pool);
  return {
    setUserAutoModeStatus: hooks.updateUserAutoModeFlag,
    recordStatementAudit: async (payload) =>
      hooks.saveCommissionAndUtilityLedger({
        statementId: payload.statementId,
        userId: payload.userId,
        commissionableSubscriptionDollars: payload.commissionableDollars,
        autoModeUtilityCapturedDollars: payload.autoModeUtilityDollars,
        allocations: payload.allocations
      })
  };
}

module.exports = {
  AUTO_MODE_UTILITY_CENTS,
  handleStatementCaptured,
  createStatementCapturedDbHooks,
  // Re-exports for convenience
  processStatementPayouts,
  createStatementPayoutDbHooks,
  AUTO_MODE_MONTHLY_FEE_CENTS
};
