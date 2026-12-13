'use strict';

/**
 * 016 — workspace_access_audit_logs for cross-workspace denial / access events.
 * Adapted from draft migrations/016_workspace_access_audit_logs.sql
 * actor_user_id is INTEGER (FACTS users.id), not UUID.
 */

module.exports = {
  name: 'workspace_access_audit_logs',
  up: async (client) => {
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS workspace_access_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        attempted_workspace_id UUID,
        workspace_owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        action VARCHAR(64) NOT NULL,
        request_path TEXT,
        ip_address VARCHAR(64),
        user_agent TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_workspace_access_audit_actor_date
        ON workspace_access_audit_logs (actor_user_id, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_workspace_access_audit_workspace_date
        ON workspace_access_audit_logs (attempted_workspace_id, created_at DESC)
    `);
  }
};
