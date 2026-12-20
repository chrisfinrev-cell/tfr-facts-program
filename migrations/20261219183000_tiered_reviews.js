'use strict';

/**
 * Tiered monthly, quarterly, and annual reviews.
 * Adapted from the user's SQL draft:
 *   - users.id is INTEGER, not UUID
 *   - migrate.js runs this JS file, not a SQL-only sibling
 */
module.exports = {
  name: 'tiered_reviews_localhost',
  up: async (client) => {
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_reviews (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        cadence VARCHAR(16) NOT NULL CHECK (cadence IN ('monthly', 'quarterly', 'annual')),
        period_key VARCHAR(24) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'generated'
          CHECK (status IN ('pending', 'generated', 'delivered', 'skipped_free_tier', 'locked_free_tier')),
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        privacy_payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        delivered_at TIMESTAMPTZ,
        acknowledged_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_user_reviews_period UNIQUE (user_id, cadence, period_key)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_user_reviews_lookup
        ON user_reviews (user_id, cadence, generated_at DESC)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_annual_calibrations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_year INTEGER NOT NULL,
        confirmed_nec_baseline NUMERIC(12, 2) NOT NULL,
        applied_res_pct NUMERIC(6, 2) NOT NULL,
        applied_vel_pct NUMERIC(6, 2) NOT NULL,
        confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_user_annual_calibration UNIQUE (user_id, target_year)
      )
    `);
  },
};
