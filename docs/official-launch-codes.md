# Official Launch Codes

The Official Launch Codes admin panel is at `/admin/official-launch`, linked from the main admin header. It manages `FIN-REV-*` codes independently of the Founder and Prime 100 beta panels.

Official launch signup is **off by default**. An administrator enables it in this panel. While it is off, no new `FIN-REV-*` redemption is allowed. Disabling it preserves existing accounts, codes, and usage history.

## Pages and API

| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/admin/official-launch` | Admin | Dedicated admin panel |
| GET | `/official-launch` | Public | Dedicated official launch signup page |
| GET | `/api/mod_official_launch/status` | Public | Returns only whether launch signup is enabled |
| POST | `/api/mod_official_launch/signup` | Public | Creates an account and redeems one launch code |
| GET | `/api/mod_official_launch/admin` | Admin | Toggle state, codes, counts, redemptions, and recent admin changes |
| PUT | `/api/mod_official_launch/admin/toggle` | Admin | Sets `{"enabled": true}` or `{"enabled": false}` |
| POST | `/api/mod_official_launch/admin/codes` | Admin | Generates 1–100 single-use `FIN-REV-*` codes |
| POST | `/api/mod_official_launch/admin/codes/:source/:id/revoke` | Admin | Revokes an unused launch code in `invite_codes` |

Admin API requests return 401 without a session and 403 for non-admin users. Write requests require JSON.

`POST /api/auth/signup` delegates `FIN-REV-*` codes to the same official launch signup handler. The React registration wizard sends people who enter a `FIN-REV-*` code to `/official-launch`. The beta registration endpoint `/api/auth/register-beta`, the beta apply-invite flow, and the beta admin panels continue to exclude launch codes.

New official launch accounts are standard accounts with `users.is_beta_tester = FALSE`. Their `users.invite_metadata` records `pool: "official_launch"`, `officialLaunchCode`, and `officialLaunchRedeemedAt`. They proceed to Phase Zero.

## Codes

Existing codes remain in their original tables. The primary store is `invite_codes`. Legacy `FIN-REV-*` rows in `beta_invites` and `beta_codes` are also listed and can be redeemed within their existing limits. Legacy `FIN-REV-*` rows in `cohort_invites` are listed for reference and remain tied to the beta cohort agreement flow; the official launch signup does not redeem them.

If the same code exists in more than one table, the first table in this order owns it: `invite_codes`, `beta_invites`, `beta_codes`, `cohort_invites`. A used or revoked code does not fall through to another table.

Used, revoked, and expired codes are rejected. A redemption and its account creation run in one transaction. The transaction holds a shared lock on the toggle row, so disabling the toggle and redeeming a code are serialized.

## Schema changes

Migration: `modules/mod_official_launch/migrations/20261226161000_official_launch_codes.js`, also referenced by `migrations/20261226161000_official_launch_codes.js` for the deployment migration runner. An administrator opening the panel creates the same schema if the migration has not run. The migration is idempotent and does not copy, move, or rewrite existing invite rows.

- `mod_official_launch.settings`: one row (`id = 1`) with `enabled BOOLEAN NOT NULL DEFAULT FALSE`, `updated_at`, and `updated_by`. Reapplying the migration preserves the administrator's current setting.
- `mod_official_launch.redemptions`: new official launch redemptions, with source table and row ID, code, user ID, user email, and redemption time. Historical usage remains on the original code rows.
- `mod_official_launch.admin_events`: administrator actions for enabling, disabling, generating, and revoking codes.

No existing table or column is altered by this migration.

## Deployment and rollback

Before merging, confirm the target Neon branch is up to date and has no unmerged child-branch dependencies. The base commit before this change is `1ef3721e64ad6ef392a34e55a0699f6091ebae41` (PR #74).

To roll back the application, disable official launch codes first and revert to that commit. The additive `mod_official_launch` schema can remain in place to retain redemption and administrator history. Codes redeemed after launch stay used.

## Tests

```sh
node --test --test-force-exit scripts/test-official-launch-codes.js
npm run test:invite-codes
npm run test:invite-code-recall
```

The official launch test starts its own disposable local PostgreSQL cluster and does not use the environment's `DATABASE_URL`.
