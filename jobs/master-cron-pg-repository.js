'use strict';

/**
 * Postgres-backed MasterCronDependencies.
 * Requires governance / hiatus / commission_allocations / billing tables
 * from migrations/20261122070000_governance_hiatus_commission_ledger.js
 */

const AUTO_MODE_UTILITY_FEE_CENTS = 1000; // $10.00

// The caller must hold a row lock on the user's governance profile.
async function insertStrike(client, governance, { userId, collectionMonth, reason }) {
  const month = String(collectionMonth || '').trim();
  const gate = require('../lib/reconciliationLaunchGate');
  const excluded = /^\d{4}-(0[1-9]|1[0-2])$/.test(month)
    ? await gate.strikeExclusion(client, require('./master-cron-monthly-repository').shiftMonth(month, 1), true)
    : 'before_official_launch';
  if (excluded) return { recorded: false, excluded };
  const newStrikeCount = (Number(governance.strike_count) || 0) + 1;
  const revokeWaiverPermanently = newStrikeCount >= 3 && !!governance.has_subscription_waiver;
  const inserted = await client.query(
    `
    INSERT INTO user_strike_logs (
      user_id,
      collection_month,
      strike_number,
      reason,
      revoked_waiver_permanently
    )
    VALUES ($1, $2, $3, $5, $4)
    ON CONFLICT (user_id, collection_month) DO NOTHING
    RETURNING id
    `,
    [userId, collectionMonth, newStrikeCount, revokeWaiverPermanently, reason]
  );
  if (!inserted.rows.length) return { recorded: false };

  await client.query(
    `
    UPDATE user_governance_profiles
    SET
      strike_count = $2,
      has_subscription_waiver = CASE WHEN $3 THEN FALSE ELSE has_subscription_waiver END,
      waiver_revoked_permanently = CASE WHEN $3 THEN TRUE ELSE waiver_revoked_permanently END,
      waiver_revoked_at_utc = CASE
        WHEN $3 AND waiver_revoked_at_utc IS NULL THEN NOW()
        ELSE waiver_revoked_at_utc
      END,
      updated_at_utc = NOW()
    WHERE user_id = $1
    `,
    [userId, newStrikeCount, revokeWaiverPermanently]
  );
  if (revokeWaiverPermanently) {
    await client.query(
      `UPDATE users SET subscription_waived = FALSE WHERE id = $1`,
      [userId]
    );
  }
  if (newStrikeCount >= 3) {
    const { stripCohortAfterThirdStrike } = require('../lib/cohortAdmin');
    await stripCohortAfterThirdStrike(client, userId, {
      collectionMonth,
      strikeCount: newStrikeCount,
      reason
    });
  }
  return { recorded: true, newStrikeCount, revokeWaiverPermanently };
}

/**
 * @param {import('pg').Pool} pool
 * @param {import('./payout-batch-dispatcher').PayoutBatchDispatcher} dispatcher
 * @returns {import('./master-cron').MasterCronDependencies}
 */
