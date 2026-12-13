# PR #59 Merge & Production Cutover Checklist

FACTS notes: JS migrations via `DATABASE_URL=… node migrate.js`; Suspense N/A (vanilla switcher). **Do not merge without explicit permission.**

## Stage 1: Staging Branch Verification (Before Merge)

- [ ] Create a clean staging Neon branch and run migrations 012 through 016 in order (`node migrate.js`).
- [ ] Execute all three integration test suites (`stripeEliteWebhook.test.js`, `workspaceAccessControl.test.js`, `workspacesAndOwnerDraw.test.js`) plus `splitPersonalBuckets.test.js`.
- [ ] Run `scripts/verify_owner_draw_parity.sql` and `scripts/verify_owner_draw_personal_allocations.sql` against staging and confirm `parity_status = 'OK'` and `allocation_status = 'OK'`.

## Stage 2: Merge PR #59 & Prepare Production Snapshot

- [ ] Merge PR #59 after confirming middleware ordering (raw Stripe webhook route before `express.json()`) and 44px minimum mobile touch targets.
- [ ] Create a point-in-time production Neon backup branch right before applying migrations.
- [ ] Run `./scripts/verify_migration_counts.sh "prod_pre_migration"` and record baseline counts.

## Stage 3: Production Migration & Live Smoke Checks

**Executable block (operators only):** `docs/PR59_PRODUCTION_CUTOVER_BLOCK.md` — backup → baseline → `node migrate.js` → counts + `run_all_sql_audits.sh` → 60s smoke.  
**Do not run that block from the agent; do not point it at production without explicit permission.**

- [ ] Apply migrations 012 through 016 on the production Neon database (`node migrate.js` with production `DATABASE_URL`).
- [ ] Run `./scripts/verify_migration_counts.sh "prod_post_migration"` and `./scripts/run_all_sql_audits.sh` to verify zero unlinked rows (`null_workspace_entries = 0`), intact totals, and valid 5-bucket vs. 6-bucket configs.
- [ ] Sign in to app.factsmoney.com and smoke-test `GET /api/workspaces`, workspace switching, Owner's Draw flow, and Stripe Billing Portal access.

Related: `docs/RUNBOOK_COMMANDS.md`, `docs/POST_PUSH_VERIFICATION.md`, `docs/PR59_RELEASE_SIGNOFF.md`, `docs/PR59_PRODUCTION_CUTOVER_BLOCK.md`.

