'use strict';

const SQL = `
ALTER TABLE affiliates
  ADD COLUMN IF NOT EXISTS status VARCHAR(32) DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS good_standing_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS good_standing_achieved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pending_balance_cents INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS approved_balance_cents INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS first_release_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_release_amount_cents INTEGER,
  ADD COLUMN IF NOT EXISTS commissions_on_compliance_hold BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS cohort TEXT NOT NULL DEFAULT 'STANDARD',
  ADD COLUMN IF NOT EXISTS subscription_waived BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE
  affiliate_type TEXT;
  user_type TEXT;
  referral_type TEXT;
  subscription_type TEXT;
  household_type TEXT;
  commission_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO affiliate_type
    FROM pg_attribute WHERE attrelid = to_regclass('affiliates') AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO user_type
    FROM pg_attribute WHERE attrelid = to_regclass('users') AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO referral_type
    FROM pg_attribute WHERE attrelid = to_regclass('referrals') AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO subscription_type
    FROM pg_attribute WHERE attrelid = to_regclass('subscriptions') AND attname = 'id';
  SELECT format_type(atttypid, atttypmod) INTO household_type
    FROM pg_attribute WHERE attrelid = to_regclass('households') AND attname = 'id';

  referral_type := COALESCE(referral_type, 'INTEGER');
  subscription_type := COALESCE(subscription_type, 'TEXT');
  household_type := COALESCE(household_type, 'INTEGER');

  EXECUTE format($f$
    CREATE TABLE IF NOT EXISTS commissions (
      id SERIAL PRIMARY KEY,
      affiliate_id %s NOT NULL,
      referral_id %s,
      subscription_id %s,
      type VARCHAR(64),
      amount_cents INTEGER NOT NULL DEFAULT 0,
      percentage NUMERIC(10, 4),
      level INTEGER,
      source_user_id %s,
      status VARCHAR(32) NOT NULL DEFAULT 'pending',
      earned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      approved_at TIMESTAMPTZ,
      integrity_check_passed BOOLEAN,
      integrity_check_at TIMESTAMPTZ,
      escrow_amount_cents INTEGER DEFAULT 0,
      escrow_started_at TIMESTAMPTZ,
      family_split_type VARCHAR(32),
      family_household_id %s,
      frozen_until_pro BOOLEAN DEFAULT FALSE,
      unfrozen_at TIMESTAMPTZ,
      forfeited_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  $f$, affiliate_type, referral_type, subscription_type, user_type, household_type);

  EXECUTE format($f$
    ALTER TABLE commissions
      ADD COLUMN IF NOT EXISTS referral_id %s,
      ADD COLUMN IF NOT EXISTS subscription_id %s,
      ADD COLUMN IF NOT EXISTS type VARCHAR(64),
      ADD COLUMN IF NOT EXISTS percentage NUMERIC(10, 4),
      ADD COLUMN IF NOT EXISTS level INTEGER,
      ADD COLUMN IF NOT EXISTS source_user_id %s,
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS integrity_check_passed BOOLEAN,
      ADD COLUMN IF NOT EXISTS integrity_check_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS escrow_amount_cents INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS escrow_started_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS family_split_type VARCHAR(32),
      ADD COLUMN IF NOT EXISTS family_household_id %s,
      ADD COLUMN IF NOT EXISTS frozen_until_pro BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS unfrozen_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS forfeited_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
  $f$, referral_type, subscription_type, user_type, household_type);

  SELECT format_type(atttypid, atttypmod) INTO commission_type
    FROM pg_attribute WHERE attrelid = to_regclass('commissions') AND attname = 'id';

  EXECUTE format($f$
    CREATE TABLE IF NOT EXISTS vesting_entries (
      id SERIAL PRIMARY KEY,
      commission_id %s NOT NULL,
      affiliate_id %s,
      amount_cents INTEGER,
      status VARCHAR(32) NOT NULL DEFAULT 'pending',
      approved_at TIMESTAMPTZ,
      forfeited_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  $f$, commission_type, affiliate_type);
END $$;

ALTER TABLE vesting_entries
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS commissions_affiliate_status_earned_idx
  ON commissions (affiliate_id, status, earned_at);
CREATE INDEX IF NOT EXISTS vesting_entries_commission_id_idx
  ON vesting_entries (commission_id);
`;

module.exports = {
  name: 'affiliate_commission_approval',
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
