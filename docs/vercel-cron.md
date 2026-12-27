# Vercel Cron reminders

Vercel calls `GET /api/admin/cron/send-reminders` daily at 09:00 UTC. The existing schedule in `vercel.json` is unchanged. The endpoint is implemented in `modules/mod_cron/`.

## Authentication and modes

Every request must include `Authorization: Bearer <CRON_SECRET>`. The owner should configure a random secret of at least 16 characters for Vercel Production and redeploy. Requests are rejected if the secret is missing or incorrect. Only GET requests are accepted.

Reminders run in dry-run mode by default. A dry run reads the database in a read-only transaction, returns counts, and sends no email.

| Setting | Effect |
|---|---|
| `CRON_REMINDERS_MODE` unset or anything other than `live` | Dry run |
| `CRON_REMINDERS_MODE=live` and `VERCEL_ENV=production` | Sends reminders |
| `?dryRun=true` | Forces a dry run |
| `DRY_RUN=true` | Forces a dry run |
| `CRON_JOBS_DISABLED=true` | Stops the job |

Existing manual admin triggers and in-process schedulers that call the reminder functions in `jobs/heartbeat-compliance.js` use the same settings and deduplication records.

## Reminder schedule

- UTC days 1–4: opening reminder.
- UTC days 5–7: final reminder, squad health reports, and Family Legacy alerts.
- UTC days 8 onward: no reminders.

When a signed Founder or Prime 100 member without an affiliate record completes the monthly audit, the completion is saved to `affiliate_heartbeats` without creating an affiliate record.

Recipients are active or at-risk affiliates and signed Founder and Prime 100 members. Each user receives at most one individual reminder of each type per month. Users who completed the monthly audit, users on an active hiatus, and unsigned Founder and Prime 100 members are excluded.

## Database and recovery

Before enabling live reminders, obtain separate approval and apply only `migrations/20261227010000_cron_runs.js` to the confirmed production database after taking a backup. The migration creates `mod_cron.leases`, `mod_cron.runs`, `mod_cron.items`, and `mod_cron.email_outbox`. Dry runs also work before this migration. Live runs return 503 until it is applied.

A live run takes a six-minute database lease. A completed duplicate on the same UTC day returns 200 with `skipped`; an overlapping run returns 409. Failed or partial runs can be retried through the same secured endpoint. The next day's run also retries unsent reminders while the reminder window is open.

Email uses a stable Resend idempotency key. If delivery remains uncertain for 23 hours, the outbox record becomes `review` and is not sent again automatically. Check the email provider before deciding how to handle that record.

Authenticated cron requests have a 290-second application timeout. Other requests retain their existing timeout. The job stops starting new emails after 240 seconds or 500 email attempts. Vercel's default function duration with Fluid compute is 300 seconds; confirm the project's function duration setting before enabling live reminders.

## Activation and rollback

Review a production dry run first. Enable live reminders only after the owner approves the counts. Keep `IN_PROCESS_CRONS_ENABLED` unset or false on Vercel.

To stop reminders, set `CRON_JOBS_DISABLED=true` or return `CRON_REMINDERS_MODE` to `dry-run`, then redeploy. Retain the additive database tables and audit records if the code is reverted.

## Daily Neon backup verification

Neon already creates a daily snapshot of The Financial Revolution production branch `br-winter-pond-awbnqeky` in project `little-wildflower-58723797` at 00:00 UTC (4:00 PM PT in winter). Neon retains these snapshots for 35 days.

Vercel calls `GET /api/admin/cron/daily-backup` daily at 03:00 UTC. The endpoint requires the same `CRON_SECRET` bearer token and only accepts GET requests. It checks that the existing schedule is still configured and that an unexpired scheduled snapshot of the production branch was captured within the previous 24 hours. Manual snapshots and snapshots from other branches do not satisfy this check.

The endpoint sends only GET requests to Neon. It does not create, modify, restore, or delete snapshots or branches, and it does not change the Neon schedule. API-created snapshots would count toward Neon's limit of 100 manual snapshots; the existing scheduled snapshots do not.

