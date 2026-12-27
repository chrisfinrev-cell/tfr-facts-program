-- FACTS / Financial Revolution — committed schema
-- Reconstructed from migrate.js, module migrations, and server.js SQL.
-- Live Neon was not reachable from this environment (no DATABASE_URL).
-- Refresh with: DATABASE_URL=... npm run schema:export

BEGIN;

CREATE TABLE IF NOT EXISTS _migrations (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  password_hash VARCHAR(255),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  stripe_subscription_id VARCHAR(255),
  subscription_status VARCHAR(50),
  subscription_plan VARCHAR(255),
  subscription_expires_at TIMESTAMPTZ,
  subscription_updated_at TIMESTAMPTZ,
  pricing_tier VARCHAR(64),
  subscription_tier VARCHAR(64),
  plan VARCHAR(64),
  phone VARCHAR(32),
  phone_verified_at TIMESTAMPTZ,
  referred_by_affiliate_id INTEGER,
  phase_zero_completed_at TIMESTAMPTZ,
  pz_deadline_lockout_until TIMESTAMPTZ,
  heartbeat_in_truth BOOLEAN DEFAULT TRUE,
  heartbeat_consecutive_passes INTEGER NOT NULL DEFAULT 0,
  role VARCHAR(32) NOT NULL DEFAULT 'member',
  is_facts_certified BOOLEAN DEFAULT FALSE
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_idx ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS users_stripe_subscription_id_idx ON users (stripe_subscription_id);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS password_reset_tokens_token_uidx ON password_reset_tokens (token);
CREATE INDEX IF NOT EXISTS password_reset_tokens_user_id_idx ON password_reset_tokens (user_id);

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name VARCHAR(255),
  timezone VARCHAR(64) DEFAULT 'America/Los_Angeles',
  household_role VARCHAR(32),
  phone VARCHAR(32),
  avatar_url TEXT,
  day_zero_snapshot JSONB,
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS nda_acceptances (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nda_version VARCHAR(64) NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip_address VARCHAR(64),
  UNIQUE (user_id, nda_version)
);
CREATE INDEX IF NOT EXISTS nda_acceptances_user_idx ON nda_acceptances (user_id);

CREATE TABLE IF NOT EXISTS invite_codes (
  id SERIAL PRIMARY KEY,
  code VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  created_by VARCHAR(255) NOT NULL,
  used_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  used_at TIMESTAMPTZ,
  CONSTRAINT invite_codes_status_chk CHECK (status IN ('ACTIVE', 'USED', 'REVOKED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS invite_codes_code_uidx ON invite_codes (UPPER(code));
CREATE INDEX IF NOT EXISTS invite_codes_status_idx ON invite_codes (status);

CREATE TABLE IF NOT EXISTS categories (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_allocations (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  percentage NUMERIC(6,2) NOT NULL DEFAULT 0,
  is_temporary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, category_id, is_temporary)
);
CREATE INDEX IF NOT EXISTS user_allocations_user_idx ON user_allocations (user_id);

CREATE TABLE IF NOT EXISTS permanent_allocations (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  percentage NUMERIC(6,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, category_id)
);

-- Dynamic per-user buckets (orphan split / live remaining)
CREATE TABLE IF NOT EXISTS user_bucket_state (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket_slug TEXT NOT NULL,
  target_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
  deposited_cents INTEGER NOT NULL DEFAULT 0,
  spent_cents INTEGER NOT NULL DEFAULT 0,
  remaining_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, bucket_slug)
);
CREATE INDEX IF NOT EXISTS user_bucket_state_user_idx ON user_bucket_state (user_id);

CREATE TABLE IF NOT EXISTS user_reserve_protocol (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  celebration_6m_claimed BOOLEAN NOT NULL DEFAULT FALSE,
  celebration_12m_claimed BOOLEAN NOT NULL DEFAULT FALSE,
  reserve_months NUMERIC(8,2),
  discretionary_bucket TEXT NOT NULL DEFAULT 'lifestyle',
  lifestyle_cap NUMERIC(5,2),
  discretionary_cap NUMERIC(5,2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL,
  type VARCHAR(32) NOT NULL DEFAULT 'income',
  description TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS transactions_user_idx ON transactions (user_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS transaction_allocations (
  id SERIAL PRIMARY KEY,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  bucket_slug TEXT,
  percentage NUMERIC(6,2),
  amount_cents INTEGER
);
CREATE INDEX IF NOT EXISTS transaction_allocations_txn_idx ON transaction_allocations (transaction_id);

-- Append-only money movements across dynamic buckets
CREATE TABLE IF NOT EXISTS ledgers (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket_slug TEXT NOT NULL,
  entry_type VARCHAR(32) NOT NULL,
  amount_cents INTEGER NOT NULL,
  balance_after_cents INTEGER,
  transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ledgers_user_bucket_idx ON ledgers (user_id, bucket_slug, created_at DESC);

CREATE TABLE IF NOT EXISTS user_activity_events (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS credit_analyses (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ip_address VARCHAR(64),
  status VARCHAR(32) NOT NULL DEFAULT 'processing',
  analysis JSONB,
  raw_text TEXT,
  access_token TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS credit_analyses_access_token_uidx
  ON credit_analyses (access_token) WHERE access_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS credit_analyses_user_idx ON credit_analyses (user_id);

CREATE TABLE IF NOT EXISTS ip_scan_log (
  id SERIAL PRIMARY KEY,
  ip_address VARCHAR(64) NOT NULL,
  analysis_id INTEGER REFERENCES credit_analyses(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS junior_profiles (
  id SERIAL PRIMARY KEY,
  parent_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  avatar_emoji VARCHAR(16),
  access_code VARCHAR(32) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS junior_profiles_parent_idx ON junior_profiles (parent_user_id);

CREATE TABLE IF NOT EXISTS households (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  co_admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_incubator BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_at TIMESTAMPTZ,
  cancellation_grace_ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS household_members (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(32) NOT NULL DEFAULT 'member',
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  is_sub_account BOOLEAN NOT NULL DEFAULT FALSE,
  broke_away_at TIMESTAMPTZ,
  commission_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  affiliate_id INTEGER,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (household_id, user_id)
);
CREATE TABLE IF NOT EXISTS household_invites (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  invite_code VARCHAR(64),
  code VARCHAR(64),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  email TEXT,
  role VARCHAR(32) DEFAULT 'adult',
  token VARCHAR(128),
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  expires_at TIMESTAMPTZ,
  max_uses INTEGER DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  uses_count INTEGER NOT NULL DEFAULT 0,
  accepted_at TIMESTAMPTZ,
  declined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS household_offboarding_records (
  id SERIAL PRIMARY KEY,
  household_id INTEGER REFERENCES households(id) ON DELETE SET NULL,
  household_name TEXT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  removal_type VARCHAR(32) NOT NULL,
  removed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  grace_expires_at TIMESTAMPTZ,
  offboarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reintegrated_at TIMESTAMPTZ,
  data_exported_at TIMESTAMPTZ,
  welcome_shown_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS household_links (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  linked_household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (household_id, linked_household_id)
);
CREATE TABLE IF NOT EXISTS household_permissions (
  id SERIAL PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  granter_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grantee_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_slug TEXT,
  can_view BOOLEAN NOT NULL DEFAULT TRUE,
  can_edit BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (household_id, granter_user_id, grantee_user_id, category_slug)
);

CREATE TABLE IF NOT EXISTS business_pro_heartbeats (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  audit_month DATE NOT NULL,
  bank_balance_cents INTEGER NOT NULL,
  ledger_balance_cents INTEGER NOT NULL,
  variance_cents INTEGER NOT NULL,
  in_truth BOOLEAN NOT NULL,
  signer_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, audit_month)
);

CREATE TABLE IF NOT EXISTS affiliates (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_master_node BOOLEAN NOT NULL DEFAULT FALSE,
  orphans_assigned_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orphan_assignment_events (
  id SERIAL PRIMARY KEY,
  affiliate_id INTEGER NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
  new_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_to_id INTEGER NOT NULL,
  tier_level SMALLINT NOT NULL,
  destination VARCHAR(16) NOT NULL,
  split_label VARCHAR(16),
  next_index INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS orphan_assignment_events_affiliate_idx
  ON orphan_assignment_events (affiliate_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS orphan_assignment_events_new_user_uniq
  ON orphan_assignment_events (new_user_id);

CREATE SCHEMA IF NOT EXISTS core;
CREATE TABLE IF NOT EXISTS core.module_flags (
  id SERIAL PRIMARY KEY,
  module_id TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'disabled',
  UNIQUE (module_id, user_id)
);

CREATE SCHEMA IF NOT EXISTS session;
CREATE TABLE IF NOT EXISTS session.express_sessions (
  sid VARCHAR NOT NULL PRIMARY KEY,
  sess JSON NOT NULL,
  expire TIMESTAMP(6) NOT NULL
);

CREATE SCHEMA IF NOT EXISTS mod_plaid;
CREATE TABLE IF NOT EXISTS mod_plaid.user_items (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  access_token_encrypted TEXT NOT NULL,
  institution_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mod_plaid.account_balances (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT,
  account_id TEXT,
  current_cents INTEGER,
  available_cents INTEGER,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mod_plaid.synced_transactions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plaid_transaction_id TEXT UNIQUE,
  amount_cents INTEGER,
  name TEXT,
  date DATE,
  pending BOOLEAN DEFAULT FALSE
);

CREATE SCHEMA IF NOT EXISTS mod_income;
CREATE TABLE IF NOT EXISTS mod_income.paycheck_entries (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_name VARCHAR(255),
  entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
  calculation_mode VARCHAR(8) NOT NULL DEFAULT 'GROSS',
  gross_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  net_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  employer_match NUMERIC(12,2) NOT NULL DEFAULT 0,
  employer_match_target VARCHAR(16) DEFAULT 'GROWTH',
  total_economic_compensation NUMERIC(12,2) NOT NULL DEFAULT 0,
  deductions JSONB NOT NULL DEFAULT '[]'::jsonb,
  liquid_take_home NUMERIC(12,2) NOT NULL DEFAULT 0,
  net_liquid_take_home NUMERIC(12,2) NOT NULL DEFAULT 0,
  bucket_allocations JSONB,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mod_income.income_deductions (
  id SERIAL PRIMARY KEY,
  paycheck_id INTEGER NOT NULL REFERENCES mod_income.paycheck_entries(id) ON DELETE CASCADE,
  entry_id INTEGER,
  label TEXT,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  target_bucket TEXT
);

CREATE SCHEMA IF NOT EXISTS mod_coaching;
CREATE TABLE IF NOT EXISTS mod_coaching.client_readiness_scores (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  score INTEGER NOT NULL,
  rubric JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE SCHEMA IF NOT EXISTS mod_shopping;
CREATE TABLE IF NOT EXISTS mod_shopping.stores (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  category TEXT,
  chain TEXT,
  price_count INTEGER DEFAULT 0,
  avg_price_cents INTEGER
);
CREATE TABLE IF NOT EXISTS mod_shopping.products (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  upc TEXT,
  category TEXT,
  community_avg_price NUMERIC(12,2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mod_shopping.shopping_lists (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id INTEGER REFERENCES mod_shopping.stores(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE SCHEMA IF NOT EXISTS mod_brokerage;
CREATE TABLE IF NOT EXISTS mod_brokerage.assets (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol TEXT,
  name TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO categories (slug, name, sort_order) VALUES
  ('necessities', 'Necessities', 1),
  ('reserve', 'Reserve', 2),
  ('velocity', 'Velocity', 3),
  ('growth', 'Growth', 4),
  ('lifestyle', 'Lifestyle', 5),
  ('legacy', 'Legacy', 6)
ON CONFLICT (slug) DO NOTHING;

-- Official launch codes: separate toggle, redemption history, and admin audit.
-- Existing FIN-REV-* codes remain in their original invite tables.
CREATE SCHEMA IF NOT EXISTS mod_official_launch;
CREATE TABLE IF NOT EXISTS mod_official_launch.settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ,
  updated_by VARCHAR(255)
);
INSERT INTO mod_official_launch.settings (id, enabled)
VALUES (1, FALSE) ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS mod_official_launch.redemptions (
  id SERIAL PRIMARY KEY,
  source_table VARCHAR(32) NOT NULL,
  source_id TEXT NOT NULL,
  code VARCHAR(64) NOT NULL,
  user_id INTEGER NOT NULL,
  user_email VARCHAR(255) NOT NULL,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_table, source_id, user_id)
);
CREATE TABLE IF NOT EXISTS mod_official_launch.admin_events (
  id SERIAL PRIMARY KEY,
  action VARCHAR(32) NOT NULL,
  admin_user_id INTEGER,
  admin_email VARCHAR(255),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Scheduled job history, leases, processed items, and email outbox.
CREATE SCHEMA IF NOT EXISTS mod_cron;

CREATE TABLE IF NOT EXISTS mod_cron.leases (
  lease_name TEXT PRIMARY KEY,
  owner_token UUID,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mod_cron.runs (
  id BIGSERIAL PRIMARY KEY,
  job TEXT NOT NULL,
  period TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'partial', 'abandoned')),
  owner_token UUID NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS cron_runs_job_period_idx ON mod_cron.runs (job, period);

CREATE TABLE IF NOT EXISTS mod_cron.items (
  item_key TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  period TEXT NOT NULL,
  user_id BIGINT,
  status TEXT NOT NULL,
  run_id BIGINT REFERENCES mod_cron.runs(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mod_cron.email_outbox (
  item_key TEXT PRIMARY KEY REFERENCES mod_cron.items(item_key),
  job TEXT NOT NULL,
  user_id BIGINT NOT NULL,
  reminder_type TEXT NOT NULL,
  month_year VARCHAR(7) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain', 'review', 'cancelled')),
  payload JSONB,
  attempts INTEGER NOT NULL DEFAULT 0,
  uncertain_since TIMESTAMPTZ,
  provider_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS cron_email_outbox_month_idx ON mod_cron.email_outbox (job, month_year);

-- Affiliate commission approval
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

-- Affiliate placement for registration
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

-- Governance, certification, graduation, and family access
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_facts_certified BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sovereign_oath_signed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sovereign_oath_signed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sovereign_oath_legal_name TEXT,
  ADD COLUMN IF NOT EXISTS sovereign_oath_version TEXT,
  ADD COLUMN IF NOT EXISTS retail_choice_logged BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS retail_choice_logged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS graduation_modal_shown BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS graduation_modal_shown_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS discovery_scan_completed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS bank_linked BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS credit_report_uploaded BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS certification_status VARCHAR(32),
  ADD COLUMN IF NOT EXISTS certification_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS flagged_institutions JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS date_of_birth DATE,
  ADD COLUMN IF NOT EXISTS affiliate_curriculum_completed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS affiliate_usage_milestones_completed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS affiliate_unlock_notified_at TIMESTAMPTZ;

ALTER TABLE affiliates
  ADD COLUMN IF NOT EXISTS is_facts_certified BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_minor BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS age_verified_at TIMESTAMPTZ;

DO $$
DECLARE
  household_type TEXT;
  affiliate_type TEXT;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO household_type
    FROM pg_attribute WHERE attrelid = to_regclass('households') AND attname = 'id' AND NOT attisdropped;
  SELECT format_type(atttypid, atttypmod) INTO affiliate_type
    FROM pg_attribute WHERE attrelid = to_regclass('affiliates') AND attname = 'id' AND NOT attisdropped;

  EXECUTE format('ALTER TABLE affiliates ADD COLUMN IF NOT EXISTS family_household_id %s',
                 COALESCE(household_type, 'INTEGER'));

  IF to_regclass('household_members') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE household_members ADD COLUMN IF NOT EXISTS affiliate_id %s',
                   COALESCE(affiliate_type, 'INTEGER'));
  END IF;
END $$;

DO $$
DECLARE
  item RECORD;
BEGIN
  IF to_regclass('user_governance_profiles') IS NULL THEN
    RETURN;
  END IF;
  FOR item IN
    SELECT * FROM (VALUES
      ('chk_waiver_permanent_revocation',
       'waiver_revoked_permanently',
       'NOT (waiver_revoked_permanently = TRUE AND has_subscription_waiver = TRUE)'),
      ('user_governance_profiles_cohort_code_check',
       'cohort_code',
       'cohort_code IS NULL OR cohort_code IN (''FORGERS'', ''PRIME_100'')'),
      ('user_governance_profiles_auto_mode_utility_fee_cents_check',
       'auto_mode_utility_fee_cents',
       'auto_mode_utility_fee_cents >= 0')
    ) AS checks(name, column_name, expression)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
       WHERE c.conrelid = 'user_governance_profiles'::regclass
         AND c.contype = 'c'
         AND (
           c.conname = item.name
           OR (
             item.column_name = 'waiver_revoked_permanently'
             AND pg_get_constraintdef(c.oid) LIKE '%waiver_revoked_permanently%'
             AND pg_get_constraintdef(c.oid) LIKE '%has_subscription_waiver%'
           )
           OR (
             item.column_name = 'cohort_code'
             AND pg_get_constraintdef(c.oid) LIKE '%cohort_code%'
             AND pg_get_constraintdef(c.oid) LIKE '%FORGERS%'
             AND pg_get_constraintdef(c.oid) LIKE '%PRIME_100%'
           )
           OR (
             item.column_name = 'auto_mode_utility_fee_cents'
             AND pg_get_constraintdef(c.oid) LIKE '%auto_mode_utility_fee_cents >= 0%'
           )
         )
    ) THEN
      EXECUTE format('ALTER TABLE user_governance_profiles ADD CONSTRAINT %I CHECK (%s)',
                     item.name, item.expression);
    END IF;
  END LOOP;
END $$;

COMMIT;
