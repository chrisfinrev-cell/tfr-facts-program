'use strict';

// Additive audit table for admin cohort moves and post-launch strike-3 removals.
// Does not rewrite users, invite codes, or FIN-REV rows.

module.exports = {
  name: 'cohort_admin_events',
  async up(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS cohort_admin_events (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        actor_user_id INTEGER,
        actor_kind VARCHAR(32) NOT NULL DEFAULT 'admin',
        action VARCHAR(64) NOT NULL,
        from_cohort VARCHAR(16),
        to_cohort VARCHAR(16),
        reason TEXT,
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS cohort_admin_events_user_idx
        ON cohort_admin_events (user_id, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS cohort_admin_events_created_idx
        ON cohort_admin_events (created_at DESC)
    `);
  }
};