- Default: dry run. The endpoint checks Neon and returns the result without writing to the database.
- `CRON_BACKUP_MODE=live` in Vercel Production: records the verification result in the existing `mod_cron` tables. This setting is independent of `CRON_REMINDERS_MODE`.
- `?dryRun=true` or `DRY_RUN=true`: forces a dry run.
- `CRON_JOBS_DISABLED=true`: stops the job.
- `NEON_API_KEY`: required to read Neon. The owner must configure it in Vercel Production. If `NEON_PROJECT_ID` or `NEON_BACKUP_BRANCH_ID` is also set, it must match the production project and branch above.

Missing or outdated backups and Neon API errors return a non-success response. Dry runs work before the `cron_runs` migration; live recording requires that migration.

To restore, an authorized operator can use the Backup & restore page in the Neon Console and select the verified snapshot. Restoring creates an additional branch, so check the branch limit first. A restore can also change the production branch ID, which would require updating the branch targeted by this check.

Run `node --test --test-force-exit scripts/test-cron-backup.js` to test this endpoint with a mocked Neon API.

## Monthly reconciliation and strikes

Vercel calls `GET /api/admin/cron/monthly-reconciliation` daily at 05:00 UTC. The endpoint requires `Authorization: Bearer <CRON_SECRET>` and accepts only GET requests. It defaults to dry-run mode. Only `CRON_MONTHLY_MODE=live` together with `VERCEL_ENV=production` applies changes. `?dryRun=true` and `DRY_RUN=true` force a dry run, and `CRON_JOBS_DISABLED=true` stops the job.

- The job can process reconciliation windows from January 2027 onward. Strikes, commission forfeitures, and strike notices begin with the first full 1st–7th UTC reconciliation window after the owner enables Official Launch. For example, if Official Launch is enabled on March 3, 2027, the first counted window is April 1–7, 2027. If Official Launch is disabled later, new strikes pause until it is enabled again. Pre-launch windows are never counted retroactively. Completed reconciliations continue to approve commissions.
- Starting on UTC day 1, the job checks overdue hiatus cutoffs. A hiatus for an earlier audit has its own cutoff on the first day of the following month.
- Starting on UTC day 8, the job audits the previous collection month. Later days in the same month catch up if an earlier run was missed or incomplete. The job does not apply monthly audit strikes during UTC days 1–7.
- Candidates include users with clearing commissions and signed Founder and Prime 100 members with an active governance waiver, including members without commissions or affiliate records.
- A reconciliation is complete when `affiliate_heartbeats` contains a signed completion before the deadline, or the user reconciled a hiatus before its deadline. A valid active hiatus defers the audit.
- Unsigned beta users, admin and personal accounts, deleted accounts, and members who signed or joined after the start of the relevant window are excluded.
- Each user receives at most one governance strike per collection month. The third strike permanently revokes both `user_governance_profiles.has_subscription_waiver` and `users.subscription_waived`.
- Strike notices are stored in the email outbox in the same transaction as the strike. Failed notices are retried without repeating the strike. Opening reconciliation emails come only from the reminder endpoint.

The job uses the existing `mod_cron` tables and requires no new migration. It shares the `financial-jobs` lease with other financial cron jobs. It approves or defers reconciliation-dependent commissions and forfeits commissions for a new strike. It does not run billing, deliver payouts, dispatch Auto Mode transfers, or run the separate heartbeat escrow and forfeiture job.

Before the audit deadline, a dry run includes `upcomingAuditPreview`, which estimates the upcoming audit from current data. Members can still complete their reconciliation before the deadline.

```sh
node --test --test-force-exit scripts/test-cron-monthly.js
```

## Missed-payment warnings

Vercel calls `GET /api/admin/cron/missed-payment-warnings` daily at 13:00 UTC. The endpoint requires `Authorization: Bearer <CRON_SECRET>` and accepts only GET requests. It defaults to dry-run mode. Only `CRON_MISSED_PAYMENTS_MODE=live` together with `VERCEL_ENV=production` sends warnings or changes accounts. `?dryRun=true` and `DRY_RUN=true` force a dry run, and `CRON_JOBS_DISABLED=true` stops the job.

