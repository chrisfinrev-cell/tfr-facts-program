'use strict';

/**
 * Business workspace industry presets.
 *
 * migrate.js runs JS modules in migrations/ and tracks them in _migrations by
 * migration.name. A .sql-only file would be ignored.
 *
 * workspaces already exists on main from
 * migrations/20261213080000_linked_business_personal_workspaces.js.
 * This migration still creates that table if it is missing, using the same
 * column set, then adds industry_preset_code and preset_config.
 */

async function ensureEnum(client, typeName, valuesSql) {
  await client.query(`
    DO $$ BEGIN
      CREATE TYPE ${typeName} AS ENUM (${valuesSql});
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
}

module.exports = {
  name: 'workspace_industry_presets',
  up: async (client) => {
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    const existing = await client.query(
      `SELECT to_regclass('public.workspaces') AS reg`
    );

    if (!existing.rows[0] || !existing.rows[0].reg) {
      await ensureEnum(client, 'workspace_kind', `'PERSONAL', 'BUSINESS'`);
      await ensureEnum(client, 'workspace_status', `'ACTIVE', 'GRACE_PERIOD', 'DOWNGRADED_FREE'`);
      await ensureEnum(client, 'subscription_tier', `'FREE', 'INDIVIDUAL', 'ELITE', 'BUSINESS'`);

      await client.query(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name VARCHAR(120) NOT NULL,
          kind workspace_kind NOT NULL,
          sponsored_by_workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
          tier_code subscription_tier NOT NULL DEFAULT 'FREE',
          stripe_subscription_id VARCHAR(128),
          auto_mode_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
          plaid_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
          elite_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
          status workspace_status NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    }

    await client.query(`
      ALTER TABLE workspaces
        ADD COLUMN IF NOT EXISTS industry_preset_code VARCHAR(64) NOT NULL DEFAULT 'standard_business'
    `);
    await client.query(`
      ALTER TABLE workspaces
        ADD COLUMN IF NOT EXISTS preset_config JSONB NOT NULL DEFAULT '{}'::jsonb
    `);

    await client.query(`
      ALTER TABLE workspaces
        DROP CONSTRAINT IF EXISTS workspaces_industry_preset_code_allowed
    `);
    await client.query(`
      ALTER TABLE workspaces
        ADD CONSTRAINT workspaces_industry_preset_code_allowed CHECK (
          industry_preset_code IN (
            'standard_business',
            'franchisor',
            'health_insurance',
            'private_foundation',
            'telecom',
            'utilities',
            'gaming',
            'cannabis'
          )
        )
    `);

    // Personal workspaces keep the column default and ignore preset changes in the API.
    await client.query(`
      UPDATE workspaces
         SET industry_preset_code = 'standard_business',
             preset_config = '{}'::jsonb
       WHERE kind = 'PERSONAL'
         AND (
           industry_preset_code IS DISTINCT FROM 'standard_business'
           OR preset_config IS DISTINCT FROM '{}'::jsonb
         )
    `);
  }
};
