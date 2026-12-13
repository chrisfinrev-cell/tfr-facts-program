-- STAGING ONLY — rollback workspace migrations 016 → 012 (FACTS-adapted).
-- Do NOT run on production without an explicit operator decision and backup.
-- Draft used ledger_entries; FACTS uses ledger_transactions.

BEGIN;

-- Rollback 016: Remove cross-workspace access audit logs
DROP TABLE IF EXISTS workspace_access_audit_logs;

-- Rollback 015: Drop composite index and relax NOT NULL on ledger_transactions.workspace_id
DROP INDEX IF EXISTS idx_ledger_transactions_workspace_date;
DROP INDEX IF EXISTS idx_ledger_entries_workspace_date; -- draft name, if ever applied
ALTER TABLE ledger_transactions
  ALTER COLUMN workspace_id DROP NOT NULL;

-- Rollback 014 artifacts are data (backfilled workspace_id / personal rows).
-- This script does not delete backfilled PERSONAL workspaces or null out ledger rows.
-- Re-run 014 after a full 012 re-apply if you need a clean backfill.

-- Rollback 013: Remove Stripe webhook idempotency table
DROP TABLE IF EXISTS processed_stripe_events;

-- Rollback 012: Remove workspace_id from ledger_transactions / user_accounts and drop bridge tables
DROP INDEX IF EXISTS idx_ledger_transactions_workspace;
DROP INDEX IF EXISTS idx_ledger_entries_workspace;
DROP INDEX IF EXISTS idx_user_accounts_workspace;

ALTER TABLE ledger_transactions
  DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE user_accounts
  DROP COLUMN IF EXISTS workspace_id;

DROP TABLE IF EXISTS owner_draw_transfers;
DROP TABLE IF EXISTS workspace_bucket_configs;
DROP TABLE IF EXISTS workspaces;

DROP TYPE IF EXISTS subscription_tier;
DROP TYPE IF EXISTS workspace_status;
DROP TYPE IF EXISTS workspace_kind;

COMMIT;
