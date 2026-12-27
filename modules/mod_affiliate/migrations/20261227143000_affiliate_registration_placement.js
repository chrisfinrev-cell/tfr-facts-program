'use strict';

const SQL = `
DO $$
DECLARE
  affiliate_type TEXT;
  user_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO affiliate_type
    FROM pg_attribute WHERE attrelid = to_regclass('affiliates') AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO user_type
    FROM pg_attribute WHERE attrelid = to_regclass('users') AND attname = 'id';

  EXECUTE format($f$
    ALTER TABLE affiliates
      ADD COLUMN IF NOT EXISTS email TEXT,
      ADD COLUMN IF NOT EXISTS referral_code VARCHAR(64),
      ADD COLUMN IF NOT EXISTS parent_affiliate_id %s,
      ADD COLUMN IF NOT EXISTS affiliate_level INTEGER,
      ADD COLUMN IF NOT EXISTS placement_method VARCHAR(32),
      ADD COLUMN IF NOT EXISTS is_ghost_slot BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS ghost_upgraded_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS leg_position INTEGER,
      ADD COLUMN IF NOT EXISTS current_phase INTEGER DEFAULT 1,
      ADD COLUMN IF NOT EXISTS personal_recruit_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS beta_invites_remaining INTEGER,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
  $f$, affiliate_type);

  EXECUTE format($f$
    CREATE TABLE IF NOT EXISTS orphan_pool (
      id SERIAL PRIMARY KEY,
      user_id %s UNIQUE REFERENCES users(id),
      status VARCHAR(32),
      upgraded_at TIMESTAMPTZ,
      placement_affiliate_id %s,
      placement_slot INTEGER,
      placed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  $f$, user_type, affiliate_type);
END $$;

CREATE INDEX IF NOT EXISTS affiliates_parent_affiliate_id_idx
  ON affiliates (parent_affiliate_id);
`;

module.exports = {
  name: 'affiliate_registration_placement',
  sql: SQL,
  up: async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(SQL);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
};
