# Neon project separation — FACTS Money vs The Financial Revolution

## Inventory (org `T-Dagsis LlC` / `org-icy-lab-19390949`)

| Product | Neon project | Project ID | Role |
|---------|--------------|------------|------|
| **The Financial Revolution** | The Financial Revolution | `little-wildflower-58723797` | Existing maxed free project (CU-hours). Keep for TFR/affiliate/engine. |
| **FACTS Money** | FACTS Money | `plain-surf-50589064` | New isolated project for money loop + beta. |

### Quota diagnosis (TFR project)

- **Blocker type:** CU-hours / active compute time (not 1 GB storage).
- Evidence: `compute_time_seconds` ~397k, `synthetic_storage_size` 0, start endpoint → HTTP 423 quota exceeded.
- Org plan is still **free** — upgrade to **Launch** before relying on protected branches, longer PITR, or sustained cron/mod_sweep compute.

### FACTS Money branches

| Branch | Branch ID | Use |
|--------|-----------|-----|
| `production` | `br-small-lake-bbjhoy9c` | Live FACTS Money (protect after Launch upgrade) |
| `staging` | `br-quiet-cake-bbe12qvm` | Beta / staging host |
| `dev` | `br-super-glade-bbrc52ta` | Local development |

### TFR branches (existing)

| Branch | Branch ID | Use |
|--------|-----------|-----|
| `production` | `br-winter-pond-awbnqeky` | TFR live (was default; currently quota-blocked) |
| `staging` | `br-empty-voice-awu1qbmn` | Prior staging endpoint `ep-bitter-cake-*` |

Protected branches require a paid Neon plan (free plan rejected protect API).

## Env variables (seamless / zero-downtime)

```bash
APP_SURFACE=facts_money   # or financial_revolution for TFR-only workers

# What the app uses today — leave on the working DB until cutover
DATABASE_URL=postgresql://…@ep-CURRENT-LIVE…neon.tech/neondb?sslmode=require

# Stage ahead of time — does NOT switch traffic by itself
FACTS_DATABASE_URL=postgresql://…@ep-FACTS-…neon.tech/neondb?sslmode=require
FINANCIAL_REVOLUTION_DATABASE_URL=postgresql://…@ep-TFR-…neon.tech/neondb?sslmode=require

# Opt-in flip when FACTS Neon is migrated + smoke-tested
# USE_FACTS_DATABASE_URL=1
```

Boot helper: every entrypoint should `require('./config/loadEnv')()` (or `{ tfrJob: true }` for affiliate/commission jobs).  
Shared math: `lib/factsCalculators.js` (pure, no Neon writes).

## Cutover checklist (minimal interruption)

1. Keep production `DATABASE_URL` on the current working Neon (TFR project is fine until ready).
2. Add `FACTS_DATABASE_URL` (and optional `FINANCIAL_REVOLUTION_DATABASE_URL`) in hosting — no traffic change.
3. Migrate + smoke **FACTS** staging/dev only (approve target project/branch first).
4. Set `USE_FACTS_DATABASE_URL=1` (or repoint `DATABASE_URL` to the FACTS URL) on staging → verify.
5. Repeat for production in a maintenance window; affiliate jobs already prefer `FINANCIAL_REVOLUTION_DATABASE_URL` when set.

### Cutover status (local repo)

| Env | Status |
|-----|--------|
| **Local `.env`** | FACTS **dev** (`ep-lively-sound`) + `USE_FACTS_DATABASE_URL=1` |
| **`.env.staging`** | Flipped to FACTS **staging** (`ep-misty-recipe`) + `USE_FACTS_DATABASE_URL=1` (2026-11-27) |
| **FACTS production** | Branch exists (`ep-cool-breeze`); schema migrate pending operator approval |
| **TFR data copy** | Blocked — Free CU quota until ~2026-12-01 (or Launch upgrade) |
| **Hosted Render/Vercel flip** | Still needs dashboard env update after prod migrate |

## Operator rules

1. Do not flip `USE_FACTS_DATABASE_URL` until FACTS schema exists and smoke passes.
2. Never point `FACTS_DATABASE_URL` at `little-wildflower-58723797`.
3. Do not run destructive SQL across projects without naming the exact project/branch and getting approval.
4. After Launch upgrade: protect FACTS `production`, then migrate FACTS staging before beta invites.