- Warnings are sent 7, 14, and 21 days after the due date, with at least seven days between successfully sent warnings.
- Seven days after the third warning, an account that is still unpaid becomes a free account. The user and their data are retained.
- Each user is locked and rechecked before a change. A payment received during the run prevents conversion. A later payment period starts a new warning cycle.
- Admin, creator, personal, and waived Founder and Prime 100 accounts retain their existing protections.
- Email idempotency keys include the user, the due date, and the warning number. Failed emails are retried on a later run. Uncertain deliveries older than 23 hours require review.

This endpoint calls only the missed-payment warning job. It never deletes users or runs inactive-account cleanup. It uses the existing `mod_cron` tables and missed-payment columns, shares the `financial-jobs` lease, and does not alter the database schema. If required tables or columns are missing, live runs fail without changing accounts.

```sh
npx jest tests/missed-payment-warnings.test.js --detectOpenHandles --forceExit
```

## Affiliate commission approval

Vercel calls `GET /api/admin/cron/affiliate-commissions` daily at 11:00 UTC. The endpoint requires `Authorization: Bearer <CRON_SECRET>` and accepts only GET requests. It defaults to dry-run mode. Only `CRON_AFFILIATE_MODE=live` together with `VERCEL_ENV=production` approves commissions or sends email. `?dryRun=true` and `DRY_RUN=true` force a dry run, and `CRON_JOBS_DISABLED=true` stops the job.

- Calls only `approveCommissions`. It does not send dunning emails, pause or revoke affiliates, forfeit commissions, change placement settings, or send payouts.
- Approves pending commissions earned at least 30 days ago. For paid affiliates, the commission must have been earned on or after the affiliate achieved good standing. The affiliate must be active, have an active paid subscription, and have signed Heartbeat Audits for the previous three months.
- Waived Founders and Prime 100 members earn commissions without a paid subscription while they have fewer than three lifetime missed reconciliation deadlines. Strikes are read from `user_governance_profiles.strike_count` and `user_strike_logs`, using the higher count. These members do not need three consecutive Heartbeat Audits or a separate good-standing waiting period, and reconciliation holds, escrow, or a freeze until a Pro upgrade do not block their commissions. Their commissions still vest for 30 days. The same waiver grants free Pro account access and allows these members to join the affiliate program and generate commissions, including members whose affiliate record was created as an unpaid referral slot.
- For other affiliates, excludes commissions on compliance hold, in escrow, or frozen. All affiliates must be eligible to receive affiliate income; revoked affiliates and accounts blocked from income programs remain excluded.
- Tracks good standing before approving commissions, including for affiliates without pending commissions. Paid affiliates start a 30-day clock and achieve good standing after 30 days. Eligible waived members achieve good standing immediately. This tracking does not forfeit commissions.
- Locks each user, affiliate, and selected commission, and credits the affiliate balance only for commissions changed from pending to approved.
- Stores approval emails in the existing outbox in the same transaction. Failed emails are retried without crediting the commission again. Uncertain deliveries older than 23 hours require review.
- Processes up to 500 commissions per affiliate transaction and stops after 500 affiliates receive approvals or the time budget expires. A later retry continues unfinished work.

The job shares the `financial-jobs` lease and uses the existing `mod_cron` tables. Production requires the additive migration `migrations/20261227073000_affiliate_commission_approval.js`, which creates `commissions` and `vesting_entries` and adds the missing affiliate columns. Apply only that migration after separate approval, confirming the production target and taking a backup first. The migration can be run repeatedly and does not change existing balances or create commissions.

When the legacy `subscriptions` or `referrals` tables are absent, checkout and signed Stripe webhooks record subscriptions on `users`. Referral codes are read from `users.referral_code` and `users.affiliate_code`, and referral relationships come from `users`, `affiliates`, and, when present, `affiliate_referrals` and `partners`. Each paid checkout or renewal creates commissions once. Plaid add-ons and the separate $10 Auto Mode fee do not generate commissions. The verification endpoint only reports payment status on this schema.

If the required affiliate, commission, vesting, heartbeat, or cron tables are missing, the endpoint fails without approving commissions. Existing manual affiliate jobs use the same approval function and deduplication records.

