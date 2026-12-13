#!/usr/bin/env bash
# Run all PR #59 read-only SQL audits against DATABASE_URL (staging preferred).
# Usage:
#   DATABASE_URL="$STAGING_DATABASE_URL" ./scripts/run_all_sql_audits.sh
set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

AUDIT_SCRIPTS=(
  "scripts/verify_bucket_configs.sql"
  "scripts/verify_workspace_tiers_and_links.sql"
  "scripts/verify_owner_draw_parity.sql"
  "scripts/verify_owner_draw_personal_allocations.sql"
  "scripts/verify_stripe_events.sql"
)

for sql_file in "${AUDIT_SCRIPTS[@]}"; do
  if [[ ! -f "$sql_file" ]]; then
    echo "ERROR: Missing SQL script: $sql_file" >&2
    exit 1
  fi
  echo "============================================================"
  echo "Running read-only audit: $sql_file"
  echo "============================================================"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$sql_file"
  echo ""
done

echo "All ${#AUDIT_SCRIPTS[@]} read-only SQL audits completed with zero errors."
