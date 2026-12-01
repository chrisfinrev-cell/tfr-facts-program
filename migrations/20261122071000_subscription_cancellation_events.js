/**
 * Audit log for month-end subscription cancellations (no refunds).
 */
module.exports = {
  name: 'subscription_cancellation_events',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS subscription_cancellation_events (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        access_expires_at_utc TIMESTAMPTZ NOT NULL,
        canceled_at_utc TIMESTAMPTZ NOT NULL,
        refund_issued BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_subscription_cancellation_events_user
        ON subscription_cancellation_events (user_id, created_at DESC)
    `);
  }
};