```sh
node --test --test-force-exit scripts/test-cron-affiliate-commissions.js
```

## Inactive-account cleanup

Vercel calls `GET /api/admin/cron/inactive-account-cleanup` daily at 15:00 UTC. The endpoint requires `Authorization: Bearer <CRON_SECRET>` and accepts only GET requests. It defaults to dry-run mode. Only `CRON_CLEANUP_MODE=live` together with `VERCEL_ENV=production` deletes accounts. `?dryRun=true` and `DRY_RUN=true` force a dry run, and `CRON_JOBS_DISABLED=true` stops the job.

- Selects free accounts with no login or recorded activity for six calendar months. Accounts with unknown activity are retained.
- Retains paid, admin, creator, and personal accounts, and all invited Founder and Prime 100 accounts, including unsigned accounts and accounts whose invitations expired.
- Retains waived Founder and Prime 100 accounts with fewer than three lifetime missed reconciliation strikes. The waiver may be stored on the user or in the governance profile. The strike count is the higher of the governance count and the number of distinct months in the strike history.
- Retains accounts with financial records, including transactions and allocations of any age, ledgers, bank accounts, and Plaid connections.
- Retains accounts on either side of a referral or affiliate relationship, and accounts with their own affiliate or partner profile. An organic account automatically placed under the company, with no other protected records, remains eligible.
- Retains owners of households, including households with only their owner, and owners of shared or customized workspaces.
- Deletes an account only when its related records are limited to basic profile data and known automatic records. The job reads the database catalog and follows foreign keys, including indirect cascades, as well as columns that identify users, email addresses, workspaces, or other related records without a foreign key. Any other related record retains the account, including records in unknown tables and records whose foreign key would be set to null.
- The tables whose records may be deleted are `public.users`, `public.user_profiles`, `public.nda_acceptances`, `public.disclaimer_acceptances` (signup only), `public.affiliate_houses` (empty), `public.workspaces` (default personal free workspace), `public.workspace_bucket_configs`, `public.user_allocations`, `public.permanent_allocations`, `public.user_bucket_state` (default allocations and zero balances), `public.orphan_pool`, `public.orphan_assignment_events`, `public.user_events`, `public.user_activity_events` (activity older than six months), and `public.password_reset_tokens` (expired). A new nonempty column in one of these related tables retains the account.
- Automatic company affiliate profiles in `public.affiliates` remain with `user_id` cleared. General signup invitations in `public.beta_invites`, `public.invite_codes`, and `public.cohort_invites` also remain; deleting the account clears a claimed beta invitation's `claimed_by_user_id`.
- Retains accounts when deletion triggers, row-level security that hides data, or failed relationship lookups prevent a complete check. Live deletion locks all discovered related tables.
- Requires a verified scheduled Neon snapshot of the production branch from the previous 24 hours before live deletion. The job checks Neon directly with read-only requests, so this also works while the daily backup verification job is in dry-run mode.
- Requires `CRON_CLEANUP_MAX_CANDIDATES`, a non-negative integer set by the owner after reviewing a dry run. If it is unset or the candidate count exceeds it, live cleanup deletes nothing.
- Deletes at most 25 accounts per UTC day. Remaining accounts are processed on later days.
- Locks each user and repeats activity and protection checks in the same transaction as deletion. Missing protection schema stops the job. Failed lookups retain the account.
- Removes the deleted user's own `orphan_pool` entry in the same transaction and preserves the shared organic signup sequence. Other related records retain the account.
- Records deleted internal user IDs in `mod_cron.items` without personal data. HTTP responses contain counts and status information only.

The endpoint calls only inactive-account cleanup. It uses the existing `mod_cron` tables and shares the `financial-jobs` lease. No new migration is required if the listed protection and activity tables and columns exist. The legacy combined inactivity scheduler and manual admin trigger also use this secured cleanup job.

```sh
node --test --test-force-exit scripts/test-cron-inactive-cleanup.js
```

## Tests

```sh
node --test --test-force-exit scripts/test-vercel-cron.js
```

The test creates a disposable local PostgreSQL database and mocks email delivery.
