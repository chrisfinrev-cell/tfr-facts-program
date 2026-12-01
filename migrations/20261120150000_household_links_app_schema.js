'use strict';

/**
 * Align household_links with routes/family.js (household_1_id / household_2_id).
 * Stub schema used household_id + linked_household_id.
 */
module.exports = {
  name: 'household_links_app_schema',
  up: async (client) => {
    await client.query(`
      ALTER TABLE household_links
        ADD COLUMN IF NOT EXISTS household_1_id INTEGER REFERENCES households(id) ON DELETE CASCADE,
        ADD COLUMN IF NOT EXISTS household_2_id INTEGER REFERENCES households(id) ON DELETE CASCADE,
        ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    `);

    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'household_links' AND column_name = 'household_id'
        ) AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'household_links' AND column_name = 'linked_household_id'
        ) THEN
          UPDATE household_links
          SET
            household_1_id = COALESCE(household_1_id, LEAST(household_id, linked_household_id)),
            household_2_id = COALESCE(household_2_id, GREATEST(household_id, linked_household_id))
          WHERE household_1_id IS NULL OR household_2_id IS NULL;
        END IF;
      END $$;
    `);

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS household_links_pair_uidx
        ON household_links (household_1_id, household_2_id)
        WHERE household_1_id IS NOT NULL AND household_2_id IS NOT NULL
    `);
  },

  down: async (client) => {
    await client.query(`DROP INDEX IF EXISTS household_links_pair_uidx`);
  }
};
