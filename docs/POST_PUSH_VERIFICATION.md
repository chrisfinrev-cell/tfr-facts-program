# FACTS Money — Post-Push Verification Report

Template for operators after PR #59 migrations land. Fill blanks; do not commit secrets.

* **Date / Time (UTC & PT):** YYYY-MM-DD HH:MM UTC / HH:MM PT (America/Los_Angeles)
* **Environment:** `staging` | `production` (`app.factsmoney.com` / Neon branch)
* **Migrations Applied:** `012` → `013` → `014` → `015` → `016`
* **Verified By:** ________
* **Count script:** `DATABASE_URL=… ./scripts/verify_migration_counts.sh pre|post`  
  (FACTS: `ledger_transactions` / `amount` — not draft `ledger_entries` / `amount_cents`)

## 1. Database Row Counts & Ledger Integrity

* **Pre-Migration `total_users`:** `____` | **Post-Migration `total_users`:** `____`
* **Pre-Migration `total_ledger_entries`:** `____` | **Post-Migration `total_ledger_entries`:** `____`
* **Pre-Migration `total_ledger_amount`:** `____` | **Post-Migration `total_ledger_amount`:** `____`
* **Post-Migration `total_workspaces`:** `____` (`PERSONAL`: `____`, `BUSINESS`: `____`)
* **Post-Migration `null_workspace_entries`:** `0` (Confirmed: `[ ] Yes  [ ] No`)
* **`personal_workspaces >= total_users`:** `[ ] Yes  [ ] No`

## 2. Linked Business / Personal Workspace & Owner's Draw

* [ ] `GET /api/workspaces` returns `200 OK` with both Business (5-Bucket) and Personal (6-Bucket) workspaces.
* [ ] Linked Personal workspace defaults to `INDIVIDUAL` (`elite_unlocked = false`) unless upgraded to Elite.
* [ ] Business workspace rejects `LEG` bucket allocations (`400`); Personal workspace allows `LEG` (`201`).
* [ ] Owner's Draw posts debit on Business and 6-bucket split on Personal without commingling ledgers.

## 3. Paid Elite Checkout, Billing Portal & Webhook Idempotency

* [ ] `POST /api/billing/workspaces/:personalWorkspaceId/elite-checkout` redirects to Stripe Checkout.
* [ ] `checkout.session.completed` unlocks `ELITE` on the targeted Personal workspace.
* [ ] Duplicate webhook `event.id` replay returns `200` with `duplicate: true` and does not double-apply.
* [ ] `POST /api/billing/portal-session` opens the Stripe Billing Portal and returns cleanly to the app.

## 4. Access Control & Audit Logging

* [ ] Cross-workspace `GET` and `POST` attempts return `403` and record `DENIED_403` rows in `workspace_access_audit_logs`.
* [ ] Ops query: `scripts/ops/denied-403-audit-query.sql`
* [ ] Mobile and desktop UI verified with 44px+ touch targets (vanilla switcher; no Next `<Suspense>`).

## 5. Staging sequential tests (never production `DATABASE_URL`)

```bash
NODE_ENV=test \
DATABASE_URL="$STAGING_DATABASE_URL" \
JWT_SECRET="$STAGING_JWT_SECRET" \
STRIPE_WEBHOOK_SECRET="whsec_test_secret" \
node --test --test-concurrency=1 \
  tests/stripeEliteWebhook.test.js \
  tests/workspaceAccessControl.test.js \
  tests/workspacesAndOwnerDraw.test.js
```

* [ ] All three suites green against staging Neon.

**Do not merge / cut over without explicit permission and completed sections above.**
