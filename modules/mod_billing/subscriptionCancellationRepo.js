'use strict';

/**
 * Reads/writes cancel-at-month-end state on user_governance_profiles (+ users.stripe_subscription_id).
 */

function createSubscriptionCancellationRepo(pool) {
  return {
    async getUserSubscriptionState(userId) {
      // Prefer governance profile; fall back to users row so cancel works pre-migration seed.
      const gov = await pool.query(
        `
        SELECT
          g.user_id,
          u.stripe_subscription_id,
          g.subscription_active,
          g.cancel_at_month_end,
          g.access_expires_at_utc
        FROM user_governance_profiles g
        JOIN users u ON u.id = g.user_id
        WHERE g.user_id = $1
        `,
        [userId]
      ).catch(() => ({ rows: [] }));

      if (gov.rows[0]) {
        const row = gov.rows[0];
        return {
          userId: String(row.user_id),
          providerSubscriptionId: row.stripe_subscription_id || null,
          subscriptionActive: !!row.subscription_active,
          cancelAtMonthEnd: !!row.cancel_at_month_end,
          accessExpiresAtUtc: row.access_expires_at_utc
            ? new Date(row.access_expires_at_utc).toISOString()
            : null
        };
      }

      const userRes = await pool.query(
        `
        SELECT id, stripe_subscription_id, subscription_status
        FROM users WHERE id = $1
        `,
        [userId]
      );
      if (!userRes.rows[0]) return null;

      const u = userRes.rows[0];
      return {
        userId: String(u.id),
        providerSubscriptionId: u.stripe_subscription_id || null,
        subscriptionActive:
          String(u.subscription_status || '').toLowerCase() === 'active',
        cancelAtMonthEnd: false,
        accessExpiresAtUtc: null
      };
    },

    async markSubscriptionCancelAtMonthEnd({
      userId,
      accessExpiresAtUtc,
      canceledAtUtc
    }) {
      // Ensure governance row exists
      await pool.query(
        `
        INSERT INTO user_governance_profiles (user_id, subscription_active, cancel_at_month_end)
        VALUES ($1, TRUE, FALSE)
        ON CONFLICT (user_id) DO NOTHING
        `,
        [userId]
      ).catch(() => {});

      await pool.query(
        `
        UPDATE user_governance_profiles
        SET
          cancel_at_month_end = TRUE,
          subscription_active = FALSE,
          access_expires_at_utc = $2::timestamptz,
          auto_mode_billing_method = 'alternative_payment',
          updated_at_utc = NOW()
        WHERE user_id = $1
        `,
        [userId, accessExpiresAtUtc]
      );

      // Mirror on users for legacy readers
      await pool.query(
        `
        UPDATE users
        SET
          auto_mode_include_on_statement = FALSE,
          auto_mode_payment_choice = 'alternative_payment',
          auto_mode_updated_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
        `,
        [userId]
      ).catch(() => {});

      await pool.query(
        `
        INSERT INTO subscription_cancellation_events
          (user_id, access_expires_at_utc, canceled_at_utc, refund_issued, created_at)
        VALUES ($1, $2::timestamptz, $3::timestamptz, FALSE, NOW())
        `,
        [userId, accessExpiresAtUtc, canceledAtUtc]
      ).catch((err) => {
        console.warn(
          '[SubscriptionCancellationRepo] event log skipped:',
          err.message
        );
      });
    }
  };
}

module.exports = {
  createSubscriptionCancellationRepo
};
