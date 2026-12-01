'use strict';

const { AUTO_MODE_UTILITY_CENTS } = require('../../lib/createAlternativeUtilityPaymentHandler');

function currentPeriodKey(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function createAltPaymentRepo(pool) {
  return {
    async getCurrentBillingPeriodKey(userId) {
      // Prefer calendar month UTC; optionally align to subscription anniversary later.
      void userId;
      return currentPeriodKey();
    },

    async recordPendingAlternativePayment({
      userId,
      billingPeriodKey,
      sessionId,
      amountCents,
      kind
    }) {
      const cents = amountCents || AUTO_MODE_UTILITY_CENTS;
      if (kind !== 'auto_mode_utility') {
        throw new Error('kind must be auto_mode_utility');
      }

      await pool.query(
        `INSERT INTO auto_mode_alt_payments
           (user_id, billing_period_key, session_id, amount_cents, kind, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', NOW(), NOW())
         ON CONFLICT (user_id, billing_period_key, session_id) DO UPDATE SET
           amount_cents = EXCLUDED.amount_cents,
           kind = EXCLUDED.kind,
           status = 'pending',
           updated_at = NOW()`,
        [String(userId), billingPeriodKey, sessionId, cents, kind]
      );

      await pool.query(
        `UPDATE users
         SET auto_mode_payment_choice = 'alternative_payment',
             auto_mode_include_on_statement = FALSE,
             auto_mode_updated_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [userId]
      );
    }
  };
}

module.exports = {
  currentPeriodKey,
  createAltPaymentRepo
};
