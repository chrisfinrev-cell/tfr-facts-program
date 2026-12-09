-- Cohort + Elite/Business authorization attributes on users.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS cohort TEXT NOT NULL DEFAULT 'STANDARD',
  ADD COLUMN IF NOT EXISTS cohort_authorized_tier TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS cohort_tier_approved_by TEXT,
  ADD COLUMN IF NOT EXISTS cohort_tier_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS subscription_waived BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ledger_strikes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS auto_mode_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS auto_mode_fee_cents INTEGER NOT NULL DEFAULT 1000;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_cohort_chk'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_cohort_chk
      CHECK (cohort IN ('FOUNDER', 'PRIME100', 'STANDARD'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_cohort_authorized_tier_chk'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_cohort_authorized_tier_chk
      CHECK (cohort_authorized_tier IN ('NONE', 'ELITE', 'BUSINESS'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_ledger_strikes_chk'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_ledger_strikes_chk
      CHECK (ledger_strikes >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_auto_mode_fee_cents_chk'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_auto_mode_fee_cents_chk
      CHECK (auto_mode_fee_cents >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS users_cohort_idx ON users (cohort);
CREATE INDEX IF NOT EXISTS users_cohort_authorized_tier_idx ON users (cohort_authorized_tier);
CREATE INDEX IF NOT EXISTS users_beta_upgrade_pending_idx
  ON users (is_beta_tester, cohort_authorized_tier)
  WHERE COALESCE(is_beta_tester, FALSE) = TRUE AND cohort_authorized_tier = 'NONE';
