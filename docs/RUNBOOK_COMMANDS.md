# Staging quick-start (before production)

FACTS adaptations vs draft: JS migrations under `migrations/20261213*.js` (not bare `012_*.sql`), and `DATABASE_URL` for the count script.

```bash
# 0. Point only at staging — never production from agent cutovers
export DATABASE_URL="$STAGING_DATABASE_URL"

# 1. Capture pre-migration baseline counts on staging
./scripts/verify_migration_counts.sh "staging_pre_migration"

# 2. Apply migrations 012 through 016 sequentially (FACTS timestamped JS)
#    Use your usual migrator (e.g. node migration runner). Equivalent files:
#      migrations/20261213080000_linked_business_personal_workspaces.js   # 012
#      migrations/20261213085000_backfill_workspaces_and_ledger.js        # 014
#      migrations/20261213090000_stripe_webhook_idempotency.js            # 013
#      migrations/20261213091000_enforce_workspace_id_not_null.js         # 015
#      migrations/20261213092000_workspace_access_audit_logs.js           # 016
#    Apply in timestamp order (85000 before 90000 is fine: backfill before NOT NULL).

# Prefer the project migrator (applies pending migrations/*.js in order):
DATABASE_URL="$STAGING_DATABASE_URL" node migrate.js

# Or apply one file at a time with your loader — do not feed .js to psql.

# 3. Verify post-migration row counts, zero NULL workspace_ids, and bucket config health
./scripts/verify_migration_counts.sh "staging_post_migration"
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_bucket_configs.sql
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_workspace_tiers_and_links.sql
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_owner_draw_parity.sql
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_owner_draw_personal_allocations.sql

# 4. Run all three integration test suites sequentially against staging
NODE_ENV=test \
DATABASE_URL="$STAGING_DATABASE_URL" \
JWT_SECRET="$STAGING_JWT_SECRET" \
STRIPE_WEBHOOK_SECRET="whsec_test_secret" \
node --test --test-concurrency=1 \
  tests/stripeEliteWebhook.test.js \
  tests/workspaceAccessControl.test.js \
  tests/workspacesAndOwnerDraw.test.js
```

Related: `docs/POST_PUSH_VERIFICATION.md`, `migrations/rollback_016_to_012.sql` (staging-only rollback).
