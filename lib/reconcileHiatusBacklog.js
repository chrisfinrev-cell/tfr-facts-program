'use strict';

/**
 * POST reconcile-hiatus handler.
 *
 * Marks ACTIVE hiatus → RECONCILED_ON_TIME (strictly before deadline)
 * and releases PENDING_HIATUS_RECONCILIATION → APPROVED_FOR_PAYOUT.
 *
 * FACTS uses INTEGER user_id (not UUID) — casts adapted accordingly.
 *
 * @param {import('pg').Pool} pool
 */
function createReconcileHiatusBacklogHandler(pool) {
  return async function postReconcileHiatusBacklog(req, res) {
    const sessionUserId = req.userId != null ? String(req.userId) : null;
    const authUserId =
      req.user && req.user.id != null ? String(req.user.id) : null;
    const bodyUserId =
      req.body && req.body.userId != null ? String(req.body.userId) : null;
    const userId = sessionUserId || authUserId || bodyUserId;

    if (!userId) {
      res.status(401).json({ error: 'Authenticated user is required.' });
      return;
    }

    const body = req.body || {};
    const nowUtc = new Date();
    const nowIso = nowUtc.toISOString();
    const fallbackMonth = `${nowUtc.getUTCFullYear()}-${String(
      nowUtc.getUTCMonth() + 1
    ).padStart(2, '0')}`;
    const targetAuditMonth =
      typeof body.targetAuditMonth === 'string' &&
      /^\d{4}-\d{2}$/.test(body.targetAuditMonth)
        ? body.targetAuditMonth
        : fallbackMonth;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Lock hiatus row so we can distinguish already-reconciled vs expired/missing
      const existingRes = await client.query(
        `
        SELECT id, status, reconciliation_deadline_utc, backlog_reconciled_at_utc
        FROM user_hiatus_periods
        WHERE user_id = $1
          AND target_audit_month = $2
        FOR UPDATE
        `,
        [userId, targetAuditMonth]
      );

      if (!existingRes.rowCount) {
        await client.query('ROLLBACK');
        res.status(404).json({
          error: 'No hiatus period found for this user and audit month.',
          targetAuditMonth
        });
        return;
      }

      const existing = existingRes.rows[0];
      // The monthly audit defers commissions from the month before the audit window.
      const [year, month] = targetAuditMonth.split('-').map(Number);
      const collectionMonth = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);

      // Idempotent path if already reconciled on time
      if (
        existing.status === 'RECONCILED_ON_TIME' &&
        existing.backlog_reconciled_at_utc
      ) {
        const approvedRes = await client.query(
          `
          SELECT
            COUNT(*)::int AS cnt,
            COALESCE(SUM(amount_cents), 0)::bigint AS total_cents
          FROM commission_allocations
          WHERE recipient_user_id = $1
            AND collection_month = $2
            AND status IN ('APPROVED_FOR_PAYOUT', 'PAID')
          `,
          [userId, collectionMonth]
        );
        await client.query('COMMIT');

        const approvedCents = Number(approvedRes.rows[0]?.total_cents ?? 0);
        res.status(200).json({
          ok: true,
          alreadyReconciled: true,
          userId: String(userId),
          targetAuditMonth,
          reconciledAtUtc: existing.backlog_reconciled_at_utc,
          reconciliationDeadlineUtc: existing.reconciliation_deadline_utc,
          releasedCommissionCount: approvedRes.rows[0]?.cnt ?? 0,
          releasedCommissionDollars: Number((approvedCents / 100).toFixed(2))
        });
        return;
      }

      // Reject if no longer ACTIVE or cutoff has passed
      const deadlineMs = new Date(existing.reconciliation_deadline_utc).getTime();
      if (existing.status !== 'ACTIVE' || nowUtc.getTime() >= deadlineMs) {
        await client.query('ROLLBACK');
        res.status(409).json({
          error:
            'Hiatus backlog cannot be reconciled after the 1st-of-next-month deadline or once defaulted.',
          status: existing.status,
          reconciliationDeadlineUtc: existing.reconciliation_deadline_utc
        });
        return;
      }

      // Mark hiatus as reconciled on time (strictly before deadline)
      await client.query(
        `
        UPDATE user_hiatus_periods
        SET
          status = 'RECONCILED_ON_TIME',
          backlog_reconciled_at_utc = $2::timestamptz
        WHERE id = $1
          AND status = 'ACTIVE'
          AND $2::timestamptz < reconciliation_deadline_utc
        `,
        [existing.id, nowIso]
      );

      // Release deferred commissions into APPROVED_FOR_PAYOUT
      // Release the commissions deferred for this audit window.
      const releasedRes = await client.query(
        `
        UPDATE commission_allocations
        SET
          status = 'APPROVED_FOR_PAYOUT',
          updated_at_utc = $3::timestamptz
        WHERE recipient_user_id = $1
          AND collection_month = $2
          AND status = 'PENDING_HIATUS_RECONCILIATION'
        RETURNING id, amount_cents
        `,
        [userId, collectionMonth, nowIso]
      );

      await client.query('COMMIT');

      const releasedCents = releasedRes.rows.reduce(
        (sum, r) => sum + Number(r.amount_cents),
        0
      );

      res.status(200).json({
        ok: true,
        userId: String(userId),
        targetAuditMonth,
        reconciledAtUtc: nowIso,
        reconciliationDeadlineUtc: existing.reconciliation_deadline_utc,
        releasedCommissionCount: releasedRes.rowCount ?? 0,
        releasedCommissionDollars: Number((releasedCents / 100).toFixed(2))
      });
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* ignore rollback errors */
      }
      console.error('Error reconciling hiatus backlog:', error);
      res.status(500).json({ error: 'Failed to reconcile hiatus backlog.' });
    } finally {
      client.release();
    }
  };
}

module.exports = {
  createReconcileHiatusBacklogHandler
};
