'use strict';

/**
 * Education / protocol module completion tracking.
 * Required for FACTS Money operational baseline (was missing from schema.sql).
 */
module.exports = {
  name: 'user_module_completions',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_module_completions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        module_id TEXT NOT NULL,
        completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        UNIQUE (user_id, module_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS user_module_completions_user_idx
        ON user_module_completions (user_id, completed_at DESC)
    `);
  }
};
