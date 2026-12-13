# PR #59 Production Cutover Block

**Operator-only.** Do **not** run these commands from the cloud agent.  
**Do not merge / cut over without explicit permission.**

FACTS adaptations vs draft: apply JS migrations with `node migrate.js` (not bare `012_*.sql` via `psql`). Count script uses `ledger_transactions` / `amount`.

## Step 1: Set production env

```bash
export DATABASE_URL="your_production_neon_connection_string"
export NEON_PROJECT_ID="your_neon_project_id"
```

## Step 2: Backup → Baseline → Migrate → Verify

```bash
set -euo pipefail

neonctl branches create \
  --project-id "$NEON_PROJECT_ID" \
  --name "pre-pr59-cutover-$(date +%Y%m%d-%H%M)"

./scripts/verify_migration_counts.sh "prod_pre_migration"

# Apply pending migrations/20261213*.js (012–016) in timestamp order
DATABASE_URL="$DATABASE_URL" node migrate.js

./scripts/verify_migration_counts.sh "prod_post_migration"

./scripts/run_all_sql_audits.sh
# (includes verify_stripe_events.sql)
```

## Step 3: 60-second live smoke

1. Pre vs post: `total_users`, `total_ledger_entries`, `total_ledger_amount` match; `null_workspace_entries = 0`.
2. Sign in to app.factsmoney.com — Business 5-bucket + Personal 6-bucket switcher.
3. Stripe live webhook active, no 4xx/5xx.

Related: `docs/PR59_MERGE_AND_CUTOVER.md`, `docs/PR59_RELEASE_SIGNOFF.md`, `docs/RUNBOOK_COMMANDS.md`.
