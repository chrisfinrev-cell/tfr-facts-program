'use strict';

/**
 * Adds projection_years to mod_onboarding.funnel_sessions when that table exists.
 * Written for the client-style migrate.js runner (not node-pg-migrate).
 */
exports.name = '003_funnel_projection_years';

exports.up = async (client) => {
  await client.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'mod_onboarding'
          AND table_name = 'funnel_sessions'
      ) THEN
        ALTER TABLE mod_onboarding.funnel_sessions
          ADD COLUMN IF NOT EXISTS projection_years smallint DEFAULT 30;
      END IF;
    END
    $$;
  `);
};

exports.down = async (client) => {
  await client.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'mod_onboarding'
          AND table_name = 'funnel_sessions'
      ) THEN
        ALTER TABLE mod_onboarding.funnel_sessions
          DROP COLUMN IF EXISTS projection_years;
      END IF;
    END
    $$;
  `);
};
