'use strict';

/**
 * Stripe webhook event.id idempotency helpers.
 * Duplicate deliveries return alreadyProcessed=true → respond 200 without re-running handlers.
 */

const { pool } = require('../db/pool');

async function ensureProcessedStripeEventsTable(db = pool) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS processed_stripe_events (
      event_id VARCHAR(128) PRIMARY KEY,
      event_type VARCHAR(120) NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'PROCESSED',
      processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_processed_stripe_events_date
      ON processed_stripe_events (processed_at DESC)
  `).catch(() => {});
}

/**
 * @returns {Promise<boolean>} true if this event_id was already recorded
 */
async function wasStripeEventProcessed(eventId, db = pool) {
  if (!eventId) return false;
  await ensureProcessedStripeEventsTable(db);
  const { rows } = await db.query(
    `SELECT event_id FROM processed_stripe_events WHERE event_id = $1 LIMIT 1`,
    [String(eventId)]
  );
  return Boolean(rows[0]);
}

/**
 * Record a successfully processed Stripe event.
 * Safe under concurrent retries (ON CONFLICT DO NOTHING).
 */
async function recordStripeEventProcessed(eventId, eventType, db = pool) {
  if (!eventId) return { recorded: false };
  await ensureProcessedStripeEventsTable(db);
  const { rowCount } = await db.query(
    `INSERT INTO processed_stripe_events (event_id, event_type, status)
     VALUES ($1, $2, 'PROCESSED')
     ON CONFLICT (event_id) DO NOTHING`,
    [String(eventId), String(eventType || 'unknown').slice(0, 120)]
  );
  return { recorded: rowCount > 0 };
}

/**
 * Atomic claim: insert first; if conflict, already processed.
 * @returns {Promise<{ claimed: boolean }>}
 */
async function claimStripeEvent(eventId, eventType, db = pool) {
  if (!eventId) return { claimed: true };
  await ensureProcessedStripeEventsTable(db);
  const { rowCount } = await db.query(
    `INSERT INTO processed_stripe_events (event_id, event_type, status)
     VALUES ($1, $2, 'PROCESSED')
     ON CONFLICT (event_id) DO NOTHING`,
    [String(eventId), String(eventType || 'unknown').slice(0, 120)]
  );
  return { claimed: rowCount > 0 };
}

module.exports = {
  ensureProcessedStripeEventsTable,
  wasStripeEventProcessed,
  recordStripeEventProcessed,
  claimStripeEvent
};
