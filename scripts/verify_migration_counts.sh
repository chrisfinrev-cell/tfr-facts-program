#!/usr/bin/env bash
# Read-only users / ledger / workspace counts for PR #59 cutover.
# FACTS-adapted: ledger_transactions (not ledger_entries); amount (not amount_cents).
# Usage:
#   DATABASE_URL="$STAGING_DATABASE_URL" ./scripts/verify_migration_counts.sh pre
#   DATABASE_URL="$STAGING_DATABASE_URL" ./scripts/verify_migration_counts.sh post
# Never point this at production unless an operator explicitly intends a prod check.

set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

STAGE_LABEL="${1:-snapshot}"

echo "=== Running read-only ledger & workspace check [$STAGE_LABEL] ==="

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "
SELECT
  '$STAGE_LABEL' AS stage,
  NOW() AS checked_at,
  (SELECT COUNT(*) FROM users) AS total_users,
  (SELECT COUNT(*) FROM ledger_transactions) AS total_ledger_entries,
  (SELECT COALESCE(SUM(amount), 0) FROM ledger_transactions) AS total_ledger_amount,
  to_regclass('public.workspaces') IS NOT NULL AS has_workspaces_table,
  CASE
    WHEN to_regclass('public.workspaces') IS NOT NULL
    THEN (SELECT COUNT(*) FROM workspaces)
    ELSE 0
  END AS total_workspaces,
  CASE
    WHEN to_regclass('public.workspaces') IS NOT NULL
    THEN (SELECT COUNT(*) FROM workspaces WHERE kind = 'PERSONAL')
    ELSE 0
  END AS personal_workspaces,
  CASE
    WHEN to_regclass('public.workspaces') IS NOT NULL
    THEN (SELECT COUNT(*) FROM workspaces WHERE kind = 'BUSINESS')
    ELSE 0
  END AS business_workspaces,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'ledger_transactions'
        AND column_name = 'workspace_id'
    )
    THEN (SELECT COUNT(*) FROM ledger_transactions WHERE workspace_id IS NULL)
    ELSE (SELECT COUNT(*) FROM ledger_transactions)
  END AS null_workspace_entries;
"
