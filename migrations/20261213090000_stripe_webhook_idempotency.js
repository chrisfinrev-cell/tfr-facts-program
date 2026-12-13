'use strict';

/**
 * Stripe webhook idempotency — processed_stripe_events.
 * Adapted from draft migrations/013_stripe_webhook_idempotency.sql
 * (timestamped to avoid conflicting with existing 012/013 naming).
 */

module.exports = {
  name: 'stripe_webhook_idempotency',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS processed_stripe_events (
        event_id VARCHAR(128) PRIMARY KEY,
        event_type VARCHAR(120) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'PROCESSED',
        processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_processed_stripe_events_date
        ON processed_stripe_events (processed_at DESC)
    `);
  }
};
