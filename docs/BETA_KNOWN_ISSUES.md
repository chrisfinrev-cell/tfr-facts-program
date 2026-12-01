# Beta Known Issues & Quick Start

Official bundle: **tfr-facts-program** (The Financial Revolution + FACTS).

## Quick Start (testers)

1. Receive a beta invite code from an admin.
2. Register via `/signup` flow or web beta `/register` with that code.
3. Accept the Beta NDA (typed legal name required).
4. Complete Phase Zero / allocation setup as prompted.
5. Report issues via the in-app feedback endpoint once mounted (`POST /api/beta/feedback`) or email the founder.

## Operator Quick Start

1. Copy `env.staging.example` → `.env.staging` with a **separate** Neon DB.
2. Run migrations: `npm run migrate` and apply `db/beta_nda_migration.sql`, `db/admin_role_migration.sql`, `db/nda_pdf_audit_migration.sql`.
3. Confirm Stripe **test** keys and `PLAID_ENV=sandbox`.
4. Set `REQUIRE_BETA_NDA=true`. Optional: `BETA_DISABLED_MODULES=mod_lending_desk,mod_affiliate,mod_rewards` — **never** include `mod_sweep` (bucket-dashboard).
5. Smoke: `node scripts/smoke-test.js https://YOUR-STAGING-HOST --invite-code YOUR_CODE` (covers allocations save + income/expense + bucket-dashboard feedback).

## Launch checklist — basic FACTS money

Before inviting beta users for input → allocations → feedback:

1. **Neon healthy** — staging compute awake, quota OK, isolated from prod (`little-wildflower-58723797` hit free-plan quota Nov 2026; upgrade or wait for monthly reset / use a fresh staging project).
2. Migrations applied: `user_bucket_state`, `allocation_config`, `transaction_allocations`, categories seed.
3. Confirm `mod_sweep` is mounted (`GET /api/system/modules` or health). Money-critical modules cannot be disabled via `BETA_DISABLED_MODULES`.
4. Manual path: register → NDA → set allocations → POST income → POST expense → dashboard deposited/spent → history lists both.
5. `smoke-test.js` green on staging (section 2 includes permanent allocations + bucket-dashboard).
6. Beta expectation: **manual entry** is the default; Plaid stays sandbox / tier-gated.
7. Same-origin session cookies work for `/api/mod_sweep/bucket-dashboard` (JWT also accepted after launch hardening).

## Known Issues (pre-release)

| Area | Issue | Severity |
|------|--------|----------|
| Neon | TFR project (`little-wildflower-58723797`) CU-hours exhausted on free plan. FACTS Money now has isolated project `plain-surf-50589064` (staging/dev/production). Upgrade org to Launch for protected branches + sustained compute. See `docs/NEON_PROJECT_SEPARATION.md` | **Launch blocker (TFR); FACTS project ready** |
| NDA PDF | Session ownership enforced (self or admin/creator); unauthenticated access blocked | Fixed |
| Staging | `env.staging.example` + `validateBetaEnvironment()` refuse `sk_live_` / Plaid production in beta | Fixed (operator must still use isolated Neon) |
| Payments | Live Stripe keys blocked when `BETA_MODE=true` or `NODE_ENV=staging` | Fixed |
| Money loop | Smoke asserts allocations + bucket-dashboard; `mod_sweep` protected from beta disable | Fixed |
| Web wizard | `BetaLaunchWizard` still uses mock passport (founder #42) unless wired to live register/accept | Medium |
| Tests | Product suite is smoke + focused Jest (flags/hub/alignment); no full Cypress E2E | Medium |
| Monitoring | `requestErrorLogger` mounted; Sentry still optional via `SENTRY_DSN` | Partial |
| Feedback | `POST /api/beta/feedback` mounted | Fixed (UI button still optional) |
| Docs | Sandbox password removed from docs; use env / password manager | Fixed |
| Secrets | Seed scripts use env or generated passwords | Fixed |
| Migrations | Recent beta SQL migrations have `.down.sql` companions | Partial (legacy JS migrations still sparse) |
| Plaid | Free tier has no bank link; Elite+ dumps to ledger — manual entry is beta default | By design |

## Do not share with testers

- Production `DATABASE_URL` / Neon owner password
- Live Stripe keys
- Sandbox training credentials from `docs/SANDBOX_ACCOUNT.md` (creator training only)