function createMasterCronPgRepository(pool, dispatcher) {
  async function withTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    monthly: require('./master-cron-monthly-repository').createMonthlyRepository(insertStrike),

    /**
     * Enforces the hard 1st-of-next-month backlog cutoff for users who took a 30-day hiatus.
     */
    async enforceHiatusFirstOfMonthDeadlines(_currentMonth) {
      return withTransaction(async (client) => {
        const overdueRes = await client.query(
          `
          SELECT
            h.id AS hiatus_id,
            h.user_id,
            h.target_audit_month,
            g.strike_count,
            g.has_subscription_waiver
          FROM user_hiatus_periods h
          JOIN user_governance_profiles g ON g.user_id = h.user_id
          WHERE h.status = 'ACTIVE'
            AND h.backlog_reconciled_at_utc IS NULL
            AND h.reconciliation_deadline_utc <= NOW()
          FOR UPDATE OF h, g
          `
        );

        let defaultedUsers = 0;
        const gate = require('../lib/reconciliationLaunchGate');
        const launch = overdueRes.rows.length ? await gate.loadLaunchState(client, true) : null;
        for (const row of overdueRes.rows) {
          if (gate.exclusionFor(launch, row.target_audit_month)) continue;
          await client.query(
            `
            UPDATE user_hiatus_periods
            SET status = 'DEFAULTED'
            WHERE id = $1
            `,
            [row.hiatus_id]
          );

          const governance = (await client.query(
            `SELECT strike_count, has_subscription_waiver
               FROM user_governance_profiles WHERE user_id = $1 FOR UPDATE`,
            [row.user_id]
          )).rows[0];
          if (!governance) continue;
          const nextStrikes = (Number(governance.strike_count) || 0) + 1;
          const revokeWaiver = !!governance.has_subscription_waiver && nextStrikes >= 3;

          const inserted = await client.query(
            `
            INSERT INTO user_strike_logs (
              user_id,
              collection_month,
              strike_number,
              reason,
              revoked_waiver_permanently
            )
            VALUES ($1, $2, $3, 'MISSED_HIATUS_1ST_BACKLOG_CUTOFF', $4)
            ON CONFLICT (user_id, collection_month) DO NOTHING
            RETURNING id
            `,
            [row.user_id, require('./master-cron-monthly-repository').shiftMonth(row.target_audit_month, -1), nextStrikes, revokeWaiver]
          );
          if (!inserted.rows.length) continue;

          const governanceUpdate = await client.query(
            `
            UPDATE user_governance_profiles
            SET
              strike_count = $2,
              has_subscription_waiver = CASE WHEN $3 THEN FALSE ELSE has_subscription_waiver END,
              waiver_revoked_permanently = CASE WHEN $3 THEN TRUE ELSE waiver_revoked_permanently END,
              waiver_revoked_at_utc = CASE
                WHEN $3 AND waiver_revoked_at_utc IS NULL THEN NOW()
                ELSE waiver_revoked_at_utc
              END,
              updated_at_utc = NOW()
            WHERE user_id = $1
            `,
            [row.user_id, nextStrikes, revokeWaiver]
          );

          if (revokeWaiver && governanceUpdate.rowCount > 0) {
            await client.query(
              `UPDATE users SET subscription_waived = FALSE WHERE id = $1`,
              [row.user_id]
            );
          }
          if (nextStrikes >= 3) {
            const { stripCohortAfterThirdStrike } = require('../lib/cohortAdmin');
            await stripCohortAfterThirdStrike(client, row.user_id, {
              collectionMonth: require('./master-cron-monthly-repository').shiftMonth(row.target_audit_month, -1),
              strikeCount: nextStrikes,
              reason: 'MISSED_HIATUS_1ST_BACKLOG_CUTOFF'
            });
          }

          await client.query(
            `
            UPDATE commission_allocations
            SET
              status = 'FORFEITED',
              forfeited_at_utc = NOW(),
              updated_at_utc = NOW()
            WHERE recipient_user_id = $1
              AND collection_month = $2
              AND is_company_recipient = FALSE
              AND status IN ('CLEARING', 'PENDING_HIATUS_RECONCILIATION')
            `,
            [row.user_id, require('./master-cron-monthly-repository').shiftMonth(row.target_audit_month, -1)]
          );

          defaultedUsers++;
        }

        return { defaultedUsers };
      });
    },

    async runMonthlySubscriptionAndUtilityBilling(billingMonth) {
      return dispatcher.billMonthlyCycle({ billingMonth });
    },

    async deliverApprovedPayouts(payoutDeliveryUtc) {
      return withTransaction(async (client) => {
        const rowsRes = await client.query(
          `
          SELECT id, recipient_user_id, is_company_recipient, amount_cents
          FROM commission_allocations
          WHERE status = 'APPROVED_FOR_PAYOUT'
            AND payout_delivery_utc <= $1::timestamptz
          ORDER BY recipient_user_id, created_at_utc
          FOR UPDATE SKIP LOCKED
          `,
          [payoutDeliveryUtc]
        );

        if (rowsRes.rows.length === 0) {
          return { paidCount: 0, totalDollars: 0 };
        }

        /** @type {Map<string, { isCompanyRecipient: boolean, totalCents: number, allocationIds: string[] }>} */
        const batches = new Map();
        for (const row of rowsRes.rows) {
          const key = String(row.recipient_user_id);
          const existing = batches.get(key);
          if (!existing) {
            batches.set(key, {
              isCompanyRecipient: !!row.is_company_recipient,
              totalCents: Number(row.amount_cents) || 0,
              allocationIds: [String(row.id)]
            });
          } else {
            existing.totalCents += Number(row.amount_cents) || 0;
            existing.allocationIds.push(String(row.id));
          }
        }

        let paidCount = 0;
        let totalPaidCents = 0;

        for (const [recipientUserId, batch] of batches.entries()) {
          await dispatcher.sendBatchPayout({
            recipientUserId,
            isCompanyRecipient: batch.isCompanyRecipient,
            payoutDeliveryUtc,
            totalAmountCents: batch.totalCents,
            allocationIds: batch.allocationIds
          });

          const updated = await client.query(
            `
            UPDATE commission_allocations
            SET
              status = 'PAID',
              paid_at_utc = NOW(),
              updated_at_utc = NOW()
            WHERE id = ANY($1::uuid[])
              AND status = 'APPROVED_FOR_PAYOUT'
            `,
            [batch.allocationIds]
          );

          paidCount += updated.rowCount || 0;
          totalPaidCents += batch.totalCents;
        }

        return {
          paidCount,
          totalDollars: Number((totalPaidCents / 100).toFixed(2))
        };
      });
    },

    async getAuditCandidatesForCollectionMonth(collectionMonth) {
      // Audit month = collection month + 1 (e.g. Nov pool audited in Dec).
      // Reconciled if heartbeat completed for audit month OR hiatus backlog cleared.
      const res = await pool.query(
        `
        WITH distinct_recipients AS (
          SELECT DISTINCT recipient_user_id, collection_month
          FROM commission_allocations
          WHERE collection_month = $1
            AND status = 'CLEARING'
            AND is_company_recipient = FALSE
        ),
        audit_months AS (
          SELECT
            dr.*,
            to_char(
              (to_date(dr.collection_month || '-01', 'YYYY-MM-DD') + INTERVAL '1 month')::date,
              'YYYY-MM'
            ) AS audit_month
          FROM distinct_recipients dr
        )
        SELECT
          am.recipient_user_id AS user_id,
          am.collection_month,
          (
            COALESCE(h.backlog_reconciled_at_utc IS NOT NULL, FALSE)
            OR EXISTS (
              SELECT 1
              FROM affiliate_heartbeats ah
              WHERE ah.user_id = am.recipient_user_id
                AND ah.month_year = am.audit_month
                AND ah.completed_at IS NOT NULL
                AND ah.signature_confirmed = TRUE
                AND ah.completed_at < (
                  (to_date(am.audit_month || '-08', 'YYYY-MM-DD')::timestamp AT TIME ZONE 'UTC')
                )
            )
          ) AS reconciled_by_deadline,
          COALESCE(h.status = 'ACTIVE', FALSE) AS has_valid_hiatus,
          g.strike_count,
          g.has_subscription_waiver
        FROM audit_months am
        JOIN user_governance_profiles g ON g.user_id = am.recipient_user_id
        LEFT JOIN user_hiatus_periods h
          ON h.user_id = am.recipient_user_id
         AND h.target_audit_month = am.audit_month
        `,
        [collectionMonth]
      );

      return res.rows.map((r) => ({
        userId: String(r.user_id),
        collectionMonth: r.collection_month,
        reconciledByDeadline: !!r.reconciled_by_deadline,
        hasValidHiatus: !!r.has_valid_hiatus,
        currentStrikes: Number(r.strike_count) || 0,
        hasSubscriptionWaiver: !!r.has_subscription_waiver
      }));
    },

    async approveUserCommissionsForNextFirst(userId, collectionMonth) {
      await pool.query(
        `
        UPDATE commission_allocations
        SET
          status = 'APPROVED_FOR_PAYOUT',
          updated_at_utc = NOW()
        WHERE recipient_user_id = $1
          AND collection_month = $2
          AND status = 'CLEARING'
        `,
        [userId, collectionMonth]
      );
    },

    async deferCommissionsForValidHiatus(userId, collectionMonth, deadlineUtc) {
      const auditMonth = require('./master-cron-monthly-repository').shiftMonth(String(collectionMonth).trim(), 1);
      if (await require('../lib/reconciliationLaunchGate').strikeExclusion(pool, auditMonth)) return;
      await pool.query(
        `
        UPDATE commission_allocations
        SET
          status = 'PENDING_HIATUS_RECONCILIATION',
          hiatus_reconciliation_deadline_utc = $3::timestamptz,
          payout_delivery_utc = $3::timestamptz,
          updated_at_utc = NOW()
        WHERE recipient_user_id = $1
          AND collection_month = $2
          AND status = 'CLEARING'
        `,
        [userId, collectionMonth, deadlineUtc]
      );
    },

    async recordStrikeAndForfeitCommissions(params) {
      return withTransaction(async (client) => {
        const governance = (await client.query(
          `SELECT strike_count, has_subscription_waiver
             FROM user_governance_profiles WHERE user_id = $1 FOR UPDATE`,
          [params.userId]
        )).rows[0];
        if (!governance) throw new Error('Governance profile not found');
        const result = await insertStrike(client, governance, {
          userId: params.userId,
          collectionMonth: params.collectionMonth,
          reason: 'MISSED_7TH_AUDIT_DEADLINE'
        });
        if (!result.recorded) return result;

        await client.query(
          `
          UPDATE commission_allocations
          SET
            status = 'FORFEITED',
            forfeited_at_utc = NOW(),
            updated_at_utc = NOW()
          WHERE recipient_user_id = $1
            AND collection_month = $2
            AND status = 'CLEARING'
          `,
          [params.userId, params.collectionMonth]
        );
        return result;
      });
    },

    async getUsersWithCapturedAutoModeFee(currentMonth) {
      const res = await pool.query(
        `
        SELECT
          s.user_id,
          COALESCE(SUM(li.amount_cents) FILTER (
            WHERE li.kind = 'auto_mode_utility' AND li.captured_on_statement = TRUE
          ), 0)::text AS captured_utility_cents,
          s.frequency,
          s.day_of_week,
          s.primary_day_of_month,
          s.secondary_day_of_month,
          TO_CHAR(s.last_executed_date_utc, 'YYYY-MM-DD') AS last_executed_date_utc
        FROM auto_mode_schedules s
        JOIN user_governance_profiles g ON g.user_id = s.user_id
        LEFT JOIN billing_statements st
          ON st.user_id = s.user_id
         AND st.billing_cycle_month = $1
        LEFT JOIN billing_statement_line_items li
          ON li.statement_id = st.id
        WHERE g.subscription_active = TRUE
        GROUP BY
          s.user_id,
          s.frequency,
          s.day_of_week,
          s.primary_day_of_month,
          s.secondary_day_of_month,
          s.last_executed_date_utc
        `,
        [currentMonth]
      );

      return res.rows.map((r) => ({
        userId: String(r.user_id),
        autoModeCapturedForCurrentCycle:
          Number(r.captured_utility_cents) >= AUTO_MODE_UTILITY_FEE_CENTS,
        frequency: r.frequency,
        dayOfWeek: r.day_of_week != null ? Number(r.day_of_week) : undefined,
        primaryDayOfMonth:
          r.primary_day_of_month != null ? Number(r.primary_day_of_month) : undefined,
        secondaryDayOfMonth:
          r.secondary_day_of_month != null
            ? Number(r.secondary_day_of_month)
            : undefined,
        lastExecutedDateUtc: r.last_executed_date_utc || undefined
      }));
    },

    async dispatchZeroCustodyTransferInstruction(userId, runDateUtc) {
      await dispatcher.dispatchTransferInstruction({ userId, runDateUtc });
      await pool.query(
        `
        UPDATE auto_mode_schedules
        SET
          last_executed_date_utc = $2::date,
          updated_at_utc = NOW()
        WHERE user_id = $1
        `,
        [userId, runDateUtc]
      );
    }
  };
}

module.exports = {
  AUTO_MODE_UTILITY_FEE_CENTS,
  createMasterCronPgRepository
};
